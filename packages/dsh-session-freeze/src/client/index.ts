/**
 * The freeze client bundle (L8b 批3d — migrated from dsh-task-fsm's browser
 * half; the fsm host and its roster row die in 批4) — seats five occupants:
 * `sidebar.session.row.leading` (the ❄️/🔒 freeze mark, title = freeze
 * reason) and `sidebar.session.row.hover` (the freeze-reason line) read
 * their freeze dimensions off the session-list summary projection keys
 * (`freezeControl` / `frozen` / `freezeEnabled`, freeze-exit-fsm-1203 分期 3
 * · B2 每行零拉取) over the freeze view GET /api/session-freeze/session for
 * the fallback answers (`taskRef` binding + `frozen`); the record-only
 * hover faces (queue tier + §4.2 four-piece sub-reasons) died with the FSM
 * file (core-fact-8); `conversation.composer` elects the frozen read-only
 * takeover
 * (frozen-open-1123, §3.5 点开形态 — its 5 s freshness watcher retired
 * with the same swap: the summary push drives the publish bridge, zero
 * timer, zero overlay seat); and — since
 * session-row-build-1202 (§四/§七, 3 处冻结展示 → 2 处) —
 * `sidebar.session.row.trailing` carries the ONE 常驻权限双灯按钮
 * (FsmTriStateButton, row-perm-triaxis-1221 form A 壳灯: 左灯 = 冻结权限 /
 * 右灯 = 归档权限, 颜色即态, 整钮下拉 = 2 可勾选开关项 gear menu; 三态字形
 * ☀/⚙/🔒 随「动作即置态」退役), which replaced BOTH the
 * trailing lamp and the hover-strip dropdown (the action-strip injection is
 * retired). Absent row or
 * unreachable endpoint renders nothing (quiet absence). Declares no settings
 * section and binds no Session — the owner share is the row's id only
 * (ui-workspace contract: occupants must not retain the Session).
 * @module dsh-session-freeze/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.slots merge (the renderer owns the slot registry).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { FsmHoverLines } from './FsmHoverLines.tsx'
import { FsmFreezeMark } from './FsmFreezeMark.tsx'
import { FsmTriStateButton } from './FsmTriStateButton.tsx'
import { wireFrozenOpen } from './frozenOpen.ts'
import { bindSummaryStore, sessionListFace, type SessionListFace } from './freezeSummary.ts'
import { NS, en, setRuntimeTranslate, zh } from './locales.ts'

/** Occupant ids (distinct per seat — one id each, no collisions). */
const MARK_ID = 'task-fsm-freeze-mark'
const HOVER_ID = 'task-fsm-hover-lines'
const TRI_ID = 'task-fsm-tri-button'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Leading cell of one Session row (freeze mark; owner share = row id only). */
    'sidebar.session.row.leading': { kind: 'list'; scope: 'root'; inline: true; owner: { readonly sessionId: string } }
    /** Hover-card section between relative time and trailing status line. */
    'sidebar.session.row.hover': { kind: 'list'; scope: 'root'; owner: { readonly sessionId: string } }
    /**
     * Hover-revealed row action strip (owner mirrors the harness
     * `SessionRowOwnerProps` — blank rows render the strip for the archive
     * verb). This package no longer injects here: the 2026-11-29 三态下拉
     * merged into the trailing seat's 常驻三态按钮 (session-row-build-1202
     * §七), so the declaration only documents the harness-owned seat contract.
     */
    'sidebar.workspaces.session.row.action': { kind: 'list'; scope: 'root'; owner: { sessionId: string; displayTitle: string; blank: boolean } }
    /** Resting row trailing strip: the persistent tri-state gear button (static-visible, hover-hidden). */
    'sidebar.session.row.trailing': { kind: 'list'; scope: 'root'; inline: true; owner: { readonly sessionId: string } }
  }
}

/**
 * Services this half reads directly (`ctx.locale`, `ctx.slots`). Without this
 * export cordis gives the fiber an empty inject list and every `ctx.locale` /
 * `ctx.slots` access throws `cannot get property "…" without inject`, which
 * fails the plugin — and, under the host boot gate, the whole web boot.
 * `uiSession` and `sessions` are deliberately absent: neither is read as a
 * direct property. `uiSession` rides `frozenOpen.ts`'s deferred
 * `ctx.inject(['uiSession'], …)` face; `sessions` rides the structural probe
 * + deferred inject in the summary wiring below (`freezeSummary.ts`), so a
 * deployment without either service still mounts every seat (quiet
 * degradation).
 */
export const inject = ['slots', 'locale']

/**
 * Client plugin body: register the dictionaries and the three row occupants.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'dsh-session-freeze: dictionaries')

  try {
    setRuntimeTranslate(ctx.locale.bind(NS) as (key: string) => string)
  } catch {
    // Locale service absent: locales.ts keeps the zh fallback.
  }

  ctx.slots.inject('sidebar.session.row.leading', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'sidebar.session.row.leading',
        id: MARK_ID,
        order: 20,
        locale: NS,
      }, FsmFreezeMark)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })

  ctx.slots.inject('sidebar.session.row.hover', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'sidebar.session.row.hover',
        id: HOVER_ID,
        order: 20,
        locale: NS,
      }, FsmHoverLines)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })

  // 行尾常驻三态按钮 (session-row-build-1202 §七, 3 处冻结展示 → 2 处): the
  // ONE gear button — 整钮下拉 (2026-12-03 去倒三角): click opens the portaled
  //档位菜单, wake = 菜单「人解」/ 行首角标. The 2026-11-29 action-strip dropdown injection is retired with it.
  ctx.slots.inject('sidebar.session.row.trailing', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'sidebar.session.row.trailing',
        id: TRI_ID,
        order: 20,
        locale: NS,
      }, FsmTriStateButton)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })

  // Summary read face (freeze-exit-fsm-1203 分期 3 · B2 每行零拉取): the five
  // freeze displays read `freezeControl` / `frozen` / `freezeEnabled` off the
  // shared session catalog (freezeSummary.ts) instead of a per-row /session
  // fetch for those three keys. The `sessions` service is probed
  // structurally — no package link, absence answers undefined — and, where
  // the cordis inject face exists, re-probed through the deferred callback
  // so a late-arriving catalog binds without a reload. Bound BEFORE the
  // publish bridge below so its catch-up sees warm rows.
  const probeSummary = (): SessionListFace | undefined => {
    try {
      const get = (ctx as unknown as { get?: (name: string) => unknown }).get
      return sessionListFace(get === undefined ? undefined : get.call(ctx, 'sessions'))
    } catch {
      return undefined
    }
  }
  const boundSummary = probeSummary()
  if (boundSummary !== undefined) bindSummaryStore(boundSummary)
  const summaryInject = (ctx as unknown as {
    inject?: (names: readonly string[], callback: () => void) => void
  }).inject
  if (typeof summaryInject === 'function') {
    summaryInject.call(ctx, ['sessions'], () => {
      const face = probeSummary()
      if (face !== undefined) bindSummaryStore(face)
    })
  }

  // Frozen-open (frozen-open-1123): the composer takeover and the
  // pending-interaction publish bridge (its 5 s watcher poll is retired —
  // the summary push above drives it).
  wireFrozenOpen(ctx)
}
