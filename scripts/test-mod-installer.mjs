// The Minecraft mod button: the launcher profile it writes, the jars it replaces, and (with
// CAPRI_LIVE=1) a real install into a throwaway .minecraft folder with the real downloads
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capri-mod-test-'))
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }))
const require = createRequire(import.meta.url)

async function bundle(entry, out, plugins = []) {
  await build({ entryPoints: [path.join(root, entry)], outfile: path.join(work, out), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error', plugins })
  return require(path.join(work, out))
}

test('the launcher profile gets its own Capri Craft entry and keeps every other profile', async () => {
  const plan = await bundle('src/main/services/minecraft/mod-installer-plan.ts', 'plan.cjs')
  const before = JSON.stringify({ profiles: { abc: { name: 'My 1.20.1 modpack', lastVersionId: 'fabric-loader-0.15-1.20.1', gameDir: 'X' } }, settings: { keepLauncherOpen: true }, version: 3 })
  const after = JSON.parse(plan.withCapriProfile(before, 'fabric-loader-0.20.1-26.3', 'C:\\mc\\capri-craft', '2026-11-29T00:00:00.000Z'))
  assert.deepEqual(after.profiles.abc, { name: 'My 1.20.1 modpack', lastVersionId: 'fabric-loader-0.15-1.20.1', gameDir: 'X' })
  assert.deepEqual(after.settings, { keepLauncherOpen: true })
  assert.equal(after.profiles['capri-craft'].lastVersionId, 'fabric-loader-0.20.1-26.3')
  assert.equal(after.profiles['capri-craft'].gameDir, 'C:\\mc\\capri-craft')
  assert.equal(after.profiles['capri-craft'].name, 'Capri Craft')
  // Installing again updates it, keeping when it was created
  const again = JSON.parse(plan.withCapriProfile(JSON.stringify(after), 'fabric-loader-0.21.0-26.3', 'C:\\mc\\capri-craft', '2026-12-01T00:00:00.000Z'))
  assert.equal(again.profiles['capri-craft'].created, '2026-11-29T00:00:00.000Z')
  assert.equal(again.profiles['capri-craft'].lastVersionId, 'fabric-loader-0.21.0-26.3')

  assert.deepEqual(plan.replacedJars(['capricraft-0.1.0.jar', 'fabric-api-0.160.0+26.3.jar', 'baritone-api-fabric-1.20.0.jar', 'sodium-0.6.jar', 'notes.txt']), ['capricraft-0.1.0.jar', 'fabric-api-0.160.0+26.3.jar', 'baritone-api-fabric-1.20.0.jar'])
  assert.equal(plan.pickLoader([{ loader: { version: '0.21.0-beta', stable: false } }, { loader: { version: '0.20.1', stable: true } }]), '0.20.1')
  assert.equal(plan.minecraftDir('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a'), path.join('C:\\Users\\a\\AppData\\Roaming', '.minecraft'))
  assert.equal(plan.minecraftDir('linux', {}, '/home/a'), path.join('/home/a', '.minecraft'))
})

test('with no Minecraft launcher it says so and writes nothing', async () => {
  const lib = await installer()
  process.env.APPDATA = path.join(work, 'no-launcher')
  const res = await lib.installCapriCraftMod()
  assert.deepEqual(res, { ok: false, reason: 'no-launcher' })
  assert.equal(fs.existsSync(path.join(work, 'no-launcher', '.minecraft', 'capri-craft')), false)
})

test('a real install into a throwaway .minecraft (CAPRI_LIVE=1)', { skip: process.env.CAPRI_LIVE !== '1' }, async () => {
  const lib = await installer()
  const appData = path.join(work, 'appdata')
  const mc = path.join(appData, '.minecraft')
  fs.mkdirSync(path.join(mc, 'capri-craft', 'mods'), { recursive: true })
  fs.writeFileSync(path.join(mc, 'launcher_profiles.json'), JSON.stringify({ profiles: { other: { name: 'Other', lastVersionId: '1.20.1' } } }))
  fs.writeFileSync(path.join(mc, 'capri-craft', 'mods', 'capricraft-0.1.0.jar'), 'old')
  fs.writeFileSync(path.join(mc, 'capri-craft', 'mods', 'sodium.jar'), 'keep me')
  process.env.APPDATA = appData
  const res = await lib.installCapriCraftMod()
  assert.equal(res.ok, true, JSON.stringify(res))
  const mods = fs.readdirSync(path.join(mc, 'capri-craft', 'mods')).sort()
  assert.ok(mods.includes('capricraft-0.2.0.jar'))
  assert.ok(mods.includes('baritone-api-fabric-1.20.0.jar'))
  assert.ok(mods.some((m) => /^fabric-api-.*26\.3.*\.jar$/.test(m)), mods.join(', '))
  assert.ok(mods.includes('sodium.jar'), 'other mods stay')
  assert.ok(!mods.includes('capricraft-0.1.0.jar'), 'the old Capri Craft is replaced')
  for (const m of mods.filter((m) => m !== 'sodium.jar')) assert.ok(fs.statSync(path.join(mc, 'capri-craft', 'mods', m)).size > 10000, `${m} is a real jar`)
  const profiles = JSON.parse(fs.readFileSync(path.join(mc, 'launcher_profiles.json'), 'utf8')).profiles
  assert.equal(profiles.other.name, 'Other')
  const id = profiles['capri-craft'].lastVersionId
  assert.match(id, /^fabric-loader-.+-26\.3$/)
  const version = JSON.parse(fs.readFileSync(path.join(mc, 'versions', id, `${id}.json`), 'utf8'))
  assert.equal(version.inheritsFrom, '26.3')
  console.log(`installed ${id}: ${mods.join(', ')}`)
})

async function installer() {
  const mock = path.join(work, 'app-paths.cjs')
  fs.writeFileSync(mock, `const path = require('path'); module.exports = { assetPath: (...p) => path.join(${JSON.stringify(path.join(root, 'assets'))}, ...p) }`)
  return bundle('src/main/services/minecraft/mod-installer.ts', `installer-${Date.now()}.cjs`, [
    { name: 'mocks', setup(b) { b.onResolve({ filter: /\/app-paths$/ }, () => ({ path: mock })) } }
  ])
}
