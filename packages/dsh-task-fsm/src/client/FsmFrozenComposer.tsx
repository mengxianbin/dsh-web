/**
 * Frozen-open takeover (frozen-open-1123, design §3.5 点开形态): the
 * composer-chain replacement elected for a frozen/locked session. It is the
 * whole "打不进字" face — a dashed readonly card (role=status, no text
 * inputs) carrying the freeze notice, the freeze reason, the task-state
 * snapshot (state + queue tier + §4.2 four-piece — the state-file summary)
 * and the two wake triggers. freeze-master-switch-1128 分期2 shipped human
 * entries on this card; the 2026-11-29 行尾三态返工 (user four-point order,
 * 判据源 = session-fd4344b5 L3468 + 2026-11-29 重申) MOVED every human state
 * action to the row-end three-state control (FsmTriStateButton since
 * session-row-build-1202, 整钮下拉 since 2026-12-03: click = 档位菜单, wake =
 * 菜单「人解」/ 行首角标; 动作即置态)
 * — the card keeps only a pointer line to it, so one question has exactly
 * one control surface. The election itself hides the
 * resident input bar (chain overlay keeps it mounted, display:none) and
 * outranks the ask card's selector, so the input panel and the ask panel are
 * both unreachable while this entry is elected; non-frozen sessions never
 * elect it, which is the regression-green half of the acceptance.
 * @module @linxin666/dsh-task-fsm/client/FsmFrozenComposer
 */

import { peekFsmView, type FsmSessionView } from './api.ts'
import { useFreezeSummary } from './freezeSummary.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** What the frozen selector matched (selector-owned, pure derivation). */
export interface FsmFrozenMatch {
  /** The bound session this takeover replaces the composer for. */
  sessionId: string
  /** D-axis mode carried by the pending interaction. */
  mode: 'frozen' | 'locked'
  /** Freeze reason (task-fsm-state.json `session.reason`). */
  reason: string
}

/** Chain-entry props this component reads (owner share + matched). */
export interface FsmFrozenComposerProps {
  readonly sessionId?: string
  readonly matched: FsmFrozenMatch
}

/**
 * The read-only snapshot card for one frozen session.
 * @param props - selector-matched freeze identity.
 * @returns the readonly panel with its row-end pointer line.
 */
export function FsmFrozenComposer({ matched }: FsmFrozenComposerProps) {
  // B2 读面换源 (freeze-exit-fsm-1203 分期 3): the summary row's
  // `freezeEnabled` / `frozen` answer first (a catalog push, no fetch);
  // `undefined` falls back to the view read — the cache was warmed before
  // the election could happen (the publish path resolves it), so a miss
  // still renders the notice from the interaction itself. The pointer line
  // only matters when the FSM knows the row (taskRef) and the master switch
  // is on.
  const summary = useFreezeSummary(matched.sessionId)
  const view: FsmSessionView | null | undefined = peekFsmView(matched.sessionId)
  const sub = view?.subreasons
  const taskRef = view?.taskRef ?? ''
  // 分期3 总闸 + 行尾三态 (2026-11-29): the pointer line renders only while
  // the host projects the master switch open (absent = open, see
  // FsmSessionView.freezeEnabled). 关态 = 0 动作 0 指引; the routes refuse
  // 403 anyway (defense in depth, 机检③). 分期3 换源: the summary key answers
  // first, the view keeps the fail-open fallback — 语义不变, 数据源换.
  const stateHint = taskRef !== '' && (summary?.freezeEnabled ?? view?.freezeEnabled) !== false

  return (
    <div className={css.frozen} role="status" data-fsm-frozen-mode={matched.mode}>
      <div className={css.frozenTitle}>
        <span aria-hidden="true">{matched.mode === 'locked' ? '🔒' : '❄️'}</span>
        <span>{t('fsm.frozen.readonly')}</span>
      </div>
      <div className={css.frozenReason}>
        {t('fsm.freeze.reason')}: {(summary?.frozen?.reason ?? view?.session?.reason) || matched.reason || '—'}
      </div>
      {view !== undefined && view !== null && (
        <>
          <div className={css.frozenState}>
            {t('fsm.frozen.state')}: {view.state} · {view.queue.label}
            {view.taskRef !== '' ? ` · ${view.taskRef}` : ''}
          </div>
          {sub !== undefined && (
            <dl className={css.frozenQuad}>
              <dt>{t('fsm.what')}</dt><dd>{sub.what}</dd>
              <dt>{t('fsm.why')}</dt><dd>{sub.why}</dd>
              <dt>{t('fsm.who')}</dt><dd>{sub.who}</dd>
              <dt>{t('fsm.next')}</dt><dd>{sub.next}</dd>
            </dl>
          )}
        </>
      )}
      {stateHint && <div className={css.frozenWake}>{t('fsm.frozen.wake')}</div>}
      {stateHint && <div className={css.frozenHint}>{t('fsm.tri.hint')}</div>}
    </div>
  )
}
