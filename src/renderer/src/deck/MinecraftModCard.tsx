import React, { useState } from 'react'
import { Download, Pickaxe } from 'lucide-react'
import { useT } from '../utils/useUiLang'

type Status = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; profile: string } | { kind: 'error'; text: string }

/** At the top of the Minecraft section in Help: installs everything she needs inside the game */
export const MinecraftModCard: React.FC = () => {
  const t = useT()
  const [status, setStatus] = useState<Status>({ kind: 'idle' })

  const install = async (): Promise<void> => {
    setStatus({ kind: 'busy' })
    try {
      const res = await window.api.minecraft.installMod()
      if (res.ok) setStatus({ kind: 'done', profile: res.profile })
      else if (res.reason === 'no-launcher') setStatus({ kind: 'error', text: t('mc_mod_noLauncher') })
      else setStatus({ kind: 'error', text: t(res.reason === 'network' ? 'mc_mod_network' : 'mc_mod_write').replace('{detail}', res.detail || '?') })
    } catch (err: any) {
      setStatus({ kind: 'error', text: t('mc_mod_write').replace('{detail}', err?.message || String(err)) })
    }
  }

  return (
    <div className="p-3 bg-[#210f10] border border-[#612f30]">
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold text-[14px] text-stone-200 flex items-center gap-2">
          <Pickaxe size={14} className="text-cp-400" /> {t('mc_mod_title')}
        </span>
        <button
          type="button"
          disabled={status.kind === 'busy'}
          onClick={() => void install()}
          className={`cp-cut shrink-0 flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-semibold border bg-[#3c1c1d] border-[#612f30] text-white hover:bg-[#4a2223] ${
            status.kind === 'busy' ? 'opacity-60 cursor-wait' : 'cursor-pointer'
          }`}
        >
          <Download size={12} /> {status.kind === 'busy' ? t('mc_mod_working') : t('mc_mod_button')}
        </button>
      </div>
      <p className="text-[12px] text-[var(--cp-muted)] mt-1.5">{t('mc_mod_help')}</p>
      <div aria-live="polite" className="text-[12px] mt-1">
        {status.kind === 'done' && <span className="text-emerald-300">{t('mc_mod_done').replace('{profile}', status.profile)}</span>}
        {status.kind === 'error' && <span className="text-red-400">{status.text}</span>}
      </div>
    </div>
  )
}
