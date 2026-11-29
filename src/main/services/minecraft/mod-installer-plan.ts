/**
 * What installing Capri Craft writes, as plain functions (no Electron, no network), so the rules can
 * be tested: where Minecraft keeps its files on each system, the launcher profile, and which old jars
 * in the mods folder are replaced.
 */
import * as path from 'path'

export const MINECRAFT_VERSION = '26.3'
export const CAPRI_CRAFT_JAR = 'capricraft-0.2.0.jar'
export const BARITONE_URL = 'https://github.com/cabaletta/baritone/releases/download/v1.20.0/baritone-api-fabric-1.20.0.jar'
export const PROFILE_KEY = 'capri-craft'
export const PROFILE_NAME = 'Capri Craft'
/** Its own game directory: the default one may hold mods made for other versions, which would crash 26.3 */
export const GAME_DIR_NAME = 'capri-craft'

/** Where the official launcher keeps versions and profiles */
export function minecraftDir(platform: string, env: Record<string, string | undefined>, home: string): string {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), '.minecraft')
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'minecraft')
  return path.join(home, '.minecraft')
}

/** The launcher keeps profiles in one of these, depending on how it was installed */
export const PROFILE_FILES = ['launcher_profiles.json', 'launcher_profiles_microsoft_store.json']

/** The launcher profile JSON with Capri Craft's profile added or updated; everything else untouched */
export function withCapriProfile(raw: string, versionId: string, gameDir: string, now: string): string {
  const data = JSON.parse(raw || '{}') as { profiles?: Record<string, Record<string, unknown>> }
  const profiles = data.profiles && typeof data.profiles === 'object' ? data.profiles : {}
  const earlier = profiles[PROFILE_KEY] || {}
  profiles[PROFILE_KEY] = {
    ...earlier,
    name: PROFILE_NAME,
    type: 'custom',
    icon: earlier.icon || 'Grass',
    lastVersionId: versionId,
    gameDir,
    created: earlier.created || now,
    lastUsed: now
  }
  data.profiles = profiles
  return JSON.stringify(data, null, 2)
}

/** Jars from an earlier install that the new ones replace (other mods the user added stay) */
export function replacedJars(files: string[]): string[] {
  return files.filter((f) => /^capricraft-.*\.jar$/i.test(f) || /^fabric-api-.*\.jar$/i.test(f) || /^baritone-.*\.jar$/i.test(f))
}

/** The newest stable Fabric Loader in the meta list (the first stable one: the list is newest first) */
export function pickLoader(list: { loader?: { version?: string; stable?: boolean } }[]): string | null {
  const stable = list.find((x) => x.loader?.stable && x.loader.version)
  return stable?.loader?.version || list[0]?.loader?.version || null
}
