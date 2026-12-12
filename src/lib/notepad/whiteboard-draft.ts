/**
 * V10.18 — the whiteboard's unsent drawing.
 *
 * Closing the whiteboard (Cancel, ✕, outside click, or after Insert) keeps
 * what is on the board; it is only wiped by the Clear button. One draft is
 * shared by every place the whiteboard opens (notes, flashcards, quizzes), so
 * a diagram drawn once can be inserted in several. It is kept in memory for
 * instant reopening and in the signed-in profile's IndexedDB partition so it
 * survives a reload. Best effort: a failed write just means no draft next time.
 */
import { getActiveUserId } from './active-user'
import { readPersistedFor, writePersistedFor } from './idb-storage'

const DRAFT_KEY = 'whiteboard-draft'

/** profile id -> PNG data URL ('' = cleared); absent = not read from disk yet */
const memory = new Map<string, string>()

/** the saved drawing for the active profile, or null when there is none */
export async function loadDraft(): Promise<string | null> {
  const uid = getActiveUserId()
  const cached = memory.get(uid)
  if (cached !== undefined) return cached || null
  const stored = (await readPersistedFor(uid, DRAFT_KEY)) ?? ''
  memory.set(uid, stored)
  return stored || null
}

/** remember the board (a PNG data URL), or forget it with null */
export function saveDraft(dataUrl: string | null): void {
  const uid = getActiveUserId()
  const value = dataUrl ?? ''
  memory.set(uid, value)
  void writePersistedFor(uid, value, DRAFT_KEY).catch(() => {})
}
