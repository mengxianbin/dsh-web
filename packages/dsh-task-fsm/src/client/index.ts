/**
 * dsh-task-fsm browser half — seats six occupants:
 * `sidebar.session.row.leading` (the ❄️/🔒 freeze mark, title = freeze
 * reason) and `sidebar.session.row.hover` (queue tier + §4.2 four-piece
 * sub-reasons + freeze reason line) read the host projection over
 * GET /api/task-fsm/session; `conversation.composer` elects the frozen
 * read-only takeover and `conversation.input.overlay` carries its
 * freshness watcher (frozen-open-1123, §3.5 点开形态); the 2026-11-29 行尾
 * 三态返工 adds `sidebar.workspaces.session.row.action` (the three-state
 * dropdown — 动作即置态, the old relay button's hover-strip home) and
 * `sidebar.session.row.trailing` (the 🔒/☀️ state lamp, 托管不放图标). Absent
 * record or unreachable endpoint renders nothing (quiet absence). Declares no
 * settings section and binds no Session — the owner share is the row's id
 * only (ui-workspace contract: occupants must not retain the Session).
 * @module @linxin666/dsh-task-fsm/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.slots merge (the renderer owns the slot registry).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { FsmHoverLines } from './FsmHoverLines.tsx'
import { FsmFreezeMark } from './FsmFreezeMark.tsx'
import { FsmTriStateControl } from './FsmTriStateControl.tsx'
import { FsmTriStateLamp } from './FsmTriStateLamp.tsx'
import { wireFrozenOpen } from './frozenOpen.ts'
import { NS, en, setRuntimeTranslate, zh } from './locales.ts'

/** Occupant ids (distinct per seat — one id each, no collisions). */
const MARK_ID = 'task-fsm-freeze-mark'
const HOVER_ID = 'task-fsm-hover-lines'
const TRI_ID = 'task-fsm-tri-state'
const LAMP_ID = 'task-fsm-tri-lamp'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Leading cell of one Session row (freeze mark; owner share = row id only). */
    'sidebar.session.row.leading': { kind: 'list'; scope: 'root'; inline: true; owner: { readonly sessionId: string } }
    /** Hover-card section between relative time and trailing status line. */
    'sidebar.session.row.hover': { kind: 'list'; scope: 'root'; owner: { readonly sessionId: string } }
    /**
     * Hover-revealed row action strip (三态下拉按钮 home, 2026-11-29 返工;
     * owner mirrors the harness `SessionRowOwnerProps` — blank rows render
     * the strip for the archive verb but opt out of the tri-state control).
     */
    'sidebar.workspaces.session.row.action': { kind: 'list'; scope: 'root'; owner: { sessionId: string; displayTitle: string; blank: boolean } }
    /** Resting row trailing icon strip (🔒/☀️ lamp; static-visible, hover-hidden). */
    'sidebar.session.row.trailing': { kind: 'list'; scope: 'root'; inline: true; owner: { readonly sessionId: string } }
  }
}

/**
 * Services this half reads directly (`ctx.locale`, `ctx.slots`). Without this
 * export cordis gives the fiber an empty inject list and every `ctx.locale` /
 * `ctx.slots` access throws `cannot get property "…" without inject`, which
 * fails the plugin — and, under the host boot gate, the whole web boot.
 * `uiSession` is deliberately absent: it is consumed through the deferred
 * `ctx.inject(['uiSession'], …)` face in `frozenOpen.ts`, not a direct read.
 */
export const inject = ['slots', 'locale']

/**
 * Client plugin body: register the dictionaries and the four row occupants.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'dsh-task-fsm: dictionaries')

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

  // 行尾三态下拉 (2026-11-29 返工): the action strip is hover-revealed, so the
  // menu portals to document.body — leaving the row never kills an open menu.
  ctx.slots.inject('sidebar.workspaces.session.row.action', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'sidebar.workspaces.session.row.action',
        id: TRI_ID,
        order: 20,
        locale: NS,
      }, FsmTriStateControl)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })

  // 行尾灯 (L3468 口径⑤): 托管不放图标 — absence itself is the third state.
  ctx.slots.inject('sidebar.session.row.trailing', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'sidebar.session.row.trailing',
        id: LAMP_ID,
        order: 20,
        locale: NS,
      }, FsmTriStateLamp)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })

  // Frozen-open (frozen-open-1123): the composer takeover, its watcher and
  // the pending-interaction publish bridge.
  wireFrozenOpen(ctx)
}
