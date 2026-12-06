'use client'

/**
 * Cloud save — keeps each user's pad (and the profile list) in a backend of
 * your choice (Supabase, Firebase, or the self-hosted StudyPad server — see
 * sync-backends.ts), so notes follow you across devices.
 *
 * Supabase / Firebase work from any build, GitHub Pages included. The
 * self-hosted server option only appears when GET /api/sync/status answers.
 *
 * Model: IndexedDB stays the source of truth for the UI; the server holds a
 * copy per user with a revision counter. For every user we remember the
 * revision + content hash of the last successful sync, which makes "do I have
 * unsynced local edits?" a simple hash comparison — it survives reloads and
 * even periods when sync was switched off.
 *
 *   server newer, local untouched   -> pull (local copy is saved as a backup first)
 *   local edited, server unchanged  -> push
 *   both changed                    -> conflict: the user picks a side
 *
 * V10.12 — Firebase can instead use per-note sync (sync-records.ts): one
 * record per note / deck / quiz, split into content-hashed chunks, so an edit
 * uploads only what changed. It is opt-in per pad; the snapshot above stays
 * untouched and remains the default for every provider.
 */
import { create } from 'zustand'
import { STORAGE_KEY } from './constants'
import { GUEST_USER_ID, getActiveUserId } from './active-user'
import { hasStoredData, readPersistedFor, writePersistedFor, clearUserPartition } from './idb-storage'
import { useNotepadStore } from './store'
import { useUsersStore, type PadUser } from './users'
import {
  AuthError,
  EMPTY_CONFIG,
  isConfigured,
  openConnection,
  type CloudConfig,
  type Connection,
  type RemotePad,
  type SyncBackend,
} from './sync-backends'
import { EMPTY_BASE, fetchNoteBody, syncRecordsOnce, type RecordBase, type RecordIO } from './sync-records'
import { materialize } from './record-chunks'
import { ensureNoteBodies, hasStubs, setNoteBodyLoader } from './note-body'
import { DEFAULT_CACHE_LIMITS, planEviction, toStub, type CacheLimits } from './note-cache'
import type { Note } from './types'

const REGISTRY_KEY = '_users'
const SETTINGS_LS = 'studypad-sync-v1'
const REMOVED_LS = 'studypad-sync-removed-v1'
export const BACKUP_NAME = `${STORAGE_KEY}-presync-backup`
/** V10.12 — per-note sync bookkeeping (what this device last agreed on), per user partition */
const RECORD_BASE_NAME = 'studypad-recsync-v1'
const PUSH_DEBOUNCE_MS = 2500

export type SyncStatus = 'off' | 'idle' | 'syncing' | 'synced' | 'offline' | 'error' | 'conflict'

interface SyncState {
  /** the self-hosted server answers and has sync enabled (null until probed) */
  serverAvailable: boolean | null
  /** cloud save switched on and connected */
  enabled: boolean
  /** saved provider settings (kept while cloud save is switched off) */
  config: CloudConfig
  /** signed-in account email for Supabase / Firebase */
  account: string | null
  /** bumps whenever the connection changes so the runner restarts its loops */
  epoch: number
  status: SyncStatus
  message: string
  lastSyncedAt: number | null
  /** both sides changed — waiting for the user's choice */
  conflict: { userId: string; remote: RemotePad } | null
  /** V10.12 — Firebase per-note sync instead of the whole-pad snapshot */
  records: boolean
  /** V10.14 — per-note sync keeps every note body on this device (false: only
   *  the recently opened ones, see note-cache.ts; switch lands in V10.15) */
  cacheAll: boolean
  /** V10.14 — changes saved on this device that the cloud doesn't have yet
   *  (an edit waiting for its upload, or one whose upload failed) */
  unsynced: number
  /** V10.14 — when the next automatic retry runs after a failed sync (ms), else null */
  retryAt: number | null
  dialogOpen: boolean
  setDialogOpen: (open: boolean) => void
}

function loadSettings(): { enabled: boolean; config: CloudConfig; records: boolean; cacheAll: boolean } {
  try {
    const raw = window.localStorage.getItem(SETTINGS_LS)
    if (raw) {
      const p = JSON.parse(raw) as Partial<CloudConfig> & { enabled?: unknown; token?: unknown; records?: unknown; cacheAll?: unknown }
      const config: CloudConfig = {
        provider: p.provider === 'server' || p.provider === 'firebase' || p.provider === 'supabase' ? p.provider : 'server',
        // pre-V9 settings stored just the server token
        serverToken: typeof p.serverToken === 'string' ? p.serverToken : typeof p.token === 'string' ? p.token : '',
        supabase: { ...EMPTY_CONFIG.supabase, ...(p.supabase ?? {}) },
        firebase: { ...EMPTY_CONFIG.firebase, ...(p.firebase ?? {}) },
      }
      return { enabled: p.enabled === true, config, records: p.records === true, cacheAll: p.cacheAll !== false }
    }
  } catch {
    // fall through
  }
  return { enabled: false, config: EMPTY_CONFIG, records: false, cacheAll: true }
}

function saveSettings(enabled: boolean, config: CloudConfig, records = useSyncStore.getState().records): void {
  try {
    const { cacheAll } = useSyncStore.getState()
    window.localStorage.setItem(SETTINGS_LS, JSON.stringify({ enabled, ...config, records, cacheAll }))
  } catch {
    // session-only
  }
}

export const useSyncStore = create<SyncState>()((set) => ({
  serverAvailable: null,
  enabled: false,
  config: EMPTY_CONFIG,
  account: null,
  epoch: 0,
  status: 'off',
  message: '',
  lastSyncedAt: null,
  conflict: null,
  records: false,
  cacheAll: true,
  unsynced: 0,
  retryAt: null,
  dialogOpen: false,
  setDialogOpen: (dialogOpen) => set({ dialogOpen }),
}))

const patch = (p: Partial<SyncState>) => useSyncStore.setState(p)

// ---------- per-user bookkeeping (localStorage) ----------

const revKey = (id: string) => `studypad-sync-rev-${id}`
const hashKey = (id: string) => `studypad-sync-hash-${id}`

function lsGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}
function lsSet(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // cosmetic: worst case the next sync re-reconciles
  }
}
const getRev = (id: string) => Number(lsGet(revKey(id)) ?? 0) || 0
function markSynced(id: string, rev: number, hash: string): void {
  lsSet(revKey(id), String(rev))
  lsSet(hashKey(id), hash)
}

/** cyrb53 — fast non-cryptographic hash (crypto.subtle is unavailable on plain-http LAN origins) */
function hashOf(str: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${str.length}-${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`
}

// ---------- backend access ----------

/** the live connection for the saved config (SDKs load lazily on first use) */
async function backend(): Promise<SyncBackend> {
  return (await openConnection(useSyncStore.getState().config)).backend
}

const getRemote = async (key: string): Promise<RemotePad | null> => (await backend()).get(key)

/** V10.14 — the last failure is worth retrying on a timer (not a sign-in problem) */
let retryable = false

function fail(e: unknown): void {
  retryable = !(e instanceof AuthError)
  if (e instanceof AuthError) {
    patch({ status: 'error', message: e.message })
  } else if (e instanceof TypeError) {
    patch({ status: 'offline', message: 'Cloud unreachable — will retry.' })
  } else {
    patch({ status: 'error', message: e instanceof Error ? e.message : 'Sync failed.' })
  }
}

/** does the self-hosted server offer sync? (404 on GitHub Pages and on servers without a token) */
export async function probeAvailability(): Promise<boolean> {
  // build-time switch: a `static` build never looks for a sync server
  if (process.env.NEXT_PUBLIC_STUDYPAD_MODE === 'static') {
    patch({ serverAvailable: false })
    return false
  }
  try {
    const res = await fetch('/api/sync/status', { cache: 'no-store' })
    const ok = res.ok && ((await res.json()) as { enabled?: boolean }).enabled === true
    patch({ serverAvailable: ok })
    return ok
  } catch {
    patch({ serverAvailable: false })
    return false
  }
}

export function initSyncSettings(): void {
  const { enabled, config, records, cacheAll } = loadSettings()
  const on = enabled && isConfigured(config)
  patch({ enabled: on, config, records, cacheAll, status: on ? 'idle' : 'off' })
  if (on && config.provider !== 'server') void refreshAccount()
}

async function refreshAccount(): Promise<void> {
  try {
    const conn = await openConnection(useSyncStore.getState().config)
    patch({ account: conn.auth ? await conn.auth.currentUser() : null })
  } catch {
    patch({ account: null })
  }
}

export interface Credentials {
  email: string
  password: string
  mode: 'signin' | 'signup'
}

/** Result of `connect`: ok, or a message to show next to the form */
export type ConnectResult = { ok: true } | { ok: false; message: string }

/**
 * Save the provider settings, sign in (Supabase / Firebase), verify the
 * backend is set up, then switch cloud save on. Without credentials an
 * existing session from an earlier sign-in is reused.
 */
export async function connect(config: CloudConfig, creds: Credentials | null): Promise<ConnectResult> {
  // V10.13: notes still in the cloud must come down before the connection changes
  const saved = useSyncStore.getState().config
  const sameFirebase = config.provider === 'firebase' && saved.provider === 'firebase' && JSON.stringify(config.firebase) === JSON.stringify(saved.firebase)
  if (!sameFirebase && !(await stubsDownloaded())) {
    return { ok: false, message: STUBS_BLOCK }
  }
  patch({ status: 'syncing', message: 'Connecting…' })
  try {
    if (!isConfigured(config)) throw new Error('Fill in the connection settings first.')
    const conn: Connection = await openConnection(config)
    let account: string | null = null
    if (conn.auth) {
      if (creds) {
        if (creds.mode === 'signup') {
          const { needsConfirm } = await conn.auth.signUp(creds.email.trim(), creds.password)
          if (needsConfirm) {
            patch({ status: 'off', message: '' })
            return { ok: false, message: 'Account created — confirm the email we sent, then sign in.' }
          }
        } else {
          await conn.auth.signIn(creds.email.trim(), creds.password)
        }
      }
      account = await conn.auth.currentUser()
      if (!account) throw new AuthError('Enter your email and password to sign in.')
    }
    await conn.backend.get(REGISTRY_KEY) // proves the table / rules / token work
    saveSettings(true, config)
    patch({ config, account, enabled: true, status: 'idle', message: '', conflict: null, epoch: useSyncStore.getState().epoch + 1 })
    return { ok: true }
  } catch (e) {
    patch({ enabled: false, status: 'off', message: '' })
    const message =
      e instanceof TypeError
        ? 'Could not reach the service — check the URL and your connection.'
        : e instanceof Error
          ? e.message
          : 'Connection failed.'
    return { ok: false, message }
  }
}

/** switch cloud save on/off without forgetting the saved settings or the sign-in */
export async function setCloudEnabled(on: boolean): Promise<boolean> {
  const { config } = useSyncStore.getState()
  if (!on) {
    if (!(await stubsDownloaded())) {
      patch({ status: 'error', message: STUBS_BLOCK })
      return false
    }
    saveSettings(false, config)
    patch({ enabled: false, status: 'off', message: '', conflict: null, lastSyncedAt: null, epoch: useSyncStore.getState().epoch + 1 })
    return true
  }
  if (!isConfigured(config)) return false
  const r = await connect(config, null) // reuses the stored session
  return r.ok
}

/** switch off and sign out of the provider (settings stay, password is never stored) */
export async function disconnect(): Promise<void> {
  const { config } = useSyncStore.getState()
  if (!(await stubsDownloaded())) {
    patch({ status: 'error', message: STUBS_BLOCK })
    return
  }
  try {
    const conn = await openConnection(config)
    await conn.auth?.signOut()
  } catch {
    // already unreachable — local sign-out state is what matters
  }
  saveSettings(false, config)
  patch({ enabled: false, account: null, status: 'off', message: '', conflict: null, lastSyncedAt: null, epoch: useSyncStore.getState().epoch + 1 })
}

// ---------- pre-sync backup (V10.12) ----------

/** 'fresh' right after a pull wrote the backup; 'armed' once that sync finished;
 *  the next good sync after that deletes it */
const backupKey = (id: string) => `studypad-sync-backup-${id}`

async function settleBackup(userId: string): Promise<void> {
  const state = lsGet(backupKey(userId))
  if (state === 'fresh') lsSet(backupKey(userId), 'armed')
  else if (state === 'armed') await deletePresyncBackup(userId)
}

/** remove a user's pre-sync backup (also: Settings → Storage) */
export async function deletePresyncBackup(userId: string = getActiveUserId()): Promise<void> {
  lsSet(backupKey(userId), null)
  try {
    await writePersistedFor(userId, '', BACKUP_NAME)
  } catch {
    // nothing stored
  }
}

/** size in characters of the pre-sync backup, 0 when there is none */
export async function presyncBackupSize(userId: string = getActiveUserId()): Promise<number> {
  return (await readPersistedFor(userId, BACKUP_NAME))?.length ?? 0
}

/** put the pre-sync backup back as the live pad (Settings → Storage) */
export async function restorePresyncBackup(userId: string = getActiveUserId()): Promise<boolean> {
  const raw = await readPersistedFor(userId, BACKUP_NAME)
  if (!raw) return false
  applying = true
  try {
    await writePersistedFor(userId, raw)
    await useNotepadStore.persist.rehydrate()
  } finally {
    applying = false
  }
  // the restored pad is a local edit now: the next sync uploads it (or flags a conflict)
  return true
}

// ---------- pad sync ----------

/** set while a pulled copy is being loaded into the store */
let applying = false
/** reconciles are serialised so a focus event can't race a debounced push */
let chain: Promise<void> = Promise.resolve()
const enqueue = (job: () => Promise<void>): Promise<void> => (chain = chain.then(job, job))

async function applyRemote(userId: string, remote: RemotePad): Promise<void> {
  // never overwrite someone else's open workspace
  if (userId !== getActiveUserId()) return
  const previous = await readPersistedFor(userId)
  if (previous) {
    await writePersistedFor(userId, previous, BACKUP_NAME) // safety net for pulls — one per user, overwritten
    lsSet(backupKey(userId), 'fresh')
  }
  applying = true
  try {
    await writePersistedFor(userId, remote.data)
    await useNotepadStore.persist.rehydrate()
  } finally {
    applying = false
  }
  markSynced(userId, remote.rev, hashOf(remote.data))
}

async function pushPad(userId: string, baseRev: number): Promise<void> {
  const raw = await readPersistedFor(userId)
  if (raw == null) return
  // V10.13: never upload a whole-pad snapshot with body-less notes in it
  // (a note's own text can't contain this: JSON escapes its quotes)
  if (raw.includes('"stub":{"h"')) throw new Error('Some notes are still downloading — try again in a moment.')
  const hash = hashOf(raw)
  const res = await (await backend()).put(userId, baseRev, raw)
  if (!res.ok) {
    const { current } = res
    if (current && hashOf(current.data) === hash) {
      markSynced(userId, current.rev, hash) // same content already there
      return
    }
    if (current) {
      patch({ status: 'conflict', conflict: { userId, remote: current }, dialogOpen: true, message: '' })
      return
    }
    // remote vanished between calls — retry once from scratch
    return pushPad(userId, 0)
  }
  markSynced(userId, res.rev, hash)
}

/**
 * Bring one user's pad in line with the server.
 * `initial` is true on the first run after entering a user: only then does
 * "nothing stored locally" reliably mean "this device has never seen this pad".
 */
function reconcile(userId: string, initial: boolean): Promise<void> {
  if (recordsActive()) return reconcileRecords(userId, initial)
  return enqueue(async () => {
    const s = useSyncStore.getState()
    if (!s.enabled || s.conflict || recordsActive()) return
    patch({ status: 'syncing', message: '' })
    try {
      // V10.12: another device moved this pad to per-note sync — follow it
      // instead of pushing a snapshot nobody reads any more
      if (initial && s.config.provider === 'firebase') {
        const rb = (await openConnection(s.config)).records
        if (rb && (await rb.getIndex(userId))) {
          saveSettings(true, s.config, true)
          patch({ records: true, status: 'idle', message: 'Switched to per-note sync (used by another device).', epoch: s.epoch + 1 })
          return
        }
      }
      const remote = await getRemote(userId)
      const raw = await readPersistedFor(userId)
      const hash = raw != null ? hashOf(raw) : null
      const localRev = getRev(userId)
      const dirty = raw != null && hash !== lsGet(hashKey(userId))

      if (!remote) {
        if (raw != null) await pushPad(userId, 0)
      } else if (hash !== null && hashOf(remote.data) === hash) {
        markSynced(userId, remote.rev, hash) // identical content — just adopt the revision
      } else if (remote.rev === localRev) {
        if (dirty) await pushPad(userId, remote.rev)
      } else if (!dirty || (initial && localRev === 0 && !hasStoredData())) {
        await applyRemote(userId, remote)
      } else {
        patch({ status: 'conflict', conflict: { userId, remote }, dialogOpen: true })
        return
      }
      if (useSyncStore.getState().status === 'conflict') return
      await settleBackup(userId)
      patch({ status: 'synced', lastSyncedAt: Date.now(), message: '', unsynced: 0 })
    } catch (e) {
      fail(e)
    }
  })
}

// ---------- per-note sync (V10.12, Firebase) ----------

/** per-note sync is switched on and the provider supports it */
export function recordsActive(): boolean {
  const s = useSyncStore.getState()
  return s.enabled && s.records && s.config.provider === 'firebase'
}

function newId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

async function loadRecordBase(userId: string): Promise<RecordBase> {
  try {
    const raw = await readPersistedFor(userId, RECORD_BASE_NAME)
    const b = raw ? (JSON.parse(raw) as RecordBase) : null
    return b && typeof b.records === 'object' ? { structure: b.structure ?? null, records: { ...b.records } } : { ...EMPTY_BASE, records: {} }
  } catch {
    return { ...EMPTY_BASE, records: {} }
  }
}

function reconcileRecords(userId: string, initial: boolean): Promise<void> {
  return enqueue(async () => {
    const s = useSyncStore.getState()
    if (!s.enabled || !recordsActive()) return
    // only the open workspace's pad lives in the store
    if (userId !== getActiveUserId()) return
    if (userId !== GUEST_USER_ID && !useUsersStore.getState().users.some((u) => u.id === userId)) return
    patch({ status: 'syncing', message: '' })
    try {
      const rb = (await openConnection(s.config)).records
      if (!rb) throw new Error('Per-note sync needs Firebase.')
      const io: RecordIO = {
        getData: () => {
          const st = useNotepadStore.getState()
          return { subjects: st.subjects, chapters: st.chapters, notes: st.notes, flashcards: st.flashcards, quizzes: st.quizzes }
        },
        setData: (d) => {
          applying = true
          try {
            useNotepadStore.getState().replaceData(d)
          } finally {
            applying = false
          }
        },
        loadBase: () => loadRecordBase(userId),
        saveBase: (b) => writePersistedFor(userId, JSON.stringify(b), RECORD_BASE_NAME),
        pristine: initial && !hasStoredData(),
        newId,
        lazyNotes: true,
      }
      const res = await syncRecordsOnce(rb, userId, io)
      if (res.kind === 'cloud-dropped') {
        // another device switched per-note sync off: go back to the snapshot
        await fillStubsFromSnapshot(userId)
        await writePersistedFor(userId, '', RECORD_BASE_NAME)
        saveSettings(true, s.config, false)
        patch({ records: false, status: 'idle', message: 'Per-note sync was switched off on another device.', epoch: useSyncStore.getState().epoch + 1 })
        return
      }
      if (useSyncStore.getState().cacheAll) {
        if (hasStubs(useNotepadStore.getState().notes)) void downloadInBackground(userId)
      } else {
        evictNotes(userId, res.base.records)
      }
      patch({
        unsynced: res.unsynced,
        status: 'synced',
        lastSyncedAt: Date.now(),
        message: res.conflicts
          ? `${res.conflicts} item${res.conflicts === 1 ? '' : 's'} changed on two devices — the older version was kept as a “conflict copy”.`
          : '',
      })
    } catch (e) {
      fail(e)
    }
  })
}

// ---------- lazy note bodies (V10.13) ----------

const STUBS_BLOCK = 'Some notes are still only in the cloud — connect to the internet so they can download first.'

/** every stub of the open pad downloaded (or none to begin with) */
async function stubsDownloaded(): Promise<boolean> {
  if (!hasStubs(useNotepadStore.getState().notes)) return true
  return ensureNoteBodies()
}

const inflight = new Map<string, Promise<void>>()

/** download these stubs' bodies into the open pad (registered with note-body.ts) */
async function loadBodies(ids: string[]): Promise<void> {
  const s = useSyncStore.getState()
  if (!recordsActive()) throw new Error('Per-note sync is off.')
  const userId = getActiveUserId()
  const rb = (await openConnection(s.config)).records
  if (!rb) throw new Error('Per-note sync needs Firebase.')
  const loadOne = async (id: string) => {
    const body = await fetchNoteBody(rb, userId, id)
    if (!body || getActiveUserId() !== userId) return // gone from the cloud: the next sync round drops the stub
    const cur = useNotepadStore.getState().notes.find((n) => n.id === id)
    if (!cur?.stub) return
    const full = materialize(cur, body)
    // the plain cloud version is no local edit — don't schedule an upload for it
    applying = full === body
    try {
      useNotepadStore.setState((st) => ({ notes: st.notes.map((n) => (n.id === id && n.stub ? full : n)) }))
    } finally {
      applying = false
    }
  }
  const results = await Promise.allSettled(
    ids.map((id) => {
      let p = inflight.get(id)
      if (!p) {
        p = loadOne(id).finally(() => inflight.delete(id))
        inflight.set(id, p)
      }
      return p
    }),
  )
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
}
setNoteBodyLoader(loadBodies)

let backgroundRunning = false
/** fetch the remaining stubs a few at a time — open tabs first */
async function downloadInBackground(userId: string): Promise<void> {
  if (backgroundRunning) return
  backgroundRunning = true
  try {
    for (;;) {
      if (!recordsActive() || getActiveUserId() !== userId) return
      const st = useNotepadStore.getState()
      const open = new Set([st.selectedNoteId, ...st.openNoteIds])
      const stubs = st.notes.filter((n) => n.stub).sort((a, b) => Number(open.has(b.id)) - Number(open.has(a.id)))
      if (stubs.length === 0) return
      const batch = stubs.slice(0, 4).map((n) => n.id)
      if (!(await ensureNoteBodies(batch))) return // offline — the next sync round starts over
      await new Promise((r) => setTimeout(r, 150))
    }
  } finally {
    backgroundRunning = false
  }
}

// ---------- note cache (V10.14) ----------

const lruKey = (id: string) => `studypad-note-lru-${id}`
const LRU_MAX = 500

function getLastUsed(userId: string): Record<string, number> {
  try {
    const v = JSON.parse(lsGet(lruKey(userId)) ?? '{}') as unknown
    return v && typeof v === 'object' ? (v as Record<string, number>) : {}
  } catch {
    return {}
  }
}

/** remember when a note was opened (drives which bodies the cache keeps) */
function touchNote(userId: string, noteId: string): void {
  const map = getLastUsed(userId)
  map[noteId] = Date.now()
  const entries = Object.entries(map)
  const trimmed = entries.length > LRU_MAX ? Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, LRU_MAX)) : map
  lsSet(lruKey(userId), JSON.stringify(trimmed))
}

let cacheLimits: CacheLimits = DEFAULT_CACHE_LIMITS
/** V10.15 settings hook — the defaults are 30 notes / ~50 MB */
export function setCacheLimits(limits: CacheLimits): void {
  cacheLimits = limits
}

/** turn bodies the cache doesn't keep back into stubs (only notes already safe in the cloud) */
function evictNotes(userId: string, agreed: RecordBase['records']): void {
  if (getActiveUserId() !== userId) return
  const st = useNotepadStore.getState()
  const keep = new Set([st.selectedNoteId, ...st.openNoteIds].filter((x): x is string => !!x))
  const evict = new Set(
    planEviction({
      notes: st.notes,
      keep,
      syncedHash: (id) => agreed[`n:${id}`]?.h,
      lastUsed: getLastUsed(userId),
      limits: cacheLimits,
    }),
  )
  if (evict.size === 0) return
  applying = true // a stub is the same note as far as the cloud is concerned — nothing to upload
  try {
    useNotepadStore.setState((s) => ({ notes: s.notes.map((n) => (evict.has(n.id) && !n.stub ? toStub(n) : n)) }))
  } finally {
    applying = false
  }
}

/**
 * V10.15 — Settings → Cloud save → "Cache notes on device".
 * On: every note body is downloaded and kept here (works fully offline).
 * Off: only recently opened notes stay (note-cache.ts) — refused unless
 * everything is synced first, so nothing that exists only here is dropped.
 */
export async function setCacheAll(on: boolean): Promise<{ ok: true } | { ok: false; message: string }> {
  const s = useSyncStore.getState()
  if (s.cacheAll === on) return { ok: true }
  if (on) {
    patch({ cacheAll: true })
    saveSettings(s.enabled, s.config)
    const done = await ensureNoteBodies()
    if (!done) {
      void downloadInBackground(getActiveUserId()) // keeps going once the connection is back
      return { ok: false, message: 'Some notes could not download yet — they will keep downloading in the background.' }
    }
    return { ok: true }
  }
  if (!recordsActive()) return { ok: false, message: 'Turn on per-note sync first.' }
  const userId = getActiveUserId()
  await reconcileRecords(userId, false)
  const after = useSyncStore.getState()
  if (after.status !== 'synced' || after.unsynced > 0) {
    return { ok: false, message: 'Not everything is synced yet — connect to the internet and try again, so no note exists only on this device.' }
  }
  patch({ cacheAll: false })
  saveSettings(after.enabled, after.config)
  evictNotes(userId, (await loadRecordBase(userId)).records)
  return { ok: true }
}

/** the record layer vanished (switched off elsewhere): take stub bodies from the snapshot */
async function fillStubsFromSnapshot(userId: string): Promise<void> {
  const stubs = useNotepadStore.getState().notes.filter((n) => n.stub)
  if (stubs.length === 0) return
  let fromSnap = new Map<string, Note>()
  try {
    const snap = await getRemote(userId)
    const parsed = snap ? (JSON.parse(snap.data) as { state?: { notes?: Note[] } }) : null
    fromSnap = new Map((parsed?.state?.notes ?? []).filter((n) => !n.stub).map((n) => [n.id, n]))
  } catch {
    // unreachable — handled below like a missing note
  }
  useNotepadStore.setState((st) => ({
    notes: st.notes.map((n) => {
      if (!n.stub) return n
      const body = fromSnap.get(n.id)
      if (body) return materialize(n, body)
      const { stub, ...rest } = n
      return { ...rest, content: stub.x, title: `${n.title || 'Untitled'} (body unavailable)` }
    }),
  }))
}

/**
 * Switch per-note sync on or off for the active user's pad (Firebase only).
 * On: the snapshot is synced first, so both layers start from the same pad.
 * Off: everything is synced as records first, then the record layer is
 * removed from the cloud and the snapshot takes over again (other devices
 * notice the missing index and follow).
 */
export async function setRecordMode(on: boolean): Promise<{ ok: true } | { ok: false; message: string }> {
  const s = useSyncStore.getState()
  if (!s.enabled || s.config.provider !== 'firebase') return { ok: false, message: 'Per-note sync needs a Firebase connection.' }
  if (s.records === on) return { ok: true }
  const userId = getActiveUserId()
  if (on) {
    await reconcile(userId, false)
    const after = useSyncStore.getState()
    if (after.conflict || after.status === 'error' || after.status === 'offline') {
      return { ok: false, message: 'Sync the pad first — resolve the conflict or reconnect, then try again.' }
    }
    await writePersistedFor(userId, '', RECORD_BASE_NAME)
    saveSettings(true, s.config, true)
    patch({ records: true, epoch: after.epoch + 1 })
    await reconcileRecords(userId, false)
    const done = useSyncStore.getState()
    return done.status === 'synced' ? { ok: true } : { ok: false, message: done.message || 'First per-note upload failed — it will retry.' }
  }
  if (!(await ensureNoteBodies())) return { ok: false, message: STUBS_BLOCK }
  await reconcileRecords(userId, false)
  const after = useSyncStore.getState()
  if (after.status !== 'synced') return { ok: false, message: 'Could not sync every note first — check the connection and try again.' }
  try {
    const rb = (await openConnection(s.config)).records
    await rb?.dropAll(userId)
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : 'Could not remove the per-note copy.' }
  }
  await writePersistedFor(userId, '', RECORD_BASE_NAME)
  saveSettings(true, s.config, false)
  patch({ records: false, epoch: useSyncStore.getState().epoch + 1 })
  await reconcile(userId, false) // the snapshot catches up with everything edited meanwhile
  return { ok: true }
}

/** resolve a conflict: take the server's copy, or overwrite it with this device's */
export function resolveConflict(choice: 'server' | 'device'): Promise<void> {
  return enqueue(async () => {
    const conflict = useSyncStore.getState().conflict
    if (!conflict) return
    patch({ status: 'syncing', conflict: null })
    try {
      if (choice === 'server') {
        await applyRemote(conflict.userId, conflict.remote)
      } else {
        await pushPad(conflict.userId, conflict.remote.rev)
      }
      if (useSyncStore.getState().status === 'conflict') return
      await settleBackup(conflict.userId)
      patch({ status: 'synced', lastSyncedAt: Date.now(), message: '' })
    } catch (e) {
      fail(e)
    }
  })
}

/** manual "Sync now" for the active user (registry first, then the pad) */
export async function syncNow(): Promise<void> {
  if (useSyncStore.getState().conflict) return
  await syncRegistry()
  const id = getActiveUserId()
  if (useUsersStore.getState().currentUserId === id) await reconcile(id, false)
}

/**
 * Keep one user's pad synced while their workspace is open. Returns cleanup.
 */
export function startPadSync(userId: string): () => void {
  void reconcile(userId, true)

  let timer: ReturnType<typeof setTimeout> | null = null
  const pending = () => {
    timer = null
    if (recordsActive()) {
      void reconcileRecords(userId, false)
      return
    }
    void enqueue(async () => {
      const s = useSyncStore.getState()
      if (!s.enabled || s.conflict) return
      // a profile deleted while edits were pending must not be resurrected on the server
      if (userId !== GUEST_USER_ID && !useUsersStore.getState().users.some((u) => u.id === userId)) return
      patch({ status: 'syncing' })
      try {
        await pushPad(userId, getRev(userId))
        if (useSyncStore.getState().status === 'conflict') return
        await settleBackup(userId)
        patch({ status: 'synced', lastSyncedAt: Date.now(), message: '', unsynced: 0 })
      } catch (e) {
        fail(e)
      }
    })
  }

  // V10.14: failed syncs retry on their own — 5 s, 15 s, 1 min, then every 5 min
  const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000]
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retries = 0
  const unsubscribeStatus = useSyncStore.subscribe((s, prev) => {
    if (s.status === prev.status) return
    if (s.status === 'synced') {
      retries = 0
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      if (s.retryAt) patch({ retryAt: null })
      return
    }
    if ((s.status === 'offline' || s.status === 'error') && retryable && s.enabled && !retryTimer) {
      const delay = BACKOFF_MS[Math.min(retries, BACKOFF_MS.length - 1)]
      retries++
      patch({ retryAt: Date.now() + delay })
      retryTimer = setTimeout(() => {
        retryTimer = null
        patch({ retryAt: null })
        if (getActiveUserId() === userId) void reconcile(userId, false)
      }, delay)
    }
  })

  if (useNotepadStore.getState().selectedNoteId) touchNote(userId, useNotepadStore.getState().selectedNoteId!)

  const unsubscribe = useNotepadStore.subscribe((s, prev) => {
    if (getActiveUserId() === userId && s.selectedNoteId && s.selectedNoteId !== prev.selectedNoteId) {
      touchNote(userId, s.selectedNoteId)
    }
    if (applying || getActiveUserId() !== userId) return // our own pull, or a user switch in progress
    if (
      s.notes === prev.notes &&
      s.chapters === prev.chapters &&
      s.subjects === prev.subjects &&
      s.flashcards === prev.flashcards &&
      s.quizzes === prev.quizzes
    ) {
      return
    }
    if (!useSyncStore.getState().enabled) return
    // saved on the device already (IndexedDB) — now queued for upload
    if (useSyncStore.getState().unsynced === 0) patch({ unsynced: 1 })
    if (timer) clearTimeout(timer)
    timer = setTimeout(pending, PUSH_DEBOUNCE_MS)
  })

  const onWake = () => {
    if (document.visibilityState === 'visible') void reconcile(userId, false)
  }
  document.addEventListener('visibilitychange', onWake)
  window.addEventListener('online', onWake)

  return () => {
    unsubscribe()
    unsubscribeStatus()
    if (retryTimer) clearTimeout(retryTimer)
    if (useSyncStore.getState().retryAt) patch({ retryAt: null })
    document.removeEventListener('visibilitychange', onWake)
    window.removeEventListener('online', onWake)
    if (timer) {
      // leaving this user (switch / unmount) — flush edits that were waiting on the debounce
      clearTimeout(timer)
      pending()
    }
  }
}

// ---------- profile registry sync ----------

interface RegistryDoc {
  users: PadUser[]
  removed: string[]
}

function getRemoved(): string[] {
  try {
    const v: unknown = JSON.parse(lsGet(REMOVED_LS) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseRegistry(raw: string | undefined): RegistryDoc {
  try {
    const d = JSON.parse(raw ?? '') as Partial<RegistryDoc>
    return {
      users: Array.isArray(d.users) ? d.users.filter((u) => u && typeof u.id === 'string' && typeof u.name === 'string') : [],
      removed: Array.isArray(d.removed) ? d.removed.filter((x): x is string => typeof x === 'string') : [],
    }
  } catch {
    return { users: [], removed: [] }
  }
}

/**
 * Merge the local profile list with the server's. Union by id (this device
 * wins on a clash); a deletion is a tombstone so removed profiles don't come
 * back from another device. Conflict-free, so a 409 just means "merge again".
 */
export function syncRegistry(): Promise<void> {
  return enqueue(async () => {
    const s = useSyncStore.getState()
    if (!s.enabled) return
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await getRemote(REGISTRY_KEY)
        const remoteDoc = parseRegistry(remote?.data)
        const removed = [...new Set([...getRemoved(), ...remoteDoc.removed])]
        const localUsers = useUsersStore.getState().users
        const currentId = useUsersStore.getState().currentUserId

        const byId = new Map<string, PadUser>()
        for (const u of remoteDoc.users) byId.set(u.id, u)
        for (const u of localUsers) byId.set(u.id, u)
        for (const id of removed) if (id !== currentId) byId.delete(id)
        byId.delete(GUEST_USER_ID)
        const merged = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt)

        // adopt the merge locally; profiles deleted elsewhere also lose their local partition
        const same =
          merged.length === localUsers.length && merged.every((u, i) => u.id === localUsers[i]?.id && u.name === localUsers[i]?.name)
        if (!same) {
          for (const u of localUsers) {
            if (!byId.has(u.id)) {
              lsSet(revKey(u.id), null)
              lsSet(hashKey(u.id), null)
              void clearUserPartition(u.id)
            }
          }
          useUsersStore.getState().replaceUsers(merged)
        }
        lsSet(REMOVED_LS, JSON.stringify(removed))

        const next: RegistryDoc = { users: merged, removed }
        if (remote && JSON.stringify(next) === JSON.stringify(remoteDoc)) return
        const res = await (await backend()).put(REGISTRY_KEY, remote?.rev ?? 0, JSON.stringify(next))
        if (!res.ok) continue // someone else wrote first — merge again
        return
      }
    } catch (e) {
      fail(e)
    }
  })
}

/** Keep the profile list synced (runs from the gate onwards). Returns cleanup. */
export function startRegistrySync(): () => void {
  void syncRegistry()
  let timer: ReturnType<typeof setTimeout> | null = null
  const unsubscribe = useUsersStore.subscribe((s, prev) => {
    if (s.users === prev.users) return
    // a locally deleted profile: tombstone it and drop its pad from the server
    const gone = prev.users.filter((u) => !s.users.some((x) => x.id === u.id)).map((u) => u.id)
    if (gone.length && useSyncStore.getState().enabled) {
      lsSet(REMOVED_LS, JSON.stringify([...new Set([...getRemoved(), ...gone])]))
      for (const id of gone) {
        lsSet(revKey(id), null)
        lsSet(hashKey(id), null)
        void backend().then((b) => b.del(id)).catch(() => {})
        void openConnection(useSyncStore.getState().config)
          .then((c) => c.records?.dropAll(id))
          .catch(() => {})
      }
    }
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void syncRegistry(), 800)
  })
  return () => {
    unsubscribe()
    if (timer) clearTimeout(timer)
  }
}
