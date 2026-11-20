/**
 * What Capri knows about Fortnite: keys, the words she looks for on screen, the landing spots and the
 * chest routes. Lives in userData/fortnite-config.json (seeded from assets/fortnite on first use) so
 * routes can be edited by hand without a new build; the chest count lives next to it.
 */

import * as fs from 'fs'
import * as path from 'path'
import { app } from 'electron'
import { assetPath } from '../app-paths'

export type RouteStep =
  | { do: 'walk'; ms: number; keys?: string[]; sprint?: boolean }
  | { do: 'turn'; deg: number }
  | { do: 'look'; deg: number }
  | { do: 'jump' }
  | { do: 'wait'; ms: number }
  | { do: 'tap'; key: string; ms?: number }
  | { do: 'chest'; holdMs?: number }

export interface FortniteRoute {
  name: string
  /** The place's name as the map shows it; she reads the map to find it */
  poi: string
  /** Nudge from the label to the real landing spot, as a fraction of the map's height (+x right, +y down) */
  poiOffset?: { x: number; y: number }
  note?: string
  /** Steps written by hand (used when there is no recording) */
  steps?: RouteStep[]
  /** Size of the recorded map piece on the zoomed-out map, last time it was found (tiny sizes match anything) */
  mapZoom?: number
  /** Where the place is on the screen with the map all the way out, last time it was found clearly */
  mapSpot?: { x: number; y: number }
  /** Where the route starts as a fraction of the island's box on the zoomed-out map (the box moves
   * from match to match, the island inside it doesn't) */
  islandSpot?: { x: number; y: number }
  /** A recording of the player doing the route (file in userData/fortnite-routes) */
  recording?: string
}

export interface FortniteConfig {
  processName: string
  keys: { forward: string; back: string; left: string; right: string; jump: string; interact: string; map: string; menu: string; sprint: string }
  mapMarkerButton: 'left' | 'right'
  /** Wheel notches down that take the map all the way out */
  mapZoomOutNotches: number
  /** Mouse counts that turn the camera one degree; depends on the in-game sensitivity */
  countsPerDegree: number
  markerColor: { r: number; g: number; b: number; tolerance: number }
  words: { play: string[]; bus: string[]; inMatch?: string[]; leave: string[]; confirm: string[]; eliminated: string[]; chest: string[]; goal: string[] }
  /** Compass bar, as fractions of the screen */
  compassRegion: { x: number; y: number; w: number; h: number }
  /** Metres from the marker that count as standing on the start of a recorded route */
  anchorDistance: number
  busJumpDistance: number
  busMaxMs: number
  arriveDistance: number
  glideMaxMs: number
  landWaitMs: number
  chestHoldMs: number
  stopOnGoal: boolean
  /** 0 = keep playing until told to stop */
  maxMatches: number
  activeRoute: string
  routes: FortniteRoute[]
}

export interface FortniteStats {
  chestsTotal: number
  matches: number
  goalsFound: number
}

function dataFile(name: string): string {
  return path.join(app.getPath('userData'), name)
}

export function loadFortniteConfig(): FortniteConfig {
  const file = dataFile('fortnite-config.json')
  const bundled = JSON.parse(fs.readFileSync(assetPath('fortnite', 'fortnite-config.json'), 'utf8')) as FortniteConfig
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify(bundled, null, 2), 'utf8')
    return bundled
  }
  try {
    const mine = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<FortniteConfig>
    // Settings added in later versions take the bundled value until the user sets them
    return { ...bundled, ...mine, keys: { ...bundled.keys, ...mine.keys }, words: { ...bundled.words, ...mine.words }, markerColor: { ...bundled.markerColor, ...mine.markerColor }, compassRegion: { ...bundled.compassRegion, ...mine.compassRegion } }
  } catch (err) {
    console.warn('[Fortnite] fortnite-config.json is not valid JSON, using the defaults:', (err as Error).message)
    return bundled
  }
}

export function fortniteConfigPath(): string {
  return dataFile('fortnite-config.json')
}

export function saveFortniteConfig(config: FortniteConfig): void {
  fs.writeFileSync(dataFile('fortnite-config.json'), JSON.stringify(config, null, 2), 'utf8')
}

export function loadFortniteStats(): FortniteStats {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile('fortnite-stats.json'), 'utf8')) as Partial<FortniteStats>
    return { chestsTotal: Number(raw.chestsTotal) || 0, matches: Number(raw.matches) || 0, goalsFound: Number(raw.goalsFound) || 0 }
  } catch {
    return { chestsTotal: 0, matches: 0, goalsFound: 0 }
  }
}

export function saveFortniteStats(stats: FortniteStats): void {
  try {
    fs.writeFileSync(dataFile('fortnite-stats.json'), JSON.stringify(stats, null, 2), 'utf8')
  } catch (err) {
    console.warn('[Fortnite] Could not save the chest count:', (err as Error).message)
  }
}

export function routesDir(): string {
  const dir = dataFile('fortnite-routes')
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}
