'use client'

/**
 * V10.8 — the slim strip a collapsed Subjects / Notes pane leaves behind on
 * desktop (lg+). One click brings the pane back; phones never render it
 * because they move pane-by-pane instead.
 */
import { PanelLeftOpen } from 'lucide-react'

interface PaneHandleProps {
  label: string
  testid: string
  onClick: () => void
}

export function PaneHandle({ label, testid, onClick }: PaneHandleProps) {
  return (
    <div className="hidden w-9 shrink-0 flex-col items-center border-r bg-muted/20 pt-3 lg:flex">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        title={label}
        data-testid={testid}
        className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <PanelLeftOpen className="h-4 w-4" aria-hidden />
      </button>
    </div>
  )
}
