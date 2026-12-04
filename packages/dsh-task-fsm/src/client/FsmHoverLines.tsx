/**
 * Hover-card lines for one session row (§4.1 queue tier + §4.2 four-piece
 * sub-reasons + §3.1 freeze reason). Renders nothing when the row has no FSM
 * record or the endpoint is unreachable — quiet absence, never a banner.
 *
 * B2 读面换源 (freeze-exit-fsm-1203 分期 3): the freeze-reason line reads the
 * session-list summary row's `frozen` key first (fail-open to the record
 * view); the tier / four-piece / state answers stay record-dim and keep
 * their view read.
 * @module @linxin666/dsh-task-fsm/client/FsmHoverLines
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

function labelFor(view: FsmSessionView): string | undefined {
  if (view.queue.tier === 'red') return t('fsm.tier.red')
  if (view.queue.tier === 'yellow') return t('fsm.tier.yellow')
  return undefined
}

/**
 * The queue/freeze section of the hover card.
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
  const tier = labelFor(view)
  if (tier === undefined && frozenState === undefined) return null

  const { what, why, who, next } = view.subreasons
  return (
    <div className={css.lines} data-fsm-queue={view.queue.tier} data-fsm-state={view.state}>
      {tier !== undefined && (
        <div className={css.tier} data-tier={view.queue.tier}>
          <span className={css.tierBadge}>{tier}</span>
          <span className={css.tierExample}>{view.queue.example}</span>
        </div>
      )}
      {frozenState !== undefined && (
        <div className={css.freezeReason} data-fsm-mode={frozenState.mode}>
          {t('fsm.freeze.reason')}: {frozenState.reason || '—'}
        </div>
      )}
      {(tier !== undefined || frozenState !== undefined) && (
        <dl className={css.quad}>
          <dt>{t('fsm.what')}</dt><dd>{what}</dd>
          <dt>{t('fsm.why')}</dt><dd>{why}</dd>
          <dt>{t('fsm.who')}</dt><dd>{who}</dd>
          <dt>{t('fsm.next')}</dt><dd>{next}</dd>
        </dl>
      )}
    </div>
  )
}
