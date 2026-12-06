/**
 * Row-end persistent three-state gear button (session-row-redesign-1202 §四/§七;
 * §九④ 拍板 = ⚙ 字形). The ONE occupant of the resting
 * `sidebar.session.row.trailing` seat: the 2026-11-29 split (glance lamp in the
 * trailing strip + clickable dropdown in the hover action strip) collapses into
 * a single 常驻 button — 3 freeze displays → 2 (行首 ❄/🔒 现态角标 + 行尾档位
 * 按钮), no empty slot, no conditional seat.
 *
 * 交互 (2026-12-03 用户返工第二轮: **去掉倒三角 + 整钮更窄** → 双热区语义收成
 * **整钮 = 下拉菜单**, §七 分体热区就此退役 — 设计偏离已随注 #session-row-rework2-1203):
 *   · **点按钮 = 打开/关闭档位菜单** — the portaled 三态 menu (动作即置态
 *     unchanged). The caret ▾ and its data-tri-caret hot-zone are gone; the
 *     click stops propagation so the row root's onOpen never fires under it
 *     (层次即交互: 档位钮点击不顺带打开会话).
 *   · **唤醒 (wake, 解冻永可用 §6.2) 走两条既有路** — 菜单「人解」项 (同一条
 *     human-thaw 链: `freeze-control human-thaw` FIRST, then wake with the
 *     record's own trigger — E6 `prereq-terminal` / E4 `quota-free`, 调用顺序
 *     与语义零改 ⛔ 冻结语义零改) 或行首 ❄/🔒 角标的一键解冻. The old
 *     glyph-half wake is retired with the split hot zones.
 *
 * Glyphs per §九④ 拍板: ☀ 人解 / ⚙ 托管 / 🔒 人冻 — 托管 now WEARS ⚙ (this
 * seat overturns the 2026-11-27 「托管不放图标」 quiet-absence rule); the
 * leading ❄/🔒 mark still answers 「此刻谁真冻着」 (two icons, two questions).
 * Quiet absence stays: summary row unanswered (store unbound / no freeze
 * keys), master switch off, blank row. **无记录不再缺席** (2026-12-05 用户
 * 裁定「原地施工修」+「依赖记录 = 旧判据」): the record leg 404s exactly as
 * B2 keeps it, but the summary row carries the three freeze keys for EVERY
 * session, so the button renders from it and writes with the session-form
 * key. The menu portals to document.body so leaving the row never kills an
 * open menu.
 * @module @linxin666/dsh-task-fsm/client/FsmTriStateButton
 */

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  freezeFsmSession, lookupFsmView, refreshFsmView, setFreezeControl, subscribeFsmViews, wakeFsmSession,
  type FsmSessionView,
} from './api.ts'
import { useFreezeSummary } from './freezeSummary.ts'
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

/** 人冻 SVG 细线锁 (方案C V6, 2026-12-04 拍板): stroke 2.6 对齐文字形笔画粗细,
 * 单色走 currentColor — 锁无可靠文字形 (V1 VS15 / V2 字体前置本机均回退彩色
 * emoji, V3 灰度丢色相), 故手绘矢量, 零字体回退风险. */
function LockGlyph(): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
      <path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7" />
    </svg>
  )
}

function iconOf(control: Control): ReactNode {
  // 方案C 三态单色字形 (2026-12-04 拍板 C + V6, 承接 tri-sun-dim-1203 的 A 亮度):
  // 人解/托管用去 VS16 的文字形 (避彩色 emoji 回退), 人冻锁 = SVG 细线 (V6).
  // 同色同滤由 .triStateIcon 统一施加 (fsm.module.css), 盒宽固定槽与字形步进解耦.
  if (control === 'human-thaw') return '☀'
  if (control === 'human-freeze') return <LockGlyph />
  return '⚙'
}

/** Menu width used for viewport clamping (matches .triMenu min-width). */
const MENU_W = 300
/** Menu height guess for the flip-up clamp (three items + hint padding). */
const MENU_H = 230

/**
 * The row-end 常驻三态按钮 (整钮下拉: click = menu, glyph = state face).
 * @param props - owner props from the trailing seat.
 * @returns the dropdown button (+ portaled menu), or null (quiet absence).
 */
export function FsmTriStateButton({ sessionId }: FsmTriStateButtonProps) {
  const [view, setView] = useState<FsmSessionView | null | undefined>(undefined)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [pending, setPending] = useState<Control | null>(null)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const glyphRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  // B2 读面换源 (freeze-exit-fsm-1203 分期 3): the three freeze keys ride the
  // session-list summary row (`freezeControl` / `frozen` / `freezeEnabled`);
  // `undefined` (store unbound / row not answered) falls back to the view
  // read below — fail-open, ⛔ no client-invented defaults.
  const summary = useFreezeSummary(sessionId)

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

  // Freshness: every resolved fetch (my own switch's refresh) notifies
  // subscribers — without this the button kept its mount-time state until
  // the row remounted (实测 2026-11-30). The summary keys refresh through
  // their own subscription (useFreezeSummary) — a catalog push, no fetch.
  useEffect(() => subscribeFsmViews((id, value) => {
    if (id === sessionId) setView(value)
  }), [sessionId])

  const open = anchor !== null

  // Close on outside press (the button + the portaled menu count as inside),
  // Escape, and window scroll (the fixed anchor would drift).
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (glyphRef.current?.contains(target) === true) return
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

  // 放行门 (2026-12-05 用户裁定「原地施工修」+「依赖记录 = 旧判据」——四道门
  // 修订, 取代 freeze-reclaim-design-1127 §6.7.1「四道门零改」与 tri-state-
  // button.spec「无记录 → 不渲染」旧判据):
  //   ① 取数在途 (view === undefined) → 仍等首答 (防闪烁乱猜);
  //   ② 无记录 (view === null) → **不再退场**: 档位三键骑 summary (B2), 只要
  //      summary 有答就渲染; 仅 summary 也未答 (store 未绑/行无冻键 = 降级面)
  //      才维持旧静默;
  //   ③ 总闸关 (freezeEnabled=false) → 三面同关 (机检③ client face) 照旧;
  //   ④ 写锚: 无记录/无 taskRef → 退用**会话形键** (sessionId)——freeze-
  //      control / freeze / wake 三写面均按裁定 B 双形键解析会话形, 记录形
  //      键只在记录在场时优先 (读数语义零改)。
  if (view === undefined) return null
  if (view === null && summary === undefined) return null
  if ((summary?.freezeEnabled ?? view?.freezeEnabled) === false) return null

  const taskRef = view !== null && view.taskRef !== '' ? view.taskRef : sessionId
  const current: Control = summary?.freezeControl ?? view?.freezeControl ?? 'auto'
  // B2 换源: the summary row's `frozen` answers first (whole-row: null =
  // answered not-frozen), the record mirror keeps the fail-open fallback.
  const frozen = summary !== undefined
    ? summary.frozen !== null
    : view?.session?.mode === 'frozen' || view?.session?.mode === 'locked'
  const state = view?.state

  const fail = (detail: string | undefined): void => {
    setError(`${t('fsm.frozen.fail')}: ${detail ?? 'unknown error'}`)
  }

  /**
   * ① human-thaw bit FIRST: exemption live before the thaw (§6.2).
   * `actor` = 分期④ 审计留痕 的调用面 — this button's only write face is the
   * dropdown menu (整钮下拉, 2026-12-03); the row-head badge wake is a face
   * of its own.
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
          // Freeze 本体 through its OWN route (POST /api/task-fsm/freeze,
          // freeze-exit-fsm-1203 判据③: the transition E7 leg retired into it
          // — same body shape `{taskRef, reason}`, same refusals); the host
          // additionally refuses while the master switch is off (403).
          const froze = await freezeFsmSession(taskRef, '人工冻结（人冻 · 行尾三态下拉）')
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

  const openMenu = (clearError = true): void => {
    // Anchor on the button box itself — the caret half it used to hang on is
    // retired (2026-12-03 去倒三角).
    const rect = glyphRef.current?.getBoundingClientRect()
    if (clearError) setError(null)
    setAnchor(rect ?? null)
  }

  const label = `${t('fsm.tri.label')}: ${nameOf(current)}`
  const wakeHint = frozen ? ` · ${t('fsm.tri.wake')}` : ''
  const openCls = open ? ` ${css.triBtnOpen}` : ''

  // ONE narrow icon-slot box, ONE hot zone (用户 2026-12-03 第二轮返工
  // 「更窄 + 去掉倒三角」): click anywhere on the box toggles the 档位菜单 —
  // the split glyph/caret halves retire with the caret.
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
        // 层次即交互: the row root's onOpen must not fire under the control —
        // pressing 档位钮 opens the menu, never the session row.
        event.stopPropagation()
        if (open) setAnchor(null)
        else openMenu()
      }}
      onKeyDown={(event: ReactKeyboardEvent) => { if (event.key === 'ArrowDown' && !open) openMenu() }}
    >
      {/* 三态皆图标 (用户 2026-11-30 直令 + §九④ 拍板 ⚙): 人解/人冻/托管 all
          wear their glyph on this seat — 托管不放图标 口径就此退役. */}
      <span className={css.triStateIcon} aria-hidden="true">{iconOf(current)}</span>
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
