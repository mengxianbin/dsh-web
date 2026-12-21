/**
 * Frozen-open wiring (frozen-open-1123, design §3.5 点开形态): makes a
 * frozen/locked session's conversation open as a **true read-only
 * snapshot** — the composer chain elects this package's readonly card in
 * place of the input bar and ahead of every other composer occupant (ask
 * card included), so the input panel and the ask panel are unreachable
 * while the freeze holds; non-frozen sessions elect nothing and render
 * exactly as before (the regression-green half of the acceptance).
 *
 * The election is a **pure selector over the chain's owner currency**: it
 * reads only `pendingInteraction`, whose `kind` this face publishes
 * itself (the react-bridge described below). Publishing rides
 * `uiSession.registerPendingInteraction` — the same takeover channel the
 * question card and the approval card use — at a precedence above both,
 * which is also what keeps a pending ask card from electing while frozen:
 * the winner stored on the session status becomes this face's interaction,
 * so their selectors decline on their own `instanceof` checks.
 *
 * React-bridge (why the selector may stay pure): this package cannot write
 * the harness session store, so freeze state reaches the chain through the
 * pending-interaction slot — `ConversationContent` re-renders on every
 * sessionStatus change, which re-runs the selectors. The data path is the
 * session-list summary projection (freeze-exit-fsm-1203 分期 3 · §6.7.3 ⑩d):
 * `freezeControl` / `frozen` / `freezeEnabled` ride every catalog row and
 * push through its subscription — the bridge re-evaluates on every push and
 * catches up on rows landed before this wiring mounted, so a freeze landing
 * while the user watches, a wake clearing it and reason/mode changes all
 * publish with ZERO fetches. The 5 s freshness poll (FsmFrozenWatcher) and
 * its `conversation.input.overlay` seat retired with the same swap: no
 * timer, no seat, no per-row read. A deployment without the summary store
 * keeps the pre-swap page-cache path (resolved view fetches) as the
 * fail-open fallback.
 *
 * Degradation: no `uiSession` service means no publishing and therefore no
 * takeover — the composer seat still registers, the selector just never
 * matches. Nothing here touches the freeze mechanism itself (D axis / wake
 * triggers shipped with B2) or the four-state checkbox values.
 * @module dsh-session-freeze/client/frozenOpen
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { fsmCachedSessionIds, peekFsmView, subscribeFsmViews, type FsmSessionView } from './api.ts'
import { FsmFrozenComposer, type FsmFrozenMatch } from './FsmFrozenComposer.tsx'
import {
  frozenOfView,
  freezeSummarySessionIds,
  readFreezeSummary,
  subscribeSummary,
  type SummaryFrozen,
} from './freezeSummary.ts'
import { NS } from './locales.ts'

/** Pending-interaction kind this face publishes (the sidebar row's `visiblePendingKind` whitelist ignores it — zero badge change). */
export const FROZEN_KIND = 'task-fsm-frozen'
/**
 * Chain priority: ahead of every in-tree composer occupant — ui-subagent's
 * read-only takeover sits at -10, the question card at 0 (registration
 * default), ui-approval and the resident composer at 1 — so a frozen
 * session's selector wins the election first and theirs never runs.
 */
export const FROZEN_PRIORITY = -20
/** Cross-domain precedence: beats question plan-review (2), question (1), approval (0). */
export const FROZEN_PRECEDENCE = 10

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Selector-routed composer takeover: the frozen readonly card. */
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: FrozenComposerOwner }
  }
}

/** Chain currency this selector reads (pure function of these props only). */
export interface FrozenComposerOwner {
  readonly sessionId?: string
  readonly session?: unknown
  readonly pendingInteraction?: unknown
}

/** One published frozen state (SessionPendingInteractionBase shape + freeze data). */
export interface FrozenReadonlyInteraction {
  readonly key: string
  readonly kind: string
  readonly sessionId: string
  readonly mode: 'frozen' | 'locked'
  readonly reason: string
}

/** The structural face of `ctx.uiSession` this wiring consumes (no package link). */
interface UiSessionFace {
  registerPendingInteraction<T extends FrozenReadonlyInteraction>(
    precedence: (interaction: T) => number,
  ): (interaction: T, delegate: () => Promise<void>) => () => void
}

/**
 * The chain selector: elects the readonly card exactly when this session's
 * published interaction is a frozen state. Pure by contract — a function of
 * the owner currency only; the cache never enters this decision.
 * @param owner - the chain's owner currency (sessionId + pendingInteraction read).
 * @returns the match to inject as `matched`, or null to pass to the next entry.
 */
export function selectFrozenReadonly(owner: FrozenComposerOwner): FsmFrozenMatch | null {
  const pending = owner.pendingInteraction as FrozenReadonlyInteraction | undefined | null
  if (pending === undefined || pending === null || pending.kind !== FROZEN_KIND) return null
  if (typeof owner.sessionId !== 'string' || owner.sessionId === '') return null
  return {
    sessionId: owner.sessionId,
    mode: pending.mode === 'locked' ? 'locked' : 'frozen',
    reason: typeof pending.reason === 'string' ? pending.reason : '',
  }
}

/**
 * One session's frozen state: the summary row answers when the catalog
 * carries it (B2 换源 — a push, no fetch), the last resolved view otherwise
 * (fail-open: the pre-swap page-cache path).
 * @param sessionId - the bound session id.
 * @param view - the view the triggering read resolved (or the cache's).
 * @returns the frozen state, or undefined when neither source answers one.
 */
function frozenStateOf(sessionId: string, view: FsmSessionView | null): SummaryFrozen | undefined {
  const summary = readFreezeSummary(sessionId)
  if (summary !== undefined) return summary.frozen ?? undefined
  return frozenOfView(view)
}

interface PublishedFreeze {
  dispose: () => void
  mode: 'frozen' | 'locked'
}

/**
 * Monotonic key sequence: the pending-interaction contract requires a
 * replacement request to carry a NEW key, and a release-then-re-freeze cycle
 * must not resurrect the previous one (a module counter keeps every publish
 * unique across the wiring's lifetime).
 */
let frozenPublishSeq = 0

/**
 * The react-bridge: keep one published interaction per frozen session in
 * step with the summary pushes (publish on freeze, release on wake, and
 * re-key on a frozen↔locked mode change; a reason refresh rides the read
 * itself, which the panel reads live — no republish flicker). Summary rows
 * answer first; resolved view fetches keep the fail-open fallback for a
 * deployment without the summary store.
 * @param ctx - client root context (owns the effect lifetime).
 * @param uiSession - the pending-interaction service face.
 */
function startPublishing(ctx: ClientContext, uiSession: UiSessionFace): void {
  // One domain for the face's lifetime (register = claim the precedence
  // slot once; every publish/release below rides the returned publisher).
  const publish = uiSession.registerPendingInteraction<FrozenReadonlyInteraction>(() => FROZEN_PRECEDENCE)
  const published = new Map<string, PublishedFreeze>()
  const applyState = (sessionId: string, view: FsmSessionView | null): void => {
    const frozen = frozenStateOf(sessionId, view)
    const existing = published.get(sessionId)
    if (frozen === undefined) {
      existing?.dispose()
      published.delete(sessionId)
      return
    }
    if (existing !== undefined && existing.mode === frozen.mode) return // same state: reason rides the read
    existing?.dispose()
    const dispose = publish(
      {
        key: `frozen:${sessionId}#${frozenPublishSeq++}`,
        kind: FROZEN_KIND,
        sessionId,
        mode: frozen.mode,
        reason: frozen.reason,
      },
      async () => undefined,
    )
    published.set(sessionId, { dispose, mode: frozen.mode })
  }
  const unsubscribeView = subscribeFsmViews(applyState)
  // Summary push: every catalog row re-evaluates, plus whatever is still
  // published (its row vanishing must reach the release leg, not strand
  // the takeover).
  const unsubscribeSummary = subscribeSummary(() => {
    const ids = new Set(freezeSummarySessionIds())
    for (const sessionId of published.keys()) ids.add(sessionId)
    for (const sessionId of ids) applyState(sessionId, peekFsmView(sessionId) ?? null)
  })
  // Catch-up: rows and views resolved before this wiring mounted (test seams, reloads).
  const warm = new Set([...freezeSummarySessionIds(), ...fsmCachedSessionIds()])
  for (const sessionId of warm) {
    applyState(sessionId, peekFsmView(sessionId) ?? null)
  }
  ctx.effect(() => () => {
    unsubscribeView()
    unsubscribeSummary()
    for (const entry of published.values()) entry.dispose()
    published.clear()
  }, 'dsh-session-freeze: frozen-open publish')
}

function serviceOf(ctx: ClientContext): UiSessionFace | undefined {
  try {
    const candidate = (ctx as unknown as { get?: (name: string) => unknown }).get?.('uiSession')
    if (candidate === undefined || candidate === null) return undefined
    const face = candidate as UiSessionFace
    return typeof face.registerPendingInteraction === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

/**
 * Register the composer takeover seat and the pending-interaction publish
 * bridge. Quiet degradation throughout (this package's seat style): a
 * missing seat or a missing service skips that leg instead of failing the
 * plugin.
 * @param ctx - client root context.
 */
export function wireFrozenOpen(ctx: ClientContext): void {
  // The readonly takeover (chain, first non-null selector wins).
  ctx.slots.inject('conversation.composer', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'conversation.composer',
        priority: FROZEN_PRIORITY,
        locale: NS,
        select: selectFrozenReadonly,
      }, FsmFrozenComposer)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })
  // The invisible freshness watcher's `conversation.input.overlay` seat is
  // retired with it (freeze-exit-fsm-1203 分期 3 · §6.7.3 ⑩d): the summary
  // push above carries every later transition, so no timer and no seat
  // remain.
  const start = (): void => {
    const service = serviceOf(ctx)
    if (service !== undefined) startPublishing(ctx, service)
  }
  // Deferred start: client load order may deliver uiSession after this plugin.
  const injectFace = (ctx as unknown as {
    inject?: (names: readonly string[], callback: () => void) => void
  }).inject
  if (typeof injectFace === 'function') injectFace.call(ctx, ['uiSession'], start)
  else start()
}
