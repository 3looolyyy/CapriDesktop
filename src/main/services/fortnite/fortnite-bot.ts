/**
 * Fortnite Capri: she plays Fortnite on her own. One loop per match:
 *
 *   lobby   -> clicks "Jugar" and waits for the Battle Bus
 *   bus     -> opens the map, finds the route's place by its name, drops a marker there and jumps
 *              when the marker is closest
 *   glide   -> flies towards the marker (its colour on screen) until it's a few metres away
 *   route   -> walks the recorded chest route; a chest is opened only when its prompt is on screen,
 *              and every chest opened adds one to the count
 *   leave   -> leaves the match and goes back to the lobby, and starts again
 *
 * Input only goes to Fortnite: when another window is in front she lets go of everything and waits.
 * F8 stops her at once, wherever the focus is.
 */

import { consciousnessService } from '../consciousness-service'
import { fortniteInput } from './fortnite-input'
import { lookAtScreen } from '../screen-worker'
import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { cutMapTemplate, findMapTemplateAnyZoom, findMarker, findMarkerText, findMover, readAltitude, mapBearing, changedPixelsNear, newColourNear, findNameLike, findOnScreen, findWords, grabGray, headingDelta, markerOnMap, readHeading, readText, screenSize, type MapTemplate, type Rect } from './fortnite-vision'
import { loadFortniteConfig, loadFortniteStats, saveFortniteConfig, saveFortniteStats, type FortniteConfig, type FortniteRoute, type FortniteStats, type RouteStep } from './fortnite-config'
import { buildRecordedRoute, loadRecordedRoute, saveRecordedRoute, type ChestMark, type RecordedRoute } from './fortnite-recording'

class Stopped extends Error {}
class Eliminated extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** What she measured on the map at the start point */
interface MapReading {
  template: MapTemplate | null
  /** From the place's name to the marker, as a fraction of the screen height (when the name could be read) */
  poiOffset: { x: number; y: number } | null
}

export type FortnitePhase = 'idle' | 'lobby' | 'bus' | 'glide' | 'anchor' | 'route' | 'leave' | 'watching' | 'recording'

class FortniteBot {
  private speak: (text: string) => void = () => {}
  private stopped = true
  private phase: FortnitePhase = 'idle'
  private config!: FortniteConfig
  private stats: FortniteStats = loadFortniteStats()
  /** Chests opened since she was told to play (or to count) */
  private sessionChests = 0
  private sessionMatches = 0
  private pausedForFocus = false
  private watchTimer: NodeJS.Timeout | null = null
  /** "Grabá un recorrido en X": waiting for F9 */
  private armed: { name: string; poi: string } | null = null
  private recordingState: { name: string; poi: string; map: MapReading; anchorHeading: number | null; marks: ChestMark[]; timer: NodeJS.Timeout } | null = null
  private recordBusy = false
  /** Compass bearing from where she jumped to the place, read off the map */
  private jumpBearing: number | null = null
  /** The marker really went on the map this match (checked on screen) */
  private markerPlaced = false
  /** Where the marker is on the zoomed-out map, and how far the bus was from it when she jumped */
  private mapTarget: { x: number; y: number } | null = null
  private jumpDistancePx = 0
  /** The bus's last place on the map and its speed (px/ms), to tell it apart from her own icon */
  private busMotion: { x: number; y: number; at: number; vx: number; vy: number } | null = null
  /** This match's marker colour, taken from the map when she placed it (it changes from match to match) */
  private matchMarkerColor: { r: number; g: number; b: number; tolerance: number } | null = null

  constructor() {
    fortniteInput.onAbort(() => {
      if (this.phase === 'idle') return
      this.log('F8: stopping')
      this.stop()
      this.speak(this.es ? '[happy] F8. Suelto todo, es tuyo.' : "[happy] F8. Letting go, it's yours.")
    })
    fortniteInput.onHotkey((key) => {
      if (key !== 'f9' || this.recordBusy) return
      if (this.recordingState) void this.finishRecording()
      else if (this.armed) void this.beginRecording()
    })
  }

  public setSpeaker(fn: (text: string) => void): void {
    this.speak = fn
  }

  private get es(): boolean {
    return consciousnessService.getPreferredLanguage() === 'es'
  }

  private get lang(): string {
    return this.es ? 'es' : 'en'
  }

  public get running(): boolean {
    return !this.stopped
  }

  public get currentPhase(): FortnitePhase {
    return this.phase
  }

  // ---------- chest count ----------

  public get chests(): { session: number; total: number; matches: number; sessionMatches: number; goals: number } {
    return { session: this.sessionChests, total: this.stats.chestsTotal, matches: this.stats.matches, sessionMatches: this.sessionMatches, goals: this.stats.goalsFound }
  }

  public addChests(n = 1): void {
    this.sessionChests = Math.max(0, this.sessionChests + n)
    this.stats.chestsTotal = Math.max(0, this.stats.chestsTotal + n)
    saveFortniteStats(this.stats)
  }

  public resetChests(): void {
    this.sessionChests = 0
    this.sessionMatches = 0
    this.stats = { chestsTotal: 0, matches: 0, goalsFound: 0 }
    saveFortniteStats(this.stats)
  }

  // ---------- control ----------

  /** Starts the match loop. A reason when it can't start */
  public async start(routeName?: string): Promise<{ ok: boolean; reason?: string; route?: FortniteRoute }> {
    if (process.platform !== 'win32') return { ok: false, reason: 'windows' }
    this.config = loadFortniteConfig()
    const route = this.pickRoute(routeName)
    if (!route) return { ok: false, reason: 'route' }
    if (!(await fortniteInput.available())) return { ok: false, reason: 'input' }
    if (!(await fortniteInput.focus(this.config.processName))) return { ok: false, reason: 'game' }
    this.stopWatching()
    this.stopped = false
    this.sessionChests = 0
    this.sessionMatches = 0
    void this.loop(route)
    return { ok: true, route }
  }

  public stop(): void {
    this.stopped = true
    this.phase = 'idle'
    this.stopWatching()
    void fortniteInput.playStop()
    void fortniteInput.releaseAll()
  }

  public routeNames(): string[] {
    return (this.config || loadFortniteConfig()).routes.map((r) => r.name)
  }

  private pickRoute(name?: string): FortniteRoute | null {
    const routes = this.config.routes || []
    const norm = (s: string): string => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim()
    if (name) {
      const wanted = norm(name)
      const hit = routes.find((r) => norm(r.name) === wanted || norm(r.poi) === wanted) || routes.find((r) => norm(r.name).includes(wanted) || norm(r.poi).includes(wanted))
      if (hit) return hit
    }
    return routes.find((r) => r.name === this.config.activeRoute) || routes[0] || null
  }

  private check(): void {
    if (this.stopped) throw new Stopped()
  }

  private async wait(ms: number): Promise<void> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      this.check()
      await sleep(Math.min(200, until - Date.now()))
    }
    this.check()
  }

  /** Waits until Fortnite is the window in front; input never goes anywhere else */
  private async ensureFocus(): Promise<void> {
    for (;;) {
      this.check()
      const fg = await fortniteInput.foreground()
      if (fg.toLowerCase() === this.config.processName.toLowerCase()) {
        if (this.pausedForFocus) {
          this.pausedForFocus = false
          this.speak(this.es ? '[happy] Volvió Fortnite, sigo.' : '[happy] Fortnite is back, carrying on.')
        }
        return
      }
      if (!this.pausedForFocus) {
        this.pausedForFocus = true
        await fortniteInput.releaseAll()
        this.speak(this.es ? '[curious] Saliste de Fortnite. Espero a que vuelvas para no tocar otra ventana.' : "[curious] You left Fortnite. I'll wait so I don't type into another window.")
      }
      await sleep(1000)
    }
  }

  private async key(key: string, down: boolean): Promise<void> {
    await this.ensureFocus()
    await fortniteInput.key(key, down)
  }

  private async tap(key: string, ms = 80): Promise<void> {
    await this.ensureFocus()
    await fortniteInput.tap(key, ms)
  }

  private async turn(deg: number, pitchDeg = 0): Promise<void> {
    await this.ensureFocus()
    await fortniteInput.move(deg * this.config.countsPerDegree, pitchDeg * this.config.countsPerDegree)
  }

  // ---------- the loop ----------

  private async loop(route: FortniteRoute): Promise<void> {
    try {
      for (;;) {
        try {
          await this.lobby()
          await this.bus(route)
          await this.glide()
          await this.runRoute(route)
          await this.leave()
        } catch (err) {
          // Eliminated: the next lobby() clicks back to the lobby and the loop carries on
          if (!(err instanceof Eliminated)) throw err
        }
        this.sessionMatches++
        this.stats.matches++
        saveFortniteStats(this.stats)
        this.speak(
          this.es
            ? `[happy] Partida ${this.sessionMatches} lista: llevo ${this.sessionChests} cofres. Busco otra.`
            : `[happy] Match ${this.sessionMatches} done: ${this.sessionChests} chests so far. Finding another.`
        )
        if (this.config.maxMatches > 0 && this.sessionMatches >= this.config.maxMatches) {
          this.speak(this.es ? `[happy] Terminé las ${this.sessionMatches} partidas. Cofres: ${this.sessionChests}.` : `[happy] Done with ${this.sessionMatches} matches. Chests: ${this.sessionChests}.`)
          break
        }
      }
    } catch (err) {
      if (!(err instanceof Stopped)) {
        console.error('[Fortnite] Loop failed:', err)
        this.speak(this.es ? '[sad] Algo salió mal en Fortnite y frené. Fijate la consola.' : '[sad] Something went wrong in Fortnite, so I stopped. Check the console.')
      }
    } finally {
      await fortniteInput.releaseAll()
      this.stopped = true
      this.phase = 'idle'
    }
  }

  /** In the lobby: "Jugar" and wait for the bus. If a match is already going, goes straight on */
  private async lobby(): Promise<void> {
    this.phase = 'lobby'
    const started = Date.now()
    let clickedAt = 0
    for (;;) {
      await this.ensureFocus()
      const lines = await readText(undefined, this.lang)
      // In the match: the bus prompt, or the match HUD (custom islands have no "Jump" prompt)
      if (findWords(lines, this.config.words.bus) || findWords(lines, this.config.words.inMatch || [])) return
      const play = findWords(lines, this.config.words.play)
      if (play && Date.now() - clickedAt > 20000) {
        await fortniteInput.click(play.x + play.w / 2, play.y + play.h / 2)
        clickedAt = Date.now()
        this.log('Clicked Play')
      }
      // Eliminated / end screen left over from before
      const back = findWords(lines, this.config.words.eliminated)
      if (back && !play) await fortniteInput.click(back.x + back.w / 2, back.y + back.h / 2)
      if (Date.now() - started > 8 * 60_000) {
        this.speak(this.es ? '[curious] Hace 8 minutos que no encuentro partida. Sigo intentando.' : "[curious] 8 minutes and still no match. I'll keep trying.")
        return this.lobby()
      }
      await this.wait(1500)
    }
  }

  /**
   * On the bus, with the map open the whole ride: the marker goes on the route's place (found by
   * picture), the bus is whatever moves on the map, and she jumps when the bus stops getting closer
   * to the place. The bus comes in from a different side every match; the map is always the same.
   */
  private async bus(route: FortniteRoute): Promise<void> {
    this.phase = 'bus'
    this.jumpBearing = null
    this.jumpDistancePx = 0
    this.mapTarget = null
    this.busMotion = null
    this.matchMarkerColor = null
    await this.wait(1500)
    await this.tap(this.config.keys.map)
    await this.wait(1300)
    await this.zoomOutMap()
    const target = await this.markOnOpenMap(route)
    this.markerPlaced = !!target?.placed
    if (target && !target.placed) {
      this.speak(this.es ? '[curious] Encontré el lugar pero no pude poner el marcador. Voy igual, guiándome por el mapa y la brújula.' : "[curious] Found the place but couldn't drop the marker. Going anyway, by map and compass.")
    }
    if (!target) this.speak(this.es ? `[curious] No encontré "${route.poi}" en el mapa. Salto igual y hago el recorrido donde caiga.` : `[curious] I couldn't find "${route.poi}" on the map. Jumping anyway.`)
    const { w } = screenSize()
    const track: { x: number; y: number; d: number; ms: number }[] = []
    let lastShot: Awaited<ReturnType<typeof grabGray>> = null
    if (target) {
      const started = Date.now()
      let prev = await grabGray(this.config.markerColor)
      let last: { x: number; y: number } | null = null
      let best = Infinity
      let rising = 0
      while (Date.now() - started < this.config.busMaxMs) {
        await this.wait(700)
        const cur = await grabGray(this.config.markerColor)
        if (!cur || !prev) {
          prev = cur
          continue
        }
        lastShot = cur
        const mover = findMover(prev, cur)
        prev = cur
        if (!mover) continue
        // The marker just placed may pulse; that isn't the bus
        if (Math.hypot(mover.x - target.x, mover.y - target.y) < w * 0.02) continue
        // A jump across the map is noise, not the bus
        if (last && Math.hypot(mover.x - last.x, mover.y - last.y) > w * 0.1) {
          last = mover
          continue
        }
        // Once its course is known, something off it is another icon (supply drops, bosses...)
        if (track.length >= 3) {
          const a = track[track.length - 2]
          const b = track[track.length - 1]
          const px = b.x + (b.x - a.x)
          const py = b.y + (b.y - a.y)
          if (Math.hypot(mover.x - px, mover.y - py) > w * 0.03) {
            this.log('Bus track: ignoring something off the course at', { x: mover.x, y: mover.y })
            continue
          }
        }
        last = mover
        const d = Math.hypot(mover.x - target.x, mover.y - target.y)
        track.push({ x: mover.x, y: mover.y, d: Math.round(d), ms: Date.now() - started })
        if (d < best) {
          best = d
          rising = 0
        } else if (d > best + w * 0.012) rising++
        else rising = 0
        // Closest it gets: it was coming nearer and now it's moving away (or it's right over it)
        if (track.length >= 4 && (rising >= 3 || d < w * 0.03)) break
      }
      if (last) {
        this.jumpBearing = mapBearing(last, target)
        this.jumpDistancePx = Math.hypot(last.x - target.x, last.y - target.y)
      }
      this.mapTarget = target
      if (track.length >= 2) {
        const a = track[0]
        const b = track[track.length - 1]
        const dt = Math.max(1, b.ms - a.ms)
        this.busMotion = { x: b.x, y: b.y, at: Date.now(), vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt }
      }
      this.log('Bus track:', track.slice(-6), 'jump bearing', this.jumpBearing, 'marker placed', this.markerPlaced)
      if (lastShot) this.saveDebug('bus-track', lastShot.jpeg, { target, track, jumpBearing: this.jumpBearing, markerPlaced: this.markerPlaced })
    }
    await this.tap(this.config.keys.map)
    await this.wait(300)
    // Once: a second press in the air opens the glider, and then she floats down slowly
    await this.tap(this.config.keys.jump)
    this.log('Jumped')
  }

  /**
   * The map all the way out (the whole island), like it opens on the bus. The map remembers its zoom
   * during a match, so it's always set before looking: a picture cut at one zoom isn't found at another.
   */
  private async zoomOutMap(): Promise<void> {
    const { w, h } = screenSize()
    await fortniteInput.wheel(-this.config.mapZoomOutNotches, w / 2, h / 2)
    await sleep(700)
  }

  /** With the map open: finds the route's place and drops the marker there. The point, or null */
  private async markOnOpenMap(route: FortniteRoute): Promise<{ x: number; y: number; placed: boolean } | null> {
    const template = route.recording ? loadRecordedRoute(route.recording)?.mapTemplate || null : null
    if (!template && !route.poi.trim()) return null
    let spot: { x: number; y: number } | null = null
    // By picture first: the piece of map recorded around the start point
    if (template) {
      const shot = await grabGray(this.config.markerColor, template.shotWidth)
      const found = shot ? findMapTemplateAnyZoom(shot, template) : null
      this.log('Map picture match:', found)
      if (found && found.score >= 0.7) spot = found
      else if (shot) this.saveDebug('map-bus', shot.jpeg, { found })
    }
    // Then by the place's name
    if (!spot && route.poi.trim()) {
      const { h } = screenSize()
      const label = await this.findPlaceName(route.poi)
      if (label) spot = { x: label.x + label.w / 2 + (route.poiOffset?.x || 0) * h, y: label.y + label.h / 2 + (route.poiOffset?.y || 0) * h }
    }
    if (!spot) return null
    return { ...spot, placed: await this.placeMarker(spot) }
  }

  /**
   * Drops the marker at a point of the open map and checks on screen that it's there. If not: a nudge
   * of the pointer (so the game takes its new place) and a longer press, then the other button.
   */
  private async placeMarker(spot: { x: number; y: number }): Promise<boolean> {
    const { w } = screenSize()
    const other = this.config.mapMarkerButton === 'right' ? 'left' : 'right'
    const tries: { button: 'left' | 'right'; nudge: boolean; hold: number }[] = [
      { button: this.config.mapMarkerButton, nudge: false, hold: 70 },
      { button: this.config.mapMarkerButton, nudge: true, hold: 220 },
      { button: other, nudge: true, hold: 220 }
    ]
    for (const [i, t] of tries.entries()) {
      const before = await grabGray(this.config.markerColor)
      await this.ensureFocus()
      if (t.nudge) {
        await fortniteInput.click(spot.x, spot.y, t.button) // puts the pointer there (and clicks once)
        await fortniteInput.move(4, 0, 2)
        await sleep(80)
        await fortniteInput.move(-4, 0, 2)
        await sleep(120)
        await fortniteInput.button(t.button, true)
        await sleep(t.hold)
        await fortniteInput.button(t.button, false)
      } else {
        await fortniteInput.click(spot.x, spot.y, t.button)
      }
      await this.wait(700)
      const shot = await grabGray(this.config.markerColor)
      // Its colour changes from match to match (blue, white...): what changed around the spot is the marker
      const near = shot && before ? changedPixelsNear(before, shot, spot.x, spot.y, w * 0.02) : 0
      this.log('Marker try', i + 1, t, 'marker pixels near the spot:', near)
      if (near >= 12) {
        const colour = shot && before ? newColourNear(before, shot, spot.x, spot.y, w * 0.02) : null
        if (colour) this.matchMarkerColor = { ...colour, tolerance: this.config.markerColor.tolerance }
        this.log('Marker colour this match:', this.matchMarkerColor)
        if (t.button !== this.config.mapMarkerButton) this.log('The marker goes with the', t.button, 'button here')
        return true
      }
      if (i === tries.length - 1 && shot) this.saveDebug('marker-failed', shot.jpeg, { spot, tries })
    }
    return false
  }

  /** Logs to the console and to fortnite-debug/fortnite.log, so a match can be looked at afterwards */
  private log(...parts: unknown[]): void {
    console.log('[Fortnite]', ...parts)
    try {
      const dir = path.join(app.getPath('userData'), 'fortnite-debug')
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      const text = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')
      fs.appendFileSync(path.join(dir, 'fortnite.log'), `${new Date().toISOString()} ${text}\n`, 'utf8')
    } catch {}
  }

  /** The place's name on the open map, allowing for OCR misreading a letter or two */
  private async findPlaceName(poi: string): Promise<{ x: number; y: number; w: number; h: number } | null> {
    const { w, h } = screenSize()
    const mapRegion: Rect = { x: Math.round(w * 0.15), y: 0, w: Math.round(w * 0.7), h }
    const lines = await readText(mapRegion, this.lang)
    const hit = findWords(lines, [poi]) || findNameLike(lines, poi)
    if (!hit) this.saveDebug('map-name', null, { poi, lines: (lines || []).map((l) => l.text) })
    return hit
  }

  /** When something on screen couldn't be found: the picture and what she read, for looking at later */
  private saveDebug(tag: string, jpeg: string | null, info: unknown): void {
    try {
      const dir = path.join(app.getPath('userData'), 'fortnite-debug')
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      if (jpeg) fs.writeFileSync(path.join(dir, `${stamp}-${tag}.jpg`), Buffer.from(jpeg, 'base64'))
      fs.writeFileSync(path.join(dir, `${stamp}-${tag}.json`), JSON.stringify(info, null, 2), 'utf8')
      this.log('Debug saved in', dir)
    } catch {}
  }

  /**
   * Opens the map and measures the start point: a picture of the map around the marker, and how far
   * the marker is from the place's name. Closes the map again.
   */
  private async measureMap(poi: string): Promise<MapReading> {
    await fortniteInput.tap(this.config.keys.map)
    await sleep(1400)
    await this.zoomOutMap()
    const reading: MapReading = { template: null, poiOffset: null }
    const shot = await grabGray(this.config.markerColor)
    const marker = shot ? markerOnMap(shot) : null
    if (shot && marker) {
      reading.template = cutMapTemplate(shot, marker.x, marker.y)
      const label = poi ? await this.findPlaceName(poi) : null
      if (label) {
        const { h } = screenSize()
        reading.poiOffset = { x: (marker.x - (label.x + label.w / 2)) / h, y: (marker.y - (label.y + label.h / 2)) / h }
      }
    }
    // Always keep the map picture from a recording: if the replay can't find the spot, it's the first thing to look at
    if (shot) this.saveDebug('map-record', shot.jpeg, { marker, template: !!reading.template, poiOffset: reading.poiOffset })
    await fortniteInput.tap(this.config.keys.map)
    await sleep(900)
    this.log('Map measured: picture', !!reading.template, 'name offset', reading.poiOffset)
    return reading
  }

  /** Flies towards the marker: turn so it's in the middle, look down to dive, forward held */
  private async glide(): Promise<void> {
    this.phase = 'glide'
    const { w, h } = screenSize()
    const started = Date.now()
    let lostSince = 0
    let lastMapFix = Date.now()
    let lastLog = 0
    let shotSaved = false
    // Landed short: the metres stopped going down for a while
    let closest = Infinity
    let closestAt = Date.now()
    // Facing the place first: the direction from where she jumped to it, read off the map (the
    // compass reads best now, with the camera level)
    let compassOk = false
    if (this.jumpBearing != null) {
      compassOk = await this.faceHeading(this.jumpBearing)
      this.log('Glide: facing the map bearing', Math.round(this.jumpBearing), compassOk ? 'ok' : '(compass not readable)', 'map distance', Math.round(this.jumpDistancePx))
    }
    let lastCompassFix = Date.now()
    let altitude: number | null = null
    let altitudeSeen = false
    let altitudeMissing = 0
    // Diving: steep when the place is right below (she jumped on top of it), less when it's far
    let pitch = this.jumpDistancePx > 0 && this.jumpDistancePx < w * 0.05 ? 70 : 40
    await this.turn(0, pitch)
    await this.key(this.config.keys.forward, true)
    try {
      while (Date.now() - started < this.config.glideMaxMs) {
        // The marker by its distance label (any colour); by colour only with metres next to it,
        // since water, sky and clouds can share the colour
        let marker = this.markerPlaced ? await findMarkerText(this.lang) : null
        if (!marker && this.markerPlaced) {
          const seen = await findMarker(this.matchMarkerColor || this.config.markerColor, this.lang)
          if (seen && seen.distance != null) marker = seen
        }
        // Height above the ground (HUD, bottom left): gone or zero means she's down
        altitude = await readAltitude(this.lang)
        if (altitude != null) {
          altitudeSeen = true
          altitudeMissing = 0
        } else if (altitudeSeen) altitudeMissing++
        if (Date.now() - lastLog > 2000) {
          lastLog = Date.now()
          this.log('Glide', Math.round((Date.now() - started) / 1000), 's: altitude', altitude, 'marker', marker ? { x: marker.x, y: marker.y, m: marker.distance } : 'not seen')
        }
        if ((altitude != null && altitude <= 3) || altitudeMissing >= 4) {
          this.log('Glide: landed (altitude', altitude, ')')
          break
        }
        if (marker && marker.distance != null) {
          lostSince = 0
          if (marker.distance <= this.config.arriveDistance) break
          if (marker.distance < closest - 2) {
            closest = marker.distance
            closestAt = Date.now()
          } else if (Date.now() - closestAt > 8000) {
            this.log('Glide: the metres stopped going down, she has landed', marker.distance, 'm away')
            break
          }
          const offX = (marker.x - w / 2) / (w / 2)
          const offY = (marker.y - h * 0.62) / (h / 2)
          // Proportional turn; a degree is countsPerDegree, half the screen is roughly 45 degrees
          await this.turn(offX * 40, offY * 25)
        } else if (compassOk && this.jumpBearing != null) {
          // Marker not in sight: hold the map's bearing on the compass
          if (Date.now() - lastCompassFix > 3000) {
            lastCompassFix = Date.now()
            await this.faceHeading(this.jumpBearing)
          }
        } else if (this.mapTarget) {
          // Marker not in sight: every few seconds a look at the map says where she's going and
          // where the marker is; the difference is the turn. No compass needed (it can't be read
          // with the camera pointed at the ground). Only arriving, landing or the time limit end the flight
          if (Date.now() - lastMapFix > 6000) {
            const fix = await this.mapFix()
            lastMapFix = Date.now()
            if (fix) {
              this.log('Glide map fix:', fix)
              if (fix.distance < w * 0.012) {
                // Right above it: straight down
                if (pitch < 85) {
                  await this.turn(0, 85 - pitch)
                  pitch = 85
                }
              } else if (fix.travel != null) {
                await this.turn(headingDelta(fix.travel, fix.bearing), 0)
              }
            }
          }
        } else {
          // Not on screen: turn in place to find it, and if it's gone for long, we've landed on it
          if (!lostSince) lostSince = Date.now()
          if (Date.now() - lostSince > 12000) break
          await this.turn(45, 0)
        }
        // One picture of the flight per match, to see the HUD (compass, marker label) when something is off
        if (!shotSaved && Date.now() - started > 8000) {
          shotSaved = true
          const { w: sw, h: sh } = screenSize()
          const look = await lookAtScreen({ x: 0, y: 0, w: sw, h: sh, jpeg: true, maxSide: 1600, quality: 85 })
          if (look?.jpeg) this.saveDebug('glide', look.jpeg, { pitch })
        }
        await this.wait(250)
      }
    } finally {
      await fortniteInput.key(this.config.keys.forward, false)
    }
    await this.wait(this.config.landWaitMs)
    // Look straight ahead again for the route (it was recorded looking ahead)
    await this.turn(0, -pitch)
  }

  /**
   * In the air: opens the map, takes three pictures 0.7 s apart and closes it. Her icon is what
   * moves (the bus is left out by where it should be now), so two moves give where she is and which
   * way she's going; with the marker's place, the bearing to it and how far.
   */
  private async mapFix(): Promise<{ at: { x: number; y: number }; travel: number | null; bearing: number; distance: number } | null> {
    if (!this.mapTarget) return null
    const { w } = screenSize()
    await this.tap(this.config.keys.map)
    await sleep(900)
    await this.zoomOutMap()
    const shots = [] as NonNullable<Awaited<ReturnType<typeof grabGray>>>[]
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(700)
      const shot = await grabGray(this.config.markerColor)
      if (shot) shots.push(shot)
    }
    await this.tap(this.config.keys.map)
    await sleep(250)
    if (shots.length < 3) return null
    const exclude: { x: number; y: number; r: number }[] = []
    if (this.busMotion) {
      const dt = Date.now() - this.busMotion.at
      exclude.push({ x: this.busMotion.x + this.busMotion.vx * dt, y: this.busMotion.y + this.busMotion.vy * dt, r: w * 0.08 })
    }
    // The marker may pulse
    exclude.push({ x: this.mapTarget.x, y: this.mapTarget.y, r: w * 0.012 })
    const m1 = findMover(shots[0], shots[1], exclude)
    const m2 = findMover(shots[1], shots[2], exclude)
    const at = m2 || m1
    if (!at) {
      this.saveDebug('map-fix', shots[2].jpeg, { exclude })
      return null
    }
    const moved = m1 && m2 ? Math.hypot(m2.x - m1.x, m2.y - m1.y) : 0
    // Too small a move gives no reliable direction (she's falling almost straight down)
    const travel = m1 && m2 && moved >= w * 0.003 ? mapBearing(m1, m2) : null
    return {
      at: { x: at.x, y: at.y },
      travel: travel == null ? null : Math.round(travel),
      bearing: Math.round(mapBearing(at, this.mapTarget)),
      distance: Math.round(Math.hypot(at.x - this.mapTarget.x, at.y - this.mapTarget.y))
    }
  }

  private async runRoute(route: FortniteRoute): Promise<void> {
    if (route.recording) {
      const recorded = loadRecordedRoute(route.recording)
      if (recorded) return this.replay(recorded)
      this.speak(this.es ? '[sad] No pude leer la grabación del recorrido. Sigo con los pasos escritos, si hay.' : "[sad] I couldn't read the recorded route. Using the written steps, if any.")
    }
    this.phase = 'route'
    for (const step of route.steps || []) {
      this.check()
      await this.step(step)
      await this.checkEliminated()
    }
  }

  private async step(step: RouteStep): Promise<void> {
    const k = this.config.keys
    switch (step.do) {
      case 'walk': {
        const keys = step.keys?.length ? step.keys : [k.forward]
        if (step.sprint) await this.key(k.sprint, true)
        for (const key of keys) await this.key(key, true)
        try {
          await this.wait(step.ms)
        } finally {
          for (const key of keys) await fortniteInput.key(key, false)
          if (step.sprint) await fortniteInput.key(k.sprint, false)
        }
        return
      }
      case 'turn':
        return this.turn(step.deg, 0)
      case 'look':
        return this.turn(0, step.deg)
      case 'jump':
        return this.tap(k.jump)
      case 'wait':
        return this.wait(step.ms)
      case 'tap':
        return this.tap(step.key, step.ms)
      case 'chest':
        return this.openChest(step.holdMs)
    }
  }

  /** Opens the chest in front only when its prompt shows ("Buscar"); chests don't always spawn */
  private async openChest(holdMs?: number): Promise<void> {
    const { w, h } = screenSize()
    const prompt: Rect = { x: Math.round(w * 0.3), y: Math.round(h * 0.35), w: Math.round(w * 0.4), h: Math.round(h * 0.4) }
    let seen = await findOnScreen(this.config.words.chest, prompt, this.lang)
    if (!seen) {
      // A small look around: the route may leave it just off the middle
      for (const deg of [-20, 40]) {
        await this.turn(deg, 0)
        seen = await findOnScreen(this.config.words.chest, prompt, this.lang)
        if (seen) break
      }
      if (!seen) {
        await this.turn(-20, 0)
        this.log('No chest here this match')
        return
      }
    }
    await this.key(this.config.keys.interact, true)
    try {
      await this.wait(holdMs || this.config.chestHoldMs)
    } finally {
      await fortniteInput.key(this.config.keys.interact, false)
    }
    this.addChests(1)
    this.log('Chest opened, session', this.sessionChests)
    // Loot pops out: a moment to pick it up, and a look for the goal item
    await this.wait(700)
    await this.checkGoal()
  }

  private async checkGoal(): Promise<void> {
    if (!this.config.words.goal.length) return
    const found = await findOnScreen(this.config.words.goal, undefined, this.lang)
    if (!found) return
    this.stats.goalsFound++
    saveFortniteStats(this.stats)
    this.speak(this.es ? `[excited] ¡Encontré ${this.config.words.goal[0]}! Ya van ${this.stats.goalsFound}.` : `[excited] Found ${this.config.words.goal[0]}! That's ${this.stats.goalsFound}.`)
    if (this.config.stopOnGoal) {
      this.stop()
      throw new Stopped()
    }
  }

  private async checkEliminated(): Promise<void> {
    const back = await findOnScreen(this.config.words.eliminated.filter((w) => w.split(' ').length > 1), undefined, this.lang)
    if (!back) return
    this.speak(this.es ? '[sad] Me eliminaron. Vuelvo al lobby.' : '[sad] I got eliminated. Back to the lobby.')
    throw new Eliminated()
  }

  /** Esc -> "Abandonar partida" -> confirm, until the lobby's "Jugar" is back */
  private async leave(): Promise<void> {
    this.phase = 'leave'
    const started = Date.now()
    while (Date.now() - started < 90_000) {
      await this.ensureFocus()
      let lines = await readText(undefined, this.lang)
      if (findWords(lines, this.config.words.play) && !findWords(lines, this.config.words.leave)) return
      let leave = findWords(lines, this.config.words.leave)
      if (!leave) {
        await this.tap(this.config.keys.menu)
        await this.wait(1200)
        lines = await readText(undefined, this.lang)
        leave = findWords(lines, this.config.words.leave)
      }
      if (leave) {
        await fortniteInput.click(leave.x + leave.w / 2, leave.y + leave.h / 2)
        await this.wait(1200)
        const confirm = await findOnScreen(this.config.words.confirm, undefined, this.lang)
        if (confirm) await fortniteInput.click(confirm.x + confirm.w / 2, confirm.y + confirm.h / 2)
      }
      await this.wait(3000)
    }
  }

  // ---------- recorded routes ----------

  /**
   * Same pitch every time: all the way down (the game stops it there), then up a fixed amount. The
   * recording starts from this pitch, and so does every replay.
   */
  private async levelCamera(): Promise<void> {
    // Not through ensureFocus: that one stops when she isn't playing, and a recording starts while she isn't
    if ((await fortniteInput.foreground()).toLowerCase() !== this.config.processName.toLowerCase()) return
    const cpd = this.config.countsPerDegree
    await fortniteInput.move(0, 130 * cpd, 30)
    await sleep(150)
    await fortniteInput.move(0, -85 * cpd, 20)
    await sleep(150)
  }

  /** Turns until the compass says `target`. False when the compass can't be read */
  private async faceHeading(target: number | null): Promise<boolean> {
    if (target == null) return false
    for (let i = 0; i < 4; i++) {
      this.check()
      const now = await readHeading(this.config.compassRegion, this.lang)
      if (now == null) {
        this.log('Compass not readable (wanted', Math.round(target), ')')
        return false
      }
      const delta = headingDelta(now, target)
      if (Math.abs(delta) < 2) return true
      await this.turn(delta, 0)
      await sleep(250)
    }
    return true
  }

  /** From wherever she landed to the start of the route: walks onto the marker until it reads ~0 m */
  private async walkToAnchor(): Promise<boolean> {
    this.phase = 'anchor'
    const { w } = screenSize()
    const k = this.config.keys
    const started = Date.now()
    let best = Infinity
    let walking = false
    let sprinting = false
    let lost = 0
    try {
      while (Date.now() - started < 60_000) {
        // By its distance label first (any colour); by colour only with metres next to it
        let marker = await findMarkerText(this.lang)
        if (!marker) {
          const seen = await findMarker(this.matchMarkerColor || this.config.markerColor, this.lang)
          if (seen && seen.distance != null) marker = seen
        }
        if (!marker) {
          // Behind her: stop and turn to find it
          if (walking) {
            await fortniteInput.key(k.forward, false)
            walking = false
          }
          if (++lost > 10) break
          await this.turn(60, 0)
          await this.wait(200)
          continue
        }
        lost = 0
        const d = marker.distance
        if (d != null) {
          if (d <= this.config.anchorDistance) break
          // It got close and then started growing: she walked past it, this is as close as it gets
          if (best <= 3 && d > best + 1) break
          best = Math.min(best, d)
        }
        await this.turn(((marker.x - w / 2) / (w / 2)) * 40, 0)
        const wantSprint = d == null || d > 8
        if (wantSprint !== sprinting) {
          await this.key(k.sprint, wantSprint)
          sprinting = wantSprint
        }
        if (!walking) {
          await this.key(k.forward, true)
          walking = true
        }
        // Close up, short steps so she doesn't walk past it
        const close = d != null && d < 5
        await this.wait(close ? 120 : 250)
        if (close) {
          await fortniteInput.key(k.forward, false)
          walking = false
        }
      }
    } finally {
      await fortniteInput.key(k.forward, false)
      await fortniteInput.key(k.sprint, false)
    }
    const reached = best <= Math.max(3, this.config.anchorDistance + 2)
    this.log(reached ? 'At the start of the route, closest' : 'Did not reach the start of the route, closest', best, 'm')
    return reached
  }

  /** The recorded route: start point, facing, then one piece per chest */
  private async replay(route: RecordedRoute): Promise<void> {
    if (!this.markerPlaced) {
      this.log('No marker this match: skipping the route')
      this.speak(this.es ? '[sad] Esta partida no pude poner el marcador, así que no sé dónde arranca el recorrido. Salgo y busco otra.' : "[sad] I couldn't place the marker this match, so I don't know where the route starts. Leaving for another.")
      return
    }
    // Twice: the first try may start while she's still coming down
    let reached = await this.walkToAnchor()
    if (!reached) {
      await this.wait(3000)
      reached = await this.walkToAnchor()
    }
    if (!reached) {
      this.speak(this.es ? '[sad] No llegué al punto donde empieza el recorrido. Salgo y busco otra partida.' : "[sad] I didn't reach the start of the route. Leaving for another match.")
      return
    }
    this.phase = 'route'
    await this.levelCamera()
    if (!(await this.faceHeading(route.anchorHeading)) && route.anchorHeading != null) {
      this.log('Compass not readable; starting the route facing wherever she is')
    }
    for (const segment of route.segments) {
      this.check()
      await this.ensureFocus()
      const done = await fortniteInput.play(segment.data, this.config.processName)
      this.check()
      if (!done) throw new Stopped()
      await this.checkEliminated()
      if (segment.chest) {
        await this.faceHeading(segment.chest.heading)
        await this.openChest()
        // Facing the way the player faced, so the next piece starts like it did when recorded
        await this.faceHeading(segment.chest.heading)
      }
    }
  }

  /** "Grabá un recorrido en X": the next F9 starts the recording */
  public async armRecording(poi: string, name?: string): Promise<{ ok: boolean; reason?: string }> {
    if (process.platform !== 'win32') return { ok: false, reason: 'windows' }
    if (this.running) return { ok: false, reason: 'busy' }
    this.config = loadFortniteConfig()
    if (!(await fortniteInput.available())) return { ok: false, reason: 'input' }
    this.armed = { poi: poi.trim(), name: (name || poi).trim() }
    return { ok: true }
  }

  public get recordingArmed(): boolean {
    return !!this.armed
  }

  public get isRecording(): boolean {
    return !!this.recordingState
  }

  public cancelRecording(): void {
    this.armed = null
    if (this.recordingState) {
      clearInterval(this.recordingState.timer)
      this.recordingState = null
      void fortniteInput.recordStop()
    }
    if (this.phase === 'recording') this.phase = 'idle'
  }

  /**
   * F9 the first time: she reads where the marker is next to the place's name on the map (so she
   * can put it there again), which way the player faces, levels the camera and starts recording.
   */
  private async beginRecording(): Promise<void> {
    const armed = this.armed
    if (!armed) return
    this.recordBusy = true
    try {
      if ((await fortniteInput.foreground()).toLowerCase() !== this.config.processName.toLowerCase()) {
        this.speak(this.es ? '[curious] Apretá F9 con Fortnite adelante.' : '[curious] Press F9 with Fortnite in front.')
        return
      }
      const here = await findMarker(this.matchMarkerColor || this.config.markerColor, this.lang)
      if (here?.distance != null && here.distance > 3) {
        this.speak(
          this.es
            ? `[curious] El marcador está a ${here.distance} metros. Parate encima, que marque 0, y apretá F9 de nuevo.`
            : `[curious] The marker is ${here.distance} metres away. Stand on it until it reads 0 and press F9 again.`
        )
        return
      }
      this.speak(this.es ? '[focused] Un segundo, no toques nada: miro el mapa y la brújula.' : "[focused] One second, don't touch anything: checking the map and compass.")
      // Where the start point is on the map. If it can't be measured now, it's tried again at the
      // end: the recording itself never waits on the map
      const map = await this.measureMap(armed.poi)
      const { w, h } = screenSize()
      await this.levelCamera()
      const anchorHeading = await readHeading(this.config.compassRegion, this.lang)
      if (!(await fortniteInput.recordStart())) {
        this.speak(this.es ? '[sad] No pude empezar a grabar.' : "[sad] I couldn't start recording.")
        return
      }
      this.armed = null
      this.phase = 'recording'
      const marks: ChestMark[] = []
      const prompt: Rect = { x: Math.round(w * 0.3), y: Math.round(h * 0.35), w: Math.round(w * 0.4), h: Math.round(h * 0.4) }
      let busy = false
      // Chests while recording: the interact key held with the chest prompt on screen
      const timer = setInterval(async () => {
        if (busy || !this.recordingState) return
        busy = true
        try {
          if (!(await fortniteInput.isHeld(this.config.keys.interact))) return
          const t = await fortniteInput.recordTime()
          const last = marks[marks.length - 1]
          if (t < 0 || (last && t - last.t < 2500)) return
          if (!(await findOnScreen(this.config.words.chest, prompt, this.lang))) return
          const heading = await readHeading(this.config.compassRegion, this.lang)
          marks.push({ t, heading })
          this.log('Recorded chest', marks.length, 'at', t, 'ms, heading', heading)
        } finally {
          busy = false
        }
      }, 200)
      this.recordingState = { name: armed.name, poi: armed.poi, map, anchorHeading, marks, timer }
      this.speak(
        this.es
          ? `[excited] Grabando. Hacé tu recorrido y abrí los cofres. F9 para terminar.`
          : `[excited] Recording. Run your route and open the chests. F9 to finish.`
      )
    } catch (err) {
      console.error('[Fortnite] Could not start recording:', err)
      this.speak(this.es ? `[sad] No pude empezar a grabar: ${(err as Error).message || err}` : `[sad] I couldn't start recording: ${(err as Error).message || err}`)
    } finally {
      this.recordBusy = false
    }
  }

  /** F9 the second time: cuts the recording into pieces and saves it as the route to play */
  private async finishRecording(): Promise<void> {
    const state = this.recordingState
    if (!state) return
    this.recordBusy = true
    try {
      clearInterval(state.timer)
      this.recordingState = null
      this.phase = 'idle'
      const stopped = await fortniteInput.recordStop()
      const data = stopped?.data || ''
      this.saveDebug('recording', null, { worker: stopped ? 'answered' : 'no answer', length: data.length, diag: stopped?.diag, chests: state.marks, start: data.slice(0, 400) })
      if (!data) {
        this.speak(
          !stopped
            ? this.es ? '[sad] El programa que graba no me respondió. Probemos de nuevo.' : "[sad] The recorder didn't answer. Let's try again."
            : this.es ? '[sad] La grabación quedó vacía: no me llegó nada de tu teclado ni tu mouse. Probemos de nuevo.' : "[sad] The recording came out empty: nothing from your keyboard or mouse reached me. Let's try again."
        )
        return
      }
      // The map couldn't be measured at the start: the marker is still there, try again now
      let map = state.map
      if (!map.template && !map.poiOffset && (await fortniteInput.foreground()).toLowerCase() === this.config.processName.toLowerCase()) {
        map = await this.measureMap(state.poi)
      }
      const recorded = buildRecordedRoute(data, state.marks, state.anchorHeading, this.config.keys.interact, map.template)
      const file = saveRecordedRoute(state.name, recorded)
      const config = loadFortniteConfig()
      const route: FortniteRoute = { name: state.name, poi: state.poi, poiOffset: map.poiOffset || undefined, recording: file }
      config.routes = [...config.routes.filter((r) => r.name.toLowerCase() !== state.name.toLowerCase()), route]
      config.activeRoute = state.name
      saveFortniteConfig(config)
      this.config = config
      const chests = recorded.segments.filter((s) => s.chest).length
      const secs = Math.round(recorded.durationMs / 1000)
      const lost = !map.template && !map.poiOffset
      const compass = state.anchorHeading == null
      const warnings = this.es
        ? `${lost ? ' Ojo: no pude ubicar el punto en el mapa, así que voy a caer cerca y buscar el marcador como pueda.' : ''}${compass ? ' Tampoco pude leer la brújula.' : ''}`
        : `${lost ? " Heads up: I couldn't place the start point on the map." : ''}${compass ? " I couldn't read the compass either." : ''}`
      this.speak(
        this.es
          ? `[happy] Listo, guardé "${state.name}": ${secs} segundos y ${chests} ${chests === 1 ? 'cofre' : 'cofres'}.${warnings} Decime "jugá Fortnite" y lo hago yo.`
          : `[happy] Saved "${state.name}": ${secs} seconds and ${chests} ${chests === 1 ? 'chest' : 'chests'}.${warnings} Say "play Fortnite" and I'll run it.`
      )
    } catch (err) {
      console.error('[Fortnite] Could not save the recording:', err)
      this.speak(this.es ? `[sad] No pude guardar la grabación: ${(err as Error).message || err}` : `[sad] I couldn't save the recording: ${(err as Error).message || err}`)
    } finally {
      this.recordBusy = false
    }
  }

  // ---------- counting while the user plays ----------

  /**
   * She counts the chests the user opens: the chest prompt on screen while the interact key is held
   * counts as one (then a pause, so one chest isn't counted twice).
   */
  public async watchChests(): Promise<{ ok: boolean; reason?: string }> {
    if (process.platform !== 'win32') return { ok: false, reason: 'windows' }
    if (this.running) return { ok: true }
    this.config = loadFortniteConfig()
    if (!(await fortniteInput.available())) return { ok: false, reason: 'input' }
    this.stopWatching()
    this.phase = 'watching'
    this.sessionChests = 0
    const { w, h } = screenSize()
    const prompt: Rect = { x: Math.round(w * 0.3), y: Math.round(h * 0.35), w: Math.round(w * 0.4), h: Math.round(h * 0.4) }
    let lastCount = 0
    let busy = false
    this.watchTimer = setInterval(async () => {
      if (busy || Date.now() - lastCount < 4000) return
      busy = true
      try {
        if ((await fortniteInput.foreground()).toLowerCase() !== this.config.processName.toLowerCase()) return
        if (!(await fortniteInput.isHeld(this.config.keys.interact))) return
        if (!(await findOnScreen(this.config.words.chest, prompt, this.lang))) return
        lastCount = Date.now()
        this.addChests(1)
        this.log('Counted a chest you opened:', this.sessionChests)
      } finally {
        busy = false
      }
    }, 250)
    return { ok: true }
  }

  public stopWatching(): void {
    if (this.watchTimer) clearInterval(this.watchTimer)
    this.watchTimer = null
    if (this.phase === 'watching') this.phase = 'idle'
  }

  public get watching(): boolean {
    return !!this.watchTimer
  }

  /** Turns the camera a full circle: if it doesn't end where it started, countsPerDegree needs fixing */
  public async calibrationTurn(): Promise<boolean> {
    this.config = loadFortniteConfig()
    if (!(await fortniteInput.focus(this.config.processName))) return false
    await fortniteInput.move(360 * this.config.countsPerDegree, 0, 60)
    return true
  }
}

export const fortniteBot = new FortniteBot()
