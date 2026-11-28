// Questions that reach the model while she watches the screen, screen reactions without a script
// label, and Whisper's prompt echo that nobody said
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

function load(file) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const lib = {}
  runInNewContext(outputText, { exports: lib })
  return lib
}
const { isAboutTheFrame } = load('src/main/agents/scan-intent.ts')
const { stripSpeakerLabel } = load('src/main/services/reaction-text.ts')

// The scanner rule in capri-local-agent: an opinion is a scan only when it points at the frame
const OPINION = /(?:te\s+gusta|do\s+you\s+like|opini[oó]n|qu[eé]\s+te\s+parece|what\s+do\s+you\s+think)/i
const wantsScan = (text) => OPINION.test(text) && isAboutTheFrame(text)

test('opinions about a topic go to the model, opinions about the screen to the scanner', () => {
  for (const text of [
    "what's your opinion about ethical hacking in the future, and about future i'm thinking about 5-10 years from now?",
    "what's your opinion about how useful gonna be ethical hacking in the future in at least 5-10 years from now?",
    'do you like pizza?',
    'qué te parece la inteligencia artificial?',
    '¿te gusta el rock?',
    'what do you think about that?',
    'what do you think it will look like in ten years?'
  ]) {
    assert.equal(wantsScan(text), false, text)
  }
  for (const text of [
    'do you like this?',
    'what do you think of this drawing?',
    '¿qué te parece esto?',
    'te gusta este dibujo?',
    "what's your opinion on what's on my screen?",
    'qué opinión tenés de lo que ves en la pantalla?'
  ]) {
    assert.equal(wantsScan(text), true, text)
  }
})

test("a screen reaction loses the speaker label, the user's name included", () => {
  assert.equal(
    stripSpeakerLabel(`Alex: "Wow, this stream is lit up with all sorts of stuff!"`, ['Alex']),
    `"Wow, this stream is lit up with all sorts of stuff!"`
  )
  assert.equal(stripSpeakerLabel('alex: Wow, that stream is lit!', ['Alex']), 'Wow, that stream is lit!')
  assert.equal(stripSpeakerLabel('Capri: "Nice combo, choom!"'), '"Nice combo, choom!"')
  assert.equal(stripSpeakerLabel('**Reacción:** ¡Qué jugada!'), '¡Qué jugada!')
  // A stranger's label only goes when a quoted line follows it
  assert.equal(stripSpeakerLabel('Sam: "This build is cursed"'), '"This build is cursed"')
  assert.equal(stripSpeakerLabel('Note to self: that boss hits hard.'), 'Note to self: that boss hits hard.')
  assert.equal(stripSpeakerLabel('Wow, that combo was preem!'), 'Wow, that combo was preem!')
})

test("Whisper's copy of its own prompt is no speech, real requests with those words are", () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const check = `
import sys, json, re
sys.argv = ["x"]
src = open("scripts/capri_voice.py", encoding="utf-8").read()
start = src.index("WHISPER_NAMES = (")
end = src.index("def choose_language")
ns = {"re": re}
exec(src[start:end], ns)
cases = json.loads(sys.stdin.buffer.read().decode("utf-8"))
print(json.dumps([ns["is_prompt_echo"](t, ns["whisper_prompt"](lang)) for t, lang in cases]))
`
  const cases = [
    ['Capri, Cyberpunk 2077, Night City, Ripperdoc, Cyberware, Choom,', 'en'],
    ['Cyberpunk 2077, Night City, ripperdoc, cyberware, choom, choomba, netrunner', 'en'],
    ['Nearest ripperdoc, drop point, game mode, clip that', 'en'],
    ['Matasanos, clipea eso, clipealo, guardá el clip', 'es'],
    ['Capri, open Cyberpunk 2077', 'en'],
    ['Capri, where is the nearest ripperdoc?', 'en'],
    ['What should we do next?', 'en'],
    ['Capri, can we beat that Garen?', 'en'],
    ["Capri, what's your opinion about ethical hacking in the future?", 'en'],
    ['Abrí Spotify, por favor', 'es']
  ]
  const out = JSON.parse(execFileSync(python, ['-I', '-c', check], { input: JSON.stringify(cases), cwd: new URL('..', import.meta.url) }).toString())
  assert.deepEqual(out, [true, true, true, true, false, false, false, false, false, false])
})
