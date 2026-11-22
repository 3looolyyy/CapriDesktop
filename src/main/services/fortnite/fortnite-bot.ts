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
import type { MarkerSighting } from './fortnite-vision'
import { cutMapTemplate, findMapTemplateAnyZoom, findMarker, findMarkerText, findMover, normalizeText, readAltitude, readAltitudeLeft, readMinimapHeading, findPlayerArrowOnMap, mapBearing, changedPixelsNear, newColourNear, findNameLike, findOnScreen, findWords, grabGray, headingDelta, findShipMove, islandBox, findChestGlow, type IslandBox, findMinimapMarker, markerOnMap, readHeading, readText, screenSize, type MapTemplate, type Rect } from './fortnite-vision'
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
  /** Where she stands as a fraction of the island's box on the zoomed-out map */
  islandSpot?: { x: number; y: number } | null
  /** The map zoomed in around where she stands */
  fine?: MapTemplate | null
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
  /** Which run owns the state (a late finish of an older one must not stop a newer one) */
  private runToken = 0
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
  /** Testing: the next match she only flies to the place and lands, then stops */
  public landOnly = false
  /** Testing: landing spots to try one per match (fractions of the island's box); null = normal play */
  public trialSpots: { x: number; y: number }[] | null = null
  private trialIndex = 0
  private trialSpot: { x: number; y: number } | null = null
  /** The glider out as soon as she leaves the bus when the target is far */
  public earlyGlider = false
  /** Testing: every match only fly, land and walk to the start, logging how close she got */
  public reachTest = false
  public reachLog: { landedM: number | null; ok: boolean; at: string }[] = []
  /** No recorded route: once down she looks for chests herself (their gold shimmer, then the prompt) */
  public hunt = false
  public huntMs = 150_000

  /**
   * Looks for chests on her own: the open prompt on screen opens one; otherwise she heads for the
   * nearest gold shimmer; nothing in view, she turns to look around and then walks on a bit.
   */
  private async huntChests(ms: number): Promise<void> {
    this.phase = 'route'
    const { w, h } = screenSize()
    const k = this.config.keys
    const prompt: Rect = { x: Math.round(w * 0.3), y: Math.round(h * 0.35), w: Math.round(w * 0.4), h: Math.round(h * 0.4) }
    const started = Date.now()
    let walking = false
    let looked = 0
    let lastProgress = Date.now()
    let lastN = 0
    const stopWalking = async (): Promise<void> => {
      if (walking) await fortniteInput.key(k.forward, false)
      walking = false
    }
    this.log('Hunt: looking for chests for', ms / 1000, 's')
    try {
      while (Date.now() - started < ms) {
        this.check()
        await this.checkEliminated()
        if (await findOnScreen(this.config.words.chest, prompt, this.lang)) {
          await stopWalking()
          this.log('Hunt: chest prompt')
          await this.openChest()
          looked = 0
          continue
        }
        const glow = await findChestGlow()
        if (glow) {
          looked = 0
          const offX = (glow.x - w / 2) / (w / 2)
          await this.turn(offX * 35, 0)
          if (!walking) {
            await fortniteInput.key(k.forward, true)
            walking = true
          }
          // Getting nearer: the patch grows; not growing for a while, a wall is in the way
          if (glow.n > lastN + 3) {
            lastN = glow.n
            lastProgress = Date.now()
          } else if (Date.now() - lastProgress > 3500) {
            this.log('Hunt: stuck going for the gold, jumping and stepping aside')
            await this.tap(k.jump)
            const side = Math.random() < 0.5 ? k.left : k.right
            await fortniteInput.key(side, true)
            await this.wait(900)
            await fortniteInput.key(side, false)
            lastProgress = Date.now()
            lastN = 0
          }
          await this.wait(200)
          continue
        }
        lastN = 0
        // Nothing gold in view: look around in steps, then walk on a little
        await stopWalking()
        if (looked < 8) {
          await this.turn(45, 0)
          looked++
          await this.wait(250)
        } else {
          // Stay round the place: far from the marker, head back to it by the minimap pin; near it, a
          // short walk somewhere new. Walking straight on once took her out to sea and another island
          const here = this.markerPlaced ? await findMarkerText(this.lang, null, 400) : null
          const mm = await findMinimapMarker()
          const facing = mm ? await this.cameraHeading() : null
          if (mm && facing != null && (here?.distance == null || here.distance > 35)) {
            const bearing = (Math.atan2(mm.dx, -mm.dy) * 180) / Math.PI
            await this.turn(headingDelta(facing, (bearing + 360) % 360), 0)
            this.log('Hunt: nothing in view, back towards the marker', here?.distance ?? '?', 'm')
          } else {
            await this.turn(90 + Math.random() * 90, 0)
            this.log('Hunt: nothing in view, a short walk nearby')
          }
          await fortniteInput.key(k.sprint, true)
          await fortniteInput.key(k.forward, true)
          await this.wait(2000)
          await fortniteInput.key(k.forward, false)
          await fortniteInput.key(k.sprint, false)
          looked = 0
        }
      }
    } finally {
      await fortniteInput.key(k.forward, false)
      await fortniteInput.key(k.sprint, false)
    }
    this.log('Hunt: done, chests this match', this.sessionChests)
  }

  /** How far the marker is once she's down: the last reading in the air if fresh, else a new look */
  private async landingDistance(): Promise<number | null> {
    const last = this.glideMarkerM && Date.now() - this.glideMarkerM.at < 15_000 ? this.glideMarkerM.m : null
    const now = this.markerPlaced ? await findMarkerText(this.lang, last, 400) : null
    if (now?.distance != null) return now.distance
    // No label to read: the map tells (~2.5 m per pixel zoomed out)
    const nav = await this.navigateByMap()
    if (nav) return Math.round(nav.distance * 2.5)
    return last
  }

  public async start(routeName?: string): Promise<{ ok: boolean; reason?: string; route?: FortniteRoute }> {
    if (process.platform !== 'win32') return { ok: false, reason: 'windows' }
    this.config = loadFortniteConfig()
    const route = this.pickRoute(routeName)
    if (!route) return { ok: false, reason: 'route' }
    if (!(await fortniteInput.available())) return { ok: false, reason: 'input' }
    if (!(await fortniteInput.focus(this.config.processName))) return { ok: false, reason: 'game' }
    this.stopWatching()
    this.runToken++
    this.stopped = false
    this.sessionChests = 0
    this.sessionMatches = 0
    void this.loop(route)
    return { ok: true, route }
  }

  /**
   * The lobby's big "Jugar" button: the exact word, low on the left. Anywhere else the word can be a
   * place on the map ("Playa...") or the top menu tab, which are no sign of being in the lobby.
   */
  private playButton(lines: Awaited<ReturnType<typeof readText>>): { x: number; y: number; w: number; h: number } | null {
    const { w, h } = screenSize()
    const wanted = this.config.words.play.map((p) => normalizeText(p))
    for (const line of lines || []) {
      if (!wanted.includes(normalizeText(line.text))) continue
      if (line.x + line.w / 2 < w * 0.3 && line.y + line.h / 2 > h * 0.7) return line
    }
    return null
  }

  /** Testing: from wherever she stands in a match, walk to the marker and run the route */
  public async routeHere(routeName?: string, expectM?: number): Promise<boolean> {
    if (this.running) return false
    this.config = loadFortniteConfig()
    const route = this.pickRoute(routeName)
    if (!route || !(await fortniteInput.focus(this.config.processName))) return false
    const run = ++this.runToken
    this.stopped = false
    this.markerPlaced = true
    this.glideMarkerM = expectM != null && Number.isFinite(expectM) ? { m: expectM, at: Date.now() } : null
    try {
      await this.runRoute(route)
      return true
    } catch (err) {
      this.log('Route here stopped:', (err as Error).message)
      return false
    } finally {
      if (this.runToken === run) {
        this.stopped = true
        this.phase = 'idle'
      }
    }
  }

  /** Leaves the current match and goes back to the lobby (testing) */
  public async leaveMatch(): Promise<boolean> {
    if (this.running) return false
    this.config = loadFortniteConfig()
    if (!(await fortniteInput.focus(this.config.processName))) return false
    const run = ++this.runToken
    this.stopped = false
    try {
      await this.leave()
      return true
    } catch {
      return false
    } finally {
      // A match loop started meanwhile owns the state now: don't stop it
      if (this.runToken === run) {
        this.stopped = true
        this.phase = 'idle'
      }
    }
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
    this.yawSinceNav += deg
    await this.ensureFocus()
    await fortniteInput.move(deg * this.config.countsPerDegree, pitchDeg * this.config.countsPerDegree)
  }

  // ---------- the loop ----------

  private async loop(route: FortniteRoute): Promise<void> {
    const run = this.runToken
    try {
      for (;;) {
        try {
          await this.lobby()
          let flyTo = route
          if (this.trialSpots?.length) {
            // Trying landing spots: the next one in turn, half the matches with the glider out early
            const i = this.trialIndex++ % (this.trialSpots.length * 2)
            this.trialSpot = this.trialSpots[i % this.trialSpots.length]
            this.earlyGlider = i >= this.trialSpots.length
            flyTo = { ...route, islandSpot: this.trialSpot, recording: undefined }
            this.log('Trial: spot', this.trialSpot, 'early glider', this.earlyGlider)
          }
          await this.bus(flyTo)
          await this.glide()
          const landedM = await this.landingDistance()
          if (this.trialSpots) {
            this.log('Trial result:', JSON.stringify({ spot: this.trialSpot, earlyGlider: this.earlyGlider, landedM, jumpPx: Math.round(this.jumpDistancePx) }))
            await this.leave()
            continue
          }
          if (!this.landOnly && !this.hunt && !this.reachTest && (landedM == null || landedM > 150)) {
            this.log('Landed too far from the start:', landedM, 'm; leaving for another match')
            this.speak(this.es ? '[curious] Caí muy lejos del punto. Salgo y busco otra partida.' : '[curious] Landed too far from the start. Leaving for another match.')
            await this.leave()
            continue
          }
          if (this.reachTest) {
            // Testing: only get to the start point and say how close she got (far off, no walking: next match)
            let ok = false
            if (landedM != null && landedM > 150) {
              this.reachLog.push({ landedM, ok: false, at: new Date().toISOString() })
              this.log('Reach result:', JSON.stringify({ landedM, ok: false, far: true, tally: `${this.reachLog.filter((r) => r.ok).length}/${this.reachLog.length}` }))
              await this.leave()
              continue
            }
            for (let i = 0; i < 3 && !ok; i++) ok = await this.walkToAnchor()
            const { w: sw, h: sh } = screenSize()
            const look = await lookAtScreen({ x: 0, y: 0, w: sw, h: sh, jpeg: true, maxSide: 1280, quality: 80 })
            if (look?.jpeg) this.saveDebug('reach', look.jpeg, { landedM, ok })
            this.reachLog.push({ landedM, ok, at: new Date().toISOString() })
            this.log('Reach result:', JSON.stringify({ landedM, ok, tally: `${this.reachLog.filter((r) => r.ok).length}/${this.reachLog.length}` }))
            if (ok) await this.wait(4000)
            await this.leave()
            continue
          }
          if (this.hunt) {
            // Down away from the place: walk there first (by the minimap pin), then look for chests
            if (this.markerPlaced && (landedM == null || landedM > 40)) await this.walkToAnchor()
            await this.huntChests(this.huntMs)
            await this.leave()
            continue
          }
          if (this.landOnly) {
            // Testing a new start: she only lands; the user records the route from here
            this.log('Land only: landed, stopping here')
            this.speak(this.es ? '[happy] Caí acá. Grabá el recorrido desde este punto.' : '[happy] Landed here. Record the route from this spot.')
            this.landOnly = false
            this.stop()
            return
          }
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
      if (this.runToken === run) {
        await fortniteInput.releaseAll()
        this.stopped = true
        this.phase = 'idle'
      }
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
      const play = this.playButton(lines)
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
    this.navRoute = route
    this.busMotion = null
    this.matchMarkerColor = null
    await this.wait(1500)
    // The map has to really be open: right after "Jugar" there's a loading screen, and M does nothing there
    const mapWords = ['leyenda', 'legend', 'restablecer', 'reset', 'salir', 'zoom']
    for (let tries = 0; ; tries++) {
      await this.tap(this.config.keys.map)
      await this.wait(1300)
      if (await findOnScreen(mapWords, undefined, this.lang)) break
      if (tries >= 40) {
        this.log('Bus: the map never opened')
        break
      }
      // Still (or back) in the lobby: the Play click didn't take, or matchmaking was cancelled
      if (this.playButton(await readText(undefined, this.lang))) {
        this.log('Bus: still in the lobby, back to clicking Play')
        throw new Eliminated()
      }
      // Not open (loading screen, or the press closed an already open map): look again shortly
      if (tries % 5 === 0) this.log('Bus: waiting for the map to open (loading?)')
      if (await findOnScreen(mapWords, undefined, this.lang)) break
      await this.wait(1500)
    }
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
      let liveTarget: { x: number; y: number } = { x: target.x, y: target.y }
      const pulsers: { x: number; y: number; r: number }[] = [{ x: target.x, y: target.y, r: w * 0.02 }]
      const seenAt: { x: number; y: number; at: number }[] = []
      let savedFrames = 0
      let lastFrameSave = 0
      const frames: { shot: NonNullable<Awaited<ReturnType<typeof grabGray>>>; at: number }[] = []
      const started = Date.now()
      this.log('Bus: watching for the bus, target', target)
      let prev = await grabGray(this.config.markerColor)
      let last: { x: number; y: number } | null = null
      let best = Infinity
      let rising = 0
      while (Date.now() - started < this.config.busMaxMs) {
        await this.wait(700)
        // The bus never showed up on the map: by now the game may drop her by itself with the map still
        // open (she once fell in the sea in a corner of the map). Jump and fly by the map instead
        if ((track.length < 2 && Date.now() - started > 25_000) || Date.now() - started > 60_000) {
          this.log('Bus: no usable bus course, jumping anyway')
          break
        }
        const cur = await grabGray(this.config.markerColor)
        if (!cur || !prev) {
          prev = cur
          continue
        }
        lastShot = cur
        // The open map follows her while she rides (her arrow stays in the middle and the island slides):
        // the start is found again on this picture each time
        const box = this.navRoute?.islandSpot ? islandBox(cur, !!this.islandSize) : null
        const live = box && this.navRoute?.islandSpot ? this.spotInIsland(box, this.navRoute.islandSpot) : null
        if (live) liveTarget = live
        // The bus (a pirate ship this season, her white pin on top) is what moves on the map; her arrow
        // only shows up once she has jumped
        // Icons that blink in place (bosses, quest pins) are changes too: a change seen again at the same
        // spot a while later is one of those, and is left out from then on. The ship keeps moving
        // A few raw pictures of the bus ride, to study how the ship looks
        if (savedFrames < 6 && Date.now() - lastFrameSave > 2500) {
          savedFrames++
          lastFrameSave = Date.now()
          this.saveDebug('bus-frame', cur.jpeg, { liveTarget, ms: Date.now() - started })
        }
        // Compared with the picture from ~2 s back: the slow see-through ship shows up as a big patch
        frames.push({ shot: cur, at: Date.now() })
        while (frames.length > 1 && Date.now() - frames[1].at >= 2000) frames.shift()
        const far = Date.now() - frames[0].at >= 1500 ? frames[0].shot : null
        let mover = (far && findShipMove(far, cur, pulsers)) || findMover(prev, cur, pulsers)
        if (mover) {
          const now = Date.now()
          const m = mover
          const again = seenAt.find((p) => Math.hypot(p.x - m.x, p.y - m.y) < w * 0.006 && now - p.at > 1200)
          if (again) {
            pulsers.push({ x: m.x, y: m.y, r: w * 0.018 })
            this.log('Bus track: blinking icon at', { x: m.x, y: m.y }, 'left out')
            mover = (far && findShipMove(far, cur, pulsers)) || findMover(prev, cur, pulsers)
          }
          if (mover) seenAt.push({ x: mover.x, y: mover.y, at: now })
          if (seenAt.length > 40) seenAt.splice(0, seenAt.length - 40)
        }
        prev = cur
        if (!mover) continue
        // The marker just placed may pulse; that isn't the bus
        if (Math.hypot(mover.x - liveTarget.x, mover.y - liveTarget.y) < w * 0.02) continue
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
            // A course that nothing has followed for a while was noise, not the bus: start over (a wrong
            // early course once had the real bus ignored until the game dropped her in a corner)
            if (Date.now() - started - track[track.length - 1].ms > 6000) {
              this.log('Bus track: course lost, starting over')
              track.length = 0
              best = Infinity
              rising = 0
              last = null
            } else {
              this.log('Bus track: ignoring something off the course at', { x: mover.x, y: mover.y })
              continue
            }
          }
        }
        last = mover
        const d = Math.hypot(mover.x - liveTarget.x, mover.y - liveTarget.y)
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
        this.jumpBearing = mapBearing(last, liveTarget)
        this.jumpDistancePx = Math.hypot(last.x - liveTarget.x, last.y - liveTarget.y)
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
    // "Restablecer" (Shift on the open map) first: the map keeps its pan and zoom during a match
    await fortniteInput.tap(this.config.keys.sprint)
    await sleep(400)
    await fortniteInput.wheel(-this.config.mapZoomOutNotches, w / 2, h / 2)
    await this.waitMapStill()
  }

  /** The zoom animates: until two looks in a row match */
  private async waitMapStill(): Promise<void> {
    await sleep(500)
    // The zoom animates: wait until two looks in a row match, or a picture taken mid-zoom gets a
    // wrong size (it once put the marker in the sea)
    let prev = await grabGray(this.config.markerColor, 480)
    for (let i = 0; i < 8; i++) {
      await sleep(250)
      const cur = await grabGray(this.config.markerColor, 480)
      if (!prev || !cur) break
      let changed = 0
      for (let j = 0; j < cur.gray.length; j++) if (Math.abs(cur.gray[j] - prev.gray[j]) > 30) changed++
      if (changed < cur.gray.length * 0.01) return
      prev = cur
    }
    this.log('Map zoom: still moving after 2 s, going on')
  }

  /** With the map open: finds the route's place and drops the marker there. The point, or null */
  private async markOnOpenMap(route: FortniteRoute): Promise<{ x: number; y: number; placed: boolean } | null> {
    const template = route.recording ? loadRecordedRoute(route.recording)?.mapTemplate || null : null
    if (!template && !route.poi.trim()) return null
    let spot: { x: number; y: number } | null = null
    // First by the island's outline: the map is panned differently each match, but the island's box
    // moves with it, and the start is always at the same place inside it
    if (route.islandSpot) {
      const shot = await grabGray(this.config.markerColor, 960)
      const box = shot ? islandBox(shot) : null
      this.log('Island box:', box)
      if (box) {
        this.islandSize = { w: box.x1 - box.x0, h: box.y1 - box.y0 }
        spot = { x: Math.round(box.x0 + route.islandSpot.x * (box.x1 - box.x0)), y: Math.round(box.y0 + route.islandSpot.y * (box.y1 - box.y0)) }
        this.log('Map: start from the island box', spot)
      } else if (shot) this.saveDebug('map-island', shot.jpeg, {})
    }
    // Then by picture: the piece of map recorded around the start point
    if (!spot && template) {
      const shot = await grabGray(this.config.markerColor, template.shotWidth)
      // Around the size it had last time (the map is always zoomed all the way out); tiny sizes
      // match bits of sea, so they're never tried
      const z = route.mapZoom
      const found = shot ? findMapTemplateAnyZoom(shot, template, z ? z * 0.8 : 0.5, z ? z * 1.25 : 1.5) : null
      this.log('Map picture match:', found, 'around zoom', z, 'remembered spot', route.mapSpot)
      const known = route.mapSpot
      const { w: sw } = screenSize()
      let agrees = found && known ? Math.hypot(found.x - known.x, found.y - known.y) < sw * 0.04 : true
      // The zoomed-out map is not always panned the same way: a strong match elsewhere wins over the
      // remembered spot, and a middling one does when the place's name is printed right next to it
      if (found && !agrees && found.score >= 0.8) agrees = true
      if (found && !agrees && found.score >= 0.7 && route.poi.trim()) {
        const label = await this.findPlaceName(route.poi)
        if (label && Math.hypot(label.x + label.w / 2 - found.x, label.y + label.h / 2 - found.y) < sw * 0.05) agrees = true
      }
      if (found && found.score >= 0.7 && agrees) spot = found
      else if (known) {
        // The map zoomed all the way out is always the same: the spot from last time is right even when
        // something (the bus crossing it) spoils the picture match
        this.log('Map: using the remembered spot', known, found ? `(match ${found.score.toFixed(2)} was elsewhere or weak)` : '')
        spot = known
      }
      if (found && found.score >= 0.8 && agrees) {
        try {
          const saved = loadFortniteConfig()
          const r = saved.routes.find((x) => x.name === route.name)
          if (r) {
            r.mapZoom = Math.round(found.zoom * 1000) / 1000
            r.mapSpot = { x: found.x, y: found.y }
            saveFortniteConfig(saved)
          }
        } catch {}
      }
      else if (shot) this.saveDebug('map-bus', shot.jpeg, { found })
    }
    // Then by the place's name
    if (!spot && route.poi.trim()) {
      const { h } = screenSize()
      const label = await this.findPlaceName(route.poi)
      if (label) spot = { x: label.x + label.w / 2 + (route.poiOffset?.x || 0) * h, y: label.y + label.h / 2 + (route.poiOffset?.y || 0) * h }
    }
    if (!spot) return null
    // Zoomed out, a pixel is several metres: zoom in on the spot (the wheel zooms towards the pointer)
    // and find the exact start there, drop the marker, then zoom back out for watching the bus
    const fine = route.recording ? loadRecordedRoute(route.recording)?.fineTemplate || null : null
    if (fine) {
      await fortniteInput.wheel(15, spot.x, spot.y)
      await this.waitMapStill()
      const shot = await grabGray(this.config.markerColor, fine.shotWidth)
      const found = shot ? findMapTemplateAnyZoom(shot, fine, 0.45, 2.6) : null
      this.log('Map zoomed in: start found', found)
      if (found && found.score >= 0.5) {
        const placed = await this.placeMarker({ x: found.x, y: found.y })
        if (shot) this.saveDebug('map-fine', shot.jpeg, { found, placed })
        const t0 = Date.now()
        await this.zoomOutMap()
        this.log('Map: zoomed back out in', Date.now() - t0, 'ms')
        // Back out the map is panned again: the start on it, for the bus
        let back = spot
        if (route.islandSpot) {
          const s2 = await grabGray(this.config.markerColor, 960)
          const box = s2 ? islandBox(s2) : null
          if (box) back = { x: Math.round(box.x0 + route.islandSpot.x * (box.x1 - box.x0)), y: Math.round(box.y0 + route.islandSpot.y * (box.y1 - box.y0)) }
        }
        return { ...back, placed }
      }
      if (shot) this.saveDebug('map-fine-miss', shot.jpeg, { found })
      await this.zoomOutMap()
      if (route.islandSpot) {
        const s2 = await grabGray(this.config.markerColor, 960)
        const box = s2 ? islandBox(s2) : null
        if (box) spot = { x: Math.round(box.x0 + route.islandSpot.x * (box.x1 - box.x0)), y: Math.round(box.y0 + route.islandSpot.y * (box.y1 - box.y0)) }
      }
    }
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
    // Where she stands: Restablecer centres the map on her arrow. As a place inside the island's box
    // (found again every match however the map is panned), then zoomed in for the exact spot
    const { w, h } = screenSize()
    const centred = (await findPlayerArrowOnMap([])).filter((c) => c.iou >= 0.6 && Math.hypot(c.x - w / 2, c.y - h * 0.53) < w * 0.05)[0]
    const me = centred ? { x: centred.x, y: centred.y } : marker
    const box = shot ? islandBox(shot) : null
    if (me && box) reading.islandSpot = { x: (me.x - box.x0) / (box.x1 - box.x0), y: (me.y - box.y0) / (box.y1 - box.y0) }
    if (me) {
      await fortniteInput.wheel(15, me.x, me.y)
      await this.waitMapStill()
      const zoomed = await grabGray(this.config.markerColor, 960)
      const near = (await findPlayerArrowOnMap([])).filter((c) => c.iou >= 0.6 && Math.hypot(c.x - w / 2, c.y - h * 0.53) < w * 0.08)[0]
      const at = near ? { x: near.x, y: near.y } : zoomed ? markerOnMap(zoomed) : null
      if (zoomed && at) reading.fine = cutMapTemplate(zoomed, at.x, at.y)
      if (zoomed) this.saveDebug('map-record-zoomed', zoomed.jpeg, { at, fine: !!reading.fine })
    }
    this.log('Map measured: island spot', reading.islandSpot, 'zoomed picture', !!reading.fine)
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
    let lastNav = 0
    let lastLog = 0
    let shotSaved = false
    let closest = Infinity
    let closestAt = Date.now()
    let pitch = 0
    let lostSince = 0
    let lastMarkerM = null as number | null
    let lastMarkerAt = 0
    this.lastNav = null
    this.lastNavDistance = null
    this.markerRising = false
    this.glideMarkerM = null
    // Where she was last seen on the map: the bus when she jumped
    this.playerOnMap = this.busMotion ? { x: this.busMotion.x, y: this.busMotion.y } : null
    this.playerSeenAt = Date.now()
    let forwardHeld = true
    let gliderOut = false
    let diving = false
    let diveStart = 0
    let stillM: number | null = null
    let stillAt = 0
    // First look with the camera level: face the marker
    const first = await this.navigateByMap()
    lastNav = Date.now()
    // Diving: steep when the marker is right below, less when it's far
    const far = first ? first.distance : this.jumpDistancePx
    pitch = far > 0 && far < w * 0.05 ? 70 : 20
    await this.turn(0, pitch)
    await this.key(this.config.keys.forward, true)
    // Far away: the glider out at once (Space) — it comes down slower than a skydive, so it reaches farther
    // Only for a long way: on the glider she comes down slowly and keeps drifting on, so the landing is
    // far less exact than a skydive (which drops almost straight down)
    if (this.earlyGlider && far > w * 0.1) {
      await sleep(1500)
      await this.tap(this.config.keys.jump)
      gliderOut = true
      this.log('Glide: glider out early, target', Math.round(far), 'px away')
    }
    try {
      while (Date.now() - started < this.config.glideMaxMs) {
        this.check()
        // The marker by its distance label: on screen, or pinned to the screen edge on its side
        // when it's out of view (then the turn towards it is the full half-screen)
        // Her marker's metres change smoothly: a reading far from the last one is another objective
        const expected = Date.now() - lastMarkerAt < 8000 ? lastMarkerM : null
        let marker: MarkerSighting | null = this.markerPlaced ? await findMarkerText(this.lang, expected) : null
        // Out of the bus she's hundreds of metres up and away: a few metres with nothing before it is some
        // other label (a "3 m" once made her stop steering 6 s after the jump and land in the sea)
        if (marker?.distance != null && expected == null && marker.distance < 80 && Date.now() - started < 20000) {
          this.log('Glide: ignoring a close reading with no history', marker.distance, 'm')
          marker = null
        }
        // The map says how far it really is (~2.5 m per pixel zoomed out): a label far closer than that is
        // another objective ("83 m", "46 m", "12 m" once while the map said ~1 km, and she stopped steering)
        if (marker?.distance != null && this.lastNavDistance != null && Date.now() - lastNav < 15000) {
          const fromMap = this.lastNavDistance * 2.5
          if (fromMap > 100 && marker.distance < fromMap * 0.5) {
            this.log('Glide: ignoring', marker.distance, 'm, the map says ~', Math.round(fromMap), 'm')
            marker = null
          }
        }
        if (marker?.distance != null) {
          lastMarkerM = marker.distance
          lastMarkerAt = Date.now()
          if (this.glideMarkerM && marker.distance > this.glideMarkerM.m + 15) this.markerRising = true
          else if (this.glideMarkerM && marker.distance < this.glideMarkerM.m - 15) this.markerRising = false
          this.glideMarkerM = { m: marker.distance, at: Date.now() }
        }
        if (Date.now() - lastLog > 2000) {
          lastLog = Date.now()
          this.log('Glide', Math.round((Date.now() - started) / 1000), 's: marker', marker ? { x: marker.x, y: marker.y, m: marker.distance } : 'not seen')
        }
        if (diving) {
          // Coming straight down, no more steering. Down when her marker's metres stop changing (falling,
          // they keep going down); 60 s at most
          if (Date.now() - diveStart > 60_000) break
          const md = marker?.distance ?? null
          if (md != null && md <= this.config.arriveDistance) break
          if (md != null) {
            if (stillM == null || Math.abs(md - stillM) > 1.5) {
              stillM = md
              stillAt = Date.now()
            } else if (Date.now() - stillAt > 4000) {
              this.log('Glide: the metres stopped changing, she is down at', md, 'm')
              break
            }
          }
          await this.wait(200)
          continue
        }
        if (marker && marker.distance != null) {
          lostSince = 0
          if (marker.distance <= this.config.arriveDistance) break
          if (marker.distance < closest - 2) {
            closest = marker.distance
            closestAt = Date.now()
          } else if (marker.distance < 100 && Date.now() - closestAt > 8000) {
            this.log('Glide: the metres stopped going down, she has landed', marker.distance, 'm away')
            break
          }
          // Below her (lower part of the screen): let go of forward and come down on top of it instead
          // of flying past; ahead: forward again
          const below = marker.y > h * 0.7 && marker.x > w * 0.25 && marker.x < w * 0.75 && marker.distance < 60
          if (below === forwardHeld) {
            forwardHeld = !below
            await fortniteInput.key(this.config.keys.forward, forwardHeld)
          }
          const edge = marker.x < w * 0.06 || marker.x > w * 0.94
          if (edge) {
            // Pinned to the edge: it's behind to that side; a big turn, the pitch stays
            await this.turn(marker.x < w / 2 ? -60 : 60, 0)
          } else {
            const offX = (marker.x - w / 2) / (w / 2)
            const offY = (marker.y - h * 0.62) / (h / 2)
            // Far away she stays nearly level: diving after the label dropped her so fast the glider
            // opened low and short of the start; only close to it does she look down to land on it
            const lo = marker.distance > 120 ? 5 : 0
            const hi = marker.distance > 120 ? 25 : 85
            const next = Math.max(lo, Math.min(hi, pitch + offY * 25))
            await this.turn(offX * 40, next - pitch)
            pitch = next
          }
        } else if (this.mapTarget && Date.now() - lastNav > 5000 && !(this.lastNavDistance != null && this.lastNavDistance < w * 0.025)) {
          // Out of sight: a look at the map (her arrow: where she is, which way she faces)
          const nav = await this.navigateByMap()
          lastNav = Date.now()
          // Killed on the way down: the results screen, not a map to steer by
          await this.checkEliminated()
          // Opening the map drops the held keys in the game: forward again, or she just hangs there
          if (forwardHeld) {
            await fortniteInput.key(this.config.keys.forward, false)
            await fortniteInput.key(this.config.keys.forward, true)
          }
          if (nav && nav.distance < w * (gliderOut ? 0.03 : 0.02) && pitch < 85) {
            // Close above it: stop flying on and come straight down. Steering this close made her circle
            // round the spot (each look a big turn the other way) and drift off over the sea
            if (forwardHeld) {
              await fortniteInput.key(this.config.keys.forward, false)
              forwardHeld = false
            }
            await this.turn(0, 85 - pitch)
            pitch = 85
            diving = true
            diveStart = Date.now()
            // On the glider looking down still carries her on fast (she flew 65 px past once): a short tap of
            // back takes the speed off. Held, it flew her backwards 100 px
            await fortniteInput.key(this.config.keys.back, true)
            await sleep(1200)
            await fortniteInput.key(this.config.keys.back, false)
            this.log('Glide: close above it, diving and braking')
          }
        } else if (!this.mapTarget) {
          if (!lostSince) lostSince = Date.now()
          if (Date.now() - lostSince > 12000) break
        }
        if (!shotSaved && Date.now() - started > 8000) {
          shotSaved = true
          const look = await lookAtScreen({ x: 0, y: 0, w, h, jpeg: true, maxSide: 1600, quality: 85 })
          if (look?.jpeg) this.saveDebug('glide', look.jpeg, { pitch })
        }
        await this.wait(200)
      }
    } finally {
      await fortniteInput.key(this.config.keys.forward, false)
      await fortniteInput.key(this.config.keys.back, false)
    }
    await this.wait(this.config.landWaitMs)
    // Look straight ahead again for the route (it was recorded looking ahead)
    await this.turn(0, -pitch)
  }

  /** The last map look (her facing then, the turn asked) and every yaw turn since, for self-calibration */
  private lastNav: { heading: number; turn: number } | null = null
  private lastNavDistance: number | null = null
  /** Her marker's last metres while gliding: where the walk to the start picks up the same label */
  private glideMarkerM: { m: number; at: number } | null = null
  /** Her marker's metres went up since the last reading: flying away from it */
  private markerRising = false
  private yawSinceNav = 0

  /** Where she was last seen on the map (to tell her arrow from other white icons) */
  private playerOnMap: { x: number; y: number } | null = null
  /** The island's box size on the zoomed-out map, measured on the bus (the zoom is always the same) */
  private islandSize: { w: number; h: number } | null = null

  /** A spot given as a fraction of the island's box, on this picture; sides cut off use the known size */
  private spotInIsland(box: IslandBox, spot: { x: number; y: number }): { x: number; y: number } | null {
    const size = this.islandSize
    const bw = box.x1 - box.x0
    const bh = box.y1 - box.y0
    let x: number
    let y: number
    if (!box.cut.l && !box.cut.r) x = box.x0 + spot.x * (size && Math.abs(bw - size.w) > size.w * 0.06 ? size.w : bw)
    else if (!size || (box.cut.l && box.cut.r)) return null
    else x = box.cut.r ? box.x0 + spot.x * size.w : box.x1 - (1 - spot.x) * size.w
    if (!box.cut.t && !box.cut.b) y = box.y0 + spot.y * (size && Math.abs(bh - size.h) > size.h * 0.06 ? size.h : bh)
    else if (!size || (box.cut.t && box.cut.b)) return null
    else y = box.cut.b ? box.y0 + spot.y * size.h : box.y1 - (1 - spot.y) * size.h
    return { x: Math.round(x), y: Math.round(y) }
  }

  /** The route being flown to: its start is found again on each look at the map (the map pans) */
  private navRoute: FortniteRoute | null = null
  private playerSeenAt = 0

  /**
   * Opens the map, finds her arrow (where she is and which way the camera faces), turns towards the
   * marker and closes the map. No compass or text involved. The turn and distance, or null.
   */
  private async navigateByMap(): Promise<{ distance: number; turn: number } | null> {
    if (!this.mapTarget) return null
    const { w } = screenSize()
    await this.tap(this.config.keys.map)
    await sleep(900)
    await this.zoomOutMap()
    // Each time the map opens it's panned differently (Restablecer centres it on her): the target is
    // worked out again from the island's outline, and her arrow is the one near the middle
    let panned = false
    if (this.navRoute?.islandSpot) {
      const shot = await grabGray(this.config.markerColor, 960)
      // Centred on her near the island's edge, part of it falls off the picture: then the box is only
      // trusted on the sides that are really there, with the island's size from the bus
      const box = shot ? islandBox(shot, !!this.islandSize) : null
      const target = box ? this.spotInIsland(box, this.navRoute.islandSpot) : null
      if (target) {
        // Aim a little north of the start: there it's open grass, while short of it (south) are the
        // compound's walls she can't walk through. Missing long is the miss that can be walked back
        this.mapTarget = { x: target.x, y: Math.round(target.y - w * 0.006) }
        panned = true
      } else {
        this.log('Map nav: island not found, keeping the old target')
        if (shot) this.saveDebug('nav-island-miss', shot.jpeg, {})
      }
    }
    // The marker pin is white too; it isn't her. Only right on the pin (its body sits just above the
    // point): close to the marker her own arrow is there too, and a wide berth hid it
    const candidates = await findPlayerArrowOnMap([{ x: this.mapTarget.x, y: this.mapTarget.y - w * 0.006, r: w * 0.007 }])
    await this.tap(this.config.keys.map)
    await sleep(250)
    const good = candidates.filter((c) => c.iou >= 0.55)
    // Near where she was last time beats a better shape somewhere else; far away, only a clear arrow
    // (another white icon once sent her the wrong way)
    // Between two looks she moves a few dozen pixels on the map: anything farther is another icon
    // (more the longer since the last look: gliding she covers a lot)
    const secs = this.playerSeenAt ? (Date.now() - this.playerSeenAt) / 1000 : 10
    const reach = w * (0.03 + 0.005 * secs)
    const near = this.playerOnMap ? good.filter((c) => Math.hypot(c.x - this.playerOnMap!.x, c.y - this.playerOnMap!.y) < reach) : []
    const { h } = screenSize()
    // Restablecer centres the map on her, so near the middle is her even when the island wasn't found
    const centred = good.filter((c) => c.iou >= 0.6 && Math.hypot(c.x - w / 2, c.y - h * 0.53) < w * 0.05)
    // The map opens centred on her: an arrow-like icon elsewhere (iou ~0.57, always heading 55) once
    // turned her 169 degrees the wrong way, so off-centre only a clear arrow counts
    let pick = centred[0] || (panned ? undefined : near.find((c) => c.iou >= 0.65)) || (this.playerOnMap || panned ? undefined : good.find((c) => c.iou >= 0.7))
    if (!pick) {
      this.log('Map nav: her arrow not found', candidates.slice(0, 3))
      return null
    }
    this.playerOnMap = { x: pick.x, y: pick.y }
    this.playerSeenAt = Date.now()
    // Self-calibration: the last turn asked for vs how much the arrow really turned since. The mouse
    // sensitivity in the game decides how far a count turns the camera, and it can't be known ahead
    if (this.lastNav && this.yawSinceNav === this.lastNav.turn && Math.abs(this.lastNav.turn) >= 20 && (this.lastNavDistance ?? 0) > screenSize().w * 0.05) {
      const actual = headingDelta(this.lastNav.heading, pick.heading)
      const ratio = this.lastNav.turn / actual
      if (Math.sign(actual) === Math.sign(this.lastNav.turn) && ratio > 0.3 && ratio < 4) {
        const before = this.config.countsPerDegree
        const next = Math.round(before * (1 + (ratio - 1) * 0.8) * 10) / 10
        this.config.countsPerDegree = next
        try {
          const saved = loadFortniteConfig()
          saved.countsPerDegree = next
          saveFortniteConfig(saved)
        } catch {}
        this.log('Calibration: asked', Math.round(this.lastNav.turn), 'turned', Math.round(actual), 'countsPerDegree', before, '->', next)
      }
    }
    const bearing = mapBearing(pick, this.mapTarget)
    const distance = Math.round(Math.hypot(pick.x - this.mapTarget.x, pick.y - this.mapTarget.y))
    const turn = headingDelta(pick.heading, bearing)
    // Almost there, a sudden about-turn is a misread, not her overshooting by that much
    // Only really close (zoomed out, w*0.06 was ~500 m and kept her flying away), and never while
    // the metres on her marker are going up: then she is flying away and has to turn round
    if (this.lastNavDistance != null && this.lastNavDistance < w * 0.012 && !this.markerRising && Math.abs(turn) > 100) {
      this.log('Map nav: ignoring a', Math.round(turn), 'degree turn this close to the marker', { x: pick.x, y: pick.y }, pick.iou)
      return { distance: this.lastNavDistance, turn: 0 }
    }
    this.lastNavDistance = distance
    this.log('Map nav: at', { x: pick.x, y: pick.y }, 'facing', pick.heading, 'marker bearing', Math.round(bearing), 'turn', Math.round(turn), 'distance', distance, 'shape', pick.iou)
    await this.turn(turn, 0)
    this.lastNav = { heading: pick.heading, turn }
    this.yawSinceNav = turn
    return { distance, turn }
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
    this.log('Eliminated (', back.text, ')')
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
      // The lobby's own menu (its first item quits the game): close it, she's already in the lobby
      if (findWords(lines, ['cerrar fortnite', 'quit fortnite', 'exit fortnite'])) {
        this.log('Leave: that is the lobby menu, closing it')
        await this.tap(this.config.keys.menu)
        await this.wait(800)
        return
      }
      if (this.playButton(lines) && !findWords(lines, this.config.words.leave)) return
      let leave = findWords(lines, this.config.words.leave)
      if (!leave) {
        await this.tap(this.config.keys.menu)
        await this.wait(1200)
        lines = await readText(undefined, this.lang)
        leave = findWords(lines, this.config.words.leave)
      }
      if (!leave) {
        // Esc opens the Social panel; "Volver a la sala" is behind its menu button (three lines, top right)
        const { w, h } = screenSize()
        await fortniteInput.click(Math.round(w * 0.8734), Math.round(h * 0.0653))
        await this.wait(1200)
        lines = await readText(undefined, this.lang)
        if (findWords(lines, ['cerrar fortnite', 'quit fortnite', 'exit fortnite'])) {
          this.log('Leave: that is the lobby menu, closing it')
          await this.tap(this.config.keys.menu)
          await this.wait(800)
          return
        }
        leave = findWords(lines, this.config.words.leave)
        this.log('Leave: menu button, found', leave ? 'the leave button' : 'nothing')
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

  /** Which way the camera looks: the minimap arrow first (no text reading), the compass labels if that fails */
  private async cameraHeading(): Promise<number | null> {
    const arrow = await readMinimapHeading()
    if (arrow) return arrow.heading
    return readHeading(this.config.compassRegion, this.lang)
  }

  /** Turns until the compass says `target`. False when the compass can't be read */
  private async faceHeading(target: number | null): Promise<boolean> {
    if (target == null) return false
    for (let i = 0; i < 4; i++) {
      this.check()
      const now = await this.cameraHeading()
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
    const { w, h } = screenSize()
    const k = this.config.keys
    const started = Date.now()
    let best = Infinity
    // Only a fresh, plausible reading from the air: other labels nearby (fruits, quests) must not pass for it
    let expected: number | null = this.glideMarkerM && Date.now() - this.glideMarkerM.at < 8_000 && this.glideMarkerM.m <= 150 ? this.glideMarkerM.m : null
    this.glideMarkerM = null
    let walking = false
    let sprinting = false
    let lastSeenM: number | null = null
    let progress = Infinity
    let progressAt = Date.now()
    let unstick = 0
    let searching = 0
    const halt = async (): Promise<void> => {
      if (walking) await fortniteInput.key(k.forward, false)
      walking = false
    }
    const go = async (sprint: boolean): Promise<void> => {
      if (sprint !== sprinting) {
        await fortniteInput.key(k.sprint, sprint)
        sprinting = sprint
      }
      if (!walking) await fortniteInput.key(k.forward, true)
      walking = true
    }
    await this.closeOverlays()
    try {
      while (Date.now() - started < 120_000) {
        this.check()
        // Direction from the minimap (her arrow in the middle, the blue pin, north up): always there,
        // unlike the label on screen that slides to the edges. Metres from the label when it can be read
        const mm = await findMinimapMarker()
        let label = await findMarkerText(this.lang, Number.isFinite(best) ? best : expected, Number.isFinite(best) ? best + 40 : 400)
        let facingNow: number | null = null
        if (mm) facingNow = await this.cameraHeading()
        // A label is hers only where the minimap says the marker is: ahead → near the middle, behind →
        // pinned to the bottom, to a side → that side ("9 m" labels of other things once passed for it)
        if (label && mm && facingNow != null && Math.hypot(mm.dx, mm.dy) > 4) {
          const rel = headingDelta(facingNow, ((Math.atan2(mm.dx, -mm.dy) * 180) / Math.PI + 360) % 360)
          const lx = (label.x - w / 2) / (w / 2)
          const behindPinned = label.y > h * 0.88
          const agrees = Math.abs(rel) > 120 ? behindPinned || Math.abs(lx) > 0.8 : Math.abs(rel) < 50 ? Math.abs(lx - rel / 50) < 0.6 && !behindPinned : Math.sign(lx) === Math.sign(rel)
          if (!agrees) label = null
        }
        const d = label?.distance ?? null
        const px = mm ? Math.hypot(mm.dx, mm.dy) : null
        if (d != null && px != null && px > 6 && d > 8) this.mmScale = this.mmScale ? this.mmScale * 0.8 + (d / px) * 0.2 : d / px
        const metres = d ?? (px != null && this.mmScale ? Math.round(px * this.mmScale) : null)
        if (metres != null) {
          lastSeenM = metres
          if (metres < best) best = metres
          expected = null
        }
        if (d != null && d <= Math.max(3, this.config.anchorDistance)) break
        if (d == null && px != null && px <= 2.5) break
        if (!mm && !label) {
          await halt()
          if (await this.closeOverlays()) continue
          await this.checkEliminated()
          if (++searching > 12) break
          await this.turn(60, 0)
          await this.wait(200)
          continue
        }
        searching = 0
        let turnBy: number
        if (mm) {
          const facing = facingNow
          if (facing == null) {
            await halt()
            await this.wait(200)
            continue
          }
          const bearing = (Math.atan2(mm.dx, -mm.dy) * 180) / Math.PI
          turnBy = headingDelta(facing, (bearing + 360) % 360)
        } else {
          // Label only: its place on screen (pinned to the bottom = behind her)
          turnBy = label!.y > h * 0.88 ? 150 : ((label!.x - w / 2) / (w / 2)) * 45
        }
        const near = metres != null && metres < 12
        // Not facing it: stand and turn first (turning while walking made her circle round the spot)
        if (Math.abs(turnBy) > (near ? 12 : 25)) {
          await halt()
          await this.turn(turnBy, 0)
          await this.wait(180)
          progressAt = Date.now()
          continue
        }
        await this.turn(turnBy * 0.8, 0)
        // Stuck against something: the distance doesn't go down. Jump, then step round it sideways
        const gauge = metres ?? (px != null ? px * 2 : null)
        if (gauge != null) {
          if (gauge < progress - 1.5) {
            progress = gauge
            progressAt = Date.now()
            unstick = 0
          } else if (Date.now() - progressAt > 2500 && !near) {
            unstick++
            this.log('Walk: stuck at', metres, 'm, try', unstick)
            await go(false)
            await this.tap(k.jump)
            await this.wait(400)
            if (unstick >= 2) {
              const side = Math.floor(unstick / 2) % 2 === 0 ? k.right : k.left
              await fortniteInput.key(side, true)
              await this.wait(1200 + 400 * Math.min(5, unstick))
              await fortniteInput.key(side, false)
            }
            progressAt = Date.now()
          }
        }
        await go(metres == null || metres > 10)
        // The last metres in short steps, so she stops on it
        if (near) {
          await this.wait(metres! < 5 ? 110 : 200)
          await halt()
        } else await this.wait(250)
      }
    } finally {
      await fortniteInput.key(k.forward, false)
      await fortniteInput.key(k.sprint, false)
    }
    if (lastSeenM != null) this.glideMarkerM = { m: lastSeenM, at: Date.now() }
    const reached = best <= Math.max(6, this.config.anchorDistance + 2)
    this.log(reached ? 'At the start of the route, closest' : 'Did not reach the start of the route, closest', best, 'm')
    return reached
  }

  /** The inventory or another panel open over the game hides the minimap and the marker: Esc closes it */
  private async closeOverlays(): Promise<boolean> {
    const open = await findOnScreen(['soltar objeto', 'espiritu equipado', 'inspeccionar', 'drop item', 'equipped spirit'], undefined, this.lang)
    if (!open) return false
    this.log('A panel is open over the game (inventory?): closing it')
    await this.tap(this.config.keys.menu)
    await this.wait(600)
    return true
  }

  /** Metres per minimap pixel, learnt from label readings while walking */
  private mmScale: number | null = null

  /** The recorded route: start point, facing, then one piece per chest */
  private async replay(route: RecordedRoute): Promise<void> {
    if (!this.markerPlaced) {
      this.log('No marker this match: skipping the route')
      this.speak(this.es ? '[sad] Esta partida no pude poner el marcador, así que no sé dónde arranca el recorrido. Salgo y busco otra.' : "[sad] I couldn't place the marker this match, so I don't know where the route starts. Leaving for another.")
      return
    }
    // Twice: the first try may start while she's still coming down
    let reached = await this.walkToAnchor()
    for (let i = 0; i < 2 && !reached; i++) {
      await this.wait(2000)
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
      const anchorHeading = await this.cameraHeading()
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
          const heading = await this.cameraHeading()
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
      if (map.fine) recorded.fineTemplate = map.fine
      const file = saveRecordedRoute(state.name, recorded)
      const config = loadFortniteConfig()
      const route: FortniteRoute = { name: state.name, poi: state.poi, poiOffset: map.poiOffset || undefined, recording: file, islandSpot: map.islandSpot || undefined }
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

  // ---------- fixing a route's start ----------

  /** Which way the camera faces now (testing) */
  public async headingNow(): Promise<number | null> {
    this.config = loadFortniteConfig()
    return this.cameraHeading()
  }

  /** Opens the map all the way out, saves a picture of it (testing: to see where things are), closes it */
  public async mapShot(): Promise<string | null> {
    this.config = loadFortniteConfig()
    if (!(await fortniteInput.focus(this.config.processName))) return null
    await fortniteInput.tap(this.config.keys.map)
    await sleep(1300)
    await this.zoomOutMap()
    const { w, h } = screenSize()
    const look = await lookAtScreen({ x: 0, y: 0, w, h, jpeg: true, maxSide: w, quality: 90 })
    await fortniteInput.tap(this.config.keys.map)
    if (!look?.jpeg) return null
    const file = path.join(app.getPath('userData'), 'fortnite-debug', 'mapshot.jpg')
    fs.writeFileSync(file, Buffer.from(look.jpeg, 'base64'))
    return file
  }

  /**
   * Sets where a route starts on the zoomed-out map (screen point) and, when given, which way it
   * starts facing: the picture of the map around the point and the point itself are saved, so the
   * marker goes exactly there on the bus.
   */
  public async setRouteStart(routeName: string | undefined, spot: { x: number; y: number } | null, heading: number | null): Promise<{ ok: boolean; reason?: string; spot?: { x: number; y: number }; heading?: number | null }> {
    this.config = loadFortniteConfig()
    const route = this.pickRoute(routeName)
    if (!route?.recording) return { ok: false, reason: 'no recorded route' }
    const recorded = loadRecordedRoute(route.recording)
    if (!recorded) return { ok: false, reason: 'recording unreadable' }
    if (!(await fortniteInput.focus(this.config.processName))) return { ok: false, reason: 'game' }
    if (spot) {
      await fortniteInput.tap(this.config.keys.map)
      await sleep(1300)
      await this.zoomOutMap()
      const shot = await grabGray(this.config.markerColor)
      await fortniteInput.tap(this.config.keys.map)
      await sleep(600)
      const template = shot ? cutMapTemplate(shot, spot.x, spot.y) : null
      if (!template) return { ok: false, reason: 'map picture' }
      recorded.mapTemplate = template
      route.mapSpot = spot
      route.mapZoom = 1
    }
    if (heading != null) recorded.anchorHeading = Math.round(heading)
    saveRecordedRoute(route.name, recorded)
    const saved = loadFortniteConfig()
    const r = saved.routes.find((x) => x.name === route.name)
    if (r) {
      if (spot) {
        r.mapSpot = spot
        r.mapZoom = 1
      }
      saveFortniteConfig(saved)
    }
    this.log('Route start set:', route.name, { spot, heading: recorded.anchorHeading })
    return { ok: true, spot: spot || route.mapSpot, heading: recorded.anchorHeading }
  }

  /**
   * "El recorrido empieza acá": the player stands where the route starts, facing where it starts.
   * Her arrow on the zoomed-out map gives the point; the minimap arrow gives the facing.
   */
  public async routeStartsHere(routeName?: string): Promise<{ ok: boolean; reason?: string }> {
    this.config = loadFortniteConfig()
    if (!(await fortniteInput.focus(this.config.processName))) return { ok: false, reason: 'game' }
    const heading = await this.cameraHeading()
    if (heading == null) return { ok: false, reason: 'heading' }
    // The spot comes from the bus-time map picture (late in a match the storm tints the map and a
    // picture cut then isn't found on the bus); here only the way she faces is saved
    const res = await this.setRouteStart(routeName, null, heading)
    return res.ok ? { ok: true } : { ok: false, reason: res.reason }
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
