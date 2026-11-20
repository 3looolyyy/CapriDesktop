/**
 * A recorded chest route: what the player pressed and how they moved the mouse, from the start
 * point (standing on the map marker, facing a known way) to the last chest.
 *
 * It's cut in one piece per chest. Small errors add up during a replay (lag, a bump, a metre off at
 * the start), so at every chest she faces the way the player faced, finds the chest's prompt and
 * opens it herself; the next piece starts from there and an error never carries over.
 */

import * as fs from 'fs'
import * as path from 'path'
import { routesDir } from './fortnite-config'
import type { MapTemplate } from './fortnite-vision'

export interface RecordedSegment {
  /** Events with times from the start of this piece: "t,K,scan,1;t,M,dx,dy;..." */
  data: string
  /** Ends at a chest: the way the player faced while opening it (null when the compass couldn't be read) */
  chest: { heading: number | null } | null
}

export interface RecordedRoute {
  version: 1
  recordedAt: string
  /** Which way the player faced when the recording started */
  anchorHeading: number | null
  /** The map around the start point, to find it again on the bus without reading names */
  mapTemplate?: MapTemplate | null
  /** The start point on the map zoomed in (her arrow at the centre): for dropping the marker exactly */
  fineTemplate?: MapTemplate | null
  durationMs: number
  segments: RecordedSegment[]
}

/** A chest the player opened while recording: when they pressed the interact key, and which way they faced */
export interface ChestMark {
  t: number
  heading: number | null
}

// Set-1 scan codes of the keys a config can name (the worker has the same table)
const SCAN: Record<string, number> = {
  esc: 0x01, '1': 0x02, '2': 0x03, '3': 0x04, '4': 0x05, '5': 0x06, '6': 0x07, '7': 0x08, '8': 0x09, '9': 0x0a, '0': 0x0b,
  tab: 0x0f, q: 0x10, w: 0x11, e: 0x12, r: 0x13, t: 0x14, y: 0x15, u: 0x16, i: 0x17, o: 0x18, p: 0x19, enter: 0x1c, ctrl: 0x1d,
  a: 0x1e, s: 0x1f, d: 0x20, f: 0x21, g: 0x22, h: 0x23, j: 0x24, k: 0x25, l: 0x26, shift: 0x2a, z: 0x2c, x: 0x2d, c: 0x2e,
  v: 0x2f, b: 0x30, n: 0x31, m: 0x32, alt: 0x38, space: 0x39
}

export function scanCode(key: string): number {
  return SCAN[key.toLowerCase()] ?? -1
}

interface Ev {
  t: number
  kind: string
  a: string
  b: string
}

function parse(data: string): Ev[] {
  return data
    .split(';')
    .filter(Boolean)
    .map((item) => {
      const [t, kind, a = '', b = ''] = item.split(',')
      return { t: Number(t), kind, a, b }
    })
    .filter((e) => Number.isFinite(e.t))
}

function encode(events: Ev[]): string {
  return events.map((e) => (e.kind === 'W' ? `${e.t},W,${e.a}` : `${e.t},${e.kind},${e.a},${e.b}`)).join(';')
}

/**
 * Chests from the recording itself: every hold of the interact key long enough to open a chest.
 * Merged with the ones seen live (prompt on screen), which also carry the heading.
 */
export function chestHolds(data: string, interactKey: string, minHoldMs = 450): number[] {
  const code = String(scanCode(interactKey))
  const holds: number[] = []
  let downAt = -1
  for (const e of parse(data)) {
    if (e.kind !== 'K' || e.a !== code) continue
    if (e.b === '1') downAt = e.t
    else if (downAt >= 0) {
      if (e.t - downAt >= minHoldMs) holds.push(downAt)
      downAt = -1
    }
  }
  return holds
}

/** The interact key press closest before `t` (a live sighting comes a moment after the press) */
function pressBefore(data: string, interactKey: string, t: number): number {
  const code = String(scanCode(interactKey))
  let best = -1
  for (const e of parse(data)) if (e.kind === 'K' && e.a === code && e.b === '1' && e.t <= t + 50) best = e.t
  return best >= 0 ? best : t
}

/**
 * Cuts the recording at each chest. The interact key is taken out (she opens the chests herself),
 * and keys held across a cut are let go at the end of one piece and pressed again at the start of
 * the next, so a piece never leaves a key down.
 */
export function buildRecordedRoute(data: string, marks: ChestMark[], anchorHeading: number | null, interactKey: string, mapTemplate: MapTemplate | null = null): RecordedRoute {
  const interact = String(scanCode(interactKey))
  // Chests: the live ones (exact heading) plus long holds the live check missed
  const live = marks.map((m) => ({ t: pressBefore(data, interactKey, m.t), heading: m.heading }))
  const chests = [...live]
  for (const t of chestHolds(data, interactKey)) if (!chests.some((c) => Math.abs(c.t - t) < 1500)) chests.push({ t, heading: null })
  chests.sort((a, b) => a.t - b.t)
  // Two marks for one chest (held long, seen twice): keep the first
  const cuts = chests.filter((c, i) => i === 0 || c.t - chests[i - 1].t > 1500)

  // Only the chest presses come out (she opens those herself); a tap on a door stays in
  const cutTimes = cuts.map((c) => c.t)
  let skipUp = false
  const events = parse(data).filter((e) => {
    if (e.kind !== 'K' || e.a !== interact) return true
    if (e.b === '1' && cutTimes.some((t) => Math.abs(t - e.t) <= 60)) {
      skipUp = true
      return false
    }
    if (e.b === '0' && skipUp) {
      skipUp = false
      return false
    }
    return true
  })
  const durationMs = events.length ? events[events.length - 1].t : 0
  const segments: RecordedSegment[] = []
  const keysDown = new Set<string>()
  const buttonsDown = new Set<string>()
  let i = 0
  let start = 0
  const bounds = [...cuts.map((c) => c.t), Infinity]
  bounds.forEach((end, n) => {
    const piece: Ev[] = []
    // What was held when this piece starts is pressed again at its start
    for (const k of keysDown) piece.push({ t: 0, kind: 'K', a: k, b: '1' })
    for (const btn of buttonsDown) piece.push({ t: 0, kind: 'B', a: btn, b: '1' })
    while (i < events.length && events[i].t < end) {
      const e = events[i++]
      piece.push({ ...e, t: Math.max(0, e.t - start) })
      if (e.kind === 'K') e.b === '1' ? keysDown.add(e.a) : keysDown.delete(e.a)
      if (e.kind === 'B') e.b === '1' ? buttonsDown.add(e.a) : buttonsDown.delete(e.a)
    }
    if (end !== Infinity) {
      // Let go of everything at the cut: she stops to open the chest
      const t = Math.max(0, end - start)
      for (const k of keysDown) piece.push({ t, kind: 'K', a: k, b: '0' })
      for (const btn of buttonsDown) piece.push({ t, kind: 'B', a: btn, b: '0' })
      segments.push({ data: encode(piece), chest: { heading: cuts[n].heading } })
      start = end
    } else if (piece.length) {
      segments.push({ data: encode(piece), chest: null })
    }
  })
  return { version: 1, recordedAt: new Date().toISOString(), anchorHeading, mapTemplate, durationMs, segments }
}

function fileName(routeName: string): string {
  const slug = routeName
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  return `${slug || 'recorrido'}.json`
}

export function saveRecordedRoute(routeName: string, route: RecordedRoute): string {
  const name = fileName(routeName)
  fs.writeFileSync(path.join(routesDir(), name), JSON.stringify(route), 'utf8')
  return name
}

export function loadRecordedRoute(file: string): RecordedRoute | null {
  try {
    const route = JSON.parse(fs.readFileSync(path.join(routesDir(), path.basename(file)), 'utf8')) as RecordedRoute
    return Array.isArray(route.segments) ? route : null
  } catch (err) {
    console.warn('[Fortnite] Could not read the recorded route:', (err as Error).message)
    return null
  }
}
