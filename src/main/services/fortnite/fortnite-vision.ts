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
  const tol2 = color.tolerance * color.tolerance
  const mask = new Uint8Array(size.width * size.height)
  for (let y = Math.floor(size.height * 0.08); y < size.height * 0.85; y++) {
    for (let x = 0; x < size.width; x++) {
      // Minimap and squad list (top corners), inventory (bottom right)
      if (y < size.height * 0.3 && (x > size.width * 0.82 || x < size.width * 0.18)) continue
      const i = (y * size.width + x) * 4
      const db = bitmap[i] - color.b
      const dg = bitmap[i + 1] - color.g
      const dr = bitmap[i + 2] - color.r
      if (dr * dr + dg * dg + db * db <= tol2) mask[y * size.width + x] = 1
    }
  }
  // The marker is one tight blob; water or sky of a similar colour is spread out
  const spot = densestSpot(mask, size.width, size.height, { x0: 0, x1: 0.999, y0: 0, y1: 0.999 }, 8, 4)
  if (!spot) return null
  const x = Math.round(spot.x * sx)
  const y = Math.round(spot.y * sy)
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
  const marks: { x: number; deg: number; letter: boolean }[] = []
  for (const line of lines) {
    const tokens = line.text.trim().split(/\s+/).filter(Boolean)
    tokens.forEach((token, i) => {
      const t = token.toLowerCase().replace(/[^a-z0-9]/g, '')
      let deg: number | null = null
      const letter = t in CARDINALS
      if (letter) deg = CARDINALS[t]
      else if (/^\d{1,3}$/.test(t) && Number(t) < 360 && Number(t) % 15 === 0) deg = Number(t)
      if (deg == null) return
      marks.push({ x: line.x + (line.w * (i + 0.5)) / tokens.length, deg, letter })
    })
  }
  // The big letters are trusted first: on-screen overlays (FPS counters and the like) sit on the
  // compass and throw in numbers. Numbers only count when they agree with the letters
  const letters = marks.filter((m) => m.letter)
  let use = marks
  if (letters.length >= 2) {
    const base = fitCompass(letters, box.w)
    if (base) {
      use = marks.filter((m) => m.letter || Math.abs(headingDelta(base.at(m.x), m.deg)) < 8)
    }
  } else {
    // No letters: drop the worst number until the rest agree
    use = [...marks]
    for (let fit = fitCompass(use, box.w); fit && use.length > 2; fit = fitCompass(use, box.w)) {
      const worst = use.map((m) => Math.abs(headingDelta(fit!.at(m.x), m.deg))).reduce((bi, e, i, a) => (e > a[bi] ? i : bi), 0)
      if (Math.abs(headingDelta(fit.at(use[worst].x), use[worst].deg)) < 8) break
      use.splice(worst, 1)
    }
  }
  const fit = fitCompass(use, box.w)
  if (!fit) return null
  return ((fit.at(w / 2) % 360) + 360) % 360
}

/** A straight line through compass labels (bearing at a pixel); null when it isn't a plausible compass */
function fitCompass(marks: { x: number; deg: number }[], boxWidth: number): { at: (x: number) => number } | null {
  if (marks.length < 2) return null
  const sorted = [...marks].sort((a, b) => a.x - b.x)
  // Bearings grow to the right; unwrap past 360 so the line is straight
  const unwrapped = [sorted[0].deg]
  for (let i = 1; i < sorted.length; i++) {
    let d = sorted[i].deg
    while (d < unwrapped[i - 1]) d += 360
    unwrapped.push(d)
  }
  const n = sorted.length
  const mx = sorted.reduce((s, m) => s + m.x, 0) / n
  const my = unwrapped.reduce((s, d) => s + d, 0) / n
  let num = 0
  let den = 0
  sorted.forEach((m, i) => {
    num += (m.x - mx) * (unwrapped[i] - my)
    den += (m.x - mx) * (m.x - mx)
  })
  if (!den) return null
  const b = num / den
  // A misread throws the slope off; a compass bar shows somewhere between ~20 and ~400 degrees
  const span = Math.abs(b) * boxWidth
  if (b <= 0 || span < 20 || span > 400) return null
  return { at: (x: number) => my + b * (x - mx) }
}

/** Shortest turn from one bearing to another, -180..180 (+ = to the right) */
export function headingDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180
}

// ---------- the map, by picture ----------

/** A grayscale screenshot, and where the marker's colour shows in it */
export interface GrayShot {
  width: number
  height: number
  /** Screen pixels per shot pixel */
  scale: number
  gray: Uint8Array
  marker: Uint8Array
  /** Colour, RGB per pixel */
  rgb: Uint8Array
  jpeg: string
}

export async function grabGray(color: { r: number; g: number; b: number; tolerance: number }, maxSide = 960): Promise<GrayShot | null> {
  const { w, h } = screenSize()
  const look = await lookAtScreen({ x: 0, y: 0, w, h, jpeg: true, maxSide, quality: 90 })
  if (!look?.jpeg) return null
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const size = image.getSize()
  const bgra = image.toBitmap()
  const n = size.width * size.height
  const gray = new Uint8Array(n)
  const marker = new Uint8Array(n)
  const rgb = new Uint8Array(n * 3)
  const tol2 = color.tolerance * color.tolerance
  for (let i = 0; i < n; i++) {
    const b = bgra[i * 4]
    const g = bgra[i * 4 + 1]
    const r = bgra[i * 4 + 2]
    gray[i] = (r * 77 + g * 150 + b * 29) >> 8
    rgb[i * 3] = r
    rgb[i * 3 + 1] = g
    rgb[i * 3 + 2] = b
    const dr = r - color.r
    const dg = g - color.g
    const db = b - color.b
    if (dr * dr + dg * dg + db * db <= tol2) marker[i] = 1
  }
  return { width: size.width, height: size.height, scale: w / size.width, gray, marker, rgb, jpeg: look.jpeg }
}

/**
 * The island's box on the open map, screen coordinates: land is green, sand or orange, the sea and
 * the faded picture behind it are blue. Percentiles, so the odd HUD pixel doesn't stretch it.
 */
export interface IslandBox {
  x0: number
  y0: number
  x1: number
  y1: number
  /** Edges lying on the border of the scanned area: the island goes on past them, off the picture */
  cut: { l: boolean; r: boolean; t: boolean; b: boolean }
}

export function islandBox(shot: GrayShot, loose = false): IslandBox | null {
  const { width: W, height: H, rgb } = shot
  const xs: number[] = []
  const ys: number[] = []
  for (let y = Math.floor(H * 0.08); y < Math.floor(H * 0.92); y++) {
    for (let x = Math.floor(W * 0.2); x < Math.floor(W * 0.8); x++) {
      const i = (y * W + x) * 3
      const r = rgb[i]
      const g = rgb[i + 1]
      const b = rgb[i + 2]
      if ((r > b + 15 || g > b + 20) && Math.max(r, g) > 60) {
        xs.push(x)
        ys.push(y)
      }
    }
  }
  const n = xs.length
  if (n < W * H * 0.01) return null
  xs.sort((a, b) => a - b)
  ys.sort((a, b) => a - b)
  const p = (a: number[], q: number): number => a[Math.min(n - 1, Math.floor(n * q))]
  const lx = Math.floor(W * 0.2)
  const rx = Math.floor(W * 0.8) - 1
  const ty = Math.floor(H * 0.08)
  const by = Math.floor(H * 0.92) - 1
  const px0 = p(xs, 0.01)
  const px1 = p(xs, 0.99)
  const py0 = p(ys, 0.01)
  const py1 = p(ys, 0.99)
  const cut = { l: px0 <= lx + 4, r: px1 >= rx - 4, t: py0 <= ty + 4, b: py1 >= by - 4 }
  const box = { x0: px0 * shot.scale, x1: px1 * shot.scale, y0: py0 * shot.scale, y1: py1 * shot.scale, cut }
  const bw = box.x1 - box.x0
  const bh = box.y1 - box.y0
  if (bw < 50 || bh < 50) return null
  // The island is about as wide as tall; anything else is the map half-loaded, covered or cut off
  if (!loose && (bw / bh < 0.85 || bw / bh > 1.3 || cut.l || cut.r || cut.t || cut.b)) return null
  return box
}

/** Centre of the marker's colour inside the map (the middle of the screen), screen coordinates */
export function markerOnMap(shot: GrayShot): { x: number; y: number } | null {
  // The map only: side panels (legend, match info) and the top bar share the marker's colour
  const win = Math.max(8, Math.round(shot.width / 60))
  const spot = densestSpot(shot.marker, shot.width, shot.height, { x0: 0.25, x1: 0.78, y0: 0.08, y1: 0.92 }, win, Math.round(win * win * 0.06))
  return spot ? { x: Math.round(spot.x * shot.scale), y: Math.round(spot.y * shot.scale) } : null
}

/**
 * The square window (side `win`) with the most marked pixels inside a region (fractions of the
 * image), and the centre of those pixels. Water, sky and HUD bits of a similar colour are spread
 * out; the marker is one tight blob.
 */
export function densestSpot(
  mask: Uint8Array,
  width: number,
  height: number,
  region: { x0: number; x1: number; y0: number; y1: number },
  win: number,
  minCount: number
): { x: number; y: number; count: number } | null {
  const x0 = Math.floor(width * region.x0)
  const x1 = Math.floor(width * region.x1)
  const y0 = Math.floor(height * region.y0)
  const y1 = Math.floor(height * region.y1)
  // Summed-area table over the region
  const w = x1 - x0 + 1
  const h = y1 - y0 + 1
  const sat = new Int32Array(w * h)
  for (let y = 1; y < h; y++) {
    let row = 0
    for (let x = 1; x < w; x++) {
      row += mask[(y0 + y - 1) * width + (x0 + x - 1)]
      sat[y * w + x] = sat[(y - 1) * w + x] + row
    }
  }
  let best = { x: 0, y: 0, count: 0 }
  for (let y = 0; y + win < h; y++) {
    for (let x = 0; x + win < w; x++) {
      const c = sat[(y + win) * w + x + win] - sat[y * w + x + win] - sat[(y + win) * w + x] + sat[y * w + x]
      if (c > best.count) best = { x, y, count: c }
    }
  }
  if (best.count < minCount) return null
  let sx = 0
  let sy = 0
  let n = 0
  for (let y = best.y; y < best.y + win; y++) {
    for (let x = best.x; x < best.x + win; x++) {
      if (!mask[(y0 + y) * width + (x0 + x)]) continue
      sx += x0 + x
      sy += y0 + y
      n++
    }
  }
  return { x: sx / n, y: sy / n, count: best.count }
}

/** A piece of the map around the marker, with the marker and the player's icon left out */
export interface MapTemplate {
  /** Shot width it was cut from (the map must be matched at the same scale) */
  shotWidth: number
  size: number
  /** Grayscale, base64; 255 in `mask` = pixel counts */
  gray: string
  mask: string
}

export function cutMapTemplate(shot: GrayShot, screenX: number, screenY: number): MapTemplate | null {
  const half = Math.round(shot.width / 24) // 40 px at 960
  const size = half * 2 + 1
  const cx = Math.round(screenX / shot.scale)
  const cy = Math.round(screenY / shot.scale)
  if (cx - half < 0 || cy - half < 0 || cx + half >= shot.width || cy + half >= shot.height) return null
  const hole = Math.round(half * 0.4)
  const gray = Buffer.alloc(size * size)
  const mask = Buffer.alloc(size * size)
  let used = 0
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (cy - half + y) * shot.width + (cx - half + x)
      const t = y * size + x
      gray[t] = shot.gray[i]
      const inHole = (x - half) ** 2 + (y - half) ** 2 <= hole * hole
      if (!inHole && !shot.marker[i]) {
        mask[t] = 255
        used++
      }
    }
  }
  if (used < size * size * 0.4) return null
  return { shotWidth: shot.width, size, gray: gray.toString('base64'), mask: mask.toString('base64') }
}

function nccAt(img: Uint8Array, iw: number, tg: Uint8Array, tm: Uint8Array, ts: number, ox: number, oy: number, step: number): number {
  let n = 0
  let si = 0
  let si2 = 0
  let st = 0
  let st2 = 0
  let sit = 0
  for (let y = 0; y < ts; y += step) {
    const row = (oy + y) * iw + ox
    for (let x = 0; x < ts; x += step) {
      const t = y * ts + x
      if (!tm[t]) continue
      const a = img[row + x]
      const b = tg[t]
      n++
      si += a
      si2 += a * a
      st += b
      st2 += b * b
      sit += a * b
    }
  }
  if (n < 10) return -1
  const cov = sit - (si * st) / n
  const vi = si2 - (si * si) / n
  const vt = st2 - (st * st) / n
  if (vi <= 1 || vt <= 1) return -1
  return cov / Math.sqrt(vi * vt)
}

/**
 * Where the map piece is now (normalised cross-correlation, coarse then fine), as the screen point of
 * its centre and how sure (0..1). The map has to be open at the same zoom it had when recorded.
 */
export function findMapTemplate(shot: GrayShot, tpl: MapTemplate): { x: number; y: number; score: number } | null {
  if (shot.width !== tpl.shotWidth) return null
  return matchAt(shot, new Uint8Array(Buffer.from(tpl.gray, 'base64')), new Uint8Array(Buffer.from(tpl.mask, 'base64')), tpl.size)
}

/** The template resized to `size` (bilinear for the picture, nearest for the mask) */
function resizeTemplate(tg: Uint8Array, tm: Uint8Array, ts: number, size: number): { g: Uint8Array; m: Uint8Array } {
  const g = new Uint8Array(size * size)
  const m = new Uint8Array(size * size)
  const k = (ts - 1) / Math.max(1, size - 1)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = x * k
      const fy = y * k
      const x0 = Math.floor(fx)
      const y0 = Math.floor(fy)
      const x1 = Math.min(ts - 1, x0 + 1)
      const y1 = Math.min(ts - 1, y0 + 1)
      const ax = fx - x0
      const ay = fy - y0
      const top = tg[y0 * ts + x0] * (1 - ax) + tg[y0 * ts + x1] * ax
      const bottom = tg[y1 * ts + x0] * (1 - ax) + tg[y1 * ts + x1] * ax
      g[y * size + x] = Math.round(top * (1 - ay) + bottom * ay)
      m[y * size + x] = tm[Math.round(fy) * ts + Math.round(fx)]
    }
  }
  return { g, m }
}

/**
 * The template at any map zoom: tried from a quarter to one and a half times its size, the best
 * score wins. The game doesn't always open the map at the same zoom, so the size can't be trusted.
 */
export function findMapTemplateAnyZoom(shot: GrayShot, tpl: MapTemplate, minZoom = 0.5, maxZoom = 1.5): { x: number; y: number; score: number; zoom: number } | null {
  const tg = new Uint8Array(Buffer.from(tpl.gray, 'base64'))
  const tm = new Uint8Array(Buffer.from(tpl.mask, 'base64'))
  // A template cut from a shot of another width is first brought to this shot's pixels
  const base = shot.width / tpl.shotWidth
  let best: { x: number; y: number; score: number; zoom: number } | null = null
  for (let zoom = minZoom; zoom <= maxZoom; zoom *= 1.04) {
    const size = Math.round(tpl.size * zoom * base) | 1
    if (size < 15 || size >= Math.min(shot.width, shot.height)) continue
    const { g, m } = resizeTemplate(tg, tm, tpl.size, size)
    const found = matchAt(shot, g, m, size)
    if (found && (!best || found.score > best.score)) best = { ...found, zoom }
  }
  return best
}

function matchAt(shot: GrayShot, tg: Uint8Array, tm: Uint8Array, ts: number): { x: number; y: number; score: number } | null {
  const maxX = shot.width - ts
  const maxY = shot.height - ts
  let best = { x: 0, y: 0, score: -1 }
  // Coarse: every 4th position, every 3rd pixel
  for (let oy = 0; oy <= maxY; oy += 4) {
    for (let ox = 0; ox <= maxX; ox += 4) {
      const s = nccAt(shot.gray, shot.width, tg, tm, ts, ox, oy, 3)
      if (s > best.score) best = { x: ox, y: oy, score: s }
    }
  }
  // Fine, around the best coarse spot
  // (scores from the coarse pass used fewer pixels, so they don't compete with these)
  const coarse = best
  best = { x: coarse.x, y: coarse.y, score: -1 }
  for (let oy = Math.max(0, coarse.y - 4); oy <= Math.min(maxY, coarse.y + 4); oy++) {
    for (let ox = Math.max(0, coarse.x - 4); ox <= Math.min(maxX, coarse.x + 4); ox++) {
      const s = nccAt(shot.gray, shot.width, tg, tm, ts, ox, oy, 1)
      if (s > best.score) best = { x: ox, y: oy, score: s }
    }
  }
  if (best.score < 0) return null
  const half = (ts - 1) / 2
  return { x: Math.round((best.x + half) * shot.scale), y: Math.round((best.y + half) * shot.scale), score: best.score }
}

/** Similarity of two strings, 0..1 (edit distance), accents and case ignored */
export function similarity(a: string, b: string): number {
  const s = normalizeText(a)
  const t = normalizeText(b)
  if (!s.length || !t.length) return 0
  const prev = Array.from({ length: t.length + 1 }, (_, i) => i)
  for (let i = 1; i <= s.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= t.length; j++) {
      const keep = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (s[i - 1] === t[j - 1] ? 0 : 1))
      diag = keep
    }
  }
  return 1 - prev[t.length] / Math.max(s.length, t.length)
}

/** The line closest to a name (OCR misreads letters: "ARL0NG PARK"), when close enough */
export function findNameLike(lines: ScreenLine[] | null, name: string, min = 0.7): ScreenLine | null {
  let best: ScreenLine | null = null
  let score = min
  for (const line of lines || []) {
    const s = similarity(line.text, name)
    if (s >= score) {
      score = s
      best = line
    }
  }
  return best
}

/**
 * What moved between two shots of the open map: the Battle Bus (nothing else on the map moves).
 * Screen coordinates, or null when nothing moved enough.
 */
export function findMover(prev: GrayShot, cur: GrayShot, exclude: { x: number; y: number; r: number }[] = []): { x: number; y: number; count: number } | null {
  if (prev.width !== cur.width || prev.height !== cur.height) return null
  const mask = new Uint8Array(cur.width * cur.height)
  for (let i = 0; i < mask.length; i++) if (Math.abs(cur.gray[i] - prev.gray[i]) > 40) mask[i] = 1
  // Things known to move that aren't what's wanted (the bus, once she has jumped off it)
  for (const e of exclude) {
    const cx = e.x / cur.scale
    const cy = e.y / cur.scale
    const r = e.r / cur.scale
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(cur.height - 1, Math.ceil(cy + r)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(cur.width - 1, Math.ceil(cx + r)); x++) mask[y * cur.width + x] = 0
    }
  }
  const win = Math.max(10, Math.round(cur.width / 48))
  const spot = densestSpot(mask, cur.width, cur.height, { x0: 0.25, x1: 0.78, y0: 0.08, y1: 0.92 }, win, Math.round(win * 0.8))
  return spot ? { x: Math.round(spot.x * cur.scale), y: Math.round(spot.y * cur.scale), count: spot.count } : null
}

/**
 * The bus on the open map this season: a big, see-through ship drawing. Between two pictures a couple
 * of seconds apart it leaves a large patch of small changes (blinking icons are small and strong).
 */
export function findShipMove(prev: GrayShot, cur: GrayShot, exclude: { x: number; y: number; r: number }[] = []): { x: number; y: number; count: number } | null {
  if (prev.width !== cur.width || prev.height !== cur.height) return null
  const W = cur.width
  const H = cur.height
  const mask = new Uint8Array(W * H)
  for (let i = 0; i < mask.length; i++) if (Math.abs(cur.gray[i] - prev.gray[i]) > 16) mask[i] = 1
  for (const e of exclude) {
    const cx = e.x / cur.scale
    const cy = e.y / cur.scale
    const r = e.r / cur.scale
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) mask[y * W + x] = 0
    }
  }
  const win = Math.max(16, Math.round(W / 26))
  const spot = densestSpot(mask, W, H, { x0: 0.25, x1: 0.78, y0: 0.08, y1: 0.92 }, win, Math.round(win * win * 0.22))
  return spot ? { x: Math.round(spot.x * cur.scale), y: Math.round(spot.y * cur.scale), count: spot.count } : null
}

/** Compass bearing from one map point to another (map is north-up): 0 = north, 90 = east */
export function mapBearing(from: { x: number; y: number }, to: { x: number; y: number }): number {
  const deg = (Math.atan2(to.x - from.x, -(to.y - from.y)) * 180) / Math.PI
  return (deg + 360) % 360
}

/** How many marker-coloured pixels lie within `radius` screen pixels of a point */
export function markerPixelsNear(shot: GrayShot, x: number, y: number, radius: number): number {
  const cx = x / shot.scale
  const cy = y / shot.scale
  const r = radius / shot.scale
  let n = 0
  for (let py = Math.max(0, Math.floor(cy - r)); py <= Math.min(shot.height - 1, Math.ceil(cy + r)); py++) {
    for (let px = Math.max(0, Math.floor(cx - r)); px <= Math.min(shot.width - 1, Math.ceil(cx + r)); px++) {
      if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r && shot.marker[py * shot.width + px]) n++
    }
  }
  return n
}

/** How many pixels changed clearly between two shots within `radius` screen pixels of a point */
export function changedPixelsNear(before: GrayShot, after: GrayShot, x: number, y: number, radius: number): number {
  if (before.width !== after.width || before.height !== after.height) return 0
  const cx = x / after.scale
  const cy = y / after.scale
  const r = radius / after.scale
  let n = 0
  for (let py = Math.max(0, Math.floor(cy - r)); py <= Math.min(after.height - 1, Math.ceil(cy + r)); py++) {
    for (let px = Math.max(0, Math.floor(cx - r)); px <= Math.min(after.width - 1, Math.ceil(cx + r)); px++) {
      const i = py * after.width + px
      if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r && Math.abs(after.gray[i] - before.gray[i]) > 45) n++
    }
  }
  return n
}

/**
 * The colour of what appeared around a point between two shots (the marker just placed): the
 * average of the changed pixels, the brightest half, so the map behind it doesn't tint it.
 */
export function newColourNear(before: GrayShot, after: GrayShot, x: number, y: number, radius: number): { r: number; g: number; b: number } | null {
  if (before.width !== after.width || before.height !== after.height) return null
  const cx = x / after.scale
  const cy = y / after.scale
  const rr = radius / after.scale
  const px: { r: number; g: number; b: number; v: number }[] = []
  for (let py = Math.max(0, Math.floor(cy - rr)); py <= Math.min(after.height - 1, Math.ceil(cy + rr)); py++) {
    for (let qx = Math.max(0, Math.floor(cx - rr)); qx <= Math.min(after.width - 1, Math.ceil(cx + rr)); qx++) {
      const i = py * after.width + qx
      if ((qx - cx) ** 2 + (py - cy) ** 2 > rr * rr || Math.abs(after.gray[i] - before.gray[i]) <= 45) continue
      px.push({ r: after.rgb[i * 3], g: after.rgb[i * 3 + 1], b: after.rgb[i * 3 + 2], v: after.gray[i] })
    }
  }
  if (px.length < 8) return null
  px.sort((a, b) => b.v - a.v)
  const top = px.slice(0, Math.max(4, Math.floor(px.length / 2)))
  const avg = (k: 'r' | 'g' | 'b'): number => Math.round(top.reduce((s, p) => s + p[k], 0) / top.length)
  return { r: avg('r'), g: avg('g'), b: avg('b') }
}

/**
 * The marker in the world by its distance label ("235 m"), which shows under it whatever its colour
 * this match. Leaves out the HUD panels (match info on the left, minimap, inventory). The one
 * closest to the middle of the screen wins.
 */
export async function findMarkerText(lang?: string, expected?: number | null, maxM?: number): Promise<MarkerSighting | null> {
  const { w, h } = screenSize()
  // From the top: far ahead, the marker's label sits right under the compass
  const lines = await readText({ x: 0, y: Math.round(h * 0.035), w, h: Math.round(h * 0.955) }, lang)
  const labels: { line: ScreenLine; m: number }[] = []
  for (const line of lines || []) {
    const cx = line.x + line.w / 2
    const cy = line.y + line.h / 2
    if (cx < w * 0.24 && cy < h * 0.55) continue // match info panel
    if (cx > w * 0.78 && cy < h * 0.4) continue // minimap / legend
    const t = line.text.replace(/\s+/g, '').toLowerCase().replace(/o/g, '0')
    const m = t.match(/^(\d{1,4})m$/)
    if (m) labels.push({ line, m: Number(m[1]) })
  }
  if (!labels.length) return null
  // Several things show their metres (quest items, other pins): hers is the one with the blue pin
  // just left of the label
  const look = await lookAtScreen({ x: 0, y: 0, w, h, jpeg: true, maxSide: 1280, quality: 85 })
  if (!look?.jpeg) return null
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const size = image.getSize()
  const bgra = image.toBitmap()
  const k = size.width / w
  const blues: { s: MarkerSighting; blue: number }[] = []
  for (const { line, m } of labels) {
    const x0 = Math.max(0, Math.floor((line.x - w * 0.03) * k))
    const x1 = Math.min(size.width - 1, Math.ceil((line.x + w * 0.004) * k))
    const y0 = Math.max(0, Math.floor((line.y - h * 0.025) * k))
    const y1 = Math.min(size.height - 1, Math.ceil((line.y + line.h + h * 0.005) * k))
    let blue = 0
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * size.width + x) * 4
        if (bgra[i + 2] < 90 && bgra[i + 1] < 150 && bgra[i] > 150) blue++
      }
    }
    // At 1280 wide her pin is ~60 blue pixels; a few stray ones are sky or water
    if (blue >= 12) blues.push({ s: { x: Math.round(line.x + line.w / 2), y: Math.round(line.y - line.h), distance: m }, blue })
  }
  // On the ground near the start: labels far away are other objectives (a fruit "224 m" once took over)
  if (maxM != null) {
    const near = blues.filter((b) => b.s.distance! <= maxM)
    blues.length = 0
    blues.push(...near)
  }
  if (!blues.length) return null
  // Other objectives can carry a blue pin too: the one whose metres follow the last reading is hers
  if (expected != null) {
    blues.sort((a, b) => Math.abs(a.s.distance! - expected) - Math.abs(b.s.distance! - expected))
    return Math.abs(blues[0].s.distance! - expected) <= Math.max(120, expected * 0.35) ? blues[0].s : null
  }
  blues.sort((a, b) => b.blue - a.blue)
  return blues[0].s
}

/** Height above the ground while falling or gliding ("871 m", bottom left of the HUD); null when it isn't shown */
export async function readAltitude(lang?: string): Promise<number | null> {
  const { w, h } = screenSize()
  const lines = await readText({ x: Math.round(w * 0.015), y: Math.round(h * 0.925), w: Math.round(w * 0.1), h: Math.round(h * 0.06) }, lang)
  for (const line of lines || []) {
    const m = line.text.replace(/\s+/g, '').toLowerCase().replace(/o/g, '0').match(/(\d{1,4})m/)
    if (m) return Number(m[1])
  }
  return null
}

// ---------- heading from the minimap arrow ----------

/**
 * The player's arrow in the minimap (north-up, the arrow turns with the camera), as white pixels
 * around its centre, in tenths of a pixel of a 1600-wide screen. Taken from a capture where the
 * compass read 19 degrees.
 */
const ARROW_REF_HEADING = 19
const ARROW_REF: [number, number][] = (() => {
  const raw = [28,-68,18,-58,28,-58,8,-48,18,-48,28,-48,-2,-38,8,-38,18,-38,-12,-28,-2,-28,8,-28,18,-28,28,-28,-22,-18,-12,-18,-2,-18,8,-18,18,-18,28,-18,-32,-8,-22,-8,-12,-8,-2,-8,8,-8,18,-8,28,-8,-42,2,-32,2,-22,2,-12,2,-2,2,8,2,18,2,28,2,-52,12,-42,12,-32,12,-22,12,-12,12,-2,12,8,12,18,12,-52,22,-42,22,-32,22,-22,22,-12,22,-2,22,8,22,18,22,28,22,-42,32,8,32,18,32,28,32,8,42,18,42,8,52,18,52,28,52,28,62]
  const pts: [number, number][] = []
  for (let i = 0; i < raw.length; i += 2) pts.push([raw[i] / 10, raw[i + 1] / 10])
  return pts
})()

/**
 * Her marker's blue pin on the minimap, relative to her arrow (screen pixels, north up): the
 * minimap always shows both, unlike the distance label that slides to the screen edges. The pin's
 * tip is the spot. Null when the pin isn't on the minimap.
 */
export async function findMinimapMarker(): Promise<{ dx: number; dy: number } | null> {
  const { w, h } = screenSize()
  const box = { x: Math.round(w * 0.854), y: Math.round(h * 0.028), w: Math.round(w * 0.13), h: Math.round(h * 0.24) }
  const look = await lookAtScreen({ ...box, jpeg: true, maxSide: box.w, quality: 95 })
  if (!look?.jpeg) return null
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const { width: W, height: H } = image.getSize()
  const bgra = image.toBitmap()
  const k = W / box.w
  const mask = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) {
    const b = bgra[i * 4]
    const g = bgra[i * 4 + 1]
    const r = bgra[i * 4 + 2]
    // The pin's saturated blue; the sea around is lighter and greener
    if (b > 170 && r < 60 && g > 90 && g < 140 && b - g > 70) mask[i] = 1
  }
  const win = Math.max(6, Math.round((14 * w) / 1920 * k))
  let best = { n: 0, x: 0, y: 0 }
  for (let y = 0; y + win < H; y += 2) {
    for (let x = 0; x + win < W; x += 2) {
      let n = 0
      for (let j = 0; j < win; j++) for (let i = 0; i < win; i++) n += mask[(y + j) * W + x + i]
      if (n > best.n) best = { n, x: x + win / 2, y: y + win / 2 }
    }
  }
  if (best.n < win * win * 0.3) return null
  const sx = box.x + best.x / k
  const sy = box.y + best.y / k + (10 * h) / 1080 // body of the pin to its tip
  return { dx: sx - w * MINIMAP_ARROW.x, dy: sy - h * MINIMAP_ARROW.y }
}

/**
 * The densest patch of chest gold on screen (chests shimmer bright gold), screen coordinates, with how
 * many gold pixels it holds. HUD corners are skipped. Null when there's no real patch of it.
 */
export async function findChestGlow(): Promise<{ x: number; y: number; n: number } | null> {
  const { w, h } = screenSize()
  const look = await lookAtScreen({ x: 0, y: 0, w, h, jpeg: true, maxSide: 480, quality: 85 })
  if (!look?.jpeg) return null
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const { width: W, height: H } = image.getSize()
  const bgra = image.toBitmap()
  const mask = new Uint8Array(W * H)
  for (let y = Math.floor(H * 0.12); y < Math.floor(H * 0.85); y++) {
    for (let x = Math.floor(W * 0.05); x < Math.floor(W * 0.95); x++) {
      if (x > W * 0.83 && y < H * 0.3) continue // minimap
      if (x > W * 0.3 && x < W * 0.55 && y > H * 0.45) continue // her own character (a gold backpack once passed for a chest)
      const i = (y * W + x) * 4
      const b = bgra[i]
      const g = bgra[i + 1]
      const r = bgra[i + 2]
      if (r > 210 && g > 150 && g < 235 && b < 90 && r - b > 140) mask[y * W + x] = 1
    }
  }
  const win = Math.max(6, Math.round(W / 40))
  let best = { n: 0, x: 0, y: 0 }
  for (let y = 0; y + win < H; y += 2) {
    for (let x = 0; x + win < W; x += 2) {
      let n = 0
      for (let j = 0; j < win; j++) for (let i = 0; i < win; i++) n += mask[(y + j) * W + x + i]
      if (n > best.n) best = { n, x: x + win / 2, y: y + win / 2 }
    }
  }
  if (best.n < win * win * 0.12) return null
  return { x: Math.round((best.x * w) / W), y: Math.round((best.y * h) / H), n: best.n }
}

/** Where the arrow sits (fractions of the screen) and how far around it to look */
export const MINIMAP_ARROW = { x: 0.917, y: 0.1475, r: 0.018 }

/**
 * Which way the camera looks (0 = north), from the minimap arrow: the reference arrow is turned
 * degree by degree until it lies on the white pixels seen now. No text reading involved, so sky,
 * sand or overlays behind the compass don't matter. Null when the arrow isn't there.
 */
export async function readMinimapHeading(): Promise<{ heading: number; overlap: number } | null> {
  const { w, h } = screenSize()
  const r = Math.round(w * MINIMAP_ARROW.r)
  const box = { x: Math.round(w * MINIMAP_ARROW.x) - r, y: Math.round(h * MINIMAP_ARROW.y) - r, w: r * 2, h: r * 2 }
  const look = await lookAtScreen({ ...box, jpeg: true, maxSide: r * 2, quality: 95 })
  if (!look?.jpeg) return null
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const size = image.getSize()
  const bgra = image.toBitmap()
  const white: [number, number][] = []
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const i = (y * size.width + x) * 4
      const b = bgra[i]
      const g = bgra[i + 1]
      const rr = bgra[i + 2]
      const lo = Math.min(rr, g, b)
      if (lo > 200 && Math.max(rr, g, b) - lo < 35) white.push([x, y])
    }
  }
  // The reference was 62 pixels on a 1600-wide screen; scaled by area
  const k = (w / 1600) * (size.width / (r * 2))
  if (white.length < 20 * k * k || white.length > 160 * k * k) return null
  const mx = white.reduce((s, p) => s + p[0], 0) / white.length
  const my = white.reduce((s, p) => s + p[1], 0) / white.length
  const seen = new Set<string>()
  for (const [x, y] of white) {
    const qx = Math.round(x - mx)
    const qy = Math.round(y - my)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) seen.add(`${qx + dx},${qy + dy}`)
  }
  const scores: number[] = []
  for (let deg = 0; deg < 360; deg += 2) {
    const a = (deg * Math.PI) / 180
    const c = Math.cos(a)
    const s = Math.sin(a)
    let hit = 0
    for (const [x, y] of ARROW_REF) {
      const sx = x * k
      const sy = y * k
      if (seen.has(`${Math.round(sx * c - sy * s)},${Math.round(sx * s + sy * c)}`)) hit++
    }
    scores.push(hit / ARROW_REF.length)
  }
  // Several angles tie at the top: the middle of the longest run of them is the answer
  const best = Math.max(...scores)
  if (best < 0.8) return null
  let runStart = -1
  let bestRun = { start: 0, len: 0 }
  for (let i = 0; i < scores.length * 2; i++) {
    const top = scores[i % scores.length] >= best - 0.02
    if (top && runStart < 0) runStart = i
    if ((!top || i === scores.length * 2 - 1) && runStart >= 0) {
      const len = i - runStart
      if (len > bestRun.len && len <= scores.length) bestRun = { start: runStart, len }
      runStart = -1
    }
  }
  const rot = ((bestRun.start + (bestRun.len - 1) / 2) * 2) % 360
  return { heading: (ARROW_REF_HEADING + rot) % 360, overlap: best }
}

/**
 * Her arrow on the open map (the same arrow as in the minimap, a bit bigger): where she is and which
 * way the camera faces. White blobs of the map area are matched against the reference arrow turned
 * and scaled; text labels and marker pins don't fit the shape as well. Best candidates first.
 */
export async function findPlayerArrowOnMap(avoid: { x: number; y: number; r: number }[] = []): Promise<{ x: number; y: number; heading: number; iou: number }[]> {
  const { w, h } = screenSize()
  const box = { x: Math.round(w * 0.3), y: Math.round(h * 0.15), w: Math.round(w * 0.42), h: Math.round(h * 0.78) }
  const look = await lookAtScreen({ ...box, jpeg: true, maxSide: Math.max(box.w, box.h), quality: 92 })
  if (!look?.jpeg) return []
  const image = nativeImage.createFromBuffer(Buffer.from(look.jpeg, 'base64'))
  const size = image.getSize()
  const bgra = image.toBitmap()
  const scale = box.w / size.width
  const white = new Uint8Array(size.width * size.height)
  for (let i = 0; i < white.length; i++) {
    const b = bgra[i * 4]
    const g = bgra[i * 4 + 1]
    const r = bgra[i * 4 + 2]
    const lo = Math.min(r, g, b)
    if (lo > 205 && Math.max(r, g, b) - lo < 35) white[i] = 1
  }
  // Connected blobs of white
  const seen = new Uint8Array(white.length)
  const k0 = w / 1600 / scale
  const minPx = Math.round(30 * k0 * k0)
  const maxPx = Math.round(700 * k0 * k0)
  const out: { x: number; y: number; heading: number; iou: number }[] = []
  for (let start = 0; start < white.length; start++) {
    if (!white[start] || seen[start]) continue
    const stack = [start]
    seen[start] = 1
    const pts: number[] = []
    while (stack.length) {
      const p = stack.pop()!
      pts.push(p)
      const x = p % size.width
      const y = (p - x) / size.width
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= size.width || ny >= size.height) continue
        const n = ny * size.width + nx
        if (white[n] && !seen[n]) {
          seen[n] = 1
          stack.push(n)
        }
      }
    }
    if (pts.length < minPx || pts.length > maxPx) continue
    let mx = 0
    let my = 0
    for (const p of pts) {
      mx += p % size.width
      my += Math.floor(p / size.width)
    }
    mx /= pts.length
    my /= pts.length
    const sx = box.x + mx * scale
    const sy = box.y + my * scale
    if (avoid.some((a) => Math.hypot(sx - a.x, sy - a.y) < a.r)) continue
    const obs = new Set<string>()
    for (const p of pts) obs.add(`${Math.round((p % size.width) - mx)},${Math.round(Math.floor(p / size.width) - my)}`)
    let best = { iou: 0, deg: 0 }
    for (const ks of [1.2, 1.5, 1.8, 2.1]) {
      const k = ks * k0
      for (let deg = 0; deg < 360; deg += 4) {
        const a = (deg * Math.PI) / 180
        const c = Math.cos(a)
        const s = Math.sin(a)
        const tpl = new Set<string>()
        for (const [x, y] of ARROW_REF) {
          const tx = Math.round((x * c - y * s) * k)
          const ty = Math.round((x * s + y * c) * k)
          if (k > 1.3) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) tpl.add(`${tx + dx},${ty + dy}`)
          else tpl.add(`${tx},${ty}`)
        }
        let inter = 0
        for (const q of obs) if (tpl.has(q)) inter++
        const iou = inter / (obs.size + tpl.size - inter)
        if (iou > best.iou) best = { iou, deg }
      }
    }
    out.push({ x: Math.round(sx), y: Math.round(sy), heading: (ARROW_REF_HEADING + best.deg) % 360, iou: Math.round(best.iou * 100) / 100 })
  }
  return out.sort((a, b) => b.iou - a.iou)
}

/** Height while falling: on this HUD a "854 m" label rides a bar on the left edge */
export async function readAltitudeLeft(lang?: string): Promise<number | null> {
  const { w, h } = screenSize()
  const lines = await readText({ x: 0, y: Math.round(h * 0.2), w: Math.round(w * 0.09), h: Math.round(h * 0.78) }, lang)
  for (const line of lines || []) {
    const m = line.text.replace(/\s+/g, '').toLowerCase().replace(/o/g, '0').match(/^(\d{1,4})m$/)
    if (m) return Number(m[1])
  }
  return null
}
