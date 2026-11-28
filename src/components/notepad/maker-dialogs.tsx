'use client'

/**
 * V10.11 — the full-screen Formula maker and Table maker for editors that
 * aren't the note editor (flashcard faces, the quiz question prompt).
 *
 * Same contract the note editor's pane uses: the BlockEditor's `/` menu calls
 * `onFormulaMaker` / `onTableMaker`, the owner opens the dialog, and the result
 * goes back through the editor handle that opened it (insertFormulaBlock /
 * insertTableBlock). The handle is remembered per open, so a flashcard's
 * Front and Back editors can share ONE pair of dialogs — and a half-built
 * formula survives closing and reopening, as it does in notes.
 */
import { useRef, useState } from 'react'
import { useToast } from '@/hooks/use-toast'
import type { BlockEditorHandle } from './block-editor'
import { FormulaMakerDialog } from './formula-maker/formula-maker-dialog'
import { TableMakerDialog } from './table-maker/table-maker-dialog'

export function useMakerDialogs() {
  const { toast } = useToast()
  const targetRef = useRef<BlockEditorHandle | null>(null)
  const [formulaOpen, setFormulaOpen] = useState(false)
  const [tableOpen, setTableOpen] = useState(false)
  const [tableInitial, setTableInitial] = useState<string | null>(null)

  /** open the Formula maker for the editor behind `handle` */
  const openFormula = (handle: BlockEditorHandle | null) => {
    targetRef.current = handle
    setFormulaOpen(true)
  }

  /** open the Table maker for `handle` (edits the active table in place) */
  const openTable = (handle: BlockEditorHandle | null) => {
    targetRef.current = handle
    // remembers the target position, and returns the active block's markdown
    // when that block is a table — the edit-in-place session
    setTableInitial(handle?.beginTableSession() ?? null)
    setTableOpen(true)
  }

  const dialogs = (
    <>
      <FormulaMakerDialog
        open={formulaOpen}
        onOpenChange={(open) => {
          setFormulaOpen(open)
          // closed without inserting — forget where the / menu was opened
          if (!open) targetRef.current?.clearPendingFormula()
        }}
        onInsert={(latex) => {
          targetRef.current?.insertFormulaBlock(latex)
          setFormulaOpen(false)
          toast({
            title: 'Formula inserted',
            description: 'Your equation was added as a LaTeX block.',
          })
        }}
      />
      <TableMakerDialog
        open={tableOpen}
        initialMarkdown={tableInitial}
        onOpenChange={(open) => {
          setTableOpen(open)
          if (!open) {
            targetRef.current?.clearPendingTable()
            setTableInitial(null)
          }
        }}
        onInsert={(markdown) => {
          targetRef.current?.insertTableBlock(markdown)
          setTableOpen(false)
          toast({
            title: 'Table inserted',
            description: 'Your table was added as a markdown table.',
          })
        }}
      />
    </>
  )

  return { openFormula, openTable, dialogs }
}
