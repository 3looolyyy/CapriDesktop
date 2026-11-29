import React, { useState } from 'react'
import { Archive, Download, FolderOpen, Upload } from 'lucide-react'
import { useT, useUiLang } from '../utils/useUiLang'
import type { BackupResult } from '../../../shared/backup'
import { StorageCard } from './StorageCard'

type Status = { kind: 'idle' } | { kind: 'busy' } | { kind: 'saved'; path: string; files: number } | { kind: 'restarting' } | { kind: 'error'; text: string }

/** Her data in one file: to keep a copy, or to take her to another PC or system */
export const BackupPanel: React.FC = () => {
  const t = useT()
  const lang = useUiLang()
  const [status, setStatus] = useState<Status>({ kind: 'idle' })

  const errorText = (error?: string): string => {
    if (error === 'not-a-backup') return t('backup_errNotBackup')
    if (error === 'newer-version') return t('backup_errNewer')
    if (error === 'bad-file' || error === 'empty') return t('backup_errBad')
    if (error === 'too-big') return t('backup_errTooBig')
    return t('backup_errOther').replace('{error}', error || '?')
  }

  const run = async (action: 'export' | 'import'): Promise<void> => {
    setStatus({ kind: 'busy' })
    let res: BackupResult
    try {
      res = action === 'export' ? await window.api.data.exportBackup(lang) : await window.api.data.importBackup(lang)
    } catch (err: any) {
      res = { success: false, error: err?.message || String(err) }
    }
    if (res.success) setStatus(action === 'export' ? { kind: 'saved', path: res.path, files: res.files } : { kind: 'restarting' })
    else setStatus(res.cancelled ? { kind: 'idle' } : { kind: 'error', text: errorText(res.error) })
  }

  const busy = status.kind === 'busy' || status.kind === 'restarting'
  const button = (accent: boolean): string =>
    `cp-cut w-full flex items-center gap-3 px-4 py-3 text-left border transition-colors ${busy ? 'opacity-50 cursor-wait' : 'cursor-pointer'} ${
      accent ? 'bg-[#3c1c1d] border-[#612f30] hover:bg-[#4a2223] text-white' : 'bg-[#210f10] border-[#3c1c1d] hover:border-[#612f30] text-stone-200'
    }`

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center px-5 py-3.5 border-b border-[var(--cp-red-line)] shrink-0">
        <span className="cp-title text-[18px] text-[var(--cp-red)] flex items-center gap-2">
          <Archive size={16} /> {t('backup_title')}
        </span>
      </div>
      <div className="cp-scroll flex-1 min-h-0 overflow-y-auto p-5 space-y-3">
        <p className="text-[13px] text-[var(--cp-muted)]">{t('backup_intro')}</p>
        <p className="text-[12px] text-[var(--cp-muted)]">{t('backup_noKeys')}</p>

        <button type="button" disabled={busy} onClick={() => void run('export')} className={button(true)}>
          <Download size={17} className="text-cp-400 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block font-semibold text-[14px]">{t('backup_export')}</span>
            <span className="block text-[12px] text-[var(--cp-muted)]">{t('backup_exportHelp')}</span>
          </span>
        </button>

        <button type="button" disabled={busy} onClick={() => void run('import')} className={button(false)}>
          <Upload size={17} className="text-cyan-400 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block font-semibold text-[14px]">{t('backup_import')}</span>
            <span className="block text-[12px] text-[var(--cp-muted)]">{t('backup_importHelp')}</span>
          </span>
        </button>

        <div aria-live="polite" className="text-[13px] min-h-[1.5em]">
          {status.kind === 'busy' && <span className="text-[var(--cp-muted)]">{t('backup_working')}</span>}
          {status.kind === 'restarting' && <span className="text-cyan-300">{t('backup_restarting')}</span>}
          {status.kind === 'error' && <span className="text-red-400">{status.text}</span>}
          {status.kind === 'saved' && (
            <span className="flex flex-wrap items-center gap-2 text-emerald-300">
              <span className="break-all">{t('backup_saved').replace('{n}', String(status.files)).replace('{path}', status.path)}</span>
              <button
                type="button"
                onClick={() => void window.api.data.showFile(status.path)}
                className="inline-flex items-center gap-1 text-cyan-300 hover:text-cyan-200 underline cursor-pointer"
              >
                <FolderOpen size={13} /> {t('backup_show')}
              </button>
            </span>
          )}
        </div>

        <StorageCard />
      </div>
    </div>
  )
}
