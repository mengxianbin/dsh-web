/**
 * Session-list summary read face (freeze-exit-fsm-1203 分期 3 · B2 读面换源,
 * design §6.7.1 B2 / §6.7.3 ⑩c⑩d): the five freeze displays stop reading
 * their freeze dimensions off per-row `GET /api/session-freeze/session`
 * views and
 * read the THREE session-list projection keys instead — `freezeControl`
 * (concrete §6.4 control), `frozen` (`{mode, reason} | null`) and
 * `freezeEnabled` (host master switch) — which ride every `session/list`
 * row and push through the shared catalog's subscription. Zero new fetches,
 * zero new polls: the list notifies on every projection change, and the
 * snapshot reads below are synchronous cache reads.
 *
 * row-meta-atomic-1226 刀②: the same row read also extracts the FOURTH key,
 * `managed` (the archive axis's snapshot answer) — optional like the per-key
 * freeze dims, so an absent/unreadable value keeps the caller's batched
 * mount POST as the fail-silent fallback (the right light's read face only
 * moved earlier, its request shape never changed).
 *
 * Fail-open contract (§6.7.4): a row carrying NONE of the three keys
 * answers `undefined` — store unbound, row absent, or the plugin not
 * mounted on the host — and the caller falls back to its pre-existing view
 * read. Per-key absence (`freezeControl`, `freezeEnabled`) likewise falls
 * back through the caller's own `?? view…` shapes; ⛔ this module never
 * invents a default (the client's `?? 'auto'` / open-gate shapes stay the
 * components' fail-open, not a second rule). `frozen` is the one key
 * normalized whole-row: once a row answers at all, an absent/empty `frozen`
 * key = answered NOT frozen ("无冻 = 键缺席"), so a stale record-side
 * `session.mode` mirror can never resurrect a badge the session side thawed.
 *
 * Binding (client `apply`, additive): the `sessions` service is probed
 * structurally (`ctx.get('sessions')` — no package link, dsh-agents
 * `sessionListFace` precedent) and, where the cordis `inject` face exists,
 * re-probed through the deferred `ctx.inject(['sessions'], …)` callback, so
 * a late-arriving catalog binds without a reload. A deployment without the
 * service stays unbound: every read answers `undefined` and the five pieces
 * keep their view reads (quiet degradation).
 * @module dsh-session-freeze/client/freezeSummary
 */

import { useEffect, useState } from 'react'
import type { FsmSessionView } from './api.ts'
import type { ManagedMode } from './managedMode.ts'

/** §6.4 control value riding the summary wire (concrete, never null — Q1 裁定). */
export type SummaryControl = NonNullable<FsmSessionView['freezeControl']>

/** Session-side frozen state riding the summary `frozen` key (§6.3 键①). */
export interface SummaryFrozen {
  readonly mode: 'frozen' | 'locked'
  readonly reason: string
}

/**
 * One answered summary row. `freezeControl` / `freezeEnabled` stay optional
 * (per-key absence → the caller's view fallback); `frozen` is whole-row: a
 * row that answers at all always carries it (`null` = answered not-frozen).
 */
export interface FreezeSummary {
  readonly freezeControl?: SummaryControl
  readonly frozen: SummaryFrozen | null
  readonly freezeEnabled?: boolean
  /**
   * 归档托管档 riding the SAME row (row-meta-atomic-1226 刀② — the archive
   * axis's snapshot answer, `managed-projection` 落点 managed-inventory-1130):
   * the right light reads it FIRST so the whole row's metadata lands with one
   * push. Per-key absence stays optional → the caller's batched mount POST is
   * the fallback face (fail-silent, never a painted default).
   */
  readonly managed?: ManagedMode
}

/** One session's projection row as the catalog snapshot carries it. */
export interface ProjectionRowFace {
  readonly values?: Readonly<Record<string, unknown>> | null
}

/** One list-summary row (the host list RPC's retained projection hint). */
export interface SummaryRowFace {
  readonly projectionValues?: Readonly<Record<string, unknown>> | null
}

/** The catalog snapshot slice this face reads. */
export interface ListSnapshotFace {
  readonly projectionsBySession?: Readonly<Record<string, ProjectionRowFace | undefined>> | null
  readonly byId?: Readonly<Record<string, SummaryRowFace | undefined>> | null
}

/** The structural face of `ctx.sessions.list` this module consumes (no package link). */
export interface SessionListFace {
  getSnapshot(): ListSnapshotFace | null | undefined
  subscribe(listener: () => void): () => void
}

let face: SessionListFace | undefined
let unsubscribeFace: (() => void) | undefined
const listeners = new Set<() => void>()

function notifySummary(): void {
  // Set iteration is well-defined under mutation: a listener unsubscribed
  // mid-notify is simply not visited again (same isolation rule as api.ts's
  // subscribers).
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // One bad listener never blocks the rest (seat-occupant isolation).
    }
  }
}

/**
 * Structural probe of the `sessions` service (dsh-agents `sessionListFace`
 * precedent): only `list.getSnapshot` + `list.subscribe` being functions
 * counts as an answer; anything else (service absent, a shape this build
 * does not read) answers `undefined` — the caller stays unbound and every
 * read falls back to the view path.
 * @param sessions - whatever `ctx.get('sessions')` handed over.
 * @returns the list face, or undefined when there is none to read.
 */
export function sessionListFace(sessions: unknown): SessionListFace | undefined {
  if (typeof sessions !== 'object' || sessions === null) return undefined
  const list = (sessions as { list?: unknown }).list
  if (typeof list !== 'object' || list === null) return undefined
  const candidate = list as { getSnapshot?: unknown; subscribe?: unknown }
  if (typeof candidate.getSnapshot !== 'function' || typeof candidate.subscribe !== 'function') return undefined
  return candidate as SessionListFace
}

/**
 * Bind (or unbind) the summary store — the client `apply` seam and the
 * tests' fixture seam. Rebinding unsubscribes the previous face first, so
 * two catalogs never push at once; every listener re-reads on the change.
 * @param next - the structural list face, or undefined to unbind.
 */
export function bindSummaryStore(next: SessionListFace | undefined): void {
  if (unsubscribeFace !== undefined) {
    try {
      unsubscribeFace()
    } catch {
      // The face's own teardown already ran — nothing left to release.
    }
    unsubscribeFace = undefined
  }
  face = next
  if (next !== undefined) {
    try {
      unsubscribeFace = next.subscribe(notifySummary)
    } catch {
      unsubscribeFace = undefined // readable but silent: plain reads still answer
    }
  }
  notifySummary()
}

/** Test seam: drop the binding (every read falls back to the view path). */
export function resetSummaryStore(): void {
  bindSummaryStore(undefined)
}

/**
 * Subscribe to summary changes (the bind itself pushes, then every catalog
 * projection change pushes through the face's own subscription).
 * @param listener - re-read after any binding or projection change.
 * @returns the unsubscribe function.
 */
export function subscribeSummary(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** A values map answers only when it carries at least one freeze key. */
function hasFreezeKey(values: Readonly<Record<string, unknown>>): boolean {
  return 'freezeControl' in values || 'frozen' in values || 'freezeEnabled' in values
}

/**
 * The row's freeze values: the live projection store first, the list
 * summary's retained hint as the fallback (both carry the same keys; the
 * live store is the push-updated one, the hint answers before a baseline
 * read lands).
 */
function rowValues(snapshot: ListSnapshotFace | null | undefined, sessionId: string): Readonly<Record<string, unknown>> | undefined {
  const projected = snapshot?.projectionsBySession?.[sessionId]?.values
  if (projected !== undefined && projected !== null && hasFreezeKey(projected)) return projected
  const hinted = snapshot?.byId?.[sessionId]?.projectionValues
  if (hinted !== undefined && hinted !== null && hasFreezeKey(hinted)) return hinted
  return undefined
}

function toControl(value: unknown): SummaryControl | undefined {
  // 二值 + legacy 归一 (row-perm-triaxis-1221): human-thaw / human-freeze → human.
  if (value === 'auto') return 'auto'
  return value === 'human' || value === 'human-freeze' || value === 'human-thaw' ? 'human' : undefined
}

/**
 * Normalize the `frozen` key: `null` and any value this build cannot read
 * answer NOT frozen (the wire's viewSchema already validated the shape, so
 * the unreadable branch is a host/build disagreement, not a state).
 */
function toFrozen(value: unknown): SummaryFrozen | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as { mode?: unknown; reason?: unknown }
  if ((candidate.mode === 'frozen' || candidate.mode === 'locked') && typeof candidate.reason === 'string') {
    return { mode: candidate.mode, reason: candidate.reason }
  }
  return null
}

/**
 * Normalize the `managed` key (row-meta-atomic-1226 刀②): the wire shape is
 * `{mode, source, sessionType}`; only the two concrete modes answer, anything
 * else (absent / unreadable / a future value) answers `undefined` — the
 * caller then falls back to its batched mount POST (fail-silent, ⛔ this
 * module never invents an archive default).
 * @param value - the raw `managed` projection value.
 * @returns the effective archive mode, or undefined when unreadable.
 */
function toManaged(value: unknown): ManagedMode | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const mode = (value as { mode?: unknown }).mode
  return mode === 'managed' || mode === 'non-managed' ? mode : undefined
}

/**
 * Read one session's freeze dimensions off the summary row (synchronous
 * cache read — no request, no subscription of its own).
 * @param sessionId - the row's session id.
 * @returns the answered row, or undefined when nothing answers (store
 *   unbound / row absent / no freeze key) — the caller then falls back to
 *   its existing view read (fail-open, no invented defaults).
 */
export function readFreezeSummary(sessionId: string): FreezeSummary | undefined {
  const current = face
  if (current === undefined) return undefined
  let values: Readonly<Record<string, unknown>> | undefined
  try {
    values = rowValues(current.getSnapshot(), sessionId)
  } catch {
    return undefined // a catalog that throws is a surface this build cannot read
  }
  if (values === undefined) return undefined
  const control = toControl(values.freezeControl)
  const enabled = typeof values.freezeEnabled === 'boolean' ? values.freezeEnabled : undefined
  const managed = toManaged(values.managed)
  return {
    ...(control === undefined ? {} : { freezeControl: control }),
    ...(enabled === undefined ? {} : { freezeEnabled: enabled }),
    ...(managed === undefined ? {} : { managed }),
    // Whole-row answer: the row carries no `frozen` key → answered NOT frozen.
    frozen: toFrozen(values.frozen),
  }
}

/**
 * Every session id the bound catalog currently answers a row for — the
 * publish bridge's iteration seam (rows landed before the wiring mounted
 * still catch up; later pushes re-evaluate them).
 * @returns the row ids (empty while unbound).
 */
export function freezeSummarySessionIds(): string[] {
  const current = face
  if (current === undefined) return []
  try {
    const snapshot = current.getSnapshot()
    const ids = new Set<string>(Object.keys(snapshot?.projectionsBySession ?? {}))
    for (const id of Object.keys(snapshot?.byId ?? {})) ids.add(id)
    return [...ids]
  } catch {
    return []
  }
}

/**
 * The view-side read, kept as the fail-open fallback: the freeze view's own
 * `frozen` key (`{mode, reason}` — the session-side authority, viewOf reads
 * it straight off freezeSide). L8b 批3d: the old record-side `session`
 * mirror (mode + reason) died with the FSM file. `null`/absent view and a
 * view without the key all answer undefined (quiet absence).
 * @param view - the resolved freeze view, or null/undefined when silent.
 * @returns the frozen state, or undefined when the view does not answer one.
 */
export function frozenOfView(view: FsmSessionView | null | undefined): SummaryFrozen | undefined {
  const frozen = view?.frozen
  if (frozen === undefined) return undefined
  return { mode: frozen.mode, reason: frozen.reason }
}

/** Field-level equality: reads mint fresh objects; React keeps the old ref when nothing moved. */
function sameSummary(previous: FreezeSummary, next: FreezeSummary): boolean {
  if (previous.freezeControl !== next.freezeControl) return false
  if (previous.freezeEnabled !== next.freezeEnabled) return false
  if (previous.managed !== next.managed) return false
  if (previous.frozen === null || next.frozen === null) return previous.frozen === next.frozen
  return previous.frozen.mode === next.frozen.mode && previous.frozen.reason === next.frozen.reason
}

/**
 * The five pieces' summary read (React): the answered row for this session,
 * re-read on every catalog push (reference-stable per content, so an
 * unrelated list change never re-renders a row).
 * @param sessionId - the row's session id.
 * @returns the current answered summary row, or undefined (not answered →
 *   the component keeps its view read).
 */
export function useFreezeSummary(sessionId: string): FreezeSummary | undefined {
  const [summary, setSummary] = useState<FreezeSummary | undefined>(() => readFreezeSummary(sessionId))
  useEffect(() => {
    const sync = (): void => {
      setSummary((previous) => {
        const next = readFreezeSummary(sessionId)
        if (previous !== undefined && next !== undefined && sameSummary(previous, next)) return previous
        return next
      })
    }
    sync()
    return subscribeSummary(sync)
  }, [sessionId])
  return summary
}
