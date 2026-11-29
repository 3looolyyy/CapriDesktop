// Finding the latest release without GitHub's API (whose 60 anonymous requests an hour a shared
// connection can use up). Offline parsing, plus the real pages with CAPRI_LIVE=1
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/main/services/release-lookup.ts', import.meta.url), 'utf8')
const lib = {}
runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: lib })
const j = (v) => JSON.parse(JSON.stringify(v))
const REPO = 'nunezValen/CapriDesktop'

test('the tag comes from where /releases/latest redirects', () => {
  assert.equal(lib.tagFromReleaseUrl('https://github.com/nunezValen/CapriDesktop/releases/tag/v1.0.7'), 'v1.0.7')
  assert.equal(lib.tagFromReleaseUrl('https://github.com/nunezValen/CapriDesktop/releases'), null)
})

test('each file gets its own link and SHA-256', () => {
  const a = 'a'.repeat(64)
  const b = 'b'.repeat(64)
  const html = `
    <a href="/nunezValen/CapriDesktop/releases/download/v1.0.7/CapriDesktop-Setup-1.0.7.exe">x</a> <span>sha256:${a}</span> <span>sha256:${a}</span>
    <a href="/nunezValen/CapriDesktop/releases/download/v1.0.7/CapriDesktop-1.0.7.deb">y</a> <span>sha256:${b}</span>
    <a href="/nunezValen/CapriDesktop/archive/refs/tags/v1.0.7.zip">Source code</a>`
  assert.deepEqual(j(lib.parseExpandedAssets(html, REPO, 'v1.0.7')), [
    { name: 'CapriDesktop-Setup-1.0.7.exe', size: 0, browser_download_url: 'https://github.com/nunezValen/CapriDesktop/releases/download/v1.0.7/CapriDesktop-Setup-1.0.7.exe', digest: `sha256:${a}` },
    { name: 'CapriDesktop-1.0.7.deb', size: 0, browser_download_url: 'https://github.com/nunezValen/CapriDesktop/releases/download/v1.0.7/CapriDesktop-1.0.7.deb', digest: `sha256:${b}` }
  ])
})

test('the real release pages (CAPRI_LIVE=1)', { skip: process.env.CAPRI_LIVE !== '1' }, async () => {
  const page = await fetch(`https://github.com/${REPO}/releases/latest`, { headers: { 'User-Agent': 'CapriDesktop-Updater' } })
  const tag = lib.tagFromReleaseUrl(page.url)
  assert.match(tag, /^v\d+\.\d+\.\d+$/)
  const html = await (await fetch(`https://github.com/${REPO}/releases/expanded_assets/${tag}`, { headers: { 'User-Agent': 'CapriDesktop-Updater' } })).text()
  const assets = lib.parseExpandedAssets(html, REPO, tag)
  const exe = assets.find((x) => /setup.*\.exe$/i.test(x.name))
  assert.ok(exe, assets.map((x) => x.name).join(', '))
  assert.match(exe.digest, /^sha256:[0-9a-f]{64}$/)
  assert.ok(assets.some((x) => /\.deb$/.test(x.name)))
  console.log(`${tag}: ${assets.map((x) => `${x.name} ${x.digest.slice(7, 19)}`).join(', ')}`)
})
