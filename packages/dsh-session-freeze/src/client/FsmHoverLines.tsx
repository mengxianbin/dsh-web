/**
 * Hover-card line for one session row (§3.1 freeze reason). Renders nothing
 * when the row answers no freeze state — quiet absence, never a banner.
 *
 * B2 读面换源 (freeze-exit-fsm-1203 分期 3): the freeze-reason line reads the
 * session-list summary row's `frozen` key first (fail-open to the freeze
 * view's own `frozen` key below).
 *
 * L8b 批3d: the queue-tier badge (§4.1) and the §4.2 four-piece sub-reasons
 * were record-only faces (`view.queue` / `view.subreasons` / `view.state`) —
 * their single source died with the FSM file (core-fact-8), so this seat now
 * answers exactly one question: **why is this session frozen**.
 * @module dsh-session-freeze/client/FsmHoverLines
 */

import { useEffect, useState } from 'react'
import { lookupFsmView, type FsmSessionView } from './api.ts'
import { frozenOfView, useFreezeSummary, type SummaryFrozen } from './freezeSummary.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** Props of the hover seat: the row's Session identity (owner share). */
export interface FsmHoverLinesProps {
  readonly sessionId: string
}

/**
 * The freeze line of the hover card.
 * @param props - owner props from the hover seat.
 * @returns the lines div, or null (quiet absence).
 */
export function FsmHoverLines({ sessionId }: FsmHoverLinesProps) {
  // B2 换源: the summary row answers the freeze line first; `undefined`
  // (store unbound / row absent) falls back to the view mirror below.
  const summary = useFreezeSummary(sessionId)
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
  if (view === undefined || view === null) return null

  const frozenState: SummaryFrozen | undefined = summary !== undefined
    ? summary.frozen ?? undefined
    : frozenOfView(view)
  if (frozenState === undefined) return null

  return (
    <div className={css.lines}>
      <div className={css.freezeReason} data-fsm-mode={frozenState.mode}>
        {t('fsm.freeze.reason')}: {frozenState.reason || '—'}
      </div>
    </div>
  )
}
