/**
 * Summary-store fixture (freeze-exit-fsm-1203 分期 3 · B2 读面换源): a
 * structural stand-in for the client session catalog's `list` face, bound
 * through `bindSummaryStore` so a test can answer (and push) the three
 * freeze projection keys — `freezeControl` / `frozen` / `freezeEnabled` —
 * without a server. `set` notifies subscribers exactly like a catalog
 * projection push; `reset` in the spec's beforeEach restores the unbound
 * (view-fallback) state.
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user
 * role exists for a projection store contract (bdd-title would be fiction).
 */
import { bindSummaryStore, type SessionListFace } from '../src/client/freezeSummary.ts'

/** The writable seam a test drives: rows in, pushes out. */
export interface FakeSummaryStore {
  /** Answer one session's row with these projection values (notifies). */
  set(sessionId: string, values: Record<string, unknown>): void
  /** Drop one row (notifies — the fail-open fallback takes over again). */
  drop(sessionId: string): void
}

/**
 * Bind a fake summary catalog over the given initial rows.
 * @param rows - session id → projection values map (the three freeze keys).
 * @returns the write seam; call {@link resetSummaryStore} to unbind.
 */
export function installSummary(rows: Record<string, Record<string, unknown>> = {}): FakeSummaryStore {
  const data = new Map<string, Record<string, unknown>>(Object.entries(rows))
  const listeners = new Set<() => void>()
  const notify = (): void => {
    // Set iteration is well-defined under mutation (same rule as the client's
    // notifySummary): a listener removed mid-notify is simply not visited.
    for (const listener of listeners) listener()
  }
  const face: SessionListFace = {
    getSnapshot: () => ({
      projectionsBySession: Object.fromEntries([...data].map(([sessionId, values]) => [sessionId, { values }])),
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  bindSummaryStore(face)
  return {
    set: (sessionId, values) => {
      data.set(sessionId, values)
      notify()
    },
    drop: (sessionId) => {
      data.delete(sessionId)
      notify()
    },
  }
}
