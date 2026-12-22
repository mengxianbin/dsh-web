/**
 * Archive-axis 托管档 (托管 `managed` / 非托管 `non-managed`) client face —
 * the row-end two-light button's RIGHT light (row-perm-triaxis-1221 §二.2,
 * 轴2 归档权限独立于冻结轴; 判据源 = 用户 2026-12-21「采纳 壳灯 A 案」).
 *
 * Route: `POST api/dsh-session-archive/managed` (document-relative like
 * dsh-session-archive/client/api #1707, same origin → the session cookie
 * rides along, no minting):
 *   · body `{ids}`       → query: the EFFECTIVE mode per id (override ??
 *     类型缺省) — the host answers one row for every id asked (unknown
 *     sessions read their type default), so a requested id always lands.
 *   · body `{ids, mode}` → write: `'managed' | 'non-managed'` sets the
 *     override, `'default'` clears it; the answered rows carry the new
 *     effective mode, so a write needs no follow-up read.
 *
 * Batching: a 500-row list mounts 500 unknown lights — every unknown id
 * joins ONE pending set flushed on the next macrotask into a single query
 * POST (N rows → 1 request; ids already in flight are not re-asked).
 * Reads fail SILENT (the light stays the neutral shell color — an
 * unanswered axis is never rendered as a default; the route's loud 500 on
 * an unreadable store must not become a painted fact). Writes answer loud
 * through the caller (the button's ② 失败可见 path).
 * @module dsh-session-freeze/client/managedMode
 */

import { useEffect, useState } from 'react'

/** Effective archive permission one light paints. */
export type ManagedMode = 'managed' | 'non-managed'

/** The write face: an explicit override, or `'default'` to clear it. */
export type ManagedModeWrite = ManagedMode | 'default'

/** One answered row of `POST /managed` (contract = archive core ManagedStateRow). */
interface ManagedRow {
  readonly id: string
  readonly mode: ManagedMode
}

/** Document-relative, sub-path deployments resolve against `<base href="./">`. */
const MANAGED_PATH = 'api/dsh-session-archive/managed'
const MANAGED_TIMEOUT_MS = 30_000

/** Effective modes answered so far (id → mode). Absent = not answered yet. */
const modes = new Map<string, ManagedMode>()
/** Ids waiting for the next batched query flush. */
const pending = new Set<string>()
/** Ids inside a running query — a mount during flight must not re-ask. */
const inFlight = new Set<string>()
/** Per-id listeners (one row's light + menu share one subscription each). */
const listeners = new Map<string, Set<() => void>>()
let flushScheduled = false
/**
 * Bumped by {@link resetManagedMode}: a response minted under an older era
 * (test teardown between cases) must not paint the fresh cache.
 */
let generation = 0

function isManagedMode(value: unknown): value is ManagedMode {
  return value === 'managed' || value === 'non-managed'
}

function isManagedRow(value: unknown): value is ManagedRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as { id?: unknown; mode?: unknown }
  return typeof row.id === 'string' && isManagedMode(row.mode)
}

function notify(sessionId: string): void {
  const set = listeners.get(sessionId)
  if (set === undefined) return
  for (const listener of [...set]) {
    try {
      listener()
    } catch {
      // One bad listener never blocks the rest (seat-occupant isolation).
    }
  }
}

function applyRows(rows: readonly ManagedRow[]): void {
  for (const row of rows) {
    modes.set(row.id, row.mode)
    notify(row.id)
  }
}

/** One JSON POST to the managed route; throws with the route's error detail. */
async function postManaged(body: Record<string, unknown>): Promise<ManagedRow[]> {
  const response = await fetch(MANAGED_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(MANAGED_TIMEOUT_MS),
  })
  const payload: unknown = await response.json().catch(() => undefined)
  const results = (payload as { results?: unknown } | undefined)?.results
  if (!response.ok || !Array.isArray(results)) {
    const detail = (payload as { error?: unknown } | undefined)?.error
    throw new Error(typeof detail === 'string' ? detail : `managed request failed (${response.status})`)
  }
  return results.filter(isManagedRow)
}

function scheduleFlush(): void {
  if (flushScheduled) return
  flushScheduled = true
  const era = generation
  setTimeout(() => {
    // Stale timer (a reset ran in between): the flag belongs to the new era
    // now — reset already cleared it, and its own flush will arm itself.
    if (era !== generation) return
    flushScheduled = false
    void flush(era)
  }, 0)
}

async function flush(era: number): Promise<void> {
  const batch: string[] = []
  for (const id of pending) {
    if (!inFlight.has(id)) batch.push(id)
  }
  if (batch.length === 0) return
  for (const id of batch) {
    pending.delete(id)
    inFlight.add(id)
  }
  try {
    const rows = await postManaged({ ids: batch })
    if (era !== generation) return
    applyRows(rows)
  } catch {
    // Fail-silent READ: unanswered ids stay `undefined` (neutral light); the
    // next mount of the row asks again. Never paint a default as a fact.
  } finally {
    if (era === generation) {
      for (const id of batch) inFlight.delete(id)
    }
  }
}

/** Ask for one id's effective mode (batched — coalesced into the next flush). */
function ensureManaged(sessionId: string): void {
  if (modes.has(sessionId) || inFlight.has(sessionId)) return
  pending.add(sessionId)
  scheduleFlush()
}

/**
 * Read one id's answered mode (synchronous cache read — no request of its
 * own; the caller's mount triggers {@link ensureManaged} through the hook).
 * @param sessionId - the row's session id.
 * @returns the effective mode, or undefined while unanswered (neutral light).
 */
export function readManagedMode(sessionId: string): ManagedMode | undefined {
  return modes.get(sessionId)
}

/**
 * Subscribe to one id's answered mode.
 * @param sessionId - the row's session id.
 * @param listener - re-read after any answer touching this id.
 * @returns the unsubscribe function.
 */
export function subscribeManagedMode(sessionId: string, listener: () => void): () => void {
  let set = listeners.get(sessionId)
  if (set === undefined) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

/**
 * Write one id's archive permission (pure permission write — never touches
 * the frozen state; the archive axis has no frozen state of its own).
 * The answered row lands in the cache the light reads, so the caller needs
 * no follow-up refresh.
 * @param sessionId - the row's session id.
 * @param mode - the override to set, or `'default'` to clear it.
 * @returns `{ok: true, mode}` with the new effective mode, or a loud
 *   `{ok: false, error}` for the caller's ② 失败可见 path.
 */
export async function setManagedMode(
  sessionId: string,
  mode: ManagedModeWrite,
): Promise<{ readonly ok: true; readonly mode: ManagedMode } | { readonly ok: false; readonly error: string }> {
  const era = generation
  try {
    const rows = await postManaged({ ids: [sessionId], mode })
    if (era !== generation) return { ok: false, error: 'managed store reset' }
    const row = rows.find((candidate) => candidate.id === sessionId)
    if (row === undefined) return { ok: false, error: 'managed write answered no row' }
    applyRows([row])
    return { ok: true, mode: row.mode }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The row's archive light (React): answered mode for this session,
 * re-read on every answer (a string, so an unrelated id's reply never
 * re-renders this row). The mount schedules the batched query when the id
 * is still unanswered.
 * @param sessionId - the row's session id.
 * @returns the effective mode, or undefined while unanswered.
 */
export function useManagedMode(sessionId: string): ManagedMode | undefined {
  const [mode, setMode] = useState<ManagedMode | undefined>(() => readManagedMode(sessionId))
  useEffect(() => {
    const sync = (): void => {
      setMode(readManagedMode(sessionId))
    }
    sync()
    ensureManaged(sessionId)
    return subscribeManagedMode(sessionId, sync)
  }, [sessionId])
  return mode
}

/** Test seam: drop every answered mode + pending request (era bump lands above). */
export function resetManagedMode(): void {
  generation += 1
  modes.clear()
  pending.clear()
  inFlight.clear()
  listeners.clear()
  flushScheduled = false
}
