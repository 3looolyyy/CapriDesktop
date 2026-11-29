/**
 * The "Minecraft mod" button: everything Capri needs inside Minecraft Java 26.3, the way the Fabric
 * installer does it but without Java: the Fabric Loader version and a "Capri Craft" launcher profile
 * with its own game folder, then Fabric API, Baritone and the Capri Craft mod in that profile's mods.
 * Afterwards the player opens the launcher, picks "Capri Craft" and plays.
 */
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { assetPath } from '../app-paths'
import {
  BARITONE_URL,
  CAPRI_CRAFT_JAR,
  GAME_DIR_NAME,
  MINECRAFT_VERSION,
  PROFILE_FILES,
  PROFILE_NAME,
  minecraftDir,
  pickLoader,
  replacedJars,
  withCapriProfile
} from './mod-installer-plan'

import type { ModInstallResult } from '../../../shared/backup'
export type { ModInstallResult }

const UA = { 'User-Agent': 'CapriDesktop (Capri Craft installer)' }

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20000) })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`)
  return (await res.json()) as T
}

async function download(url: string, file: string, sha1?: string): Promise<void> {
  const res = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(120000) })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`)
  const data = Buffer.from(await res.arrayBuffer())
  if (sha1 && createHash('sha1').update(data).digest('hex') !== sha1.toLowerCase()) throw new Error(`${path.basename(file)} arrived damaged`)
  const tmp = `${file}.download`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

let running: Promise<ModInstallResult> | null = null

export function installCapriCraftMod(): Promise<ModInstallResult> {
  running ??= install().finally(() => {
    running = null
  })
  return running
}

async function install(): Promise<ModInstallResult> {
  const mcDir = minecraftDir(process.platform, process.env, os.homedir())
  const profileFiles = PROFILE_FILES.map((f) => path.join(mcDir, f)).filter((f) => fs.existsSync(f))
  if (!profileFiles.length) {
    console.warn(`[CapriCraft] No Minecraft launcher profiles in ${mcDir}`)
    return { ok: false, reason: 'no-launcher' }
  }

  // What to download, decided before anything is written
  let loader: string
  let profileJson: { id: string }
  let fabricApi: { url: string; filename: string; sha1?: string }
  try {
    const loaders = await getJson<{ loader?: { version?: string; stable?: boolean } }[]>(`https://meta.fabricmc.net/v2/versions/loader/${MINECRAFT_VERSION}`)
    const picked = pickLoader(loaders)
    if (!picked) throw new Error(`no Fabric Loader for ${MINECRAFT_VERSION}`)
    loader = picked
    profileJson = await getJson<{ id: string }>(`https://meta.fabricmc.net/v2/versions/loader/${MINECRAFT_VERSION}/${loader}/profile/json`)
    const query = `game_versions=${encodeURIComponent(JSON.stringify([MINECRAFT_VERSION]))}&loaders=${encodeURIComponent(JSON.stringify(['fabric']))}`
    const versions = await getJson<{ files: { url: string; filename: string; primary?: boolean; hashes?: { sha1?: string } }[] }[]>(
      `https://api.modrinth.com/v2/project/fabric-api/version?${query}`
    )
    const file = versions[0]?.files.find((f) => f.primary) || versions[0]?.files[0]
    if (!file) throw new Error(`no Fabric API for ${MINECRAFT_VERSION}`)
    fabricApi = { url: file.url, filename: file.filename, sha1: file.hashes?.sha1 }
  } catch (err: any) {
    console.warn('[CapriCraft] Could not reach the download sites:', err?.message || err)
    return { ok: false, reason: 'network', detail: err?.message || String(err) }
  }

  const gameDir = path.join(mcDir, GAME_DIR_NAME)
  const modsDir = path.join(gameDir, 'mods')
  const versionDir = path.join(mcDir, 'versions', profileJson.id)
  const written: string[] = []
  try {
    // The Fabric version, as the official installer leaves it: the JSON and an empty jar beside it
    fs.mkdirSync(versionDir, { recursive: true })
    fs.writeFileSync(path.join(versionDir, `${profileJson.id}.json`), JSON.stringify(profileJson, null, 2))
    const emptyJar = path.join(versionDir, `${profileJson.id}.jar`)
    if (!fs.existsSync(emptyJar)) fs.writeFileSync(emptyJar, '')

    fs.mkdirSync(modsDir, { recursive: true })
    for (const old of replacedJars(fs.readdirSync(modsDir))) fs.rmSync(path.join(modsDir, old), { force: true })
    await download(fabricApi.url, path.join(modsDir, fabricApi.filename), fabricApi.sha1)
    written.push(fabricApi.filename)
    await download(BARITONE_URL, path.join(modsDir, path.basename(BARITONE_URL)))
    written.push(path.basename(BARITONE_URL))
    fs.copyFileSync(assetPath('minecraft', CAPRI_CRAFT_JAR), path.join(modsDir, CAPRI_CRAFT_JAR))
    written.push(CAPRI_CRAFT_JAR)

    // The profile last, once everything it points at is there
    const now = new Date().toISOString()
    for (const file of profileFiles) fs.writeFileSync(file, withCapriProfile(fs.readFileSync(file, 'utf-8'), profileJson.id, gameDir, now))
  } catch (err: any) {
    console.warn('[CapriCraft] Installing the mod failed:', err?.message || err)
    const network = /HTTP|fetch|network|timeout|damaged/i.test(String(err?.message || err))
    return { ok: false, reason: network ? 'network' : 'write', detail: err?.message || String(err) }
  }
  console.log(`[CapriCraft] Installed Fabric ${loader} for ${MINECRAFT_VERSION} and ${written.join(', ')} in ${modsDir}`)
  return { ok: true, profile: PROFILE_NAME, gameDir, loader, files: written }
}
