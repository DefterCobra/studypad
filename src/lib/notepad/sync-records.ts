/**
 * V10.12 — per-note cloud sync engine (Firebase "per-note sync").
 *
 * The old snapshot path (sync.ts → SyncBackend) stores the whole pad as one
 * value and rewrites all of it on every push. This engine instead keeps one
 * record per note / flashcard deck / quiz, each split into content-addressed
 * chunks (record-chunks.ts), plus an index document holding the subjects,
 * chapters and a small entry (hash, title, excerpt, dates) per record.
 *
 * One sync round is a three-way comparison per record between this device
 * (L), the cloud index (R) and the state both last agreed on (B, kept on the
 * device):
 *
 *   L == R                 nothing to do
 *   L == B, R changed      download (or delete locally)
 *   R == B, L changed      upload  (or delete in the cloud)
 *   both changed           notes / quizzes: the newer edit wins and the other
 *                          version is kept as a "(conflict copy)";
 *                          decks: cards are merged, newer card wins
 *
 * Uploads are compare-and-set against each record's hash in the index, so a
 * device that raced us just makes this round retry.
 *
 * V10.13 — stub notes (body still in the cloud, see Note.stub) take no part
 * in the comparison: they follow the cloud's index entry without downloading,
 * unless the user pinned / renamed / moved one here — then its body is
 * downloaded, the change applied, and the result uploaded like any edit.
 * With `lazyNotes`, notes this device has no body for arrive as stubs.
 *
 * Deliberately free of store / Firestore imports — sync.ts wires it up, and a
 * plain script can drive it with an in-memory backend.
 */
import {
  buildRecords,
  chunkDocId,
  contentHash,
  isImageChunkId,
  joinPieces,
  materialize,
  merge3,
  mergeDecks,
  noteKey,
  noteMetaSig,
  parseStructure,
  stubFromEntry,
  splitRecord,
  structureJson,
  type PadData,
} from './record-chunks'
import type { RecordBackend, RecordIndex, RecordPut } from './sync-backends'
import type { Flashcard, Note, Quiz } from './types'

/** what this device last agreed on with the cloud, per record */
export interface RecordBase {
  structure: string | null
  records: Record<string, { h: string; chunks: string[] }>
}

export const EMPTY_BASE: RecordBase = { structure: null, records: {} }

export interface RecordIO {
  getData(): PadData
  setData(d: PadData): void
  loadBase(): Promise<RecordBase>
  saveBase(b: RecordBase): Promise<void>
  /** true when this device never stored a pad of its own (only seed data) —
   *  the cloud copy then replaces it outright instead of being merged */
  pristine: boolean
  newId(): string
  /** V10.13 — notes without a body on this device arrive as stubs instead of being downloaded */
  lazyNotes?: boolean
}

export type RecordSyncResult =
  | {
      kind: 'ok'
      pulled: number
      pushed: number
      conflicts: number
      /** records (and the structure) this device changed that the cloud doesn't have yet —
       *  0 unless something was edited while this round ran */
      unsynced: number
      /** the agreed state after this round — what the note cache checks "synced" against */
      base: RecordBase
    }
  /** this device synced records before, but the cloud's record layer is gone
   *  (another device switched per-note sync off) */
  | { kind: 'cloud-dropped' }

/** records per index transaction (Firestore caps a transaction at 500 writes) */
const COMMIT_GROUP = 150
const MAX_ATTEMPTS = 5

class Retry extends Error {}

const CONFLICT_SUFFIX = ' (conflict copy)'

/** what a stub "is" for change detection — its cloud version plus its local meta */
const stubSig = (n: Note) => `stub:${n.stub!.h}:${noteMetaSig(n)}`

function stubsOf(d: PadData): Map<string, Note> {
  const out = new Map<string, Note>()
  for (const n of d.notes) if (n.stub) out.set(noteKey(n.id), n)
  return out
}

/** download one record, reusing chunks this device already holds */
async function fetchRecord(
  rb: RecordBackend,
  pad: string,
  key: string,
  expectHash: string,
  localJson: string | undefined,
): Promise<{ json: string; chunks: string[] }> {
  const rec = await rb.getRecordChunks(pad, key)
  if (!rec) throw new Retry() // index and record doc briefly disagree — read again
  const ids = rec.chunks
  const have = new Map<string, string>()
  if (localJson) for (const p of splitRecord(localJson)) have.set(chunkDocId(pad, key, p), p.data)
  const missing = ids.filter((id) => !have.has(id))
  if (missing.length) for (const [id, data] of await rb.getChunks(missing)) have.set(id, data)
  if (ids.some((id) => !have.has(id))) throw new Retry()
  const json = joinPieces(ids.map((id) => have.get(id)!))
  if (contentHash(json) !== expectHash) throw new Retry()
  return { json, chunks: ids }
}

/**
 * Download one note's current body (V10.13 — opening a stub, background
 * download). Returns null when the note no longer exists in the cloud.
 */
export async function fetchNoteBody(rb: RecordBackend, pad: string, id: string): Promise<Note | null> {
  const key = noteKey(id)
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const rec = await rb.getRecordChunks(pad, key)
    if (!rec) return null
    try {
      const { json } = await fetchRecord(rb, pad, key, rec.h, undefined)
      return JSON.parse(json) as Note
    } catch (e) {
      if (!(e instanceof Retry)) throw e // a concurrent upload replaced the chunks — read again
    }
  }
  throw new Error('The note kept changing while downloading — try again.')
}

export async function syncRecordsOnce(rb: RecordBackend, pad: string, io: RecordIO): Promise<RecordSyncResult> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return await round(rb, pad, io)
    } catch (e) {
      if (!(e instanceof Retry)) throw e
    }
  }
  throw new Error('The cloud kept changing while syncing — will try again shortly.')
}

async function round(rb: RecordBackend, pad: string, io: RecordIO): Promise<RecordSyncResult> {
  const idx: RecordIndex | null = await rb.getIndex(pad)
  const base = await io.loadBase()
  const hadBase = base.structure !== null || Object.keys(base.records).length > 0
  if (!idx && hadBase) return { kind: 'cloud-dropped' }

  const remote = idx?.records ?? {}
  const pristine = io.pristine && !hadBase && !!idx

  // ---- phase 1: decide, and download what we need -------------------------
  const d0 = io.getData()
  const L0 = buildRecords(d0)
  const stubs0 = stubsOf(d0)
  /** what a record "is" on this device right now: body hash, stub signature, or absent */
  const sigOf = (L: Map<string, { hash: string }>, stubs: Map<string, Note>, key: string): string | null =>
    L.get(key)?.hash ?? (stubs.has(key) ? stubSig(stubs.get(key)!) : null)
  type Act = 'pull' | 'drop' | 'conflict' | 'restub' | 'materialize'
  const acts = new Map<string, { act: Act; l: string | null }>()
  const lazy = (key: string) => io.lazyNotes === true && key.startsWith('n:')
  for (const key of new Set([...L0.keys(), ...Object.keys(remote), ...Object.keys(base.records)])) {
    if (stubs0.has(key)) continue // handled below
    const l = L0.get(key)?.hash ?? null
    const r = remote[key]?.h ?? null
    const b = base.records[key]?.h ?? null
    // a note with no body here: in lazy mode it arrives as a stub
    const pullAct: Act = l === null && lazy(key) ? 'restub' : 'pull'
    if (pristine) {
      if (r) acts.set(key, { act: pullAct, l })
      else if (l) acts.set(key, { act: 'drop', l })
      continue
    }
    if (l === r) continue
    if (l === b) acts.set(key, { act: r ? pullAct : 'drop', l })
    else if (r === b) continue // only this device changed — uploaded in phase 3
    else if (l === null) acts.set(key, { act: pullAct, l }) // edited in the cloud, deleted here: keep the edit
    else if (r === null) continue // edited here, deleted in the cloud: keep the edit
    else acts.set(key, { act: 'conflict', l })
  }
  for (const [key, n] of stubs0) {
    const e = remote[key]
    const l = stubSig(n)
    if (!e) acts.set(key, { act: 'drop', l }) // deleted in the cloud
    else if (pristine) acts.set(key, { act: 'restub', l })
    else if (noteMetaSig(n) !== n.stub!.m) acts.set(key, { act: 'materialize', l }) // pinned / renamed / moved here
    else if (e.h !== n.stub!.h) acts.set(key, { act: 'restub', l }) // newer in the cloud: follow without downloading
  }

  const fetched = new Map<string, { json: string; chunks: string[] }>()
  for (const [key, a] of acts) {
    if (a.act === 'drop' || a.act === 'restub') continue
    fetched.set(key, await fetchRecord(rb, pad, key, remote[key].h, L0.get(key)?.json))
  }

  // ---- phase 2: apply to the device's current data ------------------------
  const d = io.getData()
  const Lnow = d === d0 ? L0 : buildRecords(d)
  const stubsNow = d === d0 ? stubs0 : stubsOf(d)
  let notes: Note[] = [...d.notes]
  let flashcards: Flashcard[] = [...d.flashcards]
  let quizzes: Quiz[] = [...d.quizzes]
  let changed = false
  let conflicts = 0
  let pulled = 0

  const upsert = <T extends { id: string }>(list: T[], item: T): T[] => {
    const i = list.findIndex((x) => x.id === item.id)
    if (i < 0) return [...list, item]
    const next = [...list]
    next[i] = item
    return next
  }

  for (const [key, a] of acts) {
    // edited on this device while we were downloading: leave it for the next round
    if (sigOf(Lnow, stubsNow, key) !== a.l) continue
    const kind = key[0]
    const id = key.slice(2)
    const rem = fetched.get(key)?.json
    changed = true
    if (a.act === 'pull' || a.act === 'restub') pulled++
    if (kind === 'n') {
      if (a.act === 'drop') notes = notes.filter((n) => n.id !== id)
      else if (a.act === 'restub') notes = upsert(notes, stubFromEntry(id, remote[key]))
      else if (a.act === 'materialize') notes = upsert(notes, materialize(stubsNow.get(key)!, JSON.parse(rem!) as Note))
      else if (a.act === 'pull') notes = upsert(notes, JSON.parse(rem!) as Note)
      else {
        conflicts++
        const mine = notes.find((n) => n.id === id)!
        const theirs = JSON.parse(rem!) as Note
        const [win, lose] = theirs.updatedAt > mine.updatedAt ? [theirs, mine] : [mine, theirs]
        notes = upsert(notes, win)
        notes = [...notes, { ...lose, id: io.newId(), title: `${lose.title || 'Untitled'}${CONFLICT_SUFFIX}`, pinned: false }]
      }
    } else if (kind === 'q') {
      if (a.act === 'drop') quizzes = quizzes.filter((q) => q.id !== id)
      else if (a.act === 'pull') quizzes = upsert(quizzes, JSON.parse(rem!) as Quiz)
      else {
        conflicts++
        const mine = quizzes.find((q) => q.id === id)!
        const theirs = JSON.parse(rem!) as Quiz
        const [win, lose] = theirs.updatedAt > mine.updatedAt ? [theirs, mine] : [mine, theirs]
        quizzes = upsert(quizzes, win)
        quizzes = [...quizzes, { ...lose, id: io.newId(), title: `${lose.title || 'Quiz'}${CONFLICT_SUFFIX}` }]
      }
    } else if (kind === 'd') {
      const mine = flashcards.filter((f) => f.chapterId === id)
      const others = flashcards.filter((f) => f.chapterId !== id)
      if (a.act === 'drop') flashcards = others
      else if (a.act === 'pull') flashcards = [...others, ...(JSON.parse(rem!) as Flashcard[])]
      else {
        conflicts++
        flashcards = [...others, ...mergeDecks(mine, JSON.parse(rem!) as Flashcard[])]
      }
    }
  }

  // subjects + chapters
  let subjects = d.subjects
  let chapters = d.chapters
  const ls = structureJson(d)
  const rs = idx?.structure ?? null
  if (rs !== null && ls !== rs) {
    const remoteS = parseStructure(rs)
    if (pristine || ls === base.structure) {
      ;({ subjects, chapters } = remoteS)
      changed = true
    } else if (rs !== base.structure) {
      const b = parseStructure(base.structure)
      subjects = merge3(b.subjects, d.subjects, remoteS.subjects)
      chapters = merge3(b.chapters, d.chapters, remoteS.chapters)
      changed = true
    }
  }

  // never strand a note / card / quiz: bring back a chapter (and subject) still in use
  if (changed) {
    const used = new Set([...notes, ...flashcards, ...quizzes].map((x) => x.chapterId))
    const chapterIds = new Set(chapters.map((c) => c.id))
    const known = [...d.chapters, ...parseStructure(rs).chapters, ...parseStructure(base.structure).chapters]
    for (const cid of used) {
      if (chapterIds.has(cid)) continue
      const c = known.find((x) => x.id === cid)
      if (c) {
        chapters = [...chapters, c]
        chapterIds.add(cid)
      }
    }
    const subjectIds = new Set(subjects.map((s) => s.id))
    const knownS = [...d.subjects, ...parseStructure(rs).subjects, ...parseStructure(base.structure).subjects]
    for (const c of chapters) {
      if (subjectIds.has(c.subjectId)) continue
      const s = knownS.find((x) => x.id === c.subjectId)
      if (s) {
        subjects = [...subjects, s]
        subjectIds.add(s.id)
      }
    }
    io.setData({ subjects, chapters, notes, flashcards, quizzes })
    // The cloud versions are now handled: record them as agreed, so a retry of
    // this round uploads the result instead of resolving the same conflict twice.
    const handled: RecordBase = { structure: rs ?? base.structure, records: { ...base.records } }
    for (const [key, a] of acts) {
      if (sigOf(Lnow, stubsNow, key) !== a.l) continue
      if (a.act === 'drop') delete handled.records[key]
      else handled.records[key] = { h: remote[key].h, chunks: fetched.get(key)?.chunks ?? [] }
    }
    await io.saveBase(handled)
    base.structure = handled.structure
    base.records = handled.records
  }

  // ---- phase 3: upload what differs from the cloud ------------------------
  const d2 = io.getData()
  const L2 = d2 === d0 ? L0 : buildRecords(d2)
  const stubs2 = d2 === d0 ? stubs0 : stubsOf(d2)
  const s2 = structureJson(d2)
  const s2Hash = contentHash(s2)

  // chunks known to be in the cloud: everything the last agreed state referenced
  const known = new Set<string>()
  for (const r of Object.values(base.records)) for (const id of r.chunks) known.add(id)
  for (const f of fetched.values()) for (const id of f.chunks) known.add(id)

  const puts: (RecordPut & { old: string[] | null })[] = []
  const dels: { key: string; old: string[] | null }[] = []
  const toUpload = new Map<string, string>()
  /** old chunk list, only when the cloud still holds exactly the version we last agreed on */
  const oldChunks = (key: string): string[] | null => {
    const b = base.records[key]
    return b && b.h === remote[key]?.h ? b.chunks : null
  }
  for (const key of new Set([...L2.keys(), ...Object.keys(remote)])) {
    if (stubs2.has(key)) continue // no body here — nothing to upload, and certainly not a deletion
    const rec = L2.get(key)
    const r = remote[key]?.h ?? null
    if ((rec?.hash ?? null) === r) continue
    if (!rec) {
      dels.push({ key, old: oldChunks(key) })
      continue
    }
    const pieces = splitRecord(rec.json)
    const ids = pieces.map((p) => chunkDocId(pad, key, p))
    pieces.forEach((p, i) => {
      if (!known.has(ids[i])) toUpload.set(ids[i], p.data)
    })
    puts.push({ key, entry: { h: rec.hash, m: rec.meta }, chunks: ids, old: oldChunks(key) })
  }
  const structureChanged = s2Hash !== (idx?.structureHash ?? null)

  let committed: RecordIndex | null = idx
  if (puts.length || dels.length || structureChanged) {
    // a record that arrived as a stub has no chunk list here yet: look it up so
    // the superseded text chunks can still be cleaned up after this upload
    for (const x of [...puts, ...dels]) {
      if (x.old && x.old.length === 0 && remote[x.key]) x.old = (await rb.getRecordChunks(pad, x.key))?.chunks ?? null
    }
    if (toUpload.size) await rb.putChunks([...toUpload].map(([id, data]) => ({ id, data })))
    const keys = [...puts.map((p) => p.key), ...dels.map((x) => x.key)]
    for (let i = 0; i < Math.max(1, keys.length); i += COMMIT_GROUP) {
      const group = new Set(keys.slice(i, i + COMMIT_GROUP))
      const expect: Record<string, string | null> = {}
      for (const k of group) expect[k] = remote[k]?.h ?? null
      const res = await rb.commit(pad, {
        expect,
        structure: i === 0 && structureChanged ? { expect: idx?.structureHash ?? null, json: s2, hash: s2Hash } : undefined,
        puts: puts.filter((p) => group.has(p.key)).map(({ key, entry, chunks }) => ({ key, entry, chunks })),
        dels: dels.filter((x) => group.has(x.key)).map((x) => x.key),
      })
      if (!res) throw new Retry()
      committed = res
    }
    // garbage-collect superseded text chunks (images are shared across records, so they stay)
    const garbage: string[] = []
    for (const p of puts) {
      if (!p.old) continue
      const keep = new Set(p.chunks)
      for (const id of p.old) if (!keep.has(id) && !isImageChunkId(pad, id)) garbage.push(id)
    }
    for (const x of dels) for (const id of x.old ?? []) if (!isImageChunkId(pad, id)) garbage.push(id)
    if (garbage.length) await rb.deleteDocs(garbage)
  }

  // ---- remember what both sides now agree on ------------------------------
  const nextBase: RecordBase = { structure: committed ? s2 : null, records: {} }
  const putChunks = new Map(puts.map((p) => [p.key, p.chunks]))
  const cloud = committed?.records ?? {}
  for (const key of new Set([...Object.keys(cloud), ...Object.keys(base.records)])) {
    const entry = cloud[key]
    if (entry && stubs2.has(key) && stubs2.get(key)!.stub!.h === entry.h) {
      nextBase.records[key] = { h: entry.h, chunks: base.records[key]?.h === entry.h ? base.records[key].chunks : [] }
    } else if (entry && (L2.get(key)?.hash ?? null) === entry.h) {
      const chunks = putChunks.get(key) ?? fetched.get(key)?.chunks ?? (base.records[key]?.h === entry.h ? base.records[key].chunks : [])
      nextBase.records[key] = { h: entry.h, chunks }
    } else if (base.records[key]) {
      // not agreed yet (another device committed meanwhile, or edited here since):
      // keep the old agreement so the next round sees who changed what
      nextBase.records[key] = base.records[key]
    }
  }
  if (committed && committed.structureHash !== s2Hash) nextBase.structure = base.structure
  await io.saveBase(nextBase)
  let unsynced = nextBase.structure === s2 ? 0 : 1
  for (const [key, rec] of L2) if (nextBase.records[key]?.h !== rec.hash) unsynced++
  return { kind: 'ok', pulled, pushed: puts.length + dels.length, conflicts, unsynced, base: nextBase }
}
