/**
 * Acceptance fixture (revive-restart-gap-1126, design §4.2 rules one + two).
 *
 * 正态 — an error-closed session whose revive decision was deferred by the
 * v2 gate (pending) must survive a simulated plugin reload: the ledger
 * replays idempotently, the boot sweep re-admits the closed-error row
 * through the zero-quota channel, and EXACTLY ONE attempt re-releases the
 * session with the detect → decision → attempt chain intact (the 2026-11-26
 * incident shape: defer → UI restart → pending evaporated → manual continue).
 *
 * 反态 — a closed NON-error turn is never swept: the screen says closed, so
 * the row is never even read (no IO, no decide).
 *
 * restart-killed-no-revive-1130 fixtures (两态夹具, appended below):
 * 正态 — a restart-killed session (checkpoint closed + `interrupted` outcome,
 * raw tail = the crash `interrupted` closer) is re-admitted through the SAME
 * zero-quota chain and re-released with EXACTLY ONE attempt (decision → nudge
 * attempt in场); 反态 — a human-interrupted session (`aborted`/`user` closer)
 * stays swept-closed: never read, never decided (人为打断不唤醒).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { refineFailureCode } from '../src/config.ts'
import { RevivePendingWriter, REVIVE_PENDING_FILE, readPendingEntries } from '../src/pending-state.ts'
import { RevivalPolicy, type LogRecord, type PolicyRecord } from '../src/policy.ts'
import { runBootSweep, type BootSweepDeps, type SweepRow } from '../src/sweep.ts'
import { ReviveV2Machine, type V2Record } from '../src/v2-machine.ts'
import type { TranscriptFirstGate } from '../src/v2-transcript.ts'

/** Fixed epoch so every arithmetic in the expectations is exact. */
const T0 = 1_760_000_000_000
const GATE: TranscriptFirstGate = { ok: true, detail: 'archived transcript readable: S frames=2 events=9' }

const homes: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'revive-restart-'))
  homes.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Machine harness with a controlled clock (same shape as v2-machine.spec). */
function machine(): { m: ReviveV2Machine; clock: { value: number } } {
  const clock = { value: T0 }
  const m = new ReviveV2Machine({
    gate: GATE,
    resolveBaseURL: (route) => `https://api.example.com/${route.provider}`,
    now: () => clock.value,
  })
  return { m, clock }
}

function ev(type: string, data: Record<string, unknown> = {}): SessionEvent {
  return { seq: 1, time: 0, type, data } as unknown as SessionEvent
}

function row(sessionId: string, extra: Partial<SweepRow> = {}): SweepRow {
  return { sessionId, running: false, agentAvailable: false, ...extra }
}

/** Rule two's screen: checkpoint-proven closed with an `error` outcome projection. */
const TB_CLOSED_ERROR = {
  values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'error', at: T0 } },
}
/** 反态's screen: checkpoint-proven closed with a `completed` outcome projection. */
const TB_CLOSED_COMPLETED = {
  values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'completed', at: T0 } },
}
/** 正态(1130)'s screen: checkpoint-proven closed with the crash `interrupted` outcome projection. */
const TB_CLOSED_INTERRUPTED = {
  values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'interrupted', at: T0 } },
}
/** 反态(1130)'s screen: checkpoint-proven closed with a human-stop `aborted` outcome projection. */
const TB_CLOSED_ABORTED = {
  values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'aborted', at: T0 } },
}

function isDecisionRevive(record: PolicyRecord): boolean {
  return record.kind === 'decision' && record.action === 'revive'
}

describe('正态: an error-closed + pending-deferred session survives a reload', () => {
  it('replays the ledger, re-admits the closed-error row, and re-releases EXACTLY ONE attempt (detect→decision→attempt)', async () => {
    const path = join(makeHome(), REVIVE_PENDING_FILE)

    // ── process 1: the death and the v2-gated deferred decision ──
    const policy1 = new RevivalPolicy({ staggerMs: 10_000 })
    const first = machine()
    const pre: PolicyRecord[] = policy1.onError({ sessionId: 'S', code: 'TRANSPORT', at: T0 })
    const decision = pre.find(
      (record): record is Extract<PolicyRecord, { kind: 'decision' }> => isDecisionRevive(record),
    )
    expect(decision, 'the ruled account must have decided revive').toBeDefined()
    // The folded request header is the route evidence the machine seeds.
    first.m.seedRoute('S', { provider: 'p', model: 'm' })
    const preGate: V2Record[] = first.m.onReviveDecision({
      sessionId: 'S',
      at: T0,
      plannedAt: decision?.plannedAt ?? T0,
      ...(decision?.code === undefined ? {} : { code: decision.code }),
    })
    // The incident's shape: deferred on the unprobed route — and this defer is
    // exactly what used to evaporate on restart.
    expect(preGate[0]).toMatchObject({ kind: 'v2-gate', verdict: 'defer', why: 'probe-pending' })

    // ── persist: the one decision-flip write (what applyV2 does) ──
    const writer1 = new RevivePendingWriter({ path })
    expect(writer1.sync(first.m.pendingSnapshot())).toBe(true)

    // ── simulated plugin reload: fresh policy + machine (in-memory gone) ──
    const read = readPendingEntries(path)
    expect(read.ok).toBe(true)
    if (!read.ok) return
    const restarted = machine()
    expect(restarted.m.restorePending(read.entries)).toBe(1)
    // Byte-identical round trip — the seeded writer replays at zero writes.
    expect(JSON.stringify(restarted.m.pendingSnapshot().sessions)).toBe(
      JSON.stringify(first.m.pendingSnapshot().sessions),
    )

    // ── activation boot sweep: rule two also admits this closed-error row ──
    const policy2 = new RevivalPolicy({ staggerMs: 10_000 })
    const post: PolicyRecord[] = []
    const postV2: V2Record[] = []
    const logs: LogRecord[] = []
    const applyRecords = (records: PolicyRecord[]): void => {
      post.push(...records)
      for (const record of records) {
        if (isDecisionRevive(record) && record.kind === 'decision') {
          postV2.push(
            ...restarted.m.onReviveDecision({
              sessionId: record.sessionId,
              at: T0,
              plannedAt: record.plannedAt ?? T0,
              ...(record.code === undefined ? {} : { code: record.code }),
            }),
          )
        }
      }
    }
    const deps: BootSweepDeps = {
      listRows: async () => [row('S', { projections: TB_CLOSED_ERROR })],
      readEvents: async () => [
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } } }),
        ev('request/header', { header: { config: { provider: 'p', model: 'm' } } }),
      ],
      isAttached: () => false,
      seedRoute: (sessionId, route) => restarted.m.seedRoute(sessionId, route),
      // The shell binds the policy's ONE effective classification (refine first).
      reviveClass: (code, message) => policy2.revivable(refineFailureCode(code, message)),
      decide: (sessionId, at, contextTokens) => {
        if (contextTokens !== undefined) policy2.recordUsage(sessionId, contextTokens)
        return policy2.onBootSweep({ sessionId, at })
      },
      apply: applyRecords,
      log: (record) => logs.push(record),
      now: () => T0,
      signal: new AbortController().signal,
      retryMs: 1,
    }
    await runBootSweep(deps)
    // The sweep re-admitted the closed-error row through the zero-quota channel.
    expect(logs.find((record) => record.event === 'boot-sweep')?.detail).toMatchObject({
      rows: 1,
      candidates: 1,
      reads: 1,
      revived: 1,
      confirmedClosed: 0,
    })
    expect(post.some(isDecisionRevive)).toBe(true)

    // ── probe green: the deferred decision releases — EXACTLY ONE attempt ──
    postV2.push(...restarted.m.onProbeResult('p', { ok: true }))
    const attempts = [...preGate, ...postV2].filter((record) => record.kind === 'v2-attempt')
    expect(attempts).toHaveLength(1)
    // The chain survives the reload: detect → decision → attempt, all present.
    expect(pre.some((record) => record.kind === 'detect')).toBe(true)
    expect(pre.some(isDecisionRevive)).toBe(true)
    expect(attempts[0]).toMatchObject({ sessionId: 'S' })
    // The release consumed the pending: the ledger row drops change-only.
    expect(restarted.m.pendingSnapshot().sessions).toEqual({})
    const writer2 = new RevivePendingWriter({ path, seed: read.entries })
    expect(writer2.sync(restarted.m.pendingSnapshot())).toBe(true)
  })
})

describe('反态: a closed non-error turn is never swept', () => {
  it('is never read and never decided — the screen alone holds it closed', async () => {
    const reads: string[] = []
    const decided: string[] = []
    const logs: LogRecord[] = []
    const deps: BootSweepDeps = {
      listRows: async () => [row('done', { projections: TB_CLOSED_COMPLETED })],
      readEvents: async (sessionId) => {
        reads.push(sessionId)
        return []
      },
      isAttached: () => false,
      // Even a permissive classifier never sees it: the screen already said closed.
      reviveClass: () => true,
      decide: (sessionId) => {
        decided.push(sessionId)
        return []
      },
      apply: () => {},
      log: (record) => logs.push(record),
      now: () => T0,
      signal: new AbortController().signal,
      retryMs: 1,
    }
    await runBootSweep(deps)
    expect(reads).toEqual([])
    expect(decided).toEqual([])
    expect(logs.find((record) => record.event === 'boot-sweep')?.detail).toMatchObject({
      rows: 1,
      live: 0,
      closed: 1,
      candidates: 0,
      reads: 0,
      revived: 0,
      confirmedClosed: 0,
    })
    expect(logs.filter((record) => record.event === 'boot-sweep-failed')).toHaveLength(0)
  })
})

describe('正态(1130): a restart-killed (closed + interrupted) session is swept and re-released', () => {
  it('re-admits the interrupted-closed row and fires EXACTLY ONE attempt (decision→nudge chain intact)', async () => {
    const policy = new RevivalPolicy({ staggerMs: 10_000 })
    const { m } = machine()
    const post: PolicyRecord[] = []
    const postV2: V2Record[] = []
    const logs: LogRecord[] = []
    const applyRecords = (records: PolicyRecord[]): void => {
      post.push(...records)
      for (const record of records) {
        if (isDecisionRevive(record) && record.kind === 'decision') {
          postV2.push(
            ...m.onReviveDecision({
              sessionId: record.sessionId,
              at: T0,
              plannedAt: record.plannedAt ?? T0,
              ...(record.code === undefined ? {} : { code: record.code }),
            }),
          )
        }
      }
    }
    const deps: BootSweepDeps = {
      listRows: async () => [row('R', { projections: TB_CLOSED_INTERRUPTED })],
      readEvents: async () => [
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'interrupted' } }),
        ev('request/header', { header: { config: { provider: 'p', model: 'm' } } }),
      ],
      isAttached: () => false,
      seedRoute: (sessionId, route) => m.seedRoute(sessionId, route),
      // The shell binds the SAME effective classification — the interrupted
      // leg does not consult it (it is not a failure), but the binding stays.
      reviveClass: (code, message) => policy.revivable(refineFailureCode(code, message)),
      decide: (sessionId, at, contextTokens) => {
        if (contextTokens !== undefined) policy.recordUsage(sessionId, contextTokens)
        return policy.onBootSweep({ sessionId, at })
      },
      apply: applyRecords,
      log: (record) => logs.push(record),
      now: () => T0,
      signal: new AbortController().signal,
      retryMs: 1,
    }
    await runBootSweep(deps)
    // The sweep re-admitted the interrupted-closed row through the zero-quota channel.
    expect(logs.find((record) => record.event === 'boot-sweep')?.detail).toMatchObject({
      rows: 1,
      candidates: 1,
      reads: 1,
      revived: 1,
      confirmedClosed: 0,
      parked: 0,
    })
    expect(logs.filter((record) => record.event === 'boot-sweep-failed')).toHaveLength(0)
    expect(post.some(isDecisionRevive)).toBe(true)

    // The fresh machine defers on the unprobed route; a green probe releases
    // — EXACTLY ONE attempt (the nudge firing the new turn rides).
    expect(postV2[0]).toMatchObject({ kind: 'v2-gate', verdict: 'defer', why: 'probe-pending' })
    postV2.push(...m.onProbeResult('p', { ok: true }))
    const attempts = postV2.filter((record) => record.kind === 'v2-attempt')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ sessionId: 'R', code: 'boot-sweep' })
  })

  it('闸不豁免: the interrupted row still defers behind a pending ask card (same chain)', async () => {
    // The v2 gate's ask-card predicate is wired in ask-pending.spec; here the
    // sweep-side gate surface: a skip decision parks, never force-revives.
    const policy = new RevivalPolicy({ staggerMs: 10_000 })
    const post: PolicyRecord[] = []
    const logs: LogRecord[] = []
    const deps: BootSweepDeps = {
      listRows: async () => [row('R2', { projections: TB_CLOSED_INTERRUPTED })],
      readEvents: async () => [ev('turn/start'), ev('turn/end', { reason: { kind: 'interrupted' } })],
      isAttached: () => false,
      decide: (sessionId, at) => {
        // Simulate the ruled gate holding the row (frozen/ask-card/频控 all
        // arrive as non-revive outcomes — the sweep never bypasses them).
        void policy
        return [{ kind: 'decision', at, sessionId, chainId: sessionId, action: 'skip', reason: 'breaker-trip' }]
      },
      apply: (records) => post.push(...records),
      log: (record) => logs.push(record),
      now: () => T0,
      signal: new AbortController().signal,
      retryMs: 1,
    }
    await runBootSweep(deps)
    expect(post.some(isDecisionRevive)).toBe(false)
    expect(logs.find((record) => record.event === 'boot-sweep')?.detail).toMatchObject({
      revived: 0,
      parked: 1,
      confirmedClosed: 0,
    })
    expect(logs.filter((record) => record.event === 'boot-sweep-failed')).toHaveLength(0)
  })
})

describe('反态(1130): a human-interrupted (aborted) session is never swept', () => {
  it('is never read and never decided — 人为打断不唤醒', async () => {
    const reads: string[] = []
    const decided: string[] = []
    const logs: LogRecord[] = []
    const deps: BootSweepDeps = {
      listRows: async () => [row('esc', { projections: TB_CLOSED_ABORTED })],
      readEvents: async (sessionId) => {
        reads.push(sessionId)
        return []
      },
      isAttached: () => false,
      reviveClass: () => true,
      decide: (sessionId) => {
        decided.push(sessionId)
        return []
      },
      apply: () => {},
      log: (record) => logs.push(record),
      now: () => T0,
      signal: new AbortController().signal,
      retryMs: 1,
    }
    await runBootSweep(deps)
    expect(reads).toEqual([])
    expect(decided).toEqual([])
    expect(logs.find((record) => record.event === 'boot-sweep')?.detail).toMatchObject({
      rows: 1,
      closed: 1,
      candidates: 0,
      reads: 0,
      revived: 0,
    })
    expect(logs.filter((record) => record.event === 'boot-sweep-failed')).toHaveLength(0)
  })

  it('raw confirm owns the verdict: an aborted tail behind an over-calling screen stays confirmed-closed', async () => {
    const logs: LogRecord[] = []
    const decided: string[] = []
    const deps: BootSweepDeps = {
      listRows: async () => [row('esc-raw', { projections: TB_CLOSED_INTERRUPTED })],
      readEvents: async () => [
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } }),
      ],
      isAttached: () => false,
      reviveClass: () => true,
      decide: (sessionId) => {
        decided.push(sessionId)
        return []
      },
      apply: () => {},
      log: (record) => logs.push(record),
      now: () => T0,
      signal: new AbortController().signal,
      retryMs: 1,
    }
    await runBootSweep(deps)
    expect(decided).toEqual([])
    expect(logs.find((record) => record.event === 'boot-sweep')?.detail).toMatchObject({
      reads: 1,
      revived: 0,
      confirmedClosed: 1,
    })
    expect(logs.filter((record) => record.event === 'boot-sweep-failed')).toHaveLength(0)
  })
})
