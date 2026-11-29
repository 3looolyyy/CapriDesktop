/**
 * Development only: a loopback route to drive Fortnite Capri from outside the app while testing
 * (start a match loop, stop it, see what she's doing) without saying it out loud each time.
 * Not started in an installed app.
 *
 *   GET http://127.0.0.1:25600/play[?route=Arlong%20Park]   same as "jugá Fortnite"
 *   GET http://127.0.0.1:25600/stop                          same as "pará"
 *   GET http://127.0.0.1:25600/status                        phase and chest count
 */

import * as http from 'http'
import { app } from 'electron'
import { fortniteBot } from './fortnite-bot'
import { findMinimapMarker, readMinimapHeading } from './fortnite-vision'
import { listAiApps, runAiApp } from '../ai-apps'
import { lookAtScreen } from '../screen-worker'

const PORT = 25600

export function startFortniteDevRoute(): void {
  if (app.isPackaged) return
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
    const send = (body: unknown): void => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    try {
      if (url.pathname === '/play') {
        fortniteBot.landOnly = url.searchParams.get('landonly') === '1'
        // trials=x,y;x,y — landing spots to try in turn (fractions of the island's box)
        const trials = url.searchParams.get('trials')
        fortniteBot.trialSpots = trials ? trials.split(';').map((p) => { const [x, y] = p.split(',').map(Number); return { x, y } }) : null
        fortniteBot.earlyGlider = url.searchParams.get('early') === '1'
        fortniteBot.hunt = url.searchParams.get('hunt') === '1'
        fortniteBot.reachTest = url.searchParams.get('reach') === '1'
      }
      if (url.pathname === '/play') return send(await fortniteBot.start(url.searchParams.get('route') || undefined).then((r) => ({ ok: r.ok, reason: r.reason, route: r.route?.name })))
      if (url.pathname === '/stop') {
        fortniteBot.stop()
        return send({ ok: true })
      }
      if (url.pathname === '/routehere') return send({ ok: await fortniteBot.routeHere(url.searchParams.get('route') || undefined, url.searchParams.get('m') != null ? Number(url.searchParams.get('m')) : undefined) })
      if (url.pathname === '/minimap') return send({ pin: await findMinimapMarker(), arrow: await readMinimapHeading() })
      if (url.pathname === '/aitest') {
        // How fast an installed AI app answers about a game screenshot (for steering by vision)
        const apps = await listAiApps()
        const look = await lookAtScreen({ x: 0, y: 0, w: 1920, h: 1080, jpeg: true, maxSide: 960, quality: 70 })
        if (!look?.jpeg) return send({ ok: false, error: 'no screenshot', apps })
        const t0 = Date.now()
        const out = await runAiApp('antigravity', {
          messages: [{ role: 'user', content: [
            { type: 'text', text: 'Fortnite screenshot. In one short line: is there a treasure chest visible, and which way should the player walk (left, right, ahead, turn around)? Any wall right ahead?' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + look.jpeg } }
          ] }]
        }, url.searchParams.get('model') || '', null, url.searchParams.get('quick') === '1')
        return send({ ok: true, ms: Date.now() - t0, answer: out?.choices?.[0]?.message?.content, apps })
      }
      if (url.pathname === '/leave') return send({ ok: await fortniteBot.leaveMatch() })
      if (url.pathname === '/heading') return send({ heading: await fortniteBot.headingNow() })
      if (url.pathname === '/mapshot') return send({ file: await fortniteBot.mapShot() })
      if (url.pathname === '/setstart') {
        const x = url.searchParams.get('x')
        const y = url.searchParams.get('y')
        const hd = url.searchParams.get('heading')
        return send(await fortniteBot.setRouteStart(url.searchParams.get('route') || undefined, x && y ? { x: Number(x), y: Number(y) } : null, hd != null ? Number(hd) : null))
      }
      if (url.pathname === '/starthere') return send(await fortniteBot.routeStartsHere(url.searchParams.get('route') || undefined))
      if (url.pathname === '/status') return send({ running: fortniteBot.running, phase: fortniteBot.currentPhase, chests: fortniteBot.chests })
      res.writeHead(404)
      res.end()
    } catch (err) {
      send({ ok: false, error: (err as Error).message })
    }
  })
  server.on('error', (err) => console.warn('[Fortnite] Dev route not started:', err.message))
  server.listen(PORT, '127.0.0.1', () => console.log(`[Fortnite] Dev route on http://127.0.0.1:${PORT}`))
  // A dev aid only: it must never be what keeps the process alive (tests, quitting)
  server.unref()
  server.on('error', (err) => console.warn('[Fortnite] Dev route unavailable:', err.message))
}
