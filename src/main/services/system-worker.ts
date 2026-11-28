/**
 * Capri's view of the PC on Windows, from one PowerShell that stays open (scripts/system_worker.ps1):
 * which programs run, the titles of the browser and Spotify windows, the window in front and where
 * a game lives.
 *
 * Before it, each check started its own program: a tasklist every 7 and every 10 seconds, seven
 * `tasklist /v` for the media titles and a PowerShell with a WMI query for VALORANT every 7 seconds.
 * That was about 10 s of CPU per minute (16% of a core) with Capri sitting idle. With the worker the
 * same checks cost under 0.1 s per minute, and the snapshot is shared by every caller for a few
 * seconds. Every function answers null when the worker can't help; the callers keep their old way.
 */

import { spawn, type ChildProcess } from './hidden-process'
import { scriptPath } from './app-paths'

export interface SystemRequest {
  procs?: boolean
  windowsOf?: string[]
  fg?: boolean
  paths?: string[]
}

export interface SystemAnswer {
  names?: string[]
  windows?: { proc: string; title: string }[]
  fg?: { Title: string; Process: string; Path: string; Pid: number; WindowId: string }
  found?: { name: string; pid: number; path: string }[]
}

const REQUEST_TIMEOUT_MS = 6000
const START_TIMEOUT_MS = 20000
/** Nobody asked for a while (polls stopped): the worker closes, the next question opens it again */
const IDLE_CLOSE_MS = 3 * 60_000
const RETRY_AFTER_MS = 60_000

let worker: ChildProcess | null = null
let ready: Promise<boolean> | null = null
let buffer = ''
let nextId = 1
let failedAt = 0
let idleTimer: NodeJS.Timeout | null = null
const pending = new Map<number, (answer: SystemAnswer | null) => void>()

function stop(): void {
  const child = worker
  worker = null
  ready = null
  buffer = ''
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  for (const resolve of pending.values()) resolve(null)
  pending.clear()
  if (child && child.exitCode === null) {
    try {
      child.kill()
    } catch {}
  }
}

function start(): Promise<boolean> {
  if (ready) return ready
  if (process.platform !== 'win32' || Date.now() - failedAt < RETRY_AFTER_MS) return Promise.resolve(false)
  ready = new Promise<boolean>((resolve) => {
    let child: ChildProcess
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath('system_worker.ps1')], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch {
      failedAt = Date.now()
      ready = null
      return resolve(false)
    }
    worker = child
    let stderr = ''
    let started = false
    const fail = (why: string): void => {
      if (worker !== child) return
      console.warn('[SystemWorker] Not available, using one-shot commands:', why)
      failedAt = Date.now()
      stop()
      resolve(false)
    }
    const startTimer = setTimeout(() => fail('took too long to start'), START_TIMEOUT_MS)
    child.stdout!.setEncoding('utf8')
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    child.stdin!.on('error', () => {})
    child.stdout!.on('data', (chunk: string) => {
      if (worker !== child) return
      buffer += chunk
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (!line.startsWith('{')) continue
        let msg: { ready?: boolean; id?: number; error?: string } & SystemAnswer
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.ready) {
          clearTimeout(startTimer)
          started = true
          resolve(true)
          continue
        }
        const done = pending.get(Number(msg.id))
        if (!done) continue
        pending.delete(Number(msg.id))
        done(msg.error ? null : msg)
      }
    })
    child.on('error', (err) => {
      clearTimeout(startTimer)
      fail(err.message)
    })
    child.on('close', (code) => {
      clearTimeout(startTimer)
      if (worker !== child) return
      if (!started) return fail(stderr.trim() || `closed (${code})`)
      stop()
    })
  })
  return ready
}

export function closeSystemWorker(): void {
  stop()
}

/** One question to the worker; null when it can't answer */
export async function askSystem(req: SystemRequest): Promise<SystemAnswer | null> {
  if (!(await start()) || !worker) return null
  const child = worker
  const id = nextId++
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(stop, IDLE_CLOSE_MS)
  idleTimer.unref()
  return new Promise<SystemAnswer | null>((resolve) => {
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return
      console.warn('[SystemWorker] No answer, restarting it')
      if (worker === child) stop()
      resolve(null)
    }, REQUEST_TIMEOUT_MS)
    pending.set(id, (answer) => {
      clearTimeout(timer)
      resolve(answer)
    })
    child.stdin!.write(`${JSON.stringify({ id, ...req })}\n`)
  })
}

/** The checks that run on timers ask within seconds of each other: one answer serves them all */
const SHARE_MS = 3000
const shared = new Map<string, { at: number; answer: Promise<SystemAnswer | null> }>()

function sharedAsk(key: string, req: SystemRequest): Promise<SystemAnswer | null> {
  const hit = shared.get(key)
  if (hit && Date.now() - hit.at < SHARE_MS) return hit.answer
  const answer = askSystem(req)
  shared.set(key, { at: Date.now(), answer })
  return answer
}

/** Names of the running programs, lowercase with .exe ("chrome.exe") */
export async function runningProgramNames(): Promise<Set<string> | null> {
  const answer = await sharedAsk('procs', { procs: true })
  return answer?.names ? new Set(answer.names) : null
}

export const MEDIA_PROGRAMS = ['opera', 'opera_gx', 'chrome', 'msedge', 'brave', 'firefox', 'spotify']

/** Titles of the browser and Spotify windows (the tab or song in front) */
export async function mediaWindowRows(): Promise<{ proc: string; title: string }[] | null> {
  const answer = await sharedAsk('media', { windowsOf: MEDIA_PROGRAMS })
  return answer?.windows ?? null
}

/** The window in front */
export async function foregroundWindow(): Promise<SystemAnswer['fg'] | null> {
  return (await askSystem({ fg: true }))?.fg ?? null
}

/** Where a running program lives, by its name without .exe */
export async function findRunning(name: string): Promise<{ pid: number; path: string } | null | undefined> {
  const answer = await askSystem({ paths: [name] })
  if (!answer) return undefined
  const found = answer.found?.[0]
  return found ? { pid: found.pid, path: found.path } : null
}
