'use client'

import { useEffect, useRef, useState } from 'react'
import {
  Brush,
  Check,
  Circle,
  Diamond,
  Eraser,
  ImagePlus,
  Magnet,
  Minus,
  MoveUpRight,
  PaintBucket,
  Pencil,
  RotateCcw,
  Square,
  Trash2,
  Triangle,
  Type,
  Undo2,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { cn } from '@/lib/utils'
import { processDataUrl } from '@/lib/notepad/image'
import { loadDraft, saveDraft } from '@/lib/notepad/whiteboard-draft'
import {
  FILLABLE,
  drawShape,
  type Pt,
  type ShapeTool,
} from '@/lib/notepad/whiteboard-shapes'

/** fixed backing-store resolution — enough for crisp printing, any display size */
const CANVAS_W = 1600
const CANVAS_H = 1000

const BRUSH_COLORS = [
  '#1f2937', // ink
  '#dc2626', // red
  '#ea580c', // orange
  '#ca8a04', // yellow-ochre
  '#16a34a', // green
  '#2563eb', // blue
  '#7c3aed', // violet
  '#db2777', // pink
] as const

type Tool = 'pen' | 'text' | ShapeTool

/** text tool — size follows the width slider, drawn in the brush colour */
const TEXT_FONT = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
const TEXT_LINE = 1.25
const textSize = (brushWidth: number) => 12 + brushWidth * 3

/** a text box being typed: where it will land on the board, and where it is on screen */
interface TextEdit {
  id: number
  /** board position (canvas pixels) of the text's top-left corner */
  x: number
  y: number
  /** the same spot inside the drawing surface (CSS pixels) and the board's display scale */
  left: number
  top: number
  scale: number
  value: string
}

/** the shapes toolbar — right side on desktop, bottom on phones */
const TOOLS: { id: Tool; label: string; icon: LucideIcon }[] = [
  { id: 'pen', label: 'Pen (freehand)', icon: Pencil },
  { id: 'text', label: 'Text — tap the board, type, tap ✓', icon: Type },
  { id: 'line', label: 'Line', icon: Minus },
  { id: 'arrow', label: 'Arrow', icon: MoveUpRight },
  { id: 'rect', label: 'Rectangle', icon: Square },
  { id: 'ellipse', label: 'Ellipse', icon: Circle },
  { id: 'triangle', label: 'Triangle', icon: Triangle },
  { id: 'diamond', label: 'Diamond', icon: Diamond },
]

interface WhiteboardProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** called with the compressed PNG/JPEG of the drawing */
  onInsert: (dataUrl: string) => void
  /** optional image to pre-load (annotation flow) */
  initialImage?: string | null
}

/**
 * Freehand whiteboard: multi-colour brushes, adjustable width, eraser,
 * single-step undo, image import — insert the result into the note as an
 * image block.
 */
export function Whiteboard({ open, onOpenChange, onInsert, initialImage }: WhiteboardProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const importInputRef = useRef<HTMLInputElement>(null)

  const [color, setColor] = useState<string>(BRUSH_COLORS[0])
  const [width, setWidth] = useState(6)
  const [erasing, setErasing] = useState(false)
  const [canUndo, setCanUndo] = useState(false)
  const [inserting, setInserting] = useState(false)
  const [tool, setTool] = useState<Tool>('pen')
  const [fillShape, setFillShape] = useState(false)
  // straight lines / perfect squares & circles (Shift does the same on a keyboard)
  const [snap, setSnap] = useState(false)
  // text tool: the box being typed. The ref mirrors it so a commit (blur,
  // Insert) always sees the latest value without waiting for a render.
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null)
  const textRef = useRef<TextEdit | null>(null)
  const textIdRef = useRef(0)
  const surfaceRef = useRef<HTMLDivElement>(null)

  // mutable drawing state (kept out of React to avoid re-renders mid-stroke)
  const drawingRef = useRef(false)
  const lastPtRef = useRef<{ x: number; y: number } | null>(null)
  const undoSnapRef = useRef<string | null>(null)
  // shape drag: where it started, the board before the drag, the latest point
  const shapeStartRef = useRef<Pt | null>(null)
  const shapeBaseRef = useRef<ImageData | null>(null)
  const shapeEndRef = useRef<{ pt: Pt; constrain: boolean } | null>(null)
  const shapeMovedRef = useRef(false)
  const shapeRafRef = useRef(0)

  // ----- canvas setup / reset whenever the board opens -----
  // Radix mounts the portal content one commit after `open` flips, so retry
  // on animation frames until the canvas element is actually attached.
  useEffect(() => {
    if (!open) return
    let raf = 0
    let frames = 0
    let cancelled = false
    const tryInit = () => {
      const canvas = canvasRef.current
      if (!canvas) {
        if (frames++ < 30) raf = requestAnimationFrame(tryInit)
        return
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H)
      undoSnapRef.current = null

      if (initialImage) {
        // annotating a specific image starts from that image, and leaves the saved draft alone
        const img = new Image()
        img.onload = () => drawContain(ctx, img)
        img.src = initialImage
      } else {
        // pick up where the last drawing left off (cleared only by the Clear button)
        void loadDraft().then((url) => {
          if (!url || cancelled) return
          const img = new Image()
          img.onload = () => {
            // already drawing? the opaque draft would wipe those strokes
            if (cancelled || undoSnapRef.current) return
            ctx.drawImage(img, 0, 0, CANVAS_W, CANVAS_H)
          }
          img.src = url
        })
      }
    }
    tryInit()
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
    }
  }, [open, initialImage])

  // ----- helpers -----

  const snapshot = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    undoSnapRef.current = canvas.toDataURL('image/png')
    setCanUndo(true)
  }

  const restoreSnapshot = () => {
    const snap = undoSnapRef.current
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!snap || !canvas || !ctx) return
    const img = new Image()
    img.onload = () => {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H)
      ctx.drawImage(img, 0, 0)
    }
    img.src = snap
    undoSnapRef.current = null
    setCanUndo(false) // single-step undo — the snapshot is spent
  }

  const setEdit = (next: TextEdit | null) => {
    textRef.current = next
    setTextEdit(next)
  }

  /** keep what is on the board for next time (not while annotating a specific image) */
  const persistDraft = () => {
    const canvas = canvasRef.current
    if (!canvas || initialImage) return
    saveDraft(canvas.toDataURL('image/png'))
  }

  /** draw the text being typed onto the board and close the box (id = only if it is still that box) */
  const commitText = (id?: number) => {
    const t = textRef.current
    if (!t || (id !== undefined && t.id !== id)) return
    setEdit(null)
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx || !t.value.trim()) return
    snapshot() // one-step undo removes the whole text
    const size = textSize(width)
    ctx.save()
    ctx.font = `${size}px ${TEXT_FONT}`
    ctx.fillStyle = color
    ctx.textBaseline = 'top'
    // the on-screen box centres each glyph row in a 1.25-high line
    const nudge = (size * (TEXT_LINE - 1)) / 2
    t.value.split('\n').forEach((line, i) => {
      ctx.fillText(line, t.x, t.y + nudge + i * size * TEXT_LINE)
    })
    ctx.restore()
  }

  const canvasPoint = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const rect = canvas.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * CANVAS_W,
      y: ((e.clientY - rect.top) / rect.height) * CANVAS_H,
    }
  }

  const strokeStyle = () => (erasing ? '#ffffff' : color)

  // ----- drawing -----

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    // text is placed on click (below) — a pointerdown here would lose the
    // focus fight with the browser's own mousedown focus change
    if (tool === 'text' && !erasing) return
    e.currentTarget.setPointerCapture(e.pointerId)
    // shapes: remember where the drag began and the untouched board; the undo
    // snapshot waits for the first move so a plain click changes nothing
    if (tool !== 'pen' && !erasing) {
      drawingRef.current = true
      shapeStartRef.current = canvasPoint(e)
      shapeBaseRef.current = ctx.getImageData(0, 0, CANVAS_W, CANVAS_H)
      shapeMovedRef.current = false
      return
    }
    snapshot() // remember the pre-stroke state for the one-step undo
    drawingRef.current = true
    const pt = canvasPoint(e)
    lastPtRef.current = pt
    // a plain click should leave a dot
    ctx.strokeStyle = strokeStyle()
    ctx.lineWidth = width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(pt.x, pt.y)
    ctx.lineTo(pt.x + 0.01, pt.y + 0.01)
    ctx.stroke()
  }

  /** redraw the board from before the drag, then the shape up to the latest point */
  const paintShape = () => {
    shapeRafRef.current = 0
    const ctx = canvasRef.current?.getContext('2d')
    const base = shapeBaseRef.current
    const start = shapeStartRef.current
    const end = shapeEndRef.current
    if (!ctx || !base || !start || !end || tool === 'pen' || tool === 'text') return
    ctx.putImageData(base, 0, 0)
    drawShape(ctx, tool, start, end.pt, { color, width, fill: fillShape }, end.constrain)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return
    if (shapeStartRef.current) {
      if (!shapeMovedRef.current) {
        shapeMovedRef.current = true
        snapshot() // first real movement — now the one-step undo has something to undo
      }
      shapeEndRef.current = { pt: canvasPoint(e), constrain: snap || e.shiftKey }
      // at most one repaint per frame — each one restores a full board image
      if (!shapeRafRef.current) shapeRafRef.current = requestAnimationFrame(paintShape)
      return
    }
    const ctx = canvasRef.current?.getContext('2d')
    const last = lastPtRef.current
    if (!ctx || !last) return
    const pt = canvasPoint(e)
    ctx.strokeStyle = strokeStyle()
    ctx.lineWidth = width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(last.x, last.y)
    ctx.lineTo(pt.x, pt.y)
    ctx.stroke()
    lastPtRef.current = pt
  }

  const handlePointerUp = () => {
    if (shapeStartRef.current) {
      // paint the final point now rather than waiting for the next frame
      if (shapeRafRef.current) cancelAnimationFrame(shapeRafRef.current)
      if (shapeMovedRef.current) paintShape()
      shapeStartRef.current = null
      shapeBaseRef.current = null
      shapeEndRef.current = null
      shapeRafRef.current = 0
    }
    drawingRef.current = false
    lastPtRef.current = null
  }

  /** text tool: a tap on the board opens a text box there (finishing any box already open) */
  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool !== 'text' || erasing) return
    const canvas = canvasRef.current
    const surface = surfaceRef.current
    if (!canvas || !surface) return
    commitText()
    const rect = canvas.getBoundingClientRect()
    const box = surface.getBoundingClientRect()
    const pt = canvasPoint(e)
    setEdit({
      id: ++textIdRef.current,
      x: pt.x,
      y: pt.y,
      left: e.clientX - box.left + surface.scrollLeft,
      top: e.clientY - box.top + surface.scrollTop,
      scale: rect.width / CANVAS_W,
      value: '',
    })
  }

  // ----- toolbar actions -----

  const clearBoard = () => {
    setEdit(null)
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    snapshot()
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H)
    if (!initialImage) saveDraft(null) // the one way to throw the drawing away
  }

  const handleImportFile = (file: File) => {
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      snapshot()
      drawContain(ctx, img)
      URL.revokeObjectURL(url)
    }
    img.onerror = () => URL.revokeObjectURL(url)
    img.src = url
  }

  const handleInsert = () => {
    commitText() // text still being typed goes onto the board first
    persistDraft() // inserting doesn't clear the board — only Clear does
    const canvas = canvasRef.current
    if (!canvas) return
    setInserting(true)
    void processDataUrl(canvas.toDataURL('image/png'))
      .then(({ dataUrl }) => {
        onInsert(dataUrl)
        setInserting(false)
      })
      .catch(() => setInserting(false))
  }

  // ----- render -----

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          commitText() // a half-typed text box is finished, not lost
          persistDraft() // closing keeps the drawing for next time
          setEdit(null)
        }
        onOpenChange(next)
      }}
    >
      <DialogContent className="flex h-[88dvh] w-[calc(100vw-1.5rem)] max-w-5xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="flex-row items-center justify-between space-y-0 border-b px-5 py-3">
          <div className="space-y-0.5">
            <DialogTitle className="flex items-center gap-2 text-base">
              <Brush className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              Whiteboard
            </DialogTitle>
            <DialogDescription>
              Draw, then insert it into your note as an image.
              {initialImage ? ' Annotate the loaded image and insert the result.' : ''}
            </DialogDescription>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 px-2.5"
              onClick={() => importInputRef.current?.click()}
              title="Place an image on the board to annotate it"
            >
              <ImagePlus className="h-4 w-4" />
              <span className="hidden sm:inline">Import</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 px-2.5"
              onClick={clearBoard}
            >
              <Trash2 className="h-4 w-4" />
              <span className="hidden sm:inline">Clear</span>
            </Button>
          </div>
        </DialogHeader>

        {/* Tools */}
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b bg-muted/30 px-5 py-2"
          role="toolbar"
          aria-label="Whiteboard tools"
        >
          <div className="flex items-center gap-1">
            {BRUSH_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Brush colour ${c}`}
                aria-pressed={color === c && !erasing}
                onClick={() => {
                  setColor(c)
                  setErasing(false)
                }}
                className={cn(
                  'h-6 w-6 rounded-full border border-black/10 shadow-sm transition-transform',
                  color === c && !erasing
                    ? 'scale-110 ring-2 ring-ring ring-offset-2 ring-offset-background'
                    : 'hover:scale-105',
                )}
                style={{ backgroundColor: c }}
              />
            ))}
            {/* custom colour */}
            <label
              className="relative ml-1 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-dashed border-muted-foreground/50 text-muted-foreground hover:border-foreground/60"
              title="Custom colour"
            >
              <span
                className="absolute inset-[3px] rounded-full"
                style={{ backgroundColor: color }}
                aria-hidden
              />
              <input
                type="color"
                value={color}
                onChange={(e) => {
                  setColor(e.target.value)
                  setErasing(false)
                }}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                aria-label="Custom brush colour"
              />
            </label>
          </div>

          <div className="flex min-w-[150px] items-center gap-2">
            <span
              className="rounded-full"
              style={{
                backgroundColor: erasing ? '#ffffff' : color,
                width: `${Math.max(5, Math.min(18, width / 2))}px`,
                height: `${Math.max(5, Math.min(18, width / 2))}px`,
                boxShadow: erasing ? 'inset 0 0 0 1px #d1d5db' : undefined,
              }}
              aria-hidden
            />
            <Slider
              value={[width]}
              min={2}
              max={40}
              step={1}
              onValueChange={(v) => setWidth(v[0] ?? 6)}
              className="flex-1"
              aria-label="Brush width (also the text size)"
              title="Brush width — also sets the text size"
            />
            <span className="w-7 text-right text-xs tabular-nums text-muted-foreground">
              {width}px
            </span>
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            <Button
              variant={erasing ? 'default' : 'outline'}
              size="sm"
              className="h-8 gap-1.5 px-2.5"
              onClick={() => {
                setErasing((v) => !v)
                setTool('pen') // the eraser is freehand
              }}
              aria-pressed={erasing}
              title="Eraser (draws in white)"
            >
              <Eraser className="h-4 w-4" />
              <span className="hidden sm:inline">Eraser</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 px-2.5"
              onClick={restoreSnapshot}
              disabled={!canUndo}
              title="Undo the last change"
            >
              <Undo2 className="h-4 w-4" />
              <span className="hidden sm:inline">Undo</span>
            </Button>
            <span className="hidden items-center gap-1 text-[11px] text-muted-foreground md:flex">
              <RotateCcw className="h-3 w-3" aria-hidden /> one step
            </span>
          </div>
        </div>

        {/* Drawing surface + shapes toolbar (right on desktop, bottom on phones) */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div
            ref={surfaceRef}
            className="relative grid min-h-0 flex-1 place-items-center overflow-auto bg-muted/50 p-3"
          >
            <canvas
              ref={canvasRef}
              width={CANVAS_W}
              height={CANVAS_H}
              className="whiteboard-canvas max-h-full max-w-full rounded-md shadow-sm"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onClick={handleCanvasClick}
              onContextMenu={(e) => e.preventDefault()}
              style={tool === 'text' && !erasing ? { cursor: 'text' } : undefined}
              aria-label="Whiteboard drawing area"
            />
            {open && textEdit && (
              <TextBox
                edit={textEdit}
                color={color}
                fontPx={textSize(width) * textEdit.scale}
                onChange={(value) => setEdit({ ...textEdit, value })}
                onCommit={() => commitText(textEdit.id)}
                onCancel={() => setEdit(null)}
              />
            )}
          </div>

          <div
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-t bg-muted/30 px-3 py-2 lg:w-[3.75rem] lg:flex-col lg:overflow-y-auto lg:overflow-x-hidden lg:border-l lg:border-t-0 lg:px-2 lg:py-3"
            role="toolbar"
            aria-label="Shapes"
            aria-orientation="vertical"
            data-testid="whiteboard-shapes"
          >
            {TOOLS.map(({ id, label, icon: Icon }) => {
              const active = tool === id && !erasing
              return (
                <Button
                  key={id}
                  type="button"
                  variant={active ? 'default' : 'ghost'}
                  size="icon"
                  className="h-9 w-9 shrink-0"
                  title={label}
                  aria-label={label}
                  aria-pressed={active}
                  data-testid={`whiteboard-tool-${id}`}
                  onClick={() => {
                    setTool(id)
                    setErasing(false)
                  }}
                >
                  <Icon className="h-4 w-4" />
                </Button>
              )
            })}
            <span className="mx-1 h-6 w-px shrink-0 bg-border lg:mx-0 lg:my-1 lg:h-px lg:w-6" aria-hidden />
            <Button
              type="button"
              variant={fillShape ? 'default' : 'ghost'}
              size="icon"
              className="h-9 w-9 shrink-0"
              title="Fill shapes with the brush colour"
              aria-label="Fill shapes"
              aria-pressed={fillShape}
              disabled={!FILLABLE.has(tool) || erasing}
              data-testid="whiteboard-fill"
              onClick={() => setFillShape((v) => !v)}
            >
              <PaintBucket className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant={snap ? 'default' : 'ghost'}
              size="icon"
              className="h-9 w-9 shrink-0"
              title="Snap — straight lines, perfect squares and circles (Shift does the same)"
              aria-label="Snap"
              aria-pressed={snap}
              disabled={tool === 'pen' || tool === 'text' || erasing}
              data-testid="whiteboard-snap"
              onClick={() => setSnap((v) => !v)}
            >
              <Magnet className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <DialogFooter className="border-t px-5 py-3">
          <p className="mr-auto hidden text-xs text-muted-foreground sm:block">
            Tip — pick a shape and drag; hold Shift (or turn on Snap) for straight lines and perfect squares or circles. Text: tap the board, type, tap ✓.
          </p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button onClick={handleInsert} disabled={inserting} className="gap-1.5">
              <Check className="h-4 w-4" />
              {inserting ? 'Preparing…' : 'Insert into note'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>

      <input
        ref={importInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) handleImportFile(file)
        }}
        aria-label="Import an image onto the whiteboard"
      />
    </Dialog>
  )
}

/** draw an image centred, scaled up or down to fill the board (contain) */
function drawContain(ctx: CanvasRenderingContext2D, img: HTMLImageElement) {
  // no upscale cap — imported images always fill the board (small pictures
  // are enlarged; very large ones are scaled down to fit)
  const scale = Math.min(CANVAS_W / img.naturalWidth, CANVAS_H / img.naturalHeight)
  const w = img.naturalWidth * scale
  const h = img.naturalHeight * scale
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H)
  ctx.drawImage(img, (CANVAS_W - w) / 2, (CANVAS_H - h) / 2, w, h)
}

/**
 * The text tool's typing box, laid over the board at the tapped spot. It grows
 * with what is typed (the hidden span sizes the grid cell) and matches the
 * font, size and colour that will be drawn. Tapping elsewhere finishes it.
 */
function TextBox({
  edit,
  color,
  fontPx,
  onChange,
  onCommit,
  onCancel,
}: {
  edit: TextEdit
  color: string
  fontPx: number
  onChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  const textStyle: React.CSSProperties = {
    gridArea: '1 / 1',
    font: `${fontPx}px/${TEXT_LINE} ${TEXT_FONT}`,
    color,
    margin: 0,
    padding: 0,
    border: 0,
  }
  // a trailing newline needs a visible last line or the box would clip it
  const mirror = edit.value === '' ? ' ' : edit.value.endsWith('\n') ? `${edit.value} ` : edit.value
  return (
    <div className="absolute z-10" style={{ left: edit.left, top: edit.top }} data-testid="whiteboard-text-box">
      <div className="inline-grid" style={{ minWidth: `${fontPx * 4}px` }}>
        <span aria-hidden className="invisible whitespace-pre" style={textStyle}>
          {mirror}
        </span>
        <textarea
          autoFocus
          wrap="off"
          rows={1}
          value={edit.value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onCommit}
          aria-label="Text to add to the whiteboard"
          className="resize-none overflow-hidden whitespace-pre bg-transparent outline-dashed outline-1 outline-offset-2 outline-muted-foreground/70"
          style={{ ...textStyle, width: '100%', height: '100%' }}
        />
      </div>
      {/* pointerdown is prevented so tapping these doesn't blur (= commit) the box first */}
      <div className="mt-2 flex gap-1" onPointerDown={(e) => e.preventDefault()}>
        <Button type="button" size="icon" className="h-7 w-7" onClick={onCommit} aria-label="Add text" title="Add text">
          <Check className="h-4 w-4" />
        </Button>
        <Button type="button" size="icon" variant="outline" className="h-7 w-7" onClick={onCancel} aria-label="Discard text" title="Discard">
          <X className="h-4 w-4" />
        </Button>
      </div>
    </div>
  )
}
