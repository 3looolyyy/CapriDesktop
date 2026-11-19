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
import { findMarker, findOnScreen, findWords, readText, screenSize, type Rect } from './fortnite-vision'
import { loadFortniteConfig, loadFortniteStats, saveFortniteStats, type FortniteConfig, type FortniteRoute, type FortniteStats, type RouteStep } from './fortnite-config'

class Stopped extends Error {}
class Eliminated extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export type FortnitePhase = 'idle' | 'lobby' | 'bus' | 'glide' | 'route' | 'leave' | 'watching'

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

  constructor() {
    fortniteInput.onAbort(() => {
      if (this.phase === 'idle') return
      console.log('[Fortnite] F8: stopping')
      this.stop()
      this.speak(this.es ? '[happy] F8. Suelto todo, es tuyo.' : "[happy] F8. Letting go, it's yours.")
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
      if (findWords(lines, this.config.words.bus)) return
      const play = findWords(lines, this.config.words.play)
      if (play && Date.now() - clickedAt > 20000) {
        await fortniteInput.click(play.x + play.w / 2, play.y + play.h / 2)
        clickedAt = Date.now()
        console.log('[Fortnite] Clicked Play')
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

  /** On the bus: marker on the route's place, then jump when it's closest */
  private async bus(route: FortniteRoute): Promise<void> {
    this.phase = 'bus'
    await this.wait(1500)
    const marked = await this.markOnMap(route)
    if (!marked) this.speak(this.es ? `[curious] No encontré "${route.poi}" en el mapa. Salto igual y hago el recorrido donde caiga.` : `[curious] I couldn't find "${route.poi}" on the map. Jumping anyway.`)
    const started = Date.now()
    let best = Infinity
    while (marked && Date.now() - started < this.config.busMaxMs) {
      const marker = await findMarker(this.config.markerColor, this.lang)
      const d = marker?.distance
      if (d != null) {
        if (d <= this.config.busJumpDistance) break
        // It was getting closer and now it's moving away: this is the closest the bus gets
        if (best < Infinity && d > best + 40) break
        best = Math.min(best, d)
      }
      await this.wait(700)
    }
    await this.tap(this.config.keys.jump)
    await this.wait(400)
    await this.tap(this.config.keys.jump)
    console.log('[Fortnite] Jumped, closest marker distance', best)
  }

  private async markOnMap(route: FortniteRoute): Promise<boolean> {
    if (!route.poi.trim()) return false
    await this.tap(this.config.keys.map)
    await this.wait(1300)
    const { w, h } = screenSize()
    // The map sits in the middle of the screen; reading only there skips the side panels
    const mapRegion: Rect = { x: Math.round(w * 0.2), y: 0, w: Math.round(w * 0.6), h }
    let label = await findOnScreen([route.poi], mapRegion, this.lang)
    if (!label) {
      // OCR sometimes splits the name; try its longest word
      const longest = route.poi.split(/\s+/).sort((a, b) => b.length - a.length)[0]
      if (longest && longest.length >= 5) label = await findOnScreen([longest], mapRegion, this.lang)
    }
    if (label) {
      const x = label.x + label.w / 2 + (route.poiOffset?.x || 0) * h
      const y = label.y + label.h / 2 + (route.poiOffset?.y || 0) * h
      await this.ensureFocus()
      await fortniteInput.click(x, y, this.config.mapMarkerButton)
      await this.wait(500)
    }
    await this.tap(this.config.keys.map)
    await this.wait(800)
    return !!label
  }

  /** Flies towards the marker: turn so it's in the middle, look down to dive, forward held */
  private async glide(): Promise<void> {
    this.phase = 'glide'
    const { w, h } = screenSize()
    const started = Date.now()
    let lostSince = 0
    // Head down first: a skydive straight down is the fastest
    await this.turn(0, 35)
    await this.key(this.config.keys.forward, true)
    try {
      while (Date.now() - started < this.config.glideMaxMs) {
        const marker = await findMarker(this.config.markerColor, this.lang)
        if (marker) {
          lostSince = 0
          if (marker.distance != null && marker.distance <= this.config.arriveDistance) break
          const offX = (marker.x - w / 2) / (w / 2)
          const offY = (marker.y - h * 0.62) / (h / 2)
          // Proportional turn; a degree is countsPerDegree, half the screen is roughly 45 degrees
          await this.turn(offX * 40, offY * 25)
        } else {
          // Not on screen: turn in place to find it, and if it's gone for long, we've landed on it
          if (!lostSince) lostSince = Date.now()
          if (Date.now() - lostSince > 12000) break
          await this.turn(45, 0)
        }
        await this.wait(250)
      }
    } finally {
      await fortniteInput.key(this.config.keys.forward, false)
    }
    await this.wait(this.config.landWaitMs)
    // Look straight ahead again for the route (it was recorded looking ahead)
    await this.turn(0, -35)
  }

  private async runRoute(route: FortniteRoute): Promise<void> {
    this.phase = 'route'
    for (const step of route.steps) {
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
        console.log('[Fortnite] No chest here this match')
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
    console.log('[Fortnite] Chest opened, session', this.sessionChests)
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
        console.log('[Fortnite] Counted a chest you opened:', this.sessionChests)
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
