/**
 * V10.12 — pure helpers for per-note cloud records (Firebase "per-note sync").
 *
 * On the device a note is still one markdown string with its images embedded
 * as data URLs. In the cloud each record (a note, a chapter's flashcard deck,
 * or a quiz) is stored as an ordered list of content-addressed chunks:
 *
 *   - every embedded image is its own chunk, id = hash of the image, shared
 *     by every record that embeds it (the same image pasted twice is stored once);
 *   - the text around the images is cut at content-defined paragraph
 *     boundaries, so an edit only changes the chunk(s) it touches.
 *
 * Nothing here talks to Firestore or the store — the module is pure so it can
 * be exercised from a plain script.
 */
import type { Chapter, Flashcard, Note, Quiz, Subject } from './types'
import type { RecordIndexEntry } from './sync-backends'

// ---------------------------------------------------------------- hashing

/** cyrb53 with a seed — fast, non-cryptographic, works on plain-http origins */
function cyrb53(str: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

/** ~106-bit content hash (two independently seeded cyrb53 runs + length).
 *  Chunk ids are content addresses, so collisions must be out of reach. */
export function contentHash(str: string): string {
  return `${str.length.toString(36)}-${cyrb53(str, 0).toString(36)}-${cyrb53(str, 0x9e3779b9).toString(36)}`
}

// ---------------------------------------------------------------- chunking

export type ChunkKind = 't' | 'i'

export interface Piece {
  kind: ChunkKind
  data: string
  hash: string
}

/** embedded images as they appear inside a JSON-serialised record (base64 never needs escaping) */
const IMG_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g
/** text shorter than this stays one piece */
const TEXT_SOFT = 16_000
/** hard cap per text piece — JSON text may hold multi-byte UTF-8, Firestore docs cap at 1 MiB */
const TEXT_MAX = 200_000
/** hard cap per image piece (ASCII only) */
const IMAGE_MAX = 800_000
/** paragraph break inside a JSON string: the two characters \ n, twice */
const PARA = '\\n\\n'

function sliceFixed(s: string, max: number): string[] {
  if (s.length <= max) return [s]
  const out: string[] = []
  for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max))
  return out
}

/** a text piece is at least this long before a content-defined cut is taken… */
const TEXT_MIN = 6_000
/** …and is cut at the next paragraph break past this length regardless */
const TEXT_FORCE = 48_000

/** Content-defined split: once a piece is long enough, cut after a paragraph
 *  whose own hash says so. The decision mostly depends on that paragraph's
 *  text, so an edit early in a note only disturbs the boundaries near it —
 *  later pieces keep their hashes and are not uploaded again. */
function splitText(text: string): string[] {
  if (text.length <= TEXT_SOFT) return [text]
  const pieces: string[] = []
  let pieceStart = 0
  let paraStart = 0
  for (;;) {
    const at = text.indexOf(PARA, paraStart)
    if (at < 0) break
    const end = at + PARA.length
    const len = end - pieceStart
    if (len >= TEXT_FORCE || (len >= TEXT_MIN && cyrb53(text.slice(paraStart, end), 7) % 8 === 0)) {
      pieces.push(text.slice(pieceStart, end))
      pieceStart = end
    }
    paraStart = end
  }
  pieces.push(text.slice(pieceStart))
  return pieces.flatMap((p) => sliceFixed(p, TEXT_MAX)).filter((p) => p.length > 0)
}

/** split one serialised record into ordered pieces; `joinPieces` reverses it */
export function splitRecord(json: string): Piece[] {
  const out: Piece[] = []
  const pushText = (t: string) => {
    for (const data of splitText(t)) out.push({ kind: 't', data, hash: contentHash(data) })
  }
  let last = 0
  for (const m of json.matchAll(IMG_RE)) {
    const at = m.index ?? 0
    if (at > last) pushText(json.slice(last, at))
    for (const data of sliceFixed(m[0], IMAGE_MAX)) out.push({ kind: 'i', data, hash: contentHash(data) })
    last = at + m[0].length
  }
  if (last < json.length) pushText(json.slice(last))
  return out
}

export function joinPieces(parts: string[]): string {
  return parts.join('')
}

/** Firestore doc id of a chunk inside `studypad/{uid}/pads/`. Text chunks are
 *  scoped to their record (safe to garbage-collect with it); image chunks are
 *  global to the pad so identical images are stored once. */
export function chunkDocId(pad: string, recKey: string, p: Pick<Piece, 'kind' | 'hash'>): string {
  return p.kind === 'i' ? `${pad}~i~${p.hash}` : `${pad}~t~${recKey}~${p.hash}`
}

export const isImageChunkId = (pad: string, id: string) => id.startsWith(`${pad}~i~`)

// ---------------------------------------------------------------- records

export interface PadData {
  subjects: Subject[]
  chapters: Chapter[]
  notes: Note[]
  flashcards: Flashcard[]
  quizzes: Quiz[]
}

/** small per-record facts kept in the index document (titles, dates, excerpts) */
export interface RecordMeta {
  /** chapter */
  c: string
  /** last edit */
  u: number
  /** note title / quiz title */
  t?: string
  /** note excerpt (plain text) */
  x?: string
  /** note flags — enough to show a stub before its body is downloaded (V10.12 stage 2) */
  p?: boolean
  r?: boolean
  o?: number
  cr?: number
}

export interface LocalRecord {
  key: string
  json: string
  hash: string
  meta: RecordMeta
}

export const noteKey = (id: string) => `n:${id}`
const deckKey = (chapterId: string) => `d:${chapterId}`
const quizKey = (id: string) => `q:${id}`

/** crude plain-text excerpt — images, markup and math stripped */
export function plainExcerpt(md: string, max = 100): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/data:[^\s)]+/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$|\$[^$\n]*\$/g, ' ')
    .replace(/[#>*_`~=|[\]()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/** the note fields a stub can change without its body (V10.13) */
export function noteMetaSig(n: Pick<Note, 'title' | 'chapterId' | 'pinned' | 'revise' | 'order'>): string {
  return JSON.stringify([n.title, n.chapterId, !!n.pinned, !!n.revise, n.order ?? null])
}

/** a body-less note built from its cloud index entry (V10.13) */
export function stubFromEntry(id: string, e: Pick<RecordIndexEntry, 'h' | 'm'>): Note {
  const m = e.m
  const n: Note = {
    id,
    chapterId: m.c,
    title: m.t ?? '',
    content: '',
    pinned: !!m.p,
    ...(m.r ? { revise: true } : {}),
    ...(m.o !== undefined ? { order: m.o } : {}),
    createdAt: m.cr ?? m.u,
    updatedAt: m.u,
  }
  n.stub = { h: e.h, x: m.x ?? '', m: noteMetaSig(n) }
  return n
}

/** a downloaded body, with any pin / rename / move made on the stub carried over */
export function materialize(stub: Note, body: Note): Note {
  if (!stub.stub || noteMetaSig(stub) === stub.stub.m) return body
  const out: Note = {
    ...body,
    title: stub.title,
    chapterId: stub.chapterId,
    pinned: stub.pinned,
    updatedAt: Math.max(body.updatedAt, stub.updatedAt),
  }
  if (stub.revise) out.revise = true
  else delete out.revise
  if (stub.order !== undefined) out.order = stub.order
  else delete out.order
  return out
}

/** every syncable record of a pad, keyed `n:` note / `d:` deck / `q:` quiz.
 *  Stub notes have no body on this device and are left out (sync-records.ts
 *  handles them separately). */
export function buildRecords(d: PadData): Map<string, LocalRecord> {
  const out = new Map<string, LocalRecord>()
  for (const n of d.notes) {
    if (n.stub) continue
    const json = JSON.stringify(n)
    out.set(noteKey(n.id), {
      key: noteKey(n.id),
      json,
      hash: contentHash(json),
      meta: {
        c: n.chapterId,
        u: n.updatedAt,
        t: n.title,
        x: plainExcerpt(n.content),
        // optional flags are left out when unset — Firestore rejects `undefined` values
        ...(n.pinned ? { p: true } : {}),
        ...(n.revise ? { r: true } : {}),
        ...(n.order !== undefined ? { o: n.order } : {}),
        cr: n.createdAt,
      },
    })
  }
  const decks = new Map<string, Flashcard[]>()
  for (const f of d.flashcards) {
    const list = decks.get(f.chapterId)
    if (list) list.push(f)
    else decks.set(f.chapterId, [f])
  }
  for (const [chapterId, cards] of decks) {
    const json = JSON.stringify(cards)
    out.set(deckKey(chapterId), {
      key: deckKey(chapterId),
      json,
      hash: contentHash(json),
      meta: { c: chapterId, u: cards.reduce((m, f) => Math.max(m, f.updatedAt), 0) },
    })
  }
  for (const q of d.quizzes) {
    const json = JSON.stringify(q)
    out.set(quizKey(q.id), {
      key: quizKey(q.id),
      json,
      hash: contentHash(json),
      meta: { c: q.chapterId, u: q.updatedAt, t: q.title },
    })
  }
  return out
}

export interface Structure {
  subjects: Subject[]
  chapters: Chapter[]
}

export const structureJson = (d: Pick<PadData, 'subjects' | 'chapters'>): string =>
  JSON.stringify({ subjects: d.subjects, chapters: d.chapters } satisfies Structure)

export function parseStructure(json: string | null | undefined): Structure {
  try {
    const s = JSON.parse(json ?? '') as Partial<Structure>
    return { subjects: Array.isArray(s.subjects) ? s.subjects : [], chapters: Array.isArray(s.chapters) ? s.chapters : [] }
  } catch {
    return { subjects: [], chapters: [] }
  }
}

/** Three-way merge of an id-keyed list. An item changed on one side keeps
 *  that side's version (local wins when both changed); a deletion on one side
 *  wins over "unchanged" on the other. Order follows local, unless only the
 *  cloud reordered. */
export function merge3<T extends { id: string }>(base: T[], local: T[], remote: T[]): T[] {
  const b = new Map(base.map((x) => [x.id, JSON.stringify(x)]))
  const l = new Map(local.map((x) => [x.id, x]))
  const r = new Map(remote.map((x) => [x.id, x]))
  const keep = new Map<string, T>()
  for (const id of new Set([...l.keys(), ...r.keys()])) {
    const lx = l.get(id)
    const rx = r.get(id)
    const bx = b.get(id)
    if (lx && rx) {
      keep.set(id, JSON.stringify(lx) !== bx ? lx : rx)
    } else if (lx) {
      // only here: new locally, or deleted in the cloud (dropped unless edited here since)
      if (bx === undefined || JSON.stringify(lx) !== bx) keep.set(id, lx)
    } else if (rx) {
      if (bx === undefined || JSON.stringify(rx) !== bx) keep.set(id, rx)
    }
  }
  const order = (list: T[]) => list.map((x) => x.id).join('|')
  const remoteReordered = order(remote) !== order(base) && order(local) === order(base)
  const primary = remoteReordered ? remote : local
  const secondary = remoteReordered ? local : remote
  const ids = [...primary.map((x) => x.id), ...secondary.map((x) => x.id)]
  const seen = new Set<string>()
  const out: T[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const x = keep.get(id)
    if (x) out.push(x)
  }
  return out
}

/** Both devices edited the same deck: union by card id, the newer card wins. */
export function mergeDecks(local: Flashcard[], remote: Flashcard[]): Flashcard[] {
  const r = new Map(remote.map((c) => [c.id, c]))
  const out = local.map((c) => {
    const rc = r.get(c.id)
    return rc && rc.updatedAt > c.updatedAt ? rc : c
  })
  const have = new Set(local.map((c) => c.id))
  for (const c of remote) if (!have.has(c.id)) out.push(c)
  return out
}
