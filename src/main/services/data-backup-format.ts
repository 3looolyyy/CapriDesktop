/**
 * The backup file of what makes Capri yours: her memories of you, your name and preferences, macros,
 * game notes, your own system prompt, voice settings and the drawings she learned. One JSON file,
 * so it moves between Windows, Linux and a Mac.
 *
 * API keys never go in it: they're encrypted with this computer's keychain and wouldn't open on
 * another one, and a file that people move around shouldn't carry them. Importing keeps the keys
 * and the things that belong to the computer (app paths, monitor, scanner frame) of the PC it's
 * imported on. This file has no Electron or fs, so the rules can be tested on their own.
 */

export const BACKUP_FORMAT = 'capri-backup'
export const BACKUP_VERSION = 1
export const BACKUP_EXTENSION = 'capri'
/** A real backup is a few MB with drawings; anything far bigger isn't one */
export const BACKUP_MAX_BYTES = 200 * 1024 * 1024

export interface BackupFile {
  /** Where it goes, relative to the backup: data/, voice/ or drawings/ */
  path: string
  encoding: 'utf8' | 'base64'
  data: string
}

export interface CapriBackup {
  format: typeof BACKUP_FORMAT
  version: number
  appVersion: string
  createdAt: string
  platform: string
  files: BackupFile[]
}

/** Her data files in the user data folder */
export const DATA_FILES = [
  'capri_consciousness.json',
  'capri_memory.json',
  'capri_macros.json',
  'capri_game_notes.json',
  'capri_system_prompt.json',
  'capri_llm.json',
  'cyberpunk_gig_state.json',
  'mac-features.json'
]

/** Voice settings, in her voice folder */
export const VOICE_FILES = ['voice_config.json', 'voice_config.local.json', 'speech-recognition.json']

/** What belongs to the computer, not to her: kept from the PC the backup is imported on */
export const MACHINE_KEYS = [
  'companionDisplayId',
  'appPaths',
  'knownApps',
  'cyberpunkFolders',
  'cyberpunkSeenRoot',
  'scannerBounds',
  'runAsAdmin',
  'lastRunVersion'
]

const DRAWING_NAME = /^[\p{L}\p{N} _.()-]{1,120}$/u

/** Only her own files, and nothing that could climb out of her folders */
export function isAllowedBackupPath(p: string): boolean {
  if (typeof p !== 'string' || p.includes('..') || p.includes('\\') || p.startsWith('/')) return false
  const [dir, name, ...rest] = p.split('/')
  if (!name || rest.length) return false
  if (dir === 'data') return DATA_FILES.includes(name)
  if (dir === 'voice') return VOICE_FILES.includes(name)
  if (dir === 'drawings') return DRAWING_NAME.test(name) && name !== '.' && !name.startsWith('.')
  return false
}

const parse = (text: string | null | undefined): any => {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Every api_key inside the voice settings (Fish Audio, ElevenLabs...) */
function forEachKeyHolder(cfg: Record<string, any>, fn: (holder: Record<string, any>) => void): void {
  fn(cfg)
  for (const value of Object.values(cfg)) if (isObject(value)) fn(value)
}

const SECRET_FIELD = /^(?:api_?key|encrypted_?key|token|access_?token|refresh_?token|secret)$/i

/** The file as it goes into the backup: the same, minus keys and tokens */
export function sanitizeForExport(path: string, text: string): string {
  const isVoice = path.startsWith('voice/')
  if (path !== 'data/capri_llm.json' && !isVoice) return text
  const cfg = parse(text)
  if (!isObject(cfg)) return text
  forEachKeyHolder(cfg, (holder) => {
    for (const field of Object.keys(holder)) if (SECRET_FIELD.test(field)) delete holder[field]
  })
  return JSON.stringify(cfg, null, 2)
}

/**
 * The file as it's written on import: what the backup has, plus what this computer keeps (its keys,
 * its app paths and monitor). `current` is the file on this PC, null when there's none.
 */
export function mergeOnImport(path: string, imported: string, current: string | null): string {
  if (path === 'data/capri_consciousness.json') {
    const next = parse(imported)
    if (!isObject(next)) return imported
    const here = parse(current)
    for (const key of MACHINE_KEYS) {
      if (isObject(here) && key in here) next[key] = here[key]
      else delete next[key]
    }
    // The capri model is rebuilt with the name in the backup
    delete next.personaVersion
    return JSON.stringify(next, null, 2)
  }
  if (path === 'data/capri_llm.json' || path.startsWith('voice/')) {
    const next = parse(imported)
    const here = parse(current)
    if (!isObject(next) || !isObject(here)) return imported
    // A key saved on this PC stays where the backup has none
    const copyKeys = (to: Record<string, any>, from: Record<string, any>): void => {
      for (const [field, value] of Object.entries(from)) if (SECRET_FIELD.test(field) && value && !to[field]) to[field] = value
    }
    copyKeys(next, here)
    for (const [section, value] of Object.entries(here)) {
      if (!isObject(value)) continue
      if (!isObject(next[section])) continue
      copyKeys(next[section], value)
    }
    return JSON.stringify(next, null, 2)
  }
  return imported
}

export type BackupCheck = { ok: true; backup: CapriBackup } | { ok: false; error: 'not-a-backup' | 'newer-version' | 'bad-file' | 'empty' }

export function checkBackup(raw: unknown): BackupCheck {
  if (!isObject(raw) || raw.format !== BACKUP_FORMAT || !Array.isArray(raw.files)) return { ok: false, error: 'not-a-backup' }
  if (typeof raw.version !== 'number' || raw.version > BACKUP_VERSION) return { ok: false, error: 'newer-version' }
  for (const f of raw.files) {
    if (!isObject(f) || !isAllowedBackupPath(f.path) || (f.encoding !== 'utf8' && f.encoding !== 'base64') || typeof f.data !== 'string') {
      return { ok: false, error: 'bad-file' }
    }
    if (f.encoding === 'utf8' && f.path.endsWith('.json') && parse(f.data) === null) return { ok: false, error: 'bad-file' }
  }
  if (!raw.files.length) return { ok: false, error: 'empty' }
  return { ok: true, backup: raw as unknown as CapriBackup }
}

/** "Capri-backup-2026-11-28.capri" */
export function backupFileName(date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `Capri-backup-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.${BACKUP_EXTENSION}`
}
