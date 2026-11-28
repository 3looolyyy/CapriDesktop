// Exporting and importing her data: what goes in, what stays out (keys), what this PC keeps, and
// that an import is written on the next start. Electron is replaced by a temp folder and dialogs that
// answer by themselves.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-backup-test-'))
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }))

const mockFile = path.join(work, 'electron-mock.cjs')
fs.writeFileSync(
  mockFile,
  `const state = globalThis.__backupTest
module.exports = {
  app: {
    getPath: (name) => (name === 'userData' ? state.userData : state.documents),
    getVersion: () => '9.9.9',
    isPackaged: true,
    relaunch: () => { state.relaunched++ },
    quit: () => { state.quit++ }
  },
  dialog: {
    showSaveDialog: async () => ({ canceled: false, filePath: state.savePath }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [state.openPath] }),
    showMessageBox: async () => ({ response: state.answer })
  },
  ipcMain: { handle: () => {} },
  shell: { showItemInFolder: () => {} },
  BrowserWindow: { fromWebContents: () => null }
}`
)
const pathsMock = path.join(work, 'app-paths-mock.cjs')
fs.writeFileSync(
  pathsMock,
  `const path = require('path'); const fs = require('fs'); const state = globalThis.__backupTest
const ensure = (d) => { fs.mkdirSync(d, { recursive: true }); return d }
module.exports = { voiceDataDir: () => ensure(path.join(state.userData, 'capri_voice')), learnedDrawingsDir: () => ensure(path.join(state.userData, 'learned_drawings')) }`
)

const out = path.join(work, 'data-backup.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/services/data-backup.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  logLevel: 'error',
  plugins: [
    {
      name: 'backup-mocks',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: mockFile }))
        b.onResolve({ filter: /\/app-paths$/ }, () => ({ path: pathsMock }))
      }
    }
  ]
})

function pc(name) {
  const userData = path.join(work, name)
  fs.mkdirSync(userData, { recursive: true })
  return { userData, documents: work, savePath: '', openPath: '', answer: 0, relaunched: 0, quit: 0 }
}
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2))
}
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf-8'))
const load = () => {
  delete createRequire(import.meta.url).cache[out]
  return createRequire(import.meta.url)(out)
}

test('her data goes from one PC to another without keys, and the new PC keeps its own', async () => {
  // The old PC: memories, name, a macro, a voice with a key, a cloud brain with a key, a drawing
  const oldPc = pc('old-pc')
  write(path.join(oldPc.userData, 'capri_consciousness.json'), { userName: 'Alex', totalConversations: 42, appPaths: { steam: 'C:\\Steam\\steam.exe' }, companionDisplayId: 7, personaVersion: 'old-hash', learnedConcepts: [{ id: '1', concept: 'cats' }] })
  write(path.join(oldPc.userData, 'capri_memory.json'), { enabled: true, facts: [{ text: 'Alex loves ethical hacking' }] })
  write(path.join(oldPc.userData, 'capri_macros.json'), [{ id: 'm1', trigger: 'game time' }])
  write(path.join(oldPc.userData, 'capri_llm.json'), { provider: 'cloud', preset: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt', encryptedKey: 'OLD-PC-SECRET' })
  write(path.join(oldPc.userData, 'capri_voice', 'voice_config.json'), { provider: 'fish_audio', pitch: '+32Hz', fish_audio: { api_key: 'fish-secret', reference_id: 'abc' } })
  write(path.join(oldPc.userData, 'learned_drawings', 'cat.json'), { subject: 'cat', plan: [1, 2, 3] })
  fs.writeFileSync(path.join(oldPc.userData, 'learned_drawings', 'cat.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]))
  // Things that are not hers
  write(path.join(oldPc.userData, 'capri_storage.json'), { dir: 'E:\\Capri' })
  write(path.join(oldPc.userData, 'crash.log'), 'boom')

  globalThis.__backupTest = oldPc
  oldPc.savePath = path.join(work, 'Capri-backup.capri')
  const exported = await load().exportData(null, false)
  assert.equal(exported.success, true)
  const text = fs.readFileSync(oldPc.savePath, 'utf-8')
  assert.doesNotMatch(text, /OLD-PC-SECRET|fish-secret/, 'no keys in the file')
  const backup = JSON.parse(text)
  const paths = backup.files.map((f) => f.path).sort()
  assert.deepEqual(paths, ['data/capri_consciousness.json', 'data/capri_llm.json', 'data/capri_macros.json', 'data/capri_memory.json', 'drawings/cat.json', 'drawings/cat.png', 'voice/voice_config.json'])

  // The new PC: a fresh install with its own key, its own monitor and app paths
  const newPc = pc('new-pc')
  write(path.join(newPc.userData, 'capri_consciousness.json'), { userName: 'choom', totalConversations: 1, appPaths: { steam: '/usr/bin/steam' }, companionDisplayId: 1, lastRunVersion: '9.9.9' })
  write(path.join(newPc.userData, 'capri_llm.json'), { provider: 'local', preset: 'openai', baseUrl: '', model: '', encryptedKey: 'NEW-PC-KEY' })
  write(path.join(newPc.userData, 'capri_voice', 'voice_config.json'), { provider: 'edge-tts', fish_audio: { api_key: 'new-fish-key' } })
  globalThis.__backupTest = newPc
  newPc.openPath = oldPc.savePath
  const lib = load()
  const imported = await lib.importData(null, false)
  assert.equal(imported.success, true)
  assert.equal(newPc.relaunched, 1, 'she restarts')
  assert.equal(newPc.quit, 1, 'through a normal quit, so the voice workers and Ollama are stopped')
  // Nothing written yet: services would save their old data over it while closing
  assert.equal(read(path.join(newPc.userData, 'capri_consciousness.json')).userName, 'choom')
  assert.ok(fs.existsSync(path.join(newPc.userData, 'pending-import.capri')))
  const safety = fs.readdirSync(path.join(newPc.userData, 'backups')).filter((f) => f.startsWith('before-import-'))
  assert.equal(safety.length, 1, "what was there is kept in a backup of its own")

  // The next start
  lib.applyPendingImport()
  const mind = read(path.join(newPc.userData, 'capri_consciousness.json'))
  assert.equal(mind.userName, 'Alex')
  assert.equal(mind.totalConversations, 42)
  assert.deepEqual(mind.learnedConcepts, [{ id: '1', concept: 'cats' }])
  assert.deepEqual(mind.appPaths, { steam: '/usr/bin/steam' }, "this PC's app paths")
  assert.equal(mind.companionDisplayId, 1, "this PC's monitor")
  assert.equal(mind.lastRunVersion, '9.9.9')
  assert.equal(mind.personaVersion, undefined, 'the capri model gets rebuilt with her name')
  assert.deepEqual(read(path.join(newPc.userData, 'capri_memory.json')).facts, [{ text: 'Alex loves ethical hacking' }])
  assert.deepEqual(read(path.join(newPc.userData, 'capri_macros.json')), [{ id: 'm1', trigger: 'game time' }])
  const llm = read(path.join(newPc.userData, 'capri_llm.json'))
  assert.equal(llm.provider, 'cloud')
  assert.equal(llm.encryptedKey, 'NEW-PC-KEY', "this PC's key stays")
  const voice = read(path.join(newPc.userData, 'capri_voice', 'voice_config.json'))
  assert.equal(voice.pitch, '+32Hz')
  assert.equal(voice.fish_audio.reference_id, 'abc')
  assert.equal(voice.fish_audio.api_key, 'new-fish-key')
  assert.deepEqual([...fs.readFileSync(path.join(newPc.userData, 'learned_drawings', 'cat.png'))], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])
  assert.equal(fs.existsSync(path.join(newPc.userData, 'capri_storage.json')), false)
  assert.equal(fs.existsSync(path.join(newPc.userData, 'pending-import.capri')), false, 'applied once')
  // A second start changes nothing
  write(path.join(newPc.userData, 'capri_memory.json'), { enabled: true, facts: [] })
  lib.applyPendingImport()
  assert.deepEqual(read(path.join(newPc.userData, 'capri_memory.json')).facts, [])
})

test('saying no, a file that is not a backup, or one that climbs out of her folders changes nothing', async () => {
  const p = pc('careful-pc')
  write(path.join(p.userData, 'capri_memory.json'), { facts: ['keep me'] })
  globalThis.__backupTest = p
  const lib = load()

  p.openPath = path.join(work, 'notes.json')
  write(p.openPath, { hello: 'world' })
  assert.deepEqual(await lib.importData(null, false), { success: false, error: 'not-a-backup' })

  p.openPath = path.join(work, 'evil.capri')
  write(p.openPath, { format: 'capri-backup', version: 1, files: [{ path: 'data/../../evil.txt', encoding: 'utf8', data: 'x' }] })
  assert.deepEqual(await lib.importData(null, false), { success: false, error: 'bad-file' })

  p.openPath = path.join(work, 'future.capri')
  write(p.openPath, { format: 'capri-backup', version: 99, files: [] })
  assert.deepEqual(await lib.importData(null, false), { success: false, error: 'newer-version' })

  p.openPath = path.join(work, 'ok.capri')
  write(p.openPath, { format: 'capri-backup', version: 1, createdAt: new Date().toISOString(), appVersion: '1', files: [{ path: 'data/capri_memory.json', encoding: 'utf8', data: '{"facts":[]}' }] })
  p.answer = 1
  assert.deepEqual(await lib.importData(null, false), { success: false, cancelled: true })
  assert.equal(p.relaunched, 0)
  assert.equal(fs.existsSync(path.join(p.userData, 'pending-import.capri')), false)

  // A damaged pending import doesn't stop her from starting, and is moved aside
  write(path.join(p.userData, 'pending-import.capri'), '{ broken')
  lib.applyPendingImport()
  assert.equal(fs.existsSync(path.join(p.userData, 'pending-import.capri')), false)
  assert.deepEqual(read(path.join(p.userData, 'capri_memory.json')), { facts: ['keep me'] })
})

test('only her own files can be in a backup', async () => {
  const formatOut = path.join(work, 'format.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/services/data-backup-format.ts')], outfile: formatOut, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' })
  const { isAllowedBackupPath, sanitizeForExport } = createRequire(import.meta.url)(formatOut)
  for (const ok of ['data/capri_memory.json', 'voice/voice_config.local.json', 'drawings/cat.png', 'drawings/gato feliz (2).json']) assert.equal(isAllowedBackupPath(ok), true, ok)
  for (const bad of ['data/../x.json', 'data/crash.log', 'data/capri_storage.json', 'drawings/.hidden', 'drawings/a/b.png', '/etc/passwd', 'C:\\x', 'voice/other.json', 'python-env/x', 'drawings/..']) {
    assert.equal(isAllowedBackupPath(bad), false, bad)
  }
  const cleaned = JSON.parse(sanitizeForExport('voice/voice_config.local.json', JSON.stringify({ provider: 'x', elevenlabs: { api_key: 'k', voice_id: 'v' }, fish_audio: { apiKey: 'k2' } })))
  assert.deepEqual(cleaned, { provider: 'x', elevenlabs: { voice_id: 'v' }, fish_audio: {} })
})
