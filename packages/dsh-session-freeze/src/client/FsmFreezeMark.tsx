/**
 * Leading-seat freeze mark (§3.1): ❄️ for an event wait (frozen), 🔒 for a
 * locked wait. The title attribute carries the freeze reason, so hovering the
 * mark itself answers "why is this frozen" (判据源 = `direction-close`
 * custom 原话「冻结会话，hover 需要显示 冻结原因」) — the hover card line
 * carries the same reason one surface down. Quiet absence without a freeze state.
 *
 * B2 读面换源 (freeze-exit-fsm-1203 分期 3): the frozen state rides the
 * session-list summary row (`frozen` key) — while it answers, this mark
 * costs ZERO requests (行级零拉取); an unanswered row falls back to the
 * freeze view's own `frozen` key (fail-open; L8b 批3d: 旧记录 session.mode
 * 镜像随记录死, `frozenOfView` 已换源).
 * @module dsh-session-freeze/client/FsmFreezeMark
 */

import { useEffect, useState } from 'react'
import { lookupFsmView, type FsmSessionView } from './api.ts'
import { frozenOfView, useFreezeSummary, type SummaryFrozen } from './freezeSummary.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** Props of the leading seat: the row's Session identity (owner share). */
export interface FsmFreezeMarkProps {
  readonly sessionId: string
}

/**
 * The ❄️/🔒 mark in the row's leading cell.
 * @param props - owner props from the leading seat.
 * @returns the mark span, or null (no freeze state / not frozen / unreachable).
 */
export function FsmFreezeMark({ sessionId }: FsmFreezeMarkProps) {
  const summary = useFreezeSummary(sessionId)
  // While the summary answers, the view leg stays cold (B2 每行零拉取);
  // a silent summary (store unbound / row absent) keeps the view fallback.
  const answered = summary !== undefined
  const [view, setView] = useState<FsmSessionView | null | undefined>(undefined)
  useEffect(() => {
    if (answered) return
    let live = true
    void lookupFsmView(sessionId).then((value) => {
      if (live) setView(value)
      return value
    })
    return () => {
      live = false
    }
  }, [sessionId, answered])

  const frozenState: SummaryFrozen | undefined = summary !== undefined
    ? summary.frozen ?? undefined
    : frozenOfView(view)
  if (frozenState === undefined) return null
  const icon = frozenState.mode === 'locked' ? '🔒' : '❄️'
  const label = frozenState.mode === 'locked' ? t('fsm.locked') : t('fsm.frozen')
  const reason = frozenState.reason || '—'
  return (
    <span
      className={css.mark}
      data-fsm-mode={frozenState.mode}
      role="img"
      aria-label={`${label}: ${reason}`}
      title={`${label} — ${reason}`}
    >
      {icon}
    </span>
  )
}
