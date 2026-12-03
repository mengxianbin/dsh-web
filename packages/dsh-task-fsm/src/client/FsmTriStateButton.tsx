/**
 * Row-end persistent three-state gear button (session-row-redesign-1202 §四/§七;
 * §九④ 拍板 = ⚙ 字形). The ONE occupant of the resting
 * `sidebar.session.row.trailing` seat: the 2026-11-29 split (glance lamp in the
 * trailing strip + clickable dropdown in the hover action strip) collapses into
 * a single 常驻 button — 3 freeze displays → 2 (行首 ❄/🔒 现态角标 + 行尾档位
 * 按钮), no empty slot, no conditional seat.
 *
 * 双热区交互 (§七 语义不变; 2026-12-03 用户返工收成**单图标位一盒** — 原分体
 * 两颗按钮各占一个图标宽, 现 glyph 区 + 角落箭头热区同盒):
 *   · **点字形 = 唤醒 (wake, 解冻永可用 §6.2)** — on a frozen/locked row it runs
 *     the SAME human-thaw chain the menu's 人解 item runs: `freeze-control
 *     human-thaw` FIRST (the exemption is live before the thaw, so no watcher
 *     tick can re-freeze the row between the two calls), then wake with the
 *     record's own trigger (E6 `prereq-terminal` / E4 `quota-free`). Call order
 *     and semantics are untouched (⛔ 冻结语义零改 — presentation layer only).
 *     On an awake row there is nothing to wake: the glyph is a no-op (zero
 *     network, never a silent gear flip).
 *   · **点角落箭头 (data-tri-caret 热区) = 打开档位菜单** — the portaled 三态
 *     menu (动作即置态 unchanged).
 *
 * Glyphs per §九④ 拍板: ☀ 人解 / ⚙ 托管 / 🔒 人冻 — 托管 now WEARS ⚙ (this
 * seat overturns the 2026-11-27 「托管不放图标」 quiet-absence rule); the
 * leading ❄/🔒 mark still answers 「此刻谁真冻着」 (two icons, two questions).
 * Quiet absence stays: no record, master switch off, blank row. The menu
 * portals to document.body so leaving the row never kills an open menu.
 * @module @linxin666/dsh-task-fsm/client/FsmTriStateButton
 */

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  lookupFsmView, refreshFsmView, setFreezeControl, subscribeFsmViews, transitionFsmSession, wakeFsmSession,
  type FsmSessionView,
} from './api.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** Owner share of the resting trailing seat (row identity the seat passes). */
export interface FsmTriStateButtonProps {
  /** Session the row shows. */
  readonly sessionId: string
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
 * The row-end 常驻三态按钮 (glyph = wake, caret = menu).
 * @param props - owner props from the trailing seat.
 * @returns the split button (+ portaled menu), or null (quiet absence).
 */
export function FsmTriStateButton({ sessionId }: FsmTriStateButtonProps) {
  const [view, setView] = useState<FsmSessionView | null | undefined>(undefined)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [pending, setPending] = useState<Control | null>(null)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const glyphRef = useRef<HTMLButtonElement | null>(null)
  const carRef = useRef<HTMLSpanElement | null>(null)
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

  // Freshness: every resolved fetch (my own switch's refresh, the frozen
  // card's watcher poll) notifies subscribers — without this the button kept
  // its mount-time state until the row remounted (实测 2026-11-30).
  useEffect(() => subscribeFsmViews((id, value) => {
    if (id === sessionId) setView(value)
  }), [sessionId])

  const open = anchor !== null

  // Close on outside press (both button halves + the portaled menu count as
  // inside), Escape, and window scroll (the fixed anchor would drift).
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (glyphRef.current?.contains(target) === true) return
      if (carRef.current?.contains(target) === true) return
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
      if (target instanceof Node && rootRef.current !== null && !target.contains(rootRef.current)) return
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
  if (view.freezeEnabled === false) return null // 关态三面同关 (机检③ client face)
  if (view.taskRef === '') return null

  const taskRef = view.taskRef
  const current: Control = view.freezeControl ?? 'auto'
  const mode = view.session?.mode
  const frozen = mode === 'frozen' || mode === 'locked'
  const state = view.state

  const fail = (detail: string | undefined): void => {
    setError(`${t('fsm.frozen.fail')}: ${detail ?? 'unknown error'}`)
  }

  /**
   * ① human-thaw bit FIRST: exemption live before the thaw (§6.2).
   * `actor` = 分期④ 审计留痕 的调用面 (row menu vs the glyph half).
   */
  async function writeThawBit(actor: string): Promise<boolean> {
    const bit = await setFreezeControl(taskRef, 'human-thaw', actor)
    if (!bit.ok) { fail(bit.error); return false }
    return true
  }

  /** ② wake with the record's own trigger — E6 prereq-terminal / E4 quota-free (轴封闭, unchanged). */
  async function wakeNow(): Promise<boolean> {
    const trigger = state === 'deferred' ? 'prereq-terminal' : 'quota-free'
    const woke = await wakeFsmSession(taskRef, trigger)
    if (!woke.ok) { fail(woke.error); return false }
    return true
  }

  /** 动作即置态 — a menu pick IS the state switch (调用顺序与语义零改). */
  async function select(next: Control): Promise<void> {
    if (pending !== null) return
    if (next === current) {
      setAnchor(null)
      return
    }
    setPending(next)
    setError(null)
    try {
      if (next === 'human-thaw') {
        // Bit first: the exemption is live before the thaw, so no watcher tick
        // can re-freeze the row between the two calls.
        if (!await writeThawBit('row-menu')) return
        if (frozen && !await wakeNow()) return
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

  /**
   * 点字形 = 唤醒 (§七 分体交互): the human-thaw wake chain, always available
   * (§6.2 解冻永可用). A failure surfaces LOUD inside the opened menu (分期2
   * 判据: 失败必须响亮 — the closed button has no error face of its own).
   */
  async function wakeFromGlyph(): Promise<void> {
    if (pending !== null) return
    if (!frozen) return // awake row: nothing to wake — zero network, no silent gear flip
    setPending('human-thaw')
    setError(null)
    try {
      // Same chain as the menu's 人解 item; the bit is skipped only when the
      // exemption is already live (wake-only — never a redundant write).
      if (current !== 'human-thaw' && !await writeThawBit('row-glyph')) { openMenu(false); return }
      if (!await wakeNow()) { openMenu(false); return }
      await refreshFsmView(sessionId)
    } finally {
      setPending(null)
    }
  }

  const openMenu = (clearError = true): void => {
    const rect = carRef.current?.getBoundingClientRect()
    if (clearError) setError(null)
    setAnchor(rect ?? null)
  }

  const label = `${t('fsm.tri.label')}: ${nameOf(current)}`
  const wakeHint = frozen ? ` · ${t('fsm.tri.wake')}` : ''
  const openCls = open ? ` ${css.triBtnOpen}` : ''

  // ONE icon-slot box, two hot zones (用户 2026-12-03 返工「只占一个图标位」):
  // the glyph area wakes (§七 分体语义不变), the corner caret routes to the
  // 档位菜单 — 原两颗按钮各占一个图标宽就此收掉.
  const button = (
    <button
      ref={glyphRef}
      type="button"
      className={`${css.triBtn}${openCls}`}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      title={`${label} — ${descOf(current)}${wakeHint}`}
      disabled={pending !== null}
      onClick={(event) => {
        const onCaret = (event.target as Element | null)?.closest('[data-tri-caret]') !== null
        if (onCaret) {
          if (open) setAnchor(null)
          else openMenu()
          return
        }
        void wakeFromGlyph()
      }}
      onKeyDown={(event: ReactKeyboardEvent) => { if (event.key === 'ArrowDown' && !open) openMenu() }}
    >
      {/* 三态皆图标 (用户 2026-11-30 直令 + §九④ 拍板 ⚙): 人解/人冻/托管 all
          wear their glyph on this seat — 托管不放图标 口径就此退役. */}
      <span className={css.triStateIcon} aria-hidden="true">{iconOf(current)}</span>
      <span ref={carRef} className={css.triCar} data-tri-caret aria-hidden="true">▾</span>
    </button>
  )

  let menu: ReactNode = null
  if (anchor !== null) {
    // Fixed + body-portal: escapes any row-level display:none and never clips
    // against the row's overflow.
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - MENU_W - 8))
    const below = anchor.bottom + 4
    const top = below + MENU_H > window.innerHeight ? Math.max(8, anchor.top - MENU_H - 4) : below

    menu = createPortal(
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
  }

  return (
    <span ref={rootRef} className={css.triRoot} data-fsm-tri={current}>
      {button}
      {menu}
    </span>
  )
}
