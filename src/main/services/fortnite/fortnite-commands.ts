/**
 * What Capri understands about Fortnite, by voice or chat: play on her own, stop, count chests, how
 * many chests so far. `handled` false when the line isn't about Fortnite, so the rest of her brain
 * gets it.
 */

import { consciousnessService } from '../consciousness-service'
import { fortniteBot } from './fortnite-bot'
import { fortniteConfigPath } from './fortnite-config'

const FORTNITE = /\bfortnite\b|\bfornite\b|\bfortn[aá]it\b|\bforni\b/i
const CHEST = /\bcofres?\b|\bchests?\b/i
const PLAY = /(?<!\p{L})(?:jug[aá](?:r|te|me)?|juega|empez[aá]|arranc[aá]|farme[aá]|busc[aá](?:me)?|busca|and[aá]\s+a\s+(?:buscar|abrir|farmear)|abr[ií]\s+cofres|hac[eé]\s+(?:el|tu)\s+recorrido|play|farm|start|go\s+(?:find|open|loot))(?!\p{L})/iu
const TOKEN = /token\s+pirata|ficha\s+pirata|pirate\s+token/i
const MATCH = /\bpartidas?\b|\bmatch(?:es)?\b|\bgames?\b/i
const STOP = /^(?:capri[\s,]*)?(?:par[aá]|det[eé]nte|stop|basta|fren[aá]|cancel[aá])(?!\p{L})|dej[aá] de (?:jugar|farmear|buscar)|solt[aá] el control|devolv[eé]me el control|stop playing|give me (?:back )?(?:the )?control/iu
const HOW_MANY = /cu[aá]ntos\s+cofres|how\s+many\s+chests|(?:cofres|chests)\s+(?:llev[aá]s|van|abriste|opened)|contador\s+de\s+cofres|chest\s+count/i
const ADD = /(?:sum[aá](?:le)?|agreg[aá](?:le)?|anot[aá]|cont[aá]|add)\s+(\w+\s+)?(?:cofres?|chests?)|abr[ií]\s+(?:un|otro)\s+cofre|\+\s*(\d+)\s*cofres?|opened\s+(?:a|another)\s+chest/i
const SUBTRACT = /(?:rest[aá](?:le)?|sac[aá](?:le)?|quit[aá](?:le)?|remove|subtract)\s+(\w+\s+)?(?:cofres?|chests?)/i
const RESET = /(?:reinici[aá]|resete[aá]|pon[eé]\s+en\s+cero|borr[aá]|reset)\s+(?:el\s+|the\s+)?(?:contador|counter|cofres|chests|chest\s+count)/i
const WATCH = /cont[aá](?:me)?\s+(?:mis|los)\s+cofres|cont[aá]\s+(?:los\s+)?cofres\s+que\s+abro|count\s+(?:my|the)\s+chests/i
const STOP_WATCH = /dej[aá]\s+de\s+contar|stop\s+counting/i
const CALIBRATE = /calibr[aá]|calibrate/i
const ROUTES = /(?:qu[eé]|cu[aá]les)\s+recorridos|which\s+routes|what\s+routes|list\s+(?:the\s+)?routes/i
const RECORD = /(?:grab[aá](?:me|r)?|record)\s+(?:un\s+|una\s+|el\s+|la\s+|mi\s+|a\s+|my\s+|the\s+)?(?:nuevo\s+|new\s+)?(?:recorrido|ruta|route|macro)(?:\s+(?:en|de|at|in|on)\s+(.+?))?[.!?¡¿]*$/i
const CANCEL_RECORD = /cancel[aá]\s+(?:la\s+)?grabaci[oó]n|no\s+grabes|cancel\s+(?:the\s+)?recording/i
const ROUTE_NAME = /(?:\ben\b|\bat\b|\brecorrido\s+(?:de\s+)?|\broute\s+)\s*([\p{L}\d' ]{3,40})$/iu

const NUMBERS: Record<string, number> = { un: 1, uno: 1, una: 1, a: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5 }

function amount(word: string | undefined): number {
  const w = (word || '').trim().toLowerCase()
  if (!w) return 1
  if (/^\d+$/.test(w)) return Math.min(100, Number(w))
  return NUMBERS[w] || 1
}

function es(): boolean {
  return consciousnessService.getPreferredLanguage() === 'es'
}

function countLine(): string {
  const c = fortniteBot.chests
  if (es()) {
    const now = fortniteBot.running ? ` en ${c.sessionMatches} ${c.sessionMatches === 1 ? 'partida' : 'partidas'}` : ''
    const goal = c.goals ? ` Y encontré el token ${c.goals} ${c.goals === 1 ? 'vez' : 'veces'}.` : ''
    return `[happy] Llevo ${c.session} ${c.session === 1 ? 'cofre' : 'cofres'} esta vez${now}, y ${c.total} en total.${goal}`
  }
  const now = fortniteBot.running ? ` in ${c.sessionMatches} ${c.sessionMatches === 1 ? 'match' : 'matches'}` : ''
  const goal = c.goals ? ` And I've found the token ${c.goals} ${c.goals === 1 ? 'time' : 'times'}.` : ''
  return `[happy] ${c.session} ${c.session === 1 ? 'chest' : 'chests'} this time${now}, ${c.total} in total.${goal}`
}

export async function handleFortniteCommand(text: string): Promise<{ handled: boolean; reply?: string }> {
  const t = text.trim()
  const mentions = FORTNITE.test(t)
  const active = fortniteBot.running || fortniteBot.watching
  const s = es()

  if (HOW_MANY.test(t) && (mentions || CHEST.test(t))) return { handled: true, reply: countLine() }

  // "El recorrido empieza acá": standing at the start, facing where it starts
  if (/(?:recorrido|ruta)\s+(?:empieza|arranca|comienza)\s+ac[aá]|(?:route|run)\s+starts\s+here/i.test(t)) {
    const res = await fortniteBot.routeStartsHere()
    return {
      handled: true,
      reply: res.ok
        ? s ? '[happy] Listo, guardé este punto y hacia dónde mirás como el inicio del recorrido.' : '[happy] Done: this spot and the way you face are the start of the route now.'
        : s ? `[sad] No pude guardarlo (${res.reason}). Fijate de estar en la partida con Fortnite adelante.` : `[sad] I couldn't save it (${res.reason}). Make sure you're in a match with Fortnite in front.`
    }
  }

  // "Grabá un recorrido en Brutal Bastion": the next F9 records what the player does
  if (CANCEL_RECORD.test(t) || (STOP.test(t) && (fortniteBot.recordingArmed || fortniteBot.isRecording))) {
    if (!fortniteBot.recordingArmed && !fortniteBot.isRecording) return { handled: false }
    fortniteBot.cancelRecording()
    return { handled: true, reply: s ? '[happy] Listo, no grabo nada.' : "[happy] Okay, I won't record anything." }
  }
  const record = t.match(RECORD)
  if (record) {
    const poi = (record[1] || '').replace(FORTNITE, '').replace(/\s+/g, ' ').trim()
    if (!poi) {
      return {
        handled: true,
        reply: s
          ? '[curious] Decime en qué lugar, con el nombre como sale en el mapa: "grabá un recorrido en ..."'
          : '[curious] Tell me where, with the name as the map shows it: "record a route at ..."'
      }
    }
    const res = await fortniteBot.armRecording(poi)
    if (!res.ok) {
      const why =
        res.reason === 'busy'
          ? s ? 'estoy jugando; decime "pará" primero' : 'I am playing; tell me to stop first'
          : res.reason === 'windows'
            ? s ? 'esto anda solo en Windows' : 'this only works on Windows'
            : s ? 'no pude tomar el teclado y el mouse' : "I couldn't take the keyboard and mouse"
      return { handled: true, reply: s ? `[sad] No puedo grabar: ${why}.` : `[sad] I can't record: ${why}.` }
    }
    return {
      handled: true,
      reply: s
        ? `[excited] Dale. En la partida poné el marcador justo donde arranca tu recorrido en ${poi}, parate encima hasta que marque 0 m, mirá para donde empezás y apretá F9. Hacé el recorrido abriendo los cofres y apretá F9 de nuevo para terminar.`
        : `[excited] Sure. In the match, put the marker right where your route starts at ${poi}, stand on it until it reads 0 m, face where you start and press F9. Run the route opening the chests, then press F9 again to finish.`
    }
  }

  if (RESET.test(t) && (mentions || CHEST.test(t) || /contador|counter/i.test(t))) {
    fortniteBot.resetChests()
    return { handled: true, reply: s ? '[happy] Contador de cofres en cero.' : '[happy] Chest counter back to zero.' }
  }

  const sub = t.match(SUBTRACT)
  if (sub) {
    fortniteBot.addChests(-amount(sub[1]))
    return { handled: true, reply: countLine() }
  }

  const add = t.match(ADD)
  if (add && !WATCH.test(t)) {
    fortniteBot.addChests(amount(add[1] || add[2]))
    return { handled: true, reply: countLine() }
  }

  if (STOP_WATCH.test(t) && fortniteBot.watching) {
    fortniteBot.stopWatching()
    return { handled: true, reply: (s ? '[happy] Dejo de contar. ' : '[happy] I stopped counting. ') + countLine().replace(/^\[happy\] /, '') }
  }

  if (STOP.test(t) && (active || mentions)) {
    const wasRunning = fortniteBot.running
    fortniteBot.stop()
    if (!wasRunning && !mentions) return { handled: true, reply: s ? '[happy] Dejo de contar cofres.' : '[happy] I stopped counting chests.' }
    return { handled: true, reply: (s ? '[happy] Listo, suelto Fortnite. ' : "[happy] Okay, I'm letting go of Fortnite. ") + countLine().replace(/^\[happy\] /, '') }
  }

  if (WATCH.test(t)) {
    const res = await fortniteBot.watchChests()
    if (!res.ok) return { handled: true, reply: s ? '[sad] No pude empezar a contar: esto anda solo en Windows.' : '[sad] I could not start counting: this only works on Windows.' }
    return {
      handled: true,
      reply: s
        ? '[happy] Dale, cuento cada cofre que abras. Preguntame "¿cuántos cofres llevo?" cuando quieras.'
        : '[happy] Sure, I\'ll count every chest you open. Ask me "how many chests?" any time.'
    }
  }

  if (CALIBRATE.test(t) && mentions) {
    const ok = await fortniteBot.calibrationTurn()
    return {
      handled: true,
      reply: ok
        ? s
          ? `[curious] Di una vuelta entera. Si no quedé mirando igual que antes, cambiá "countsPerDegree" en ${fortniteConfigPath()}: más alto si me faltó girar, más bajo si me pasé.`
          : `[curious] I turned a full circle. If I'm not facing where I started, change "countsPerDegree" in ${fortniteConfigPath()}: higher if I turned too little, lower if too much.`
        : s
          ? '[curious] No encontré Fortnite abierto.'
          : "[curious] I couldn't find Fortnite open."
    }
  }

  if (ROUTES.test(t) && (mentions || /recorrido|route/i.test(t))) {
    const names = fortniteBot.routeNames()
    return {
      handled: true,
      reply: s
        ? `[happy] Tengo ${names.length === 1 ? 'este recorrido' : 'estos recorridos'}: ${names.join(', ')}. Se editan en ${fortniteConfigPath()}.`
        : `[happy] My routes: ${names.join(', ')}. You can edit them in ${fortniteConfigPath()}.`
    }
  }

  // "Jugá Fortnite", "buscá partida de Fortnite", "andá a farmear cofres", "buscá el token pirata"
  const wantsPlay = PLAY.test(t) && (mentions || TOKEN.test(t) || (CHEST.test(t) && !/minecraft/i.test(t)) || (MATCH.test(t) && mentions))
  if (!wantsPlay) return { handled: false }
  if (fortniteBot.running) return { handled: true, reply: (s ? '[playful] Ya estoy jugando. ' : "[playful] I'm already playing. ") + countLine().replace(/^\[happy\] /, '') }

  const routeName = t.match(ROUTE_NAME)?.[1]?.replace(FORTNITE, '').trim()
  const res = await fortniteBot.start(routeName || undefined)
  if (!res.ok) {
    const reasons: Record<string, [string, string]> = {
      windows: ['[sad] Jugar Fortnite sola por ahora anda solo en Windows.', '[sad] Playing Fortnite on my own only works on Windows for now.'],
      route: [`[curious] No tengo ningún recorrido de cofres. Armalo en ${fortniteConfigPath()}.`, `[curious] I don't have any chest route. Set one up in ${fortniteConfigPath()}.`],
      input: ['[sad] No pude tomar el teclado y el mouse. ¿PowerShell está bloqueado?', "[sad] I couldn't take the keyboard and mouse. Is PowerShell blocked?"],
      game: ['[curious] No veo Fortnite abierto. Abrilo, quedate en el lobby y pedímelo de nuevo.', "[curious] I can't see Fortnite open. Open it, stay in the lobby and ask me again."]
    }
    const [esLine, enLine] = reasons[res.reason || 'game'] || reasons.game
    return { handled: true, reply: s ? esLine : enLine }
  }
  const route = res.route!
  return {
    handled: true,
    reply: s
      ? `[excited] ¡Vamos! Busco partida, caigo en ${route.poi} y hago el recorrido "${route.name}". Cuento cada cofre. Apretá F8 si querés que suelte todo.`
      : `[excited] Let's go! Finding a match, landing at ${route.poi} and running the "${route.name}" route. I'll count every chest. Press F8 to take back control.`
  }
}
