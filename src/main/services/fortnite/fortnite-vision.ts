/**
 * Capri's eyes in Fortnite, built on the screen worker: the text on screen (Windows OCR) to find
 * buttons and the places on the map, and the colour of the map marker to steer towards it.
 */

import { nativeImage, screen } from 'electron'
import { lookAtScreen, type ScreenLine } from '../screen-worker'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** The primary display in physical pixels (what the screen worker and SendInput use) */
export function screenSize(): { w: number; h: number } {
  const display = screen.getPrimaryDisplay()
  const scale = display.scaleFactor || 1
  return { w: Math.round(display.bounds.width * scale), h: Math.round(display.bounds.height * scale) }
}

/** Lowercase, no accents, single spaces: "AUTOBÚS  de batalla" -> "autobus de batalla" */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The text lines in a region, with boxes in screen coordinates */
export async function readText(region?: Rect, lang?: string): Promise<ScreenLine[] | null> {
  const r = region || { x: 0, y: 0, ...screenSize() }
  const look = await lookAtScreen({ x: r.x, y: r.y, w: r.w, h: r.h, ocr: true, lang })
  if (!look?.lines) return null
  return look.lines.map((line) => ({ ...line, x: line.x + r.x, y: line.y + r.y }))
}

/** The first line that holds one of the words (whole words, accents ignored) */
export function findWords(lines: ScreenLine[] | null, words: string[]): ScreenLine | null {
  if (!lines) return null
  const wanted = words.map(normalizeText).filter(Boolean)
  // Exact lines first ("JUGAR" button), then lines that contain the word
  for (const line of lines) if (wanted.includes(normalizeText(line.text))) return line
  for (const line of lines) {
    const text = ` ${normalizeText(line.text)} `
    if (wanted.some((w) => text.includes(` ${w} `))) return line
  }
  return null
}

export async function findOnScreen(words: string[], region?: Rect, lang?: string): Promise<ScreenLine | null> {
  return findWords(await readText(region, lang), words)
}

export interface MarkerSighting {
  /** Centre of the marker, screen coordinates */
  x: number
  y: number
  /** Metres to it, when the number next to it could be read */
  distance: number | null
}

/**
 * Finds the map marker by its colour. HUD corners (minimap, inventory, compass bar) are left out,
 * since the marker's colour shows there too. Null when it isn't on screen.
 */
export async function findMarker(color: { r: number; g: number; b: number; tolerance: number }, lang?: string, readDistance = true): Promise<MarkerSighting | null> {
  const { w, h } = screenSize()
  const maxSide = 480
  const look = await lookAtScreen({ x: 0, y: 0, w, h, jpeg: true, maxSide, quality: 80 })
  if (!look?.jpeg) return null
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const size = image.getSize()
  const bitmap = image.toBitmap() // BGRA
  const sx = w / size.width
  const sy = h / size.height
  let count = 0
  let sumX = 0
  let sumY = 0
  const tol2 = color.tolerance * color.tolerance
  for (let y = Math.floor(size.height * 0.08); y < size.height * 0.85; y++) {
    for (let x = 0; x < size.width; x++) {
      // Minimap and squad list (top corners), inventory (bottom right)
      if (y < size.height * 0.3 && (x > size.width * 0.82 || x < size.width * 0.18)) continue
      const i = (y * size.width + x) * 4
      const db = bitmap[i] - color.b
      const dg = bitmap[i + 1] - color.g
      const dr = bitmap[i + 2] - color.r
      if (dr * dr + dg * dg + db * db > tol2) continue
      count++
      sumX += x
      sumY += y
    }
  }
  if (count < 3) return null
  const x = Math.round((sumX / count) * sx)
  const y = Math.round((sumY / count) * sy)
  let distance: number | null = null
  if (readDistance) {
    // The metres sit just under (or next to) the marker icon
    const box = { x: Math.max(0, x - 110), y: Math.max(0, y - 40), w: 220, h: 110 }
    const lines = await readText(box, lang)
    for (const line of lines || []) {
      const m = line.text.replace(/\s+/g, '').match(/(\d{1,4})m\b/i)
      if (m) {
        distance = Number(m[1])
        break
      }
    }
  }
  return { x, y, distance }
}
