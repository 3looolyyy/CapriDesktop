import React, { useEffect, useState } from 'react'
import { FolderCog } from 'lucide-react'
import { useT } from '../utils/useUiLang'

const MOVE_TEXT = { models: 'ob_moveModels', whisper: 'ob_moveWhisper', voiceEnv: 'ob_moveVoiceEnv', tools: 'ob_moveTools' } as const
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(bytes > 10 * 1024 ** 3 ? 0 : 1)} GB`

type Plan = Awaited<ReturnType<typeof window.api.setup.chooseStorage>>

/**
 * Where Python, her voice environment, Whisper, FFmpeg and Ollama's models live, and moving them to
 * another folder or disk: the same flow as the setup window, here in Settings so it's easy to find.
 */
export const StorageCard: React.FC = () => {
  const t = useT()
  const [root, setRoot] = useState<string | null>(null)
  const [plan, setPlan] = useState<Plan>(null)
  const [moving, setMoving] = useState(false)
  const [line, setLine] = useState('')
  const [result, setResult] = useState<'done' | 'failed' | null>(null)

  useEffect(() => {
    window.api.setup.getStorage().then(setRoot).catch(() => {})
    return window.api.setup.onLog((entry) => setLine(entry.line))
  }, [])

  const move = async (to: string | null): Promise<void> => {
    setPlan(null)
    setMoving(true)
    setResult(null)
    try {
      const res = await window.api.setup.moveStorage(to)
      setRoot(res.root)
      setResult(res.ok ? 'done' : 'failed')
    } finally {
      setMoving(false)
      setLine('')
    }
  }

  const choose = async (reset?: boolean): Promise<void> => {
    const next = await window.api.setup.chooseStorage(reset)
    if (!next || next.root === root) return
    // Nothing installed yet: nothing to confirm, it only remembers the folder for the setup
    if (!next.items.length && !next.ollamaProgram && !next.invalid && next.enoughSpace) await move(next.root)
    else setPlan(next)
  }

  return (
    <div className="p-4 bg-black/60 border border-stone-800 space-y-2">
      <div className="flex items-center gap-3">
        <FolderCog size={17} className="text-cyan-400 shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-[14px] text-stone-200">{t('storage_title')}</div>
          <div className="text-[12px] text-[var(--cp-muted)] break-all">{root || t('ob_storageDefault')}</div>
        </div>
        {root && (
          <button type="button" disabled={moving} onClick={() => void choose(true)} className="cp-frame cp-btn-ghost px-3 py-1.5 text-[12px] shrink-0">
            {t('ob_storageReset')}
          </button>
        )}
        <button type="button" disabled={moving} onClick={() => void choose()} className="cp-frame cp-btn-ghost px-3 py-1.5 text-[12px] shrink-0">
          {t('ob_storageChange')}
        </button>
      </div>
      <p className="text-[12px] text-[var(--cp-muted)]">{t('storage_what')}</p>

      {plan && (
        <div className="cp-frame is-warn px-4 py-3 space-y-2">
          <div className="text-[14px] font-bold">{t('ob_moveTitle')}</div>
          <div className="text-[13px] text-[var(--cp-muted)] break-all">{plan.root || t('ob_storageDefault')}</div>
          <ul className="cp-mono text-[12px] space-y-0.5">
            {plan.items.map((item) => (
              <li key={item.from}>
                {t(MOVE_TEXT[item.kind as keyof typeof MOVE_TEXT])}: {gb(item.bytes)}
              </li>
            ))}
            {plan.ollamaProgram && (
              <li>
                {t('ob_moveOllamaProgram')}: {gb(plan.ollamaProgram.bytes)}
              </li>
            )}
          </ul>
          <p className="text-[13px] text-[var(--cp-muted)]">
            {t('ob_moveTotal')}: {gb(plan.neededBytes)}
            {plan.freeBytes !== null ? ` · ${t('ob_moveFree')}: ${gb(plan.freeBytes)}` : ''}
          </p>
          <p className="text-[13px] text-[var(--cp-muted)]">{t('ob_moveNote')}</p>
          {(plan.invalid || !plan.enoughSpace) && <p className="text-[13px] font-bold text-[var(--cp-red)]">{t(plan.invalid ? 'ob_moveBadFolder' : 'ob_moveNoSpace')}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setPlan(null)} className="cp-frame cp-btn-ghost px-3 py-1.5 text-[13px]">
              {t('ob_moveCancel')}
            </button>
            <button type="button" disabled={plan.invalid || !plan.enoughSpace} onClick={() => void move(plan.root)} className="cp-btn px-4 py-1.5 text-[13px]">
              {t('ob_moveConfirm')}
            </button>
          </div>
        </div>
      )}

      <div aria-live="polite" className="text-[12px] min-h-[1.2em]">
        {moving && <span className="text-cyan-300 break-all">{line || '...'}</span>}
        {!moving && result === 'done' && <span className="text-emerald-300">{t('ob_moveDone')}</span>}
        {!moving && result === 'failed' && <span className="text-red-400">{t('ob_moveFailed')}</span>}
      </div>
    </div>
  )
}
