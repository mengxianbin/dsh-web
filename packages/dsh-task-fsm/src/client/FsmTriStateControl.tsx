/**
 * Row-end three-state freeze control (§6.4 UI 形态回填 2026-11-29; 判据源 =
 * 用户 2026-11-27 `session-fd4344b5` L3468 原话「在会话行的【接力按钮】旁加一个
 * 【三态下拉按钮】」+ 2026-11-29 三态定义重申, date 实读). Occupies the
 * hover-revealed `sidebar.workspaces.session.row.action` strip — the old
 * relay button's home: the resting `row.trailing` strip hides under a desktop
 * hover (Rows.module.css `@media (hover: hover)`), so a clickable control
 * cannot live there; the glance lamp does (FsmTriStateLamp).
 *
 * The button shows only the current-state indicator (清晰度放菜单、不放按钮);
 * the body-portal menu carries icon + full name + one line per state. 动作即
 * 置态 — a menu pick IS the state switch: 人解 = `freeze-control human-thaw`
 * first (exemption live before the thaw — no 30s re-freeze window) then wake
 * when the row is frozen/locked; 人冻 = `freeze-control human-freeze` first
 * then transition E7 (active state only — a frozen row only sets the bit);
 * 托管 = `freeze-control auto` (a frozen row stays frozen; the machine wakes
 * it at ≥1600M per §6.4). Failures render loud inside the menu (分期2判据:
 * 失败必须响亮). Quiet absence: no record, cold cache, blank row, or the
 * master switch off (`freezeEnabled === false` — 关态三面同关, 机检③ client
 * face). The menu portals to document.body so leaving the row's hover (which
 * hides the action strip) never kills an open menu.
 * @module @linxin666/dsh-task-fsm/client/FsmTriStateControl
 */

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  lookupFsmView, refreshFsmView, setFreezeControl, subscribeFsmViews, transitionFsmSession, wakeFsmSession,
  type FsmSessionView,
} from './api.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** Owner share of the row action strip (+ row identity extras the seat passes). */
export interface FsmTriStateControlProps {
  /** Session the row shows. */
  readonly sessionId: string
  /** Row display title (unused — carried by the seat contract). */
  readonly displayTitle?: string
  /** Blank placeholder row (unused — a blank row has no FSM record anyway). */
  readonly blank?: boolean
}

/** One of the §6.4 control states (absent view field = `auto`). */
type Control = NonNullable<FsmSessionView['freezeControl']>

/** Menu order: the states a human picks between, per the preview mockup. */
const STATES: readonly Control[] = ['human-thaw', 'human-freeze', 'auto']

function nameOf(control: Control): string {
  if (control === 'human-thaw') return t('fsm.tri.humanThaw')
  if (control === 'human-freeze') return t('fsm.tri.humanFreeze')
  return t('fsm.tri.auto')
}

function descOf(control: Control): string {
  if (control === 'human-thaw') return t('fsm.tri.humanThawDesc')
  if (control === 'human-freeze') return t('fsm.tri.humanFreezeDesc')
  return t('fsm.tri.autoDesc')
}

function iconOf(control: Control): string {
  if (control === 'human-thaw') return '☀️'
  if (control === 'human-freeze') return '🔒'
  return '⚙️'
}

/** Menu width used for viewport clamping (matches .triMenu min-width). */
const MENU_W = 300
/** Menu height guess for the flip-up clamp (three items + hint padding). */
const MENU_H = 230

/**
 * The row-end three-state dropdown (动作即置态).
 * @param props - owner props from the action seat.
 * @returns the button (+ portaled menu), or null (quiet absence).
 */
export function FsmTriStateControl({ sessionId, blank }: FsmTriStateControlProps) {
  const [view, setView] = useState<FsmSessionView | null | undefined>(undefined)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [pending, setPending] = useState<Control | null>(null)
  const [error, setError] = useState<string | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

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

  // Freshness: every resolved fetch notifies subscribers — my own switch's
  // refresh lands here (button + menu check update in place), and so does
  // the frozen card's watcher poll. Mount-only reads left the button on its
  // first paint until the row remounted (实测 2026-11-30).
  useEffect(() => subscribeFsmViews((id, value) => {
    if (id === sessionId) setView(value)
  }), [sessionId])

  const open = anchor !== null

  // Close on outside press (button + portaled menu both count as inside),
  // Escape, and window scroll (the fixed anchor would drift).
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (buttonRef.current?.contains(target) === true) return
      if (menuRef.current?.contains(target) === true) return
      setAnchor(null)
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setAnchor(null)
    }
    // Close on ANCHOR DRIFT only: a scroll of the row's own list (the button
    // lives inside it) or of the page moves the fixed menu off its row; the
    // conversation pane streaming past must not kill an open menu (实测
    // 2026-11-30: a capture-everything listener closed it mid-pick).
    const close = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && buttonRef.current !== null && !target.contains(buttonRef.current)) return
      setAnchor(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
    }
  }, [open])

  if (view === undefined || view === null) return null
  if (blank === true) return null
  if (view.freezeEnabled === false) return null // 关态三面同关 (机检③ client face)
  if (view.taskRef === '') return null

  const taskRef = view.taskRef
  const current: Control = view.freezeControl ?? 'auto'
  const mode = view.session?.mode
  const frozen = mode === 'frozen' || mode === 'locked'
  const state = view.state

  async function select(next: Control): Promise<void> {
    if (pending !== null) return
    if (next === current) {
      setAnchor(null)
      return
    }
    setPending(next)
    setError(null)
    const fail = (detail: string | undefined): void => {
      setError(`${t('fsm.frozen.fail')}: ${detail ?? 'unknown error'}`)
    }
    try {
      if (next === 'human-thaw') {
        // Bit first: the exemption is live before the thaw, so no watcher tick
        // can re-freeze the row between the two calls.
        const bit = await setFreezeControl(taskRef, 'human-thaw')
        if (!bit.ok) { fail(bit.error); return }
        if (frozen) {
          const trigger = state === 'deferred' ? 'prereq-terminal' : 'quota-free'
          const woke = await wakeFsmSession(taskRef, trigger)
          if (!woke.ok) { fail(woke.error); return }
        }
      } else if (next === 'human-freeze') {
        const bit = await setFreezeControl(taskRef, 'human-freeze')
        if (!bit.ok) { fail(bit.error); return }
        if (!frozen) {
          // Freeze 本体 through the existing transition face (E7: active only —
          // the table 409s any other state, loud here); the host additionally
          // refuses E7 while the master switch is off (403).
          const froze = await transitionFsmSession(taskRef, 'E7', { reason: '人工冻结（人冻 · 行尾三态下拉）' })
          if (!froze.ok) { fail(froze.error); return }
        }
      } else {
        const back = await setFreezeControl(taskRef, 'auto')
        if (!back.ok) { fail(back.error); return }
      }
      setAnchor(null)
      await refreshFsmView(sessionId)
    } finally {
      setPending(null)
    }
  }

  const openMenu = (): void => {
    const rect = buttonRef.current?.getBoundingClientRect()
    setError(null)
    setAnchor(rect ?? null)
  }

  const label = `${t('fsm.tri.label')}: ${nameOf(current)}`
  const button = (
    <button
      ref={buttonRef}
      type="button"
      className={open ? `${css.triBtn} ${css.triBtnOpen}` : css.triBtn}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={label}
      title={`${label} — ${descOf(current)}`}
      disabled={pending !== null}
      onClick={() => { if (open) setAnchor(null); else openMenu() }}
      onKeyDown={(event: ReactKeyboardEvent) => { if (event.key === 'ArrowDown' && !open) openMenu() }}
    >
      {/* 三态皆图标 (用户 2026-11-30 直令：人解/人冻已是图标，托管不得用文字——
          与菜单同用 iconOf；行尾灯的「托管不放图标」是另一面，规则不变)。 */}
      <span className={css.triStateIcon} aria-hidden="true">{iconOf(current)}</span>
      <span className={css.triCar} aria-hidden="true">▾</span>
    </button>
  )

  if (anchor === null) return <span className={css.triRoot} data-fsm-tri={current}>{button}</span>

  // Fixed + body-portal: escapes the action strip's display:none when the
  // pointer leaves the row, and never clips against the row's overflow.
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - MENU_W - 8))
  const below = anchor.bottom + 4
  const top = below + MENU_H > window.innerHeight ? Math.max(8, anchor.top - MENU_H - 4) : below

  const menu = createPortal(
    <div
      ref={menuRef}
      className={css.triMenu}
      role="menu"
      aria-label={t('fsm.tri.label')}
      style={{ left, top }}
      onKeyDown={(event: ReactKeyboardEvent) => { if (event.key === 'Escape') setAnchor(null) }}
      onMouseDown={(event: ReactMouseEvent) => { event.stopPropagation() }}
    >
      {STATES.map((control) => (
        <button
          key={control}
          type="button"
          role="menuitemradio"
          aria-checked={control === current}
          className={control === current ? `${css.triItem} ${css.triItemCur}` : css.triItem}
          disabled={pending !== null}
          onClick={() => { void select(control) }}
        >
          <span className={css.triIcon} aria-hidden="true">{iconOf(control)}</span>
          <span className={css.triTx}>
            <span className={css.triName}>{nameOf(control)}</span>
            <span className={css.triDesc}>{descOf(control)}</span>
          </span>
          {control === current && <span className={css.triCheck} aria-hidden="true">✓</span>}
        </button>
      ))}
      {error !== null && <div className={css.triError} role="alert">{error}</div>}
      <div className={css.triMenuHint}>{t('fsm.tri.hint')}</div>
    </div>,
    document.body,
  )

  return (
    <span className={css.triRoot} data-fsm-tri={current}>
      {button}
      {menu}
    </span>
  )
}
