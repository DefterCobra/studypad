'use client'

/**
 * V10.13 — renders a note body only once it is on the device. For a stub
 * (body still in the cloud, see note-body.ts) it starts the download and
 * shows progress, or a retry when the cloud can't be reached; nothing that
 * could save an empty body over the real one is ever mounted meanwhile.
 */
import type { ReactNode } from 'react'
import { CloudOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useNoteBody } from '@/lib/notepad/note-body'
import type { Note } from '@/lib/notepad/types'
import { DeferredLoading } from './deferred'

export function NoteBodyGate({ note, children }: { note: Pick<Note, 'id' | 'stub'>; children: () => ReactNode }) {
  const { pending, error, retry } = useNoteBody(note)
  if (!note.stub) return <>{children()}</>
  if (pending) return <DeferredLoading label="Downloading the note…" testId="note-body-downloading" />
  return (
    <div className="flex flex-col items-center gap-3 py-12 text-center text-sm text-muted-foreground" data-testid="note-body-offline">
      <CloudOff className="h-6 w-6" />
      <p className="max-w-xs">{error}</p>
      <Button variant="outline" size="sm" onClick={retry}>
        Try again
      </Button>
    </div>
  )
}
