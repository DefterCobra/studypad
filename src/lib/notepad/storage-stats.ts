/**
 * V10.12 — Settings → Cloud save → Storage: how much of the pad is text and
 * how much is embedded images, and which notes are the heaviest. Sizes are in
 * stored characters (what IndexedDB and the cloud actually hold; base64
 * images are ~4/3 of their file size).
 */
import { contentHash, type PadData } from './record-chunks'

const IMG_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g

export interface StorageStats {
  totalChars: number
  textChars: number
  imageChars: number
  imageCount: number
  /** distinct images — the same image pasted twice is stored once with per-note sync */
  uniqueImageChars: number
  notes: number
  /** V10.13 — notes whose body is still only in the cloud (not counted in the sizes) */
  cloudOnly: number
  biggest: { id: string; title: string; chars: number; images: number }[]
}

export function computeStorageStats(d: PadData, top = 5): StorageStats {
  let totalChars = 0
  let imageChars = 0
  let imageCount = 0
  const unique = new Map<string, number>()
  const measure = (s: string) => {
    let img = 0
    let count = 0
    for (const m of s.matchAll(IMG_RE)) {
      img += m[0].length
      count++
      unique.set(contentHash(m[0]), m[0].length)
    }
    totalChars += s.length
    imageChars += img
    imageCount += count
    return { chars: s.length, images: count }
  }
  const sizes = d.notes.filter((n) => !n.stub).map((n) => ({ id: n.id, title: n.title || 'Untitled', ...measure(n.content) }))
  for (const f of d.flashcards) {
    measure(f.front)
    measure(f.back)
  }
  for (const q of d.quizzes) for (const qq of q.questions) {
    measure(qq.prompt)
    for (const o of qq.options) measure(o)
  }
  return {
    totalChars,
    textChars: totalChars - imageChars,
    imageChars,
    imageCount,
    uniqueImageChars: [...unique.values()].reduce((a, b) => a + b, 0),
    notes: d.notes.length,
    cloudOnly: d.notes.filter((n) => n.stub).length,
    biggest: sizes.sort((a, b) => b.chars - a.chars).slice(0, top),
  }
}
