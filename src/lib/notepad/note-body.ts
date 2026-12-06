'use client'

/**
 * V10.13 — lazy note bodies.
 *
 * With per-note sync a note can be a *stub*: its title, flags and a short
 * plain-text excerpt are on the device, its body is still in the cloud
 * (Note.stub set, content ''). Anything that shows or exports a note body
 * goes through here:
 *
 *   noteText(n)            body for search / excerpts — the stub's excerpt when there is no body
 *   useNoteBody(note)      the editor / side panes: downloads a stub as soon as it is shown
 *   ensureNoteBodies(ids)  export, backup, print, copy: download first, refuse if that fails
 *
 * The downloader itself lives in sync.ts (it needs the cloud connection) and
 * registers here, which keeps this module free of the sync machinery.
 */
import { useCallback, useEffect, useState } from 'react'
import { useNotepadStore } from './store'
import type { Note } from './types'

type Loader = (ids: string[]) => Promise<void>
let loader: Loader | null = null

/** sync.ts registers the cloud downloader */
export function setNoteBodyLoader(fn: Loader | null): void {
  loader = fn
}

export const isStub = (n: Pick<Note, 'stub'>): boolean => !!n.stub

/** a note's body for search and excerpts — the excerpt when it isn't downloaded */
export const noteText = (n: Pick<Note, 'content' | 'stub'>): string => (n.stub ? n.stub.x : n.content)

export const hasStubs = (notes: Note[]): boolean => notes.some((n) => n.stub)

/**
 * Download the bodies of these notes (default: every stub). Resolves true
 * once none of them is a stub any more, false when the cloud can't be reached.
 */
export async function ensureNoteBodies(ids?: string[]): Promise<boolean> {
  const wanted = (notes: Note[]) =>
    (ids ? notes.filter((n) => ids.includes(n.id)) : notes).filter((n) => n.stub).map((n) => n.id)
  const want = wanted(useNotepadStore.getState().notes)
  if (want.length === 0) return true
  if (!loader) return false
  try {
    await loader(want)
  } catch {
    // reported below by what is still missing
  }
  return wanted(useNotepadStore.getState().notes).length === 0
}

/** Shown a stub? Start downloading it. `error` holds a message when that failed. */
export function useNoteBody(note: Pick<Note, 'id' | 'stub'> | null | undefined): {
  pending: boolean
  error: string | null
  retry: () => void
} {
  const id = note?.id
  const stub = !!note?.stub
  const [attempt, setAttempt] = useState(0)
  /** failure of a given download attempt — keyed so a retry or another note starts clean */
  const [failed, setFailed] = useState<string | null>(null)
  const key = `${id}:${attempt}`
  useEffect(() => {
    if (!id || !stub) return
    let live = true
    void ensureNoteBodies([id]).then((ok) => {
      if (live && !ok) setFailed(`${id}:${attempt}`)
    })
    return () => {
      live = false
    }
  }, [id, stub, attempt])
  const retry = useCallback(() => setAttempt((a) => a + 1), [])
  const error = stub && failed === key ? 'This note is saved in the cloud and could not be downloaded. Check your connection.' : null
  return { pending: stub && !error, error: stub ? error : null, retry }
}
