/**
 * V10.14 — which note bodies a device keeps when per-note sync runs with
 * "Cache notes on device" off (the switch itself lands in Settings in V10.15).
 *
 * The most recently opened notes stay on the device up to a count and a size
 * limit (image-heavy notes vary a lot, so the count alone isn't enough). The
 * rest become stubs (see note-body.ts) and download again when opened. Never
 * dropped, whatever the limits: open tabs, the selected note, and notes with
 * edits the cloud doesn't have yet.
 *
 * Pure — sync.ts decides when to run it and applies the result.
 */
import { contentHash, noteMetaSig, plainExcerpt } from './record-chunks'
import type { Note } from './types'

export interface CacheLimits {
  /** most note bodies kept on the device */
  maxNotes: number
  /** most characters of note bodies kept (base64 images included) */
  maxChars: number
}

export const DEFAULT_CACHE_LIMITS: CacheLimits = { maxNotes: 30, maxChars: 50_000_000 }

export interface EvictionInput {
  notes: Note[]
  /** ids that must keep their body: open tabs, the selected note */
  keep: Set<string>
  /** cloud hash this device last agreed on, per note id (absent = never synced) */
  syncedHash: (id: string) => string | undefined
  /** last time each note was opened (ms) — falls back to its last edit */
  lastUsed: Record<string, number>
  limits: CacheLimits
}

/** a note's body is safely in the cloud: its exact current JSON is what was last synced */
export function isSynced(n: Note, syncedHash: (id: string) => string | undefined): boolean {
  const h = syncedHash(n.id)
  return h !== undefined && h === contentHash(JSON.stringify(n))
}

/** ids of the notes whose bodies can go, most recently used kept first */
export function planEviction({ notes, keep, syncedHash, lastUsed, limits }: EvictionInput): string[] {
  const full = notes.filter((n) => !n.stub)
  const recency = (n: Note) => lastUsed[n.id] ?? n.updatedAt
  let count = 0
  let chars = 0
  const candidates: Note[] = []
  // must-keeps count against the limits first
  for (const n of full) {
    if (keep.has(n.id) || !isSynced(n, syncedHash)) {
      count++
      chars += n.content.length
    } else {
      candidates.push(n)
    }
  }
  candidates.sort((a, b) => recency(b) - recency(a))
  const evict: string[] = []
  for (const n of candidates) {
    if (count < limits.maxNotes && chars + n.content.length <= limits.maxChars) {
      count++
      chars += n.content.length
    } else {
      evict.push(n.id)
    }
  }
  return evict
}

/** drop a synced note's body, keeping what lists and search need */
export function toStub(n: Note): Note {
  return {
    ...n,
    content: '',
    stub: { h: contentHash(JSON.stringify(n)), x: plainExcerpt(n.content), m: noteMetaSig(n) },
  }
}
