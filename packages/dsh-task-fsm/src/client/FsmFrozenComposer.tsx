/**
 * Frozen-open takeover (frozen-open-1123, design §3.5 点开形态): the
 * composer-chain replacement elected for a frozen/locked session. It is the
 * whole "打不进字" face — a dashed readonly card (role=status, no text
 * inputs) carrying the freeze notice, the freeze reason, the task-state
 * snapshot (state + queue tier + §4.2 four-piece — the state-file summary)
 * and the two wake triggers. freeze-master-switch-1128 分期2 adds the two
 * human entries on the same card — 解冻 (人解: wake route, E6 on deferred /
 * E4 on active) and 人冻 (人冻: freeze-control `human-freeze`, the machine
 * must not auto-wake it, only a human can) — both failing loud into the
 * card's alert line (never a silent no-op). The election itself hides the
 * resident input bar (chain overlay keeps it mounted, display:none) and
 * outranks the ask card's selector, so the input panel and the ask panel are
 * both unreachable while this entry is elected; non-frozen sessions never
 * elect it, which is the regression-green half of the acceptance.
 * @module @linxin666/dsh-task-fsm/client/FsmFrozenComposer
 */

import { useState } from 'react'
import { peekFsmView, refreshFsmView, setFreezeControl, wakeFsmSession, type FsmSessionView } from './api.ts'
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
 * The read-only snapshot card for one frozen session (plus the two human
 * freeze/thaw entries 分期2).
 * @param props - selector-matched freeze identity.
 * @returns the readonly panel with its human action row.
 */
export function FsmFrozenComposer({ matched }: FsmFrozenComposerProps) {
  // The view was fetched before the election could happen (the publish path
  // resolves it), so the cache read is warm by construction; a miss still
  // renders the notice from the interaction itself. The action row needs
  // taskRef (only the view carries it), so it appears together with the view.
  const view: FsmSessionView | null | undefined = peekFsmView(matched.sessionId)
  const sub = view?.subreasons
  const taskRef = view?.taskRef ?? ''
  // 分期3 总闸 (freeze-master-switch-1128): the whole human action block —
  // wake row, both buttons, the human-freeze confirmation line and the alert
  // line — renders only while the host projects the master switch open
  // (absent = open, see FsmSessionView.freezeEnabled). 关态 = 整块不渲染,
  // 0动作; the routes refuse 403 anyway (defense in depth, 机检③).
  const humanEntries = taskRef !== '' && view?.freezeEnabled !== false
  const [pending, setPending] = useState<'wake' | 'freeze' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [marked, setMarked] = useState(false)

  // E6 (prereq-terminal) transfers a deferred record, E4 (quota-free) an
  // active one — the FSM state picks the trigger, so the host never answers
  // 409 "na" for a state mismatch (harness reference: wakeTrigger). Any
  // other state has no legal wake; the host 409s and that refusal shows
  // below, loud (task book 分期2: 失败必须响亮).
  const trigger = view?.state === 'deferred' ? 'prereq-terminal' : 'quota-free'

  async function onWake(): Promise<void> {
    if (taskRef === '' || pending !== null) return
    setPending('wake')
    setError(null)
    const result = await wakeFsmSession(taskRef, trigger)
    setPending(null)
    if (!result.ok) {
      setError(`${t('fsm.frozen.fail')}: ${result.error ?? 'unknown error'}`)
      return
    }
    // Success: refresh the view — the publish bridge sees mode ≠ frozen and
    // releases this takeover (the card unmounts itself; the 5s watcher poll
    // is the backstop if this refresh fails, per api.ts fail-safe).
    void refreshFsmView(matched.sessionId)
  }

  async function onFreeze(): Promise<void> {
    if (taskRef === '' || pending !== null) return
    setPending('freeze')
    setError(null)
    const result = await setFreezeControl(taskRef, 'human-freeze')
    setPending(null)
    if (!result.ok) {
      setError(`${t('fsm.frozen.fail')}: ${result.error ?? 'unknown error'}`)
      return
    }
    setMarked(true)
  }

  return (
    <div className={css.frozen} role="status" data-fsm-frozen-mode={matched.mode}>
      <div className={css.frozenTitle}>
        <span aria-hidden="true">{matched.mode === 'locked' ? '🔒' : '❄️'}</span>
        <span>{t('fsm.frozen.readonly')}</span>
      </div>
      <div className={css.frozenReason}>
        {t('fsm.freeze.reason')}: {view?.session?.reason || matched.reason || '—'}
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
      {humanEntries && <div className={css.frozenWake}>{t('fsm.frozen.wake')}</div>}
      {humanEntries && (
        <div className={css.frozenActions}>
          <button
            type="button"
            className={css.frozenAction}
            disabled={pending !== null}
            onClick={() => { void onWake() }}
          >
            {t('fsm.frozen.wakeBtn')}
          </button>
          <button
            type="button"
            className={css.frozenAction}
            disabled={pending !== null || marked}
            onClick={() => { void onFreeze() }}
          >
            {t('fsm.frozen.freezeBtn')}
          </button>
        </div>
      )}
      {humanEntries && marked && <div className={css.frozenMarked}>{t('fsm.frozen.freezeOk')}</div>}
      {humanEntries && error !== null && <div className={css.frozenError} role="alert">{error}</div>}
    </div>
  )
}
