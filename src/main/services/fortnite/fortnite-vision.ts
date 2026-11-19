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

// ---------- compass ----------

const CARDINALS: Record<string, number> = {
  n: 0, ne: 45, e: 90, se: 135, s: 180, so: 225, sw: 225, o: 270, w: 270, no: 315, nw: 315
}

/** Where the compass bar sits, as fractions of the screen (top middle by default) */
export interface CompassRegion {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Which way the camera looks, in degrees (0 = north, 90 = east), read off the compass bar: every
 * label it can read (N, NE, 15, 30...) gives a bearing at a pixel, and a straight line through them
 * says the bearing at the middle of the screen. Null when fewer than two labels could be read.
 */
export async function readHeading(region: CompassRegion, lang?: string): Promise<number | null> {
  const { w, h } = screenSize()
  const box: Rect = { x: Math.round(w * region.x), y: Math.round(h * region.y), w: Math.round(w * region.w), h: Math.round(h * region.h) }
  const lines = await readText(box, lang)
  if (!lines) return null
  // OCR may glue labels into one line ("N 15 30"): split it, spreading the boxes evenly
  const marks: { x: number; deg: number }[] = []
  for (const line of lines) {
    const tokens = line.text.trim().split(/\s+/).filter(Boolean)
    tokens.forEach((token, i) => {
      const t = token.toLowerCase().replace(/[^a-z0-9]/g, '')
      let deg: number | null = null
      if (t in CARDINALS) deg = CARDINALS[t]
      else if (/^\d{1,3}$/.test(t) && Number(t) < 360 && Number(t) % 5 === 0) deg = Number(t)
      if (deg == null) return
      marks.push({ x: line.x + (line.w * (i + 0.5)) / tokens.length, deg })
    })
  }
  if (marks.length < 2) return null
  marks.sort((a, b) => a.x - b.x)
  // Bearings grow to the right; unwrap past 360 so the line is straight
  const unwrapped = [marks[0].deg]
  for (let i = 1; i < marks.length; i++) {
    let d = marks[i].deg
    while (d < unwrapped[i - 1]) d += 360
    unwrapped.push(d)
  }
  // Least squares: deg = a + b * x
  const n = marks.length
  const mx = marks.reduce((s, m) => s + m.x, 0) / n
  const my = unwrapped.reduce((s, d) => s + d, 0) / n
  let num = 0
  let den = 0
  marks.forEach((m, i) => {
    num += (m.x - mx) * (unwrapped[i] - my)
    den += (m.x - mx) * (m.x - mx)
  })
  if (!den) return null
  const b = num / den
  // A misread throws the slope off; a compass bar shows somewhere between ~20 and ~200 degrees
  const span = Math.abs(b) * box.w
  if (b <= 0 || span < 20 || span > 400) return null
  const heading = my + b * (w / 2 - mx)
  return ((heading % 360) + 360) % 360
}

/** Shortest turn from one bearing to another, -180..180 (+ = to the right) */
export function headingDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180
}
