/**
 * Export and import of Capri's data (see data-backup-format.ts for what goes in and what doesn't).
 * Importing first saves what's on this PC to a backup of its own, then restarts her and writes the
 * files on the way up (applyPendingImport).
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { IPC_CHANNELS } from '../ipc/channels'
import type { BackupResult } from '../../shared/backup'
import { installCapriCraftMod } from './minecraft/mod-installer'
import fs from 'fs'
import path from 'path'
import { learnedDrawingsDir, voiceDataDir } from './app-paths'
import {
  BACKUP_EXTENSION,
  BACKUP_FORMAT,
  BACKUP_MAX_BYTES,
  BACKUP_VERSION,
  DATA_FILES,
  VOICE_FILES,
  backupFileName,
  checkBackup,
  isAllowedBackupPath,
  mergeOnImport,
  sanitizeForExport,
  type BackupFile,
  type CapriBackup
} from './data-backup-format'


/** Where a file of the backup lives on this PC */
function destination(relPath: string): string {
  const [dir, name] = relPath.split('/')
  if (dir === 'data') return path.join(app.getPath('userData'), name)
  if (dir === 'voice') return path.join(voiceDataDir(), name)
  return path.join(learnedDrawingsDir(), name)
}

function readIfThere(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8')
  } catch {
    return null
  }
}

/** Everything that's hers on this PC, keys left out */
export function collectBackup(): CapriBackup {
  const files: BackupFile[] = []
  const addText = (relPath: string): void => {
    const text = readIfThere(destination(relPath))
    if (text !== null) files.push({ path: relPath, encoding: 'utf8', data: sanitizeForExport(relPath, text) })
  }
  for (const name of DATA_FILES) addText(`data/${name}`)
  for (const name of VOICE_FILES) addText(`voice/${name}`)
  try {
    const dir = learnedDrawingsDir()
    for (const name of fs.readdirSync(dir)) {
      const relPath = `drawings/${name}`
      const full = path.join(dir, name)
      if (!isAllowedBackupPath(relPath) || !fs.statSync(full).isFile()) continue
      files.push({ path: relPath, encoding: 'base64', data: fs.readFileSync(full).toString('base64') })
    }
  } catch {
    // No drawings yet
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: app.getVersion(),
    createdAt: new Date().toISOString(),
    platform: process.platform,
    files
  }
}

function writeAtomically(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.importing`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, file)
}

/** Writes the backup's files on this PC. Returns how many were written */
export function applyBackup(backup: CapriBackup): number {
  let written = 0
  for (const f of backup.files) {
    if (!isAllowedBackupPath(f.path)) continue
    const file = destination(f.path)
    if (f.encoding === 'base64') writeAtomically(file, Buffer.from(f.data, 'base64'))
    else writeAtomically(file, mergeOnImport(f.path, f.data, readIfThere(file)))
    written++
  }
  return written
}

const lines = (isEs: boolean) =>
  isEs
    ? {
        exportTitle: 'Guardar los datos de Capri',
        importTitle: 'Elegir un respaldo de Capri',
        filter: 'Respaldo de Capri',
        confirm: 'Importar este respaldo',
        cancel: 'Cancelar',
        question: '¿Reemplazar los datos de Capri con este respaldo?',
        detail: (b: CapriBackup) =>
          `Respaldo del ${new Date(b.createdAt).toLocaleString()} (Capri ${b.appVersion}, ${b.files.length} archivos).\n\nSu memoria, tu nombre, sus ajustes, macros, voz y dibujos se reemplazan por los del respaldo. Lo que hay ahora se guarda antes en la carpeta "backups" de sus datos. Tus keys de API y las rutas de esta PC se quedan como están. Capri se reinicia al terminar.`
      }
    : {
        exportTitle: "Save Capri's data",
        importTitle: 'Choose a Capri backup',
        filter: 'Capri backup',
        confirm: 'Import this backup',
        cancel: 'Cancel',
        question: "Replace Capri's data with this backup?",
        detail: (b: CapriBackup) =>
          `Backup from ${new Date(b.createdAt).toLocaleString()} (Capri ${b.appVersion}, ${b.files.length} files).\n\nHer memory, your name, her settings, macros, voice and drawings are replaced by the ones in the backup. What's here now is saved first in the "backups" folder of her data. Your API keys and this PC's paths stay as they are. Capri restarts when it's done.`
      }

export async function exportData(win: BrowserWindow | null, isEs: boolean): Promise<BackupResult> {
  const l = lines(isEs)
  const options = {
    title: l.exportTitle,
    defaultPath: path.join(app.getPath('documents'), backupFileName()),
    filters: [{ name: l.filter, extensions: [BACKUP_EXTENSION] }]
  }
  const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { success: false, cancelled: true }
  try {
    const backup = collectBackup()
    writeAtomically(picked.filePath, JSON.stringify(backup))
    console.log(`[Backup] Saved ${backup.files.length} files to ${picked.filePath}`)
    return { success: true, path: picked.filePath, files: backup.files.length }
  } catch (err: any) {
    console.error('[Backup] Export failed:', err)
    return { success: false, error: err?.message || String(err) }
  }
}

export async function importData(win: BrowserWindow | null, isEs: boolean): Promise<BackupResult> {
  const l = lines(isEs)
  const options = {
    title: l.importTitle,
    properties: ['openFile' as const],
    filters: [{ name: l.filter, extensions: [BACKUP_EXTENSION, 'json'] }]
  }
  const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  const file = picked.filePaths?.[0]
  if (picked.canceled || !file) return { success: false, cancelled: true }

  let backup: CapriBackup
  try {
    if (fs.statSync(file).size > BACKUP_MAX_BYTES) return { success: false, error: 'too-big' }
    const check = checkBackup(JSON.parse(fs.readFileSync(file, 'utf-8')))
    if (!check.ok) return { success: false, error: check.error }
    backup = check.backup
  } catch {
    return { success: false, error: 'not-a-backup' }
  }

  const ask: Electron.MessageBoxOptions = { type: 'question', buttons: [l.confirm, l.cancel], defaultId: 0, cancelId: 1, message: l.question, detail: l.detail(backup), noLink: true }
  const answer = await (win ? dialog.showMessageBox(win, ask) : dialog.showMessageBox(ask))
  if (answer.response !== 0) return { success: false, cancelled: true }

  try {
    // What's here now, in case the backup wasn't the right one
    const safety = path.join(backupsDir(), `before-import-${stamp()}.${BACKUP_EXTENSION}`)
    writeAtomically(safety, JSON.stringify(collectBackup()))
    // Written on the next start, before anything loads: while she runs, every service keeps its
    // data in memory and would save the old one over the new files when she closes
    writeAtomically(pendingImportPath(), JSON.stringify(backup))
    console.log(`[Backup] ${backup.files.length} files from ${file} go in on restart (what was here is in ${safety})`)
  } catch (err: any) {
    console.error('[Backup] Import failed:', err)
    return { success: false, error: err?.message || String(err) }
  }
  app.relaunch()
  app.quit()
  return { success: true, path: file, files: backup.files.length }
}

const backupsDir = (): string => path.join(app.getPath('userData'), 'backups')
const pendingImportPath = (): string => path.join(app.getPath('userData'), `pending-import.${BACKUP_EXTENSION}`)
const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-')

/**
 * At startup, right after the data folder is known and before any service reads it: writes the
 * backup imported in the last session. The file is moved aside either way, so a broken one can't
 * stop her from starting every time.
 */
export function applyPendingImport(): void {
  const pending = pendingImportPath()
  if (!fs.existsSync(pending)) return
  const done = path.join(backupsDir(), `imported-${stamp()}.${BACKUP_EXTENSION}`)
  try {
    const check = checkBackup(JSON.parse(fs.readFileSync(pending, 'utf-8')))
    if (!check.ok) throw new Error(check.error)
    const written = applyBackup(check.backup)
    console.log(`[Backup] Imported ${written} files from the backup of ${check.backup.createdAt}`)
  } catch (err: any) {
    console.error('[Backup] The pending import could not be written:', err?.message || err)
  } finally {
    try {
      fs.mkdirSync(backupsDir(), { recursive: true })
      fs.renameSync(pending, done)
    } catch {
      try {
        fs.unlinkSync(pending)
      } catch {}
    }
  }
}

export function registerBackupHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.MINECRAFT_INSTALL_MOD, () => installCapriCraftMod())
  const isEs = (lang: unknown): boolean => String(lang || '').toLowerCase().startsWith('es')
  ipcMain.handle(IPC_CHANNELS.DATA_EXPORT, (event, lang: string) => exportData(BrowserWindow.fromWebContents(event.sender), isEs(lang)))
  ipcMain.handle(IPC_CHANNELS.DATA_IMPORT, (event, lang: string) => importData(BrowserWindow.fromWebContents(event.sender), isEs(lang)))
  // Only a backup file: this must not open any path the page asks for
  ipcMain.handle(IPC_CHANNELS.DATA_SHOW_FILE, (_event, file: string) => {
    if (typeof file === 'string' && file.toLowerCase().endsWith(`.${BACKUP_EXTENSION}`) && fs.existsSync(file)) shell.showItemInFolder(file)
  })
}
