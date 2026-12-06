'use client'

/**
 * Full JSON backup of the open pad (data menu → Export backup, and V10.15
 * Settings → Cloud save → "Download all notes"). Notes still only in the
 * cloud are downloaded first — a backup must hold every body.
 */
import { ensureNoteBodies } from './note-body'
import { useNotepadStore } from './store'
import type { NotepadBackup } from './types'

export type BackupResult =
  | { ok: true; notes: number; flashcards: number; quizzes: number }
  | { ok: false; reason: 'cloud' }

export async function downloadFullBackup(): Promise<BackupResult> {
  if (!(await ensureNoteBodies())) return { ok: false, reason: 'cloud' }
  const state = useNotepadStore.getState()
  const backup: NotepadBackup = {
    subjects: state.subjects,
    chapters: state.chapters,
    // belt and braces: a stub can't be in here after ensureNoteBodies, and must never be
    notes: state.notes.map(({ stub: _stub, ...n }) => n),
    flashcards: state.flashcards,
    quizzes: state.quizzes,
    exportedAt: new Date().toISOString(),
    version: 1,
  }
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `studypad-backup-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
  return { ok: true, notes: backup.notes.length, flashcards: backup.flashcards?.length ?? 0, quizzes: backup.quizzes?.length ?? 0 }
}
