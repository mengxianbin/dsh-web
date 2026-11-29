/**
 * Row-end freeze lamp for a human-set control state (§6.4 两套视觉各答一问,
 * 判据源 = 用户 2026-11-27 `session-fd4344b5` L3468「人冻/人解需要会话行上有
 * 图标…参考【可归档灯】，放在会话行尾部…托管就不放图标了吧」). Occupies
 * `sidebar.session.row.trailing` (the resting strip: static-visible, hidden
 * under a desktop hover) — the glance half of the two-surface split; the
 * clickable half lives in the hover action strip (FsmTriStateControl). The
 * lamp answers 「我改过谁」; the ❄️ badge still answers 「此刻谁真冻着」 —
 * two icons, two questions, no overlap.
 *
 * Quiet absence: no record, cold cache, blank row, master switch off, or the
 * state is `auto` (托管不放图标 — the user's own rule; absence itself carries
 * meaning: nobody touched this row's state).
 * @module @linxin666/dsh-task-fsm/client/FsmTriStateLamp
 */

import { useEffect, useState } from 'react'
import { lookupFsmView, subscribeFsmViews, type FsmSessionView } from './api.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** Owner share of the trailing seat (row identity the seat passes). */
export interface FsmTriStateLampProps {
  /** Session the row shows. */
  readonly sessionId: string
}

/**
 * The row-end lamp: 🔒 for 人冻, ☀️ for 人解, nothing for 托管.
 * @param props - owner props from the trailing seat.
 * @returns the lamp span, or null (quiet absence).
 */
export function FsmTriStateLamp({ sessionId }: FsmTriStateLampProps) {
  const [view, setView] = useState<FsmSessionView | null | undefined>(undefined)

  useEffect(() => {
    let live = true
    void lookupFsmView(sessionId).then((value) => {
      if (live) setView(value)
      return value
    })
    return () => {
      live = false
    }
  }, [sessionId])

  // Freshness: every resolved fetch (my own switch's refresh, the frozen
  // card's watcher poll) notifies subscribers — without this the lamp kept
  // its mount-time state until the row remounted (实测 2026-11-30: a switch
  // left the old icon up).
  useEffect(() => subscribeFsmViews((id, value) => {
    if (id === sessionId) setView(value)
  }), [sessionId])

  if (view === undefined || view === null) return null
  if (view.taskRef === '') return null
  if (view.freezeEnabled === false) return null // 关态三面同关 (机检③ client face)

  const control = view.freezeControl ?? 'auto'
  if (control === 'auto') return null // 托管不放图标 (L3468 口径⑤)

  const icon = control === 'human-freeze' ? '🔒' : '☀️'
  const name = control === 'human-freeze' ? t('fsm.tri.humanFreeze') : t('fsm.tri.humanThaw')
  const desc = control === 'human-freeze' ? t('fsm.tri.humanFreezeDesc') : t('fsm.tri.humanThawDesc')

  return (
    <span
      className={css.triLamp}
      role="img"
      aria-label={`${name} — ${desc}`}
      title={`${name} — ${desc}`}
      data-fsm-tri-lamp={control}
    >
      <span aria-hidden="true">{icon}</span>
    </span>
  )
}
