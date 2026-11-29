/**
 * Capri's hands in Fortnite: talks to scripts/fortnite_input.ps1, one PowerShell that stays open and
 * sends keyboard and mouse input with scan codes (what games read). F8 inside that worker is the
 * emergency stop: it lets go of everything at once and tells this side through `onAbort`.
 */

import { spawn, type ChildProcess } from '../hidden-process'
import { scriptPath } from '../app-paths'

type Reply = { id?: number; ok?: boolean; fg?: string; held?: boolean; t?: number; data?: string; diag?: Record<string, unknown>; error?: string; abort?: boolean; hotkey?: string; ready?: boolean }

const REQUEST_TIMEOUT_MS = 6000
const START_TIMEOUT_MS = 20000

class FortniteInput {
  private worker: ChildProcess | null = null
  private ready: Promise<boolean> | null = null
  private buffer = ''
  private nextId = 1
  private pending = new Map<number, (reply: Reply | null) => void>()
  private abortListener: () => void = () => {}
  private hotkeyListener: (key: string) => void = () => {}

  public onAbort(fn: () => void): void {
    this.abortListener = fn
  }

  /** F9 (start/stop a recording), from anywhere, while the worker is open */
  public onHotkey(fn: (key: string) => void): void {
    this.hotkeyListener = fn
  }

  private start(): Promise<boolean> {
    if (this.ready) return this.ready
    if (process.platform !== 'win32') return Promise.resolve(false)
    this.ready = new Promise<boolean>((resolve) => {
      let child: ChildProcess
      try {
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath('fortnite_input.ps1')], {
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch {
        this.ready = null
        return resolve(false)
      }
      this.worker = child
      let stderr = ''
      const timer = setTimeout(() => {
        console.warn('[FortniteInput] Worker took too long to start')
        this.stop()
        resolve(false)
      }, START_TIMEOUT_MS)
      child.stdout!.setEncoding('utf8')
      child.stderr!.setEncoding('utf8')
      child.stderr!.on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-2000)))
      child.stdin!.on('error', () => {})
      child.stdout!.on('data', (chunk: string) => {
        this.buffer += chunk
        let at: number
        while ((at = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, at).trim()
          this.buffer = this.buffer.slice(at + 1)
          if (!line.startsWith('{')) continue
          let msg: Reply
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if (msg.ready) {
            clearTimeout(timer)
            resolve(true)
            continue
          }
          if (msg.abort) {
            this.abortListener()
            continue
          }
          if (msg.hotkey) {
            this.hotkeyListener(msg.hotkey)
            continue
          }
          const done = this.pending.get(Number(msg.id))
          if (!done) continue
          this.pending.delete(Number(msg.id))
          if (msg.error) console.warn('[FortniteInput]', msg.error)
          done(msg)
        }
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (this.worker !== child) return
        if (stderr.trim()) console.warn('[FortniteInput] Worker closed:', code, stderr.trim())
        this.stop()
        resolve(false)
      })
      child.on('error', () => {
        clearTimeout(timer)
        this.stop()
        resolve(false)
      })
    })
    return this.ready
  }

  public stop(): void {
    const child = this.worker
    this.worker = null
    this.ready = null
    this.buffer = ''
    for (const done of this.pending.values()) done(null)
    this.pending.clear()
    if (child && child.exitCode === null) {
      try {
        child.stdin!.end()
        setTimeout(() => child.exitCode === null && child.kill(), 1000).unref()
      } catch {}
    }
  }

  /** timeoutMs 0 = wait as long as it takes (a playback) */
  private async send(req: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Reply | null> {
    if (!(await this.start()) || !this.worker) return null
    const child = this.worker
    const id = this.nextId++
    return new Promise((resolve) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            if (this.pending.delete(id)) resolve(null)
          }, timeoutMs)
        : undefined
      this.pending.set(id, (reply) => {
        clearTimeout(timer)
        resolve(reply)
      })
      child.stdin!.write(`${JSON.stringify({ id, ...req })}\n`)
    })
  }

  public async available(): Promise<boolean> {
    return this.start()
  }

  public async key(key: string, down: boolean): Promise<boolean> {
    return !!(await this.send({ op: 'key', key, down }))?.ok
  }

  public async tap(key: string, ms = 80): Promise<boolean> {
    return !!(await this.send({ op: 'tap', key, ms }))?.ok
  }

  /** Relative mouse move, which turns the camera in game */
  public async move(dx: number, dy: number, steps?: number): Promise<void> {
    if (!dx && !dy) return
    await this.send({ op: 'move', dx: Math.round(dx), dy: Math.round(dy), steps: steps ?? Math.min(30, Math.max(4, Math.round(Math.hypot(dx, dy) / 60))) })
  }

  public async button(button: 'left' | 'right', down: boolean): Promise<void> {
    await this.send({ op: 'button', button, down })
  }

  /** Pointer to a point of the screen (physical pixels) and a click */
  public async click(x: number, y: number, button: 'left' | 'right' = 'left'): Promise<void> {
    await this.send({ op: 'click', button, x: Math.round(x), y: Math.round(y) })
  }

  /** Wheel notches (negative = down) with the pointer at a screen point */
  public async wheel(notches: number, x = -1, y = -1): Promise<void> {
    await this.send({ op: 'wheel', notches: Math.round(notches), x: Math.round(x), y: Math.round(y) }, 10000)
  }

  public async releaseAll(): Promise<void> {
    await this.send({ op: 'release' })
  }

  public async focus(processName: string): Promise<boolean> {
    return !!(await this.send({ op: 'focus', process: processName }))?.ok
  }

  /** Is the player holding that key right now */
  public async isHeld(key: string): Promise<boolean> {
    return !!(await this.send({ op: 'held', key }))?.held
  }

  /** Starts recording what the player does (keys, mouse, wheel), from real devices only */
  public async recordStart(): Promise<boolean> {
    return !!(await this.send({ op: 'recStart' }, 10000))?.ok
  }

  /** Milliseconds since the recording started, -1 when not recording */
  public async recordTime(): Promise<number> {
    const t = (await this.send({ op: 'recTime' }))?.t
    return typeof t === 'number' ? t : -1
  }

  /** Ends the recording: the events ("t,K,scan,1;t,M,dx,dy;...") and what the worker saw, for debugging */
  public async recordStop(): Promise<{ data: string; diag: Record<string, unknown> } | null> {
    const reply = await this.send({ op: 'recStop' }, 20000)
    console.log('[FortniteInput] Recording stopped:', reply ? { ok: reply.ok, length: reply.data?.length ?? 0, diag: reply.diag, error: reply.error } : 'no answer')
    return reply?.ok ? { data: reply.data || '', diag: reply.diag || {} } : null
  }

  /** Plays a recording with its timing; only into `processName`'s window. True when it ran to the end */
  public async play(data: string, processName: string): Promise<boolean> {
    if (!data) return true
    return !!(await this.send({ op: 'play', data, process: processName }, 0))?.ok
  }

  public async playStop(): Promise<void> {
    await this.send({ op: 'playStop' })
  }

  public async foreground(): Promise<string> {
    return (await this.send({ op: 'fg' }))?.fg || ''
  }
}

export const fortniteInput = new FortniteInput()
