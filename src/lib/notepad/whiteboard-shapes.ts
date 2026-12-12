/**
 * V10.16 — shape drawing for the whiteboard's shapes toolbar.
 *
 * Pure canvas helpers: the whiteboard keeps a copy of the board from before the
 * drag (ImageData), and on every pointer move restores it and calls
 * drawShape() again — so the shape previews live and only the final one stays.
 */

export type ShapeTool = 'line' | 'arrow' | 'rect' | 'ellipse' | 'triangle' | 'diamond'

export interface Pt {
  x: number
  y: number
}

export interface ShapeStyle {
  color: string
  width: number
  /** solid fill (ignored for line and arrow) */
  fill: boolean
}

/** tools whose result is an outline that can be filled */
export const FILLABLE: ReadonlySet<string> = new Set(['rect', 'ellipse', 'triangle', 'diamond'])

/**
 * Snap the dragged end point: lines and arrows lock to 45° steps, every other
 * shape becomes square-proportioned (square, circle, equilateral-ish triangle).
 */
export function constrainEnd(tool: ShapeTool, a: Pt, b: Pt): Pt {
  const dx = b.x - a.x
  const dy = b.y - a.y
  if (tool === 'line' || tool === 'arrow') {
    const len = Math.hypot(dx, dy)
    const step = Math.PI / 4
    const ang = Math.round(Math.atan2(dy, dx) / step) * step
    return { x: a.x + Math.cos(ang) * len, y: a.y + Math.sin(ang) * len }
  }
  const size = Math.max(Math.abs(dx), Math.abs(dy))
  return { x: a.x + (dx < 0 ? -size : size), y: a.y + (dy < 0 ? -size : size) }
}

/** draw one shape from the press point `a` to the current point `b` */
export function drawShape(
  ctx: CanvasRenderingContext2D,
  tool: ShapeTool,
  a: Pt,
  rawB: Pt,
  style: ShapeStyle,
  constrain: boolean,
): void {
  const b = constrain ? constrainEnd(tool, a, rawB) : rawB
  ctx.save()
  ctx.strokeStyle = style.color
  ctx.fillStyle = style.color
  ctx.lineWidth = style.width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (tool === 'line' || tool === 'arrow') {
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    if (len < 1) {
      ctx.restore()
      return
    }
    if (tool === 'line') {
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    } else {
      const ang = Math.atan2(b.y - a.y, b.x - a.x)
      // head scales with the brush, but never swallows a short arrow
      const head = Math.min(Math.max(22, style.width * 5), len * 0.7)
      const spread = 0.5
      // stop the shaft inside the head so the round cap doesn't poke out of the tip
      const shaftEnd = { x: b.x - Math.cos(ang) * head * 0.7, y: b.y - Math.sin(ang) * head * 0.7 }
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(shaftEnd.x, shaftEnd.y)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(b.x, b.y)
      ctx.lineTo(b.x - head * Math.cos(ang - spread), b.y - head * Math.sin(ang - spread))
      ctx.lineTo(b.x - head * Math.cos(ang + spread), b.y - head * Math.sin(ang + spread))
      ctx.closePath()
      ctx.fill()
      ctx.stroke()
    }
    ctx.restore()
    return
  }

  const left = Math.min(a.x, b.x)
  const right = Math.max(a.x, b.x)
  const top = Math.min(a.y, b.y)
  const bottom = Math.max(a.y, b.y)
  if (right - left < 1 && bottom - top < 1) {
    ctx.restore()
    return
  }
  const cx = (left + right) / 2
  const cy = (top + bottom) / 2

  ctx.beginPath()
  if (tool === 'rect') {
    ctx.rect(left, top, right - left, bottom - top)
  } else if (tool === 'ellipse') {
    ctx.ellipse(cx, cy, (right - left) / 2, (bottom - top) / 2, 0, 0, Math.PI * 2)
  } else if (tool === 'triangle') {
    ctx.moveTo(cx, top)
    ctx.lineTo(right, bottom)
    ctx.lineTo(left, bottom)
    ctx.closePath()
  } else {
    // diamond
    ctx.moveTo(cx, top)
    ctx.lineTo(right, cy)
    ctx.lineTo(cx, bottom)
    ctx.lineTo(left, cy)
    ctx.closePath()
  }
  if (style.fill) ctx.fill()
  ctx.stroke()
  ctx.restore()
}
