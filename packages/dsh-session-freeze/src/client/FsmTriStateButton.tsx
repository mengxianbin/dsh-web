/**
 * Row-end 权限双灯按钮 (row-perm-triaxis-1221 §二.4 form A 壳灯 — 判据源 =
 * 用户 2026-12-21「采纳 壳灯 A 案」): the ONE occupant of the resting
 * `sidebar.session.row.trailing` seat carries TWO independent axes on one
 * shell — 左灯 = 冻结权限 (托管 `auto` 青 / 非托管 `human` 玫红), 右灯 =
 * 归档权限 (托管 `managed` 青 / 非托管 `non-managed` 玫红). Light COLOR is
 * the state (青 #0891b2 = 托管 / 玫红 #db2777 = 非托管); identity = position
 * (左冻右归) + this tooltip + the menu's words — zero letters on the face, so
 * tier chips (A/B/C/D) can never collide with it again (2026-12-21 字母撞车
 * 返工的根治面). An unanswered axis wears the neutral shell color — never an
 * invented default (fail-silent reads; see managedMode).
 *
 * Control = the portaled gear menu with TWO checkable toggle items (EN UI
 * language, 2026-12-21 design定稿):
 *   · **Managed freeze**  → pure permission write `setFreezeControl`
 *     auto/human (权限面板写面, Q1 裁定: 面板权限写纯 — never touches
 *     frozen; 冻结/解冻 actions moved to the row 「…」 menu, harness side).
 *   · **Managed archive** → `POST api/dsh-session-archive/managed`
 *     `{ids, mode}` override write; the answered row lands in the same
 *     cache the light reads (no follow-up refresh needed).
 * The menu STAYS OPEN after a toggle (提案偏离 from the old 动作即置态
 * close-on-pick — kept deliberately: two toggles invite consecutive flips,
 * and the check marks + light colors answer the result in place; 0.5s
 * stay-open acceptance pending). Failures stay loud inside the open menu
 * (② 失败可见) and pin a self-dismissing body-portal bubble after it closes
 * (③ 到点自消, ROW_ERROR_DISMISS_MS — 可截图取证).
 *
 * Quiet absence kept: view in-flight (first answer), no row + no summary
 * answer, master switch off (`freezeEnabled=false` hides the whole seat —
 * the archive axis rides the same seat and goes dark with it). The menu
 * portals to document.body so leaving the row never kills an open menu.
 * @module dsh-session-freeze/client/FsmTriStateButton
 */

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  lookupFsmView, refreshFsmView, setFreezeControl, subscribeFsmViews,
  type FsmSessionView,
} from './api.ts'
import { useFreezeSummary } from './freezeSummary.ts'
import { setManagedMode, useManagedMode, type ManagedMode } from './managedMode.ts'
import { t } from './locales.ts'
import css from './fsm.module.css'

/** Owner share of the resting trailing seat (row identity the seat passes). */
export interface FsmTriStateButtonProps {
  /** Session the row shows. */
  readonly sessionId: string
}

/** Axis 1: the freeze permission, two values (legacy human-* normalized upstream). */
type FreezePerm = NonNullable<FsmSessionView['freezeControl']>

/** Which toggle is mid-write — both menu items and the button lock together. */
type PendingAxis = 'freeze' | 'archive'

/** Menu width used for viewport clamping (matches .triMenu min-width). */
const MENU_W = 300
/** Menu height guess for the flip-up clamp (two toggle items + padding/error). */
const MENU_H = 170
/** Persistent-failure bubble width used for viewport clamping (matches .triRowError max-width). */
const ERR_W = 300
/** Persistent-failure bubble height guess for the flip-up clamp (two text lines + padding). */
const ERR_H = 44
/** ③ 到点自消 window (2026-12-16 用户报障「【action failed】提示, 永不消失」):
 *  the pinned bubble's own countdown, long enough to read and screenshot.
 *  Matches the app's failed-toast convention (PairFailedNotice 8000ms).
 *  Exported as the single source for the acceptance test's clock. */
export const ROW_ERROR_DISMISS_MS = 8000

/** The on/off word for one axis — `undefined` answers "unknown", never "off". */
function onOffWord(on: boolean | undefined): string {
  if (on === undefined) return t('fsm.tri.unknown')
  return on ? t('fsm.tri.on') : t('fsm.tri.off')
}

/**
 * The row-end 常驻权限双灯按钮 (整钮下拉: click = gear menu, two lights = the
 * two permission axes).
 * @param props - owner props from the trailing seat.
 * @returns the dropdown button (+ portaled menu), or null (quiet absence).
 */
export function FsmTriStateButton({ sessionId }: FsmTriStateButtonProps) {
  const [view, setView] = useState<FsmSessionView | null | undefined>(undefined)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [pending, setPending] = useState<PendingAxis | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Where the failure happened — pins the ② 行上持久位 once the menu is gone. */
  const [errorRect, setErrorRect] = useState<DOMRect | null>(null)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const glyphRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  // B2 读面换源 (freeze-exit-fsm-1203 分期 3): the three freeze keys ride the
  // session-list summary row (`freezeControl` / `frozen` / `freezeEnabled`);
  // `undefined` (store unbound / row not answered) falls back to the view
  // read below — fail-open, ⛔ no client-invented defaults.
  const summary = useFreezeSummary(sessionId)
  // 轴2 归档权限 (row-perm-triaxis-1221): a hook of its own, called
  // unconditionally BEFORE the quiet-absence gates (hooks order) — an
  // unanswered axis renders the neutral light, it never hides the seat.
  const archiveFromPost = useManagedMode(sessionId)
  // 右灯读面换源 (row-meta-atomic-1226 刀②; 双轨核 = managed-inventory-1130
  // 落点已在快照行 `managed`, managedMode 独立 POST = 残留读面): the snapshot
  // row's `managed` answers FIRST — it rides the same session/list push as the
  // 分组章 + 左灯, so the right light lands WITH the row instead of a step
  // behind it. The batched mount POST stays as the fallback face (rows the
  // snapshot cannot answer; 判据② 的 N 行 → 1 发挂载批量照旧), fail-silent
  // exactly as before — ⛔ no default is ever painted by this precedence.
  const archivePerm = summary?.managed ?? archiveFromPost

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

  // ③ 到点自消 (2026-12-16 用户报障「【action failed】提示, 永不消失」): the
  // pinned 行上持久位 bubble starts its own countdown the moment it appears
  // (menu closed) and drops after ROW_ERROR_DISMISS_MS — the freeze-halfopen-
  // 1207 ② guarantee (the failure outlives the dropdown, 可截图取证) keeps its
  // full window, but the bubble no longer pins to the row forever. No countdown
  // runs while the MENU holds the error (the user is inside the menu: retry /
  // reopen / close own the line there), so the window never starts behind
  // their back. Reopening the menu or retrying still clears it early (原有两
  // 条清错路径零改).
  useEffect(() => {
    if (error === null || anchor !== null) return
    const timer = setTimeout(() => {
      setError(null)
      setErrorRect(null)
    }, ROW_ERROR_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [error, anchor])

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
  // button.spec「无记录 → 不渲染」旧判据; L8b 批3d 措辞随读面换源):
  //   ① 取数在途 (view === undefined) 且 summary 也未答 → 仍等首答 (防闪烁
  //      乱猜); summary 已答即渲染 (row-meta-atomic-1226 刀①: 分组章与权限
  //      灯同属行元数据, 座位不再等自己的 view 首答分步到位 — freezePerm 的
  //      summary ?? view 合并序在下, 渲染门对齐它);
  //   ② 无视图 (view === null, 无原生行) → **不再退场**: 档位三键骑 summary
  //      (B2), 只要 summary 有答就渲染; 仅 summary 也未答 (store 未绑/行无
  //      冻键 = 降级面) 才维持旧静默;
  //   ③ 总闸关 (freezeEnabled=false) → 三面同关 (机检③ client face) 照旧;
  //      归档灯同座同灭 (同座一灯位, 总闸 = seat-level kill switch);
  //   ④ 写锚 = **sessionId 会话形直传**（L8b 批3d: 三写面 body `taskRef` 位
  //      传 sessionId —— 服务端裁定 B 双形解析、会话形直判, 且回读 GET
  //      /session 只吃会话 id, 一步到位）。
  if (view === undefined && summary === undefined) return null
  if (view === null && summary === undefined) return null
  if ((summary?.freezeEnabled ?? view?.freezeEnabled) === false) return null

  const freezePerm: FreezePerm = summary?.freezeControl ?? view?.freezeControl ?? 'auto'

  const fail = (detail: string | undefined): void => {
    setError(`${t('fsm.frozen.fail')}: ${detail ?? 'unknown error'}`)
    // ② 行上持久位: pin the bubble's anchor AT FAILURE TIME — the menu may be
    // closed before anyone reads the line, and a failure that lives only
    // inside the dropdown vanishes the moment it shuts (报障原话「甚至 input
    // panel 还是活的」的姊妹面: 点了、失败了、屏幕上什么都没留下)。
    setErrorRect(glyphRef.current?.getBoundingClientRect() ?? null)
  }

  /** Drop BOTH the message and its row anchor (a fresh attempt / a reopened menu). */
  const dropError = (): void => {
    setError(null)
    setErrorRect(null)
  }

  /**
   * 轴1 toggle — a PURE permission write (Q1 裁定: 面板权限写纯): flips
   * `freezeControl` auto ↔ human and never touches `frozen` — 冻结/解冻 are
   * actions, and they moved to the row 「…」 menu (harness side). The menu
   * stays open on success (提案偏离, 2026-12-21): consecutive flips are the
   * point of a two-toggle menu.
   */
  async function toggleFreeze(): Promise<void> {
    if (pending !== null) return
    const next: FreezePerm = freezePerm === 'auto' ? 'human' : 'auto'
    setPending('freeze')
    dropError()
    try {
      const bit = await setFreezeControl(sessionId, next, 'row-menu')
      if (!bit.ok) { fail(bit.error); return }
      // The view refresh answers the left light immediately; the summary
      // keys ride their own catalog push (B2) — same freshness contract as
      // the retired 动作即置态 path.
      await refreshFsmView(sessionId)
    } finally {
      setPending(null)
    }
  }

  /**
   * 轴2 toggle — a PURE permission write: flips the archive override
   * managed ↔ non-managed. The answered row lands in the managedMode cache
   * the right light reads, so no refresh follows. Menu stays open (同上).
   */
  async function toggleArchive(): Promise<void> {
    if (pending !== null) return
    const next: ManagedMode = archivePerm === 'managed' ? 'non-managed' : 'managed'
    setPending('archive')
    dropError()
    try {
      const wrote = await setManagedMode(sessionId, next)
      if (!wrote.ok) { fail(wrote.error) }
    } finally {
      setPending(null)
    }
  }

  const openMenu = (clearError = true): void => {
    // Anchor on the button box itself — the caret half it used to hang on is
    // retired (2026-12-03 去倒三角).
    const rect = glyphRef.current?.getBoundingClientRect()
    if (clearError) dropError()
    setAnchor(rect ?? null)
  }

  // 词义层 (tooltip + aria): every axis spelled out with its state word —
  // the face itself carries zero letters (A 案定稿).
  const freezeOn = freezePerm === 'auto'
  const archiveOn = archivePerm === undefined ? undefined : archivePerm === 'managed'
  const freezeLine = `${t('fsm.tri.freeze')}: ${onOffWord(freezeOn)} — ${t('fsm.tri.freezeDesc')}`
  const archiveLine = `${t('fsm.tri.archive')}: ${onOffWord(archiveOn)} — ${t('fsm.tri.archiveDesc')}`
  const label = `${t('fsm.tri.label')} — ${freezeLine} · ${archiveLine}`
  const openCls = open ? ` ${css.triBtnOpen}` : ''

  // ONE narrow shell box, ONE hot zone (2026-12-03 去倒三角整钮下拉 kept;
  // 2026-12-21 A 案: the glyph slot becomes the two-light shell): click
  // anywhere on the box toggles the gear menu — pressing 档位钮 opens the
  // menu, never the session row.
  const button = (
    <button
      ref={glyphRef}
      type="button"
      className={`${css.triBtn}${openCls}`}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      title={`${t('fsm.tri.label')}\n${freezeLine}\n${archiveLine}`}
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
      {/* A 案壳灯 (2026-12-21 采纳): left = 冻结权限, right = 归档权限;
          color = state (青托管 / 玫红非托管), unanswered = neutral shell. */}
      <span className={css.triLights} aria-hidden="true">
        <span className={css.triLight} data-perm={freezePerm} />
        <span className={css.triLight} data-perm={archivePerm} />
      </span>
    </button>
  )

  let menu: ReactNode = null
  if (anchor !== null) {
    // Fixed + body-portal: escapes any row-level display:none and never clips
    // against the row's overflow.
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - MENU_W - 8))
    const below = anchor.bottom + 4
    const top = below + MENU_H > window.innerHeight ? Math.max(8, anchor.top - MENU_H - 4) : below

    const items: ReadonlyArray<{
      readonly key: PendingAxis
      readonly name: string
      readonly desc: string
      readonly checked: boolean
      readonly toggle: () => Promise<void>
    }> = [
      {
        key: 'freeze',
        name: t('fsm.tri.freeze'),
        desc: t('fsm.tri.freezeDesc'),
        checked: freezePerm === 'auto',
        toggle: toggleFreeze,
      },
      {
        key: 'archive',
        name: t('fsm.tri.archive'),
        desc: t('fsm.tri.archiveDesc'),
        checked: archivePerm === 'managed',
        toggle: toggleArchive,
      },
    ]

    menu = createPortal(
      <div
        ref={menuRef}
        className={css.triMenu}
        role="menu"
        aria-label={t('fsm.tri.menuLabel')}
        style={{ left, top }}
        onKeyDown={(event: ReactKeyboardEvent) => { if (event.key === 'Escape') setAnchor(null) }}
        onMouseDown={(event: ReactMouseEvent) => { event.stopPropagation() }}
      >
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            role="menuitemcheckbox"
            aria-checked={item.checked}
            className={item.checked ? `${css.triItem} ${css.triItemCur}` : css.triItem}
            disabled={pending !== null}
            onClick={() => { void item.toggle() }}
          >
            <span className={css.triTx}>
              <span className={css.triName}>{item.name}</span>
              <span className={css.triDesc}>{item.desc}</span>
            </span>
            {item.checked && <span className={css.triCheck} aria-hidden="true">✓</span>}
          </button>
        ))}
        {error !== null && <div className={css.triError} role="alert">{error}</div>}
      </div>,
      document.body,
    )
  }

  // ② 行上持久位 (freeze-halfopen-1207): the menu's loud line dies with the
  // menu — this body-portal bubble keeps the SAME text pinned to this button
  // until the user reopens the menu or retries, AND drops itself after
  // ROW_ERROR_DISMISS_MS (③ 到点自消, 2026-12-16 报障「永不消失」). Exactly ONE
  // `role="alert"` is ever mounted (menu open → the menu's own line; menu
  // closed → this one), so a screenshot taken after closing the dropdown still
  // carries the failure (可截图取证). Body-portal + fixed, exactly like
  // .triMenu: the row list scrolls with overflow-x/overflow-y, so an in-row
  // absolute box would be clipped the moment it left the 32px row.
  let rowError: ReactNode = null
  if (error !== null && anchor === null) {
    const left = errorRect === null ? 8 : Math.max(8, Math.min(errorRect.left, window.innerWidth - ERR_W - 8))
    const below = (errorRect?.bottom ?? 8) + 4
    const top = below + ERR_H > window.innerHeight ? Math.max(8, (errorRect?.top ?? 8) - ERR_H - 4) : below
    rowError = createPortal(
      <div className={css.triRowError} role="alert" style={{ left, top }}>{error}</div>,
      document.body,
    )
  }

  return (
    <span
      ref={rootRef}
      className={css.triRoot}
      data-fsm-tri={freezePerm}
      data-freeze-perm={freezePerm}
      data-archive-perm={archivePerm}
    >
      {button}
      {menu}
      {rowError}
    </span>
  )
}
