// Capri Link from the phone's side: pairing with the code (and the wrong code, an expired session,
// too many tries), a phone the PC doesn't know, borrowing her brain, a task on the PC with its
// progress, busy, and unpairing. Electron, her agent and her window are replaced by small fakes; the
// phone side uses the real tweetnacl box, the same as Capri Mobile.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test, after } from 'node:test'

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-phone-link-test-'))
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }))

const port = 47700 + Math.floor(Math.random() * 200)
const userData = path.join(work, 'userData')
fs.mkdirSync(userData)
fs.writeFileSync(path.join(userData, 'capri_phone_link.json'), JSON.stringify({ enabled: false, port }))

const state = {
  userData,
  broadcasts: [],
  visits: [],
  prompts: [],
  chats: [],
  agentBusy: false,
  slowPrompt: 0
}
globalThis.__phoneTest = state

const mocks = {
  electron: `const s = globalThis.__phoneTest
module.exports = {
  app: { getPath: () => s.userData },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => {} }
}`,
  'agent-manager': `const { EventEmitter } = require('events')
const s = globalThis.__phoneTest
class Fake extends EventEmitter {
  getStatus() { return { isRunning: s.agentBusy, mode: 'capri-local' } }
  async sendPrompt(text, _cwd, _mode, source) {
    s.prompts.push({ text, source })
    this.emit('agent-event', { type: 'session.started', source: 'pet' })
    this.emit('agent-event', { type: 'tool.started', toolName: 'open_application', source: 'pet' })
    if (s.slowPrompt) await new Promise((r) => setTimeout(r, s.slowPrompt))
    this.emit('agent-event', { type: 'assistant.delta', text: 'Listo, ', source: 'pet' })
    this.emit('agent-event', { type: 'assistant.delta', text: 'abrí Discord.', source: 'pet' })
    this.emit('agent-event', { type: 'session.finished', source: 'pet' })
  }
}
module.exports = { agentManager: new Fake() }`,
  'window-manager': `const s = globalThis.__phoneTest
module.exports = { windowManager: {
  broadcast: (channel, payload) => s.broadcasts.push({ channel, payload }),
  phoneVisitStart: () => s.visits.push('start'),
  phoneVisitEnd: async () => { s.visits.push('end') }
} }`,
  'llm-gateway': `const s = globalThis.__phoneTest
module.exports = {
  getLocalModel: () => 'capri',
  isCloudMode: () => true,
  llmFetch: async (url, init) => {
    const body = JSON.parse(init.body)
    s.chats.push({ url, body })
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"say":"hola","actions":[]}' } }] }), { status: 200 })
  }
}`,
  'ollama-service': `module.exports = { ollamaService: { ensureRunning: async () => ({ running: true, models: [] }) } }`,
  'user-profile': `module.exports = { getUserName: () => 'Tester' }`,
  'consciousness-service': `module.exports = { consciousnessService: { getPreferredLanguage: () => 'es' } }`
}
const mockFiles = {}
for (const [name, code] of Object.entries(mocks)) {
  mockFiles[name] = path.join(work, `${name}-mock.cjs`)
  fs.writeFileSync(mockFiles[name], code)
}

const out = path.join(work, 'phone-link.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/services/phone-link/phone-link-service.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['bufferutil', 'utf-8-validate'],
  nodePaths: [path.join(root, 'node_modules')],
  logLevel: 'silent',
  plugins: [
    {
      name: 'phone-link-fakes',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: mockFiles.electron }))
        b.onResolve({ filter: /(agent-manager|window-manager|llm-gateway|ollama-service|user-profile|consciousness-service)$/ }, (args) => ({
          path: mockFiles[args.path.split('/').pop()]
        }))
      }
    }
  ]
})

const require = createRequire(path.join(root, 'package.json'))
const { phoneLinkService } = require(out)
const nacl = require('tweetnacl')
const WebSocket = require('ws')
const { encodeInvite, decodeInvite } = await import(
  'data:text/javascript,' +
    encodeURIComponent(
      (
        await build({ entryPoints: [path.join(root, 'src/shared/phone-link.ts')], bundle: true, format: 'esm', platform: 'neutral', write: false })
      ).outputFiles[0].text
    )
)

const b64 = (u8) => Buffer.from(u8).toString('base64')
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'))

/** A phone as Capri Mobile does it: X25519 keys, clear hello, then sealed boxes */
function makePhone() {
  const keys = nacl.box.keyPair()
  return {
    keys,
    async connect() {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/capri-link`)
      const inbox = []
      let waiting = null
      let shared = null
      let pcHello = null
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data))
        let msg
        if (frame.t === 'hello') {
          pcHello = frame
          shared = nacl.box.before(unb64(frame.pub), keys.secretKey)
          msg = frame
        } else {
          const opened = nacl.box.open.after(unb64(frame.b), unb64(frame.n), shared)
          msg = JSON.parse(Buffer.from(opened).toString('utf8'))
        }
        if (waiting) {
          const w = waiting
          waiting = null
          w(msg)
        } else inbox.push(msg)
      })
      const closed = new Promise((r) => ws.on('close', r))
      await new Promise((r, j) => {
        ws.on('open', r)
        ws.on('error', j)
      })
      const next = (ms = 8000) =>
        inbox.length
          ? Promise.resolve(inbox.shift())
          : new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('no message')), ms)
              waiting = (m) => {
                clearTimeout(timer)
                resolve(m)
              }
            })
      ws.send(JSON.stringify({ t: 'hello', v: 1, pub: b64(keys.publicKey), id: 'test-phone' }))
      const hello = await next()
      const send = (msg) => {
        const n = nacl.randomBytes(24)
        ws.send(JSON.stringify({ t: 'box', n: b64(n), b: b64(nacl.box.after(Buffer.from(JSON.stringify(msg)), n, shared)) }))
      }
      return { ws, hello, send, next, closed, get pcHello() { return pcHello } }
    }
  }
}

phoneLinkService.init()
after(() => phoneLinkService.shutdown())

test('both repos carry the same protocol file', () => {
  const mobile = path.resolve(root, '..', 'mobile-capri', 'src', 'link', 'protocol.ts')
  if (!fs.existsSync(mobile)) return
  assert.equal(fs.readFileSync(path.join(root, 'src/shared/phone-link.ts'), 'utf8'), fs.readFileSync(mobile, 'utf8'))
})

test('the invite in the QR survives the round trip', () => {
  const inv = { v: 1, hosts: ['192.168.1.20', '10.0.0.5'], port: 47615, key: 'a+b/c=', code: '012345', name: 'MI PC' }
  assert.deepEqual(decodeInvite(encodeInvite(inv)), inv)
  assert.equal(decodeInvite(encodeInvite({ ...inv, code: '12a456' })), null)
  assert.equal(decodeInvite('https://example.com'), null)
})

test('off by default: nothing listens until it is turned on', async () => {
  assert.equal(phoneLinkService.status().enabled, false)
  await assert.rejects(makePhone().connect())
})

test('pairing: wrong code refused, right code pairs, and the code is single use', async () => {
  const st = await phoneLinkService.startPairing()
  assert.equal(st.enabled, true)
  assert.match(st.pairing.code, /^\d{6}$/)
  assert.match(st.pairing.qr, /^data:image\/png;base64,/)
  await new Promise((r) => setTimeout(r, 150))

  const phone = makePhone()
  let c = await phone.connect()
  assert.equal(c.hello.t, 'hello')
  assert.equal(c.hello.v, 1)
  assert.equal(c.hello.pub, JSON.parse(fs.readFileSync(path.join(userData, 'capri_phone_link.json'), 'utf8')).publicKey)
  const wrong = st.pairing.code === '000000' ? '111111' : '000000'
  c.send({ type: 'pair', code: wrong, deviceName: 'Pixel', platform: 'android' })
  assert.deepEqual(await c.next(), { type: 'error', code: 'bad-code' })
  await c.closed

  c = await phone.connect()
  c.send({ type: 'pair', code: st.pairing.code, deviceName: 'Pixel', platform: 'android' })
  const paired = await c.next()
  assert.equal(paired.type, 'paired')
  assert.equal(phoneLinkService.status().pairing, null)
  const devices = phoneLinkService.status().devices
  assert.equal(devices.length, 1)
  assert.equal(devices[0].name, 'Pixel')
  assert.equal(devices[0].online, true)
  c.ws.close()
  await c.closed

  // Another phone with the same (now used) code
  const other = await makePhone().connect()
  other.send({ type: 'pair', code: st.pairing.code, deviceName: 'Intruso', platform: 'android' })
  assert.deepEqual(await other.next(), { type: 'error', code: 'code-expired' })

  // The paired phone comes back with a ping and is welcomed
  const back = await phone.connect()
  back.send({ type: 'ping' })
  const welcome = await back.next()
  assert.equal(welcome.type, 'welcome')
  assert.equal(welcome.userName, 'Tester')
  assert.equal(welcome.lang, 'es')

  // Borrowing her brain
  back.send({ type: 'chat', id: 'c1', messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'hola' }], json: true })
  const reply = await back.next()
  assert.deepEqual(reply, { type: 'chat.reply', id: 'c1', text: '{"say":"hola","actions":[]}' })
  assert.equal(state.chats.at(-1).body.model, 'capri')
  assert.equal(state.chats.at(-1).body.messages.length, 2)

  // A task: she visits the PC, runs it as a pet prompt, reports progress, comes back
  back.send({ type: 'task', id: 't1', text: 'abrí Discord', lang: 'es' })
  assert.deepEqual(await back.next(), { type: 'task.started', id: 't1' })
  const msgs = []
  for (;;) {
    const m = await back.next(15000)
    msgs.push(m)
    if (m.type === 'task.done') break
  }
  assert.deepEqual(state.prompts.at(-1), { text: 'abrí Discord', source: 'pet' })
  assert.ok(msgs.some((m) => m.type === 'task.progress' && m.tool === 'open_application'))
  assert.ok(msgs.some((m) => m.type === 'task.progress' && m.text === 'abrí Discord.'))
  assert.deepEqual(msgs.at(-1), { type: 'task.done', id: 't1', ok: true, text: 'Listo, abrí Discord.' })
  assert.deepEqual(state.visits, ['start', 'end'])

  // Busy while she's doing something on the desktop
  state.agentBusy = true
  back.send({ type: 'task', id: 't2', text: 'otra cosa', lang: 'es' })
  assert.deepEqual(await back.next(), { type: 'error', code: 'busy', id: 't2' })
  state.agentBusy = false

  // Garbage inside a box is answered, not fatal
  back.ws.send(JSON.stringify({ t: 'box', n: b64(nacl.randomBytes(24)), b: b64(nacl.randomBytes(40)) }))
  assert.deepEqual(await back.next(), { type: 'error', code: 'bad-message' })

  // Unpair from the phone
  back.send({ type: 'unpair' })
  await back.closed
  assert.equal(phoneLinkService.status().devices.length, 0)

  // Now it's a stranger again
  const stranger = await phone.connect()
  stranger.send({ type: 'ping' })
  assert.deepEqual(await stranger.next(), { type: 'error', code: 'not-paired' })
})

test('five wrong codes end the pairing session', async () => {
  const st = await phoneLinkService.startPairing()
  const wrong = st.pairing.code === '999999' ? '888888' : '999999'
  const codes = []
  for (let i = 0; i < 5; i++) {
    const c = await makePhone().connect()
    c.send({ type: 'pair', code: wrong, deviceName: 'x', platform: 'x' })
    codes.push((await c.next()).code)
  }
  assert.deepEqual(codes, ['bad-code', 'bad-code', 'bad-code', 'bad-code', 'too-many-tries'])
  assert.equal(phoneLinkService.status().pairing, null)
  const late = await makePhone().connect()
  late.send({ type: 'pair', code: st.pairing.code, deviceName: 'x', platform: 'x' })
  assert.deepEqual(await late.next(), { type: 'error', code: 'code-expired' })
})

test('the setting, the port and the key pair are saved', () => {
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'capri_phone_link.json'), 'utf8'))
  assert.equal(saved.enabled, true)
  assert.equal(saved.port, port)
  assert.ok(saved.publicKey)
  // safeStorage is off in this fake: the plain fallback is used
  assert.ok(saved.secretPlain && !saved.secretEnc)
})

test('turning it off closes the server', async () => {
  phoneLinkService.setEnabled(false)
  await new Promise((r) => setTimeout(r, 100))
  await assert.rejects(makePhone().connect())
})
