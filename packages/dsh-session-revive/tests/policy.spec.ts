import { describe, expect, it } from 'vitest'
import {
  BREAKER_WINDOW_MS,
  CONTEXT_LIMIT_TOKENS,
  QUOTA_WINDOW_MS,
  STAGGER_MIN_MS,
  WAVE_COOLDOWN_MS,
  WALL_CODES,
} from '../src/config.ts'
import {
  BOOT_SWEEP_CODE,
  ROUTE_SWITCH_CODE,
  RevivalPolicy,
  type DecisionRecord,
  type PolicyRecord,
} from '../src/policy.ts'

/** Fixed epoch so every arithmetic in the expectations is exact. */
const T0 = 1_760_000_000_000
const MIN = 60_000

function policy(staggerMs: number = STAGGER_MIN_MS): RevivalPolicy {
  return new RevivalPolicy({ staggerMs })
}

function decisions(records: PolicyRecord[]): DecisionRecord[] {
  return records.filter((record): record is DecisionRecord => record.kind === 'decision')
}

function lastDecision(records: PolicyRecord[]): DecisionRecord {
  const list = decisions(records)
  expect(list.length).toBeGreaterThan(0)
  return list[list.length - 1]
}

/** Wall-suspend a session on a known route (the folded header of the failing request). */
function wall(
  p: RevivalPolicy,
  sessionId: string,
  at: number,
  provider: string,
  opts: { retryAfterMs?: number; withRoute?: boolean } = {},
): void {
  p.onError({
    sessionId,
    code: 'QUOTA',
    at,
    ...(opts.retryAfterMs === undefined ? {} : { providerRetryAfterMs: opts.retryAfterMs }),
    ...(opts.withRoute === false ? {} : { route: { provider, model: `${provider}-model` } }),
  })
}

describe('rolling revival quota (4h x 4, per chain)', () => {
  it('four revives inside the window exhaust the can, the window slides, and chains stay independent', () => {
    const p = policy()
    // Same-cause errors 16 min apart never form a wave, so each runs the full quota path.
    const stamps = [0, 16, 32, 48, 64].map((min) => T0 + min * MIN)
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: stamps[0] }))).toMatchObject({
      action: 'revive',
      reason: 'ok',
      chainId: 'A',
      quotaUsed: 1,
      quotaLimit: 4,
      plannedAt: stamps[0],
    })
    for (const [index, at] of stamps.slice(1, 4).entries()) {
      expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at }))).toMatchObject({
        action: 'revive',
        quotaUsed: index + 2,
      })
    }
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: stamps[4] }))).toMatchObject({
      action: 'skip',
      reason: 'quota-exhausted',
      quotaUsed: 4,
      quotaLimit: 4,
    })
    // The oldest stamp leaves the 4h window: one slot frees up again.
    const slide = lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + QUOTA_WINDOW_MS + 1 }))
    expect(slide).toMatchObject({ action: 'revive', quotaUsed: 4 })
    // 分罐不分池: B's can is untouched by A's exhaustion (B errors after the
    // slide, alone in the wave window once the last error aged out).
    expect(
      lastDecision(p.onError({ sessionId: 'B', code: 'TRANSPORT', at: T0 + QUOTA_WINDOW_MS + 17 * MIN })),
    ).toMatchObject({
      action: 'revive',
      chainId: 'B',
      quotaUsed: 1,
    })
  })
})

describe('wall-class codes (zero consumption + suspension)', () => {
  it('records a zero-consumption suspension until resetsAt and releases after it', () => {
    const p = policy()
    const wallDecision = lastDecision(p.onError({ sessionId: 'A', code: 'QUOTA', at: T0, providerRetryAfterMs: 60_000 }))
    expect(wallDecision).toMatchObject({
      action: 'skip',
      reason: 'wall-class',
      quotaUsed: 0,
      resetsAt: T0 + 60_000,
    })
    const duringHold = lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + 30_000 }))
    expect(duringHold).toMatchObject({
      action: 'skip',
      reason: 'wall-suspended',
      quotaUsed: 0,
      resetsAt: T0 + 60_000,
    })
    // Past resetsAt the wave window has aged the held-out error away, so the flow revives.
    const after = lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + 16 * MIN }))
    expect(after).toMatchObject({ action: 'revive', quotaUsed: 1 })
  })

  it('treats an absent provider retry-after as an unknown reset and lets a success clear it', () => {
    const p = policy()
    expect(lastDecision(p.onError({ sessionId: 'B', code: 'AUTH', at: T0 }))).toMatchObject({
      action: 'skip',
      reason: 'wall-class',
      resetsAt: null,
      quotaUsed: 0,
    })
    expect(lastDecision(p.onError({ sessionId: 'B', code: 'TRANSPORT', at: T0 + 30_000 }))).toMatchObject({
      reason: 'wall-suspended',
      resetsAt: null,
    })
    // A stated reset never shortens an unknown hold (monotonic suspension).
    lastDecision(p.onError({ sessionId: 'B', code: 'QUOTA', at: T0 + 40_000, providerRetryAfterMs: 5_000 }))
    expect(p.snapshot(T0 + 50_000).suspended).toBe(1)
    expect(p.onSuccess('B', T0 + 60_000)).toEqual([
      { kind: 'state', at: T0 + 60_000, sessionId: 'B', event: 'clear', cleared: ['suspended'] },
    ])
    expect(p.snapshot(T0 + 60_000).suspended).toBe(0)
  })
})

describe('10-minute breaker', () => {
  it('trips with evidence when the session dies again inside the window and stops it for good', () => {
    const p = policy()
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 }))).toMatchObject({
      action: 'revive',
      plannedAt: T0,
    })
    const redeath = p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + 9 * MIN })
    expect(redeath.find((r) => r.kind === 'wave')).toMatchObject({ event: 'open', cause: 'TRANSPORT' })
    expect(redeath.find((r) => r.kind === 'breaker')).toMatchObject({
      event: 'trip',
      sessionId: 'A',
      revivedAt: T0,
      diedAt: T0 + 9 * MIN,
      gapMs: 9 * MIN,
      code: 'TRANSPORT',
    })
    // The breaker outranks the wave: the opened wave does not get to hold this session.
    expect(lastDecision(redeath)).toMatchObject({
      action: 'skip',
      reason: 'breaker-trip',
      quotaUsed: 1,
      breaker: { revivedAt: T0, diedAt: T0 + 9 * MIN, gapMs: 9 * MIN },
    })
    expect(
      lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + 30 * MIN })),
    ).toMatchObject({ action: 'skip', reason: 'breaker-stopped' })
    expect(p.snapshot(T0 + 30 * MIN).tripped).toEqual(['A'])
    expect(p.snapshot(T0 + 30 * MIN).counters.breakerTrips).toBe(1)
  })

  it('does not trip when the re-death lands after the window', () => {
    const p = policy()
    p.onError({ sessionId: 'C', code: 'TRANSPORT', at: T0 })
    // 16 min later: past the breaker window and past the 15 min wave window,
    // so the error runs the plain quota path instead of a hold or a trip.
    const later = lastDecision(p.onError({ sessionId: 'C', code: 'TRANSPORT', at: T0 + BREAKER_WINDOW_MS + 6 * MIN }))
    expect(later).toMatchObject({ action: 'revive', quotaUsed: 2 })
    expect(p.snapshot(later.at).counters.breakerTrips).toBe(0)
  })
})

describe('same-cause wave probe', () => {
  it('holds from the second same-cause error, extends on new errors, and releases a staggered batch after the quiet period', () => {
    const p = policy()
    // First error of the batch: no wave exists yet, so the fast path decides it.
    expect(lastDecision(p.onError({ sessionId: 's1', code: 'TRANSPORT', at: T0 }))).toMatchObject({
      action: 'revive',
      quotaUsed: 1,
    })
    const open = p.onError({ sessionId: 's2', code: 'TRANSPORT', at: T0 + MIN })
    expect(open.find((r) => r.kind === 'wave')).toMatchObject({
      event: 'open',
      cause: 'TRANSPORT',
      count: 2,
      releaseAt: T0 + MIN + WAVE_COOLDOWN_MS,
    })
    expect(lastDecision(open)).toMatchObject({
      action: 'hold',
      reason: 'wave-hold',
      quotaUsed: 0,
      wave: { cause: 'TRANSPORT', count: 2 },
    })
    expect(lastDecision(p.onError({ sessionId: 's3', code: 'TRANSPORT', at: T0 + 2 * MIN }))).toMatchObject({
      action: 'hold',
      quotaUsed: 0,
    })
    // A different cause runs its own probe: TIMEOUT count 1 is not a wave.
    expect(lastDecision(p.onError({ sessionId: 't1', code: 'TIMEOUT', at: T0 + 2 * MIN + 1_000 }))).toMatchObject({
      action: 'revive',
      code: 'TIMEOUT',
    })
    // A new same-cause error extends the cooldown.
    expect(lastDecision(p.onError({ sessionId: 's4', code: 'TRANSPORT', at: T0 + 3 * MIN }))).toMatchObject({
      action: 'hold',
      quotaUsed: 0,
    })
    expect(p.nextWakeAt()).toBe(T0 + 3 * MIN + WAVE_COOLDOWN_MS)
    // The quiet period has not elapsed: nothing releases.
    expect(p.releaseDue(T0 + 3 * MIN + WAVE_COOLDOWN_MS - 1)).toEqual([])
    const released = p.releaseDue(T0 + 3 * MIN + WAVE_COOLDOWN_MS)
    expect(released.find((r) => r.kind === 'wave')).toMatchObject({
      event: 'release',
      cause: 'TRANSPORT',
      held: 3,
    })
    // Full checks re-run at release (the window still counts >= 2, but the
    // quiet period is what released them), each revive consumes its own can,
    // and the global stagger slot spaces the batch.
    const revives = decisions(released)
      .filter((d) => d.action === 'revive')
      .sort((a, b) => a.plannedAt! - b.plannedAt!)
    expect(revives.map((d) => d.sessionId)).toEqual(['s2', 's3', 's4'])
    expect(revives.map((d) => d.plannedAt)).toEqual([
      T0 + 3 * MIN + WAVE_COOLDOWN_MS,
      T0 + 3 * MIN + WAVE_COOLDOWN_MS + 10_000,
      T0 + 3 * MIN + WAVE_COOLDOWN_MS + 20_000,
    ])
    expect(revives.map((d) => d.quotaUsed)).toEqual([1, 1, 1])
    expect(revives.every((d) => d.reason === 'ok')).toBe(true)
    expect(p.nextWakeAt()).toBeNull()
  })

  it('spaces a released batch by the configured stagger', () => {
    const p = policy(30_000)
    p.onError({ sessionId: 'a', code: 'TRANSPORT', at: T0 })
    p.onError({ sessionId: 'b', code: 'TRANSPORT', at: T0 + MIN })
    p.onError({ sessionId: 'c', code: 'TRANSPORT', at: T0 + 2 * MIN })
    const base = T0 + 2 * MIN + WAVE_COOLDOWN_MS
    const revives = decisions(p.releaseDue(base))
      .filter((d) => d.action === 'revive')
      .sort((x, y) => x.plannedAt! - y.plannedAt!)
    expect(revives.map((d) => d.plannedAt)).toEqual([base, base + 30_000])
    expect(revives[1].plannedAt! - revives[0].plannedAt!).toBe(30_000)
  })

  it('drops a session from the pending release once a success proves it alive', () => {
    const p = policy()
    p.onError({ sessionId: 'x', code: 'TRANSPORT', at: T0 })
    p.onError({ sessionId: 'y', code: 'TRANSPORT', at: T0 + MIN })
    expect(p.nextWakeAt()).toBe(T0 + MIN + WAVE_COOLDOWN_MS)
    expect(p.onSuccess('y', T0 + 2 * MIN)).toEqual([
      { kind: 'state', at: T0 + 2 * MIN, sessionId: 'y', event: 'clear', cleared: ['held'] },
    ])
    expect(p.nextWakeAt()).toBeNull()
    expect(p.releaseDue(T0 + MIN + WAVE_COOLDOWN_MS)).toEqual([])
  })

  it('re-runs the quota check at release against the can filled while the session waited', () => {
    const p = policy()
    // R fills its own can before the wave (16 min spacing keeps each alone in the window).
    for (const min of [64, 48, 32, 16]) {
      expect(lastDecision(p.onError({ sessionId: 'R', code: 'TRANSPORT', at: T0 - min * MIN }))).toMatchObject({
        action: 'revive',
        quotaUsed: [1, 2, 3, 4][[64, 48, 32, 16].indexOf(min)],
      })
    }
    // w1 enters the window alone (revives), R joins and is held by the wave.
    expect(lastDecision(p.onError({ sessionId: 'w1', code: 'TRANSPORT', at: T0 }))).toMatchObject({ action: 'revive' })
    expect(lastDecision(p.onError({ sessionId: 'R', code: 'TRANSPORT', at: T0 + MIN }))).toMatchObject({
      action: 'hold',
      reason: 'wave-hold',
      quotaUsed: 4,
    })
    const released = p.releaseDue(T0 + MIN + WAVE_COOLDOWN_MS)
    // The can was filled while R waited: release refuses the revival, zero further consumption.
    expect(lastDecision(released)).toMatchObject({
      action: 'skip',
      reason: 'quota-exhausted',
      chainId: 'R',
      quotaUsed: 4,
    })
  })
})

describe('1M context watermark', () => {
  it('parks at or above the limit with evidence and revives below it', () => {
    const parked = policy()
    parked.recordUsage('big', CONTEXT_LIMIT_TOKENS)
    expect(lastDecision(parked.onError({ sessionId: 'big', code: 'TRANSPORT', at: T0 }))).toMatchObject({
      action: 'skip',
      reason: 'context-limit',
      contextTokens: CONTEXT_LIMIT_TOKENS,
      quotaUsed: 0,
    })
    const allowed = policy()
    allowed.recordUsage('ok', CONTEXT_LIMIT_TOKENS - 10_000)
    expect(lastDecision(allowed.onError({ sessionId: 'ok', code: 'TRANSPORT', at: T0 }))).toMatchObject({
      action: 'revive',
      contextTokens: CONTEXT_LIMIT_TOKENS - 10_000,
    })
  })

  it('folds the latest usage (shrink un-parks) and leaves an unread watermark open', () => {
    const p = policy()
    p.recordUsage('shrunk', CONTEXT_LIMIT_TOKENS)
    p.recordUsage('shrunk', CONTEXT_LIMIT_TOKENS - 1)
    expect(lastDecision(p.onError({ sessionId: 'shrunk', code: 'TRANSPORT', at: T0 }))).toMatchObject({
      action: 'revive',
      contextTokens: CONTEXT_LIMIT_TOKENS - 1,
    })
    // 16 min later the first error has aged out of the wave window, so the
    // second session decides on its own merits (unread watermark: no boundary).
    expect(lastDecision(p.onError({ sessionId: 'fresh', code: 'TRANSPORT', at: T0 + 16 * MIN }))).toMatchObject({
      action: 'revive',
      contextTokens: null,
    })
  })
})

describe('detection and lifecycle edges', () => {
  it('observes wall and other codes without consuming, and other codes never suspend', () => {
    const p = policy()
    const wallRecords = p.onError({ sessionId: 'w', code: 'INVALID_REQUEST', at: T0 })
    expect(wallRecords[0]).toMatchObject({ kind: 'detect', cls: 'wall', code: 'INVALID_REQUEST' })
    expect(lastDecision(wallRecords)).toMatchObject({ action: 'skip', reason: 'wall-class' })
    expect(p.snapshot(T0).suspended).toBe(1)
    // A non-revive, non-wall code is observed and skipped with no suspension.
    const other = p.onError({ sessionId: 'o', code: 'PI_AI_ERROR', at: T0 })
    expect(other[0]).toMatchObject({ kind: 'detect', cls: 'other' })
    expect(lastDecision(other)).toMatchObject({ action: 'skip', reason: 'non-revive-class', quotaUsed: 0 })
    expect(p.snapshot(T0).suspended).toBe(1)
    // The other-class death did not park its session: the next revive-class error runs normally.
    expect(lastDecision(p.onError({ sessionId: 'o', code: 'TRANSPORT', at: T0 + MIN }))).toMatchObject({
      action: 'revive',
      quotaUsed: 1,
    })
  })

  it('forget drops the session can, its holds, and the wake deadline', () => {
    const p = policy()
    p.onError({ sessionId: 'g', code: 'TRANSPORT', at: T0 })
    p.onError({ sessionId: 'h', code: 'TRANSPORT', at: T0 + MIN })
    expect(p.nextWakeAt()).not.toBeNull()
    p.forget('g')
    p.forget('h')
    expect(p.nextWakeAt()).toBeNull()
    const snap = p.snapshot(T0 + MIN)
    expect(snap.quota.find((q) => q.chainId === 'g')).toBeUndefined()
    expect(snap.held).toBe(0)
  })
})

describe('stop causes (design §7: max-tokens / durability-flush)', () => {
  it('detects a stop cause as revive-class and runs it through the same quota chain', () => {
    const p = policy()
    const first = p.onError({ sessionId: 's', code: 'max-tokens', at: T0 })
    expect(first[0]).toMatchObject({ kind: 'detect', cls: 'revive', code: 'max-tokens' })
    expect(lastDecision(first)).toMatchObject({
      action: 'revive',
      reason: 'ok',
      code: 'max-tokens',
      quotaUsed: 1,
      quotaLimit: 4,
    })
    // The stop cause consumes the same can as network deaths: TRANSPORT next.
    expect(lastDecision(p.onError({ sessionId: 's', code: 'TRANSPORT', at: T0 + 16 * MIN }))).toMatchObject({
      action: 'revive',
      quotaUsed: 2,
    })
    expect(p.snapshot(T0).counters.reviveClass).toBe(2)
  })

  it('runs the durability stop cause through detection and the same consecutive-death breaker', () => {
    const p = policy()
    const first = p.onError({ sessionId: 'd', code: 'durability-flush', at: T0 })
    expect(first[0]).toMatchObject({ kind: 'detect', cls: 'revive', code: 'durability-flush' })
    expect(lastDecision(first)).toMatchObject({ action: 'revive', code: 'durability-flush' })
    // Revive -> stop cause again inside 10 min = the consecutive same-cause
    // circuit breaker trips with evidence and parks the session for good.
    const second = p.onError({ sessionId: 'd', code: 'durability-flush', at: T0 + 3 * MIN })
    expect(second.find((r) => r.kind === 'breaker')).toMatchObject({
      event: 'trip',
      code: 'durability-flush',
      gapMs: 3 * MIN,
    })
    expect(lastDecision(second)).toMatchObject({ action: 'skip', reason: 'breaker-trip' })
    expect(p.snapshot(T0 + 3 * MIN).counters.breakerTrips).toBe(1)
    // After the trip the session stays parked on any later stop cause.
    expect(lastDecision(p.onError({ sessionId: 'd', code: 'max-tokens', at: T0 + 30 * MIN }))).toMatchObject({
      action: 'skip',
      reason: 'breaker-stopped',
    })
  })

  it('groups waves by the stop-cause code itself, leaving other causes independent', () => {
    const p = policy()
    expect(lastDecision(p.onError({ sessionId: 'w1', code: 'max-tokens', at: T0 }))).toMatchObject({
      action: 'revive',
    })
    // Second same-code stop cause inside 15 min opens the wave and holds it.
    expect(lastDecision(p.onError({ sessionId: 'w2', code: 'max-tokens', at: T0 + MIN }))).toMatchObject({
      action: 'hold',
      reason: 'wave-hold',
      wave: { cause: 'max-tokens', count: 2 },
    })
    // The wave is keyed by code, so a different cause is not grouped into it.
    expect(lastDecision(p.onError({ sessionId: 'w3', code: 'durability-flush', at: T0 + 2 * MIN }))).toMatchObject({
      action: 'revive',
    })
  })
})

describe('墙随路由走: a model/selection releases a wall suspension (拍板⑩)', () => {
  it('切走 → 挂起解除且计 1 次额度 (a future resetsAt does not block the release)', () => {
    const p = policy()
    wall(p, 'A', T0, 'deepseek', { retryAfterMs: 60_000 }) // resetsAt = T0+60s, still in the future
    expect(p.snapshot(T0).suspended).toBe(1)
    const records = p.onModelSelection({ sessionId: 'A', provider: 'mimo', model: 'mimo-v2.6-flash', at: T0 + 30_000 })
    expect(records).toContainEqual(
      expect.objectContaining({
        kind: 'log',
        event: 'wall-route-release',
        detail: expect.objectContaining({
          from: 'deepseek/deepseek-model',
          to: 'mimo/mimo-v2.6-flash',
          resetsAt: T0 + 60_000,
        }),
      }),
    )
    const decision = lastDecision(records)
    expect(decision).toMatchObject({
      action: 'revive',
      reason: 'ok',
      code: ROUTE_SWITCH_CODE,
      quotaUsed: 1,
      quotaLimit: 4,
      plannedAt: T0 + 30_000,
    })
    expect(p.snapshot(T0 + 30_000).suspended).toBe(0)
    expect(p.snapshot(T0 + 30_000).quota).toContainEqual({ chainId: 'A', used: 1 })
  })

  it('未切走 → 维持零消耗 (same provider — even with a different model — keeps the hold)', () => {
    const p = policy()
    wall(p, 'A', T0, 'deepseek', { retryAfterMs: 60_000 })
    const records = p.onModelSelection({
      sessionId: 'A',
      provider: 'deepseek',
      model: 'deepseek-v4-pro', // model changed, provider did not
      at: T0 + 30_000,
    })
    expect(decisions(records)).toEqual([])
    expect(records).toContainEqual(
      expect.objectContaining({ kind: 'log', event: 'wall-route-unchanged' }),
    )
    const snap = p.snapshot(T0 + 30_000)
    expect(snap.suspended).toBe(1)
    expect(snap.quota).toEqual([]) // zero consumption
    expect(snap.counters.revived).toBe(0)
    expect(snap.counters.cleared).toBe(0)
  })

  it('非挂起会话的 selection 不触发', () => {
    const p = policy()
    expect(p.onModelSelection({ sessionId: 'fresh', provider: 'mimo', at: T0 })).toEqual([])
    // Suspended, then a successful turn clears the hold: later selections are no-ops.
    wall(p, 'B', T0, 'deepseek')
    expect(p.onSuccess('B', T0 + MIN)).toEqual([
      { kind: 'state', at: T0 + MIN, event: 'clear', sessionId: 'B', cleared: ['suspended'] },
    ])
    expect(p.onModelSelection({ sessionId: 'B', provider: 'mimo', at: T0 + 2 * MIN })).toEqual([])
    expect(p.snapshot(T0 + 2 * MIN).suspended).toBe(0)
    expect(p.snapshot(T0 + 2 * MIN).quota).toEqual([])
  })

  it('fail-closed: a wall without an observed route keeps the hold even on a foreign provider', () => {
    const p = policy()
    wall(p, 'A', T0, 'deepseek', { withRoute: false }) // no folded header at wall time
    const records = p.onModelSelection({ sessionId: 'A', provider: 'mimo', at: T0 + 30_000 })
    expect(decisions(records)).toEqual([])
    expect(records).toContainEqual(
      expect.objectContaining({
        kind: 'log',
        event: 'wall-route-unchanged',
        detail: expect.objectContaining({ wallRoute: 'unknown' }),
      }),
    )
    expect(p.snapshot(T0 + 30_000).suspended).toBe(1)
    expect(p.snapshot(T0 + 30_000).quota).toEqual([])
  })

  it('第 2 行原样: without a selection event nothing wakes on resetsAt alone', () => {
    const p = policy()
    wall(p, 'A', T0, 'deepseek', { retryAfterMs: 60_000 }) // resetsAt = T0+60s
    expect(p.snapshot(T0 + 5 * MIN).suspended).toBe(1) // expired hold still sits: no timer exists
    expect(p.snapshot(T0 + 5 * MIN).counters.revived).toBe(0)
  })

  it('断路器照旧: a release right after a revival trips the breaker instead of reviving', () => {
    const p = policy()
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 }))).toMatchObject({
      action: 'revive',
      quotaUsed: 1,
    })
    wall(p, 'A', T0 + 2 * MIN, 'deepseek') // dies (wall) inside the breaker window
    const records = p.onModelSelection({ sessionId: 'A', provider: 'mimo', at: T0 + 3 * MIN })
    expect(records).toContainEqual(
      expect.objectContaining({ kind: 'breaker', event: 'trip', sessionId: 'A', gapMs: 3 * MIN, code: ROUTE_SWITCH_CODE }),
    )
    expect(lastDecision(records)).toMatchObject({ action: 'skip', reason: 'breaker-trip' })
    const snap = p.snapshot(T0 + 3 * MIN)
    expect(snap.tripped).toEqual(['A'])
    expect(snap.suspended).toBe(0) // the hold still releases; the breaker is what stops it
    expect(snap.quota).toContainEqual({ chainId: 'A', used: 1 }) // no second stamp
  })

  it('1M 水位照旧: the release parks at the watermark instead of nudging', () => {
    const p = policy()
    p.recordUsage('A', CONTEXT_LIMIT_TOKENS)
    wall(p, 'A', T0, 'deepseek', { retryAfterMs: 60_000 })
    const records = p.onModelSelection({ sessionId: 'A', provider: 'mimo', at: T0 + 30_000 })
    expect(lastDecision(records)).toMatchObject({
      action: 'skip',
      reason: 'context-limit',
      contextTokens: CONTEXT_LIMIT_TOKENS,
    })
    expect(p.snapshot(T0 + 30_000).suspended).toBe(0)
    expect(p.snapshot(T0 + 30_000).quota).toEqual([])
  })

  it('额度罐: releases consume the same 4h x 4 can; the fifth skips quota-exhausted', () => {
    const p = policy()
    for (let index = 0; index < 4; index += 1) {
      const wallAt = T0 + index * 16 * MIN // 16 min spacing: past the breaker, inside the window
      wall(p, 'A', wallAt, 'deepseek', { retryAfterMs: 60_000 })
      const records = p.onModelSelection({ sessionId: 'A', provider: 'mimo', at: wallAt + 30_000 })
      expect(lastDecision(records)).toMatchObject({ action: 'revive', quotaUsed: index + 1 })
    }
    wall(p, 'A', T0 + 64 * MIN, 'deepseek', { retryAfterMs: 60_000 })
    const fifth = p.onModelSelection({ sessionId: 'A', provider: 'mimo', at: T0 + 64 * MIN + 30_000 })
    expect(lastDecision(fifth)).toMatchObject({
      action: 'skip',
      reason: 'quota-exhausted',
      quotaUsed: 4,
      quotaLimit: 4,
    })
    const snap = p.snapshot(T0 + 64 * MIN + 30_000)
    expect(snap.suspended).toBe(0) // the hold still releases; only the revival is capped
    expect(snap.counters.revived).toBe(4)
  })

  it('波挂起不双击: the release drops a pending wave hold so cooldown cannot re-revive', () => {
    const p = policy()
    // First network death revives; the second (11 min later: past the breaker,
    // inside the 15 min wave window) opens the wave and holds A.
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 }))).toMatchObject({ action: 'revive' })
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + 11 * MIN }))).toMatchObject({
      action: 'hold',
      reason: 'wave-hold',
    })
    expect(p.snapshot(T0 + 11 * MIN).held).toBe(1)
    // The session then hits a wall on its route; the wave hold stays pending.
    wall(p, 'A', T0 + 12 * MIN, 'deepseek', { retryAfterMs: 60_000 })
    expect(p.snapshot(T0 + 12 * MIN).held).toBe(1)
    // The route switch releases both the suspension and the wave hold, one stamp.
    const records = p.onModelSelection({ sessionId: 'A', provider: 'mimo', at: T0 + 13 * MIN })
    expect(records).toContainEqual(
      expect.objectContaining({ kind: 'state', event: 'clear', cleared: ['suspended', 'held'] }),
    )
    expect(lastDecision(records)).toMatchObject({ action: 'revive', quotaUsed: 2 })
    expect(p.snapshot(T0 + 13 * MIN).held).toBe(0)
    // The wave cooldown later finds nobody held: no double revive, no extra stamp.
    expect(p.releaseDue(T0 + 11 * MIN + WAVE_COOLDOWN_MS + MIN)).toEqual([])
    expect(p.snapshot(T0 + 17 * MIN).quota).toContainEqual({ chainId: 'A', used: 2 })
  })
})

describe('condition lists echoed from the policy (拍板⑨ status 回显生效清单)', () => {
  it('defaults to the ruled lists with no overrides', () => {
    expect(policy().snapshot(T0).conditions).toEqual({
      revive: ['TRANSPORT', 'TIMEOUT', 'content_filter', 'MALFORMED_RESPONSE'],
      wall: [...WALL_CODES],
      overridden: [],
    })
  })

  it('echoes overridden lists exactly as configured and classifies by them', () => {
    const p = new RevivalPolicy({
      staggerMs: STAGGER_MIN_MS,
      conditions: { revive: new Set(['A']), wall: new Set(['B', 'C']) },
      conditionOverrides: ['reviveCodes', 'wallCodes'],
    })
    expect(p.snapshot(T0).conditions).toEqual({
      revive: ['A'],
      wall: ['B', 'C'],
      overridden: ['reviveCodes', 'wallCodes'],
    })
    expect(lastDecision(p.onError({ sessionId: 's1', code: 'A', at: T0 }))).toMatchObject({ action: 'revive' })
    expect(lastDecision(p.onError({ sessionId: 's2', code: 'B', at: T0 + 16 * MIN }))).toMatchObject({
      action: 'skip',
      reason: 'wall-class',
    })
    expect(lastDecision(p.onError({ sessionId: 's3', code: 'QUOTA', at: T0 + 32 * MIN }))).toMatchObject({
      action: 'skip',
      reason: 'non-revive-class',
    })
  })
})

describe('boot sweep (拍板⑪ restart revival, zero quota)', () => {
  it('revives through every gate but the quota can and leaves the account byte-identical', () => {
    const p = policy()
    const before = p.snapshot(T0)
    const records = p.onBootSweep({ sessionId: 'S', at: T0 })
    expect(lastDecision(records)).toMatchObject({
      action: 'revive',
      reason: 'ok',
      code: BOOT_SWEEP_CODE,
      chainId: 'S',
      quotaUsed: 0,
      quotaLimit: 4,
      plannedAt: T0,
      contextTokens: null,
    })
    const after = p.snapshot(T0)
    expect(after.quota).toEqual(before.quota)
    expect(after.counters).toEqual(before.counters)
    expect(after.skipReasons).toEqual(before.skipReasons)
  })

  it('arms the breaker: a death inside 10 minutes of a sweep revival trips and stays stopped', () => {
    const p = policy()
    p.onBootSweep({ sessionId: 'S', at: T0 })
    const records = p.onError({ sessionId: 'S', code: 'TRANSPORT', at: T0 + MIN })
    expect(records.some((record) => record.kind === 'breaker')).toBe(true)
    expect(p.snapshot(T0 + MIN).tripped).toContain('S')
    expect(lastDecision(p.onBootSweep({ sessionId: 'S', at: T0 + 2 * MIN }))).toMatchObject({
      action: 'skip',
      reason: 'breaker-stopped',
      code: BOOT_SWEEP_CODE,
    })
    // The sweep's own trip wrote no account counter (status 零增).
    expect(p.snapshot(T0 + 2 * MIN).counters.breakerTrips).toBe(1)
  })

  it('leaves the whole 4h x 4 can for the error path (restart这一次不算额度)', () => {
    const p = policy()
    p.onBootSweep({ sessionId: 'A', at: T0 })
    expect(p.snapshot(T0).quota).toEqual([])
    // First error lands after the breaker window the sweep revival armed;
    // 16-minute spacing keeps every error alone in the wave window.
    const stamps = [11, 27, 43, 59].map((min) => T0 + min * MIN)
    for (const at of stamps) {
      expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at }))).toMatchObject({ action: 'revive' })
    }
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + 75 * MIN }))).toMatchObject({
      action: 'skip',
      reason: 'quota-exhausted',
      quotaUsed: 4,
    })
  })

  it('the 1M watermark parks an oversized orphan with evidence and zero account movement', () => {
    const p = policy()
    p.recordUsage('S', CONTEXT_LIMIT_TOKENS)
    const before = p.snapshot(T0)
    const records = p.onBootSweep({ sessionId: 'S', at: T0 })
    expect(lastDecision(records)).toMatchObject({
      action: 'skip',
      reason: 'context-limit',
      code: BOOT_SWEEP_CODE,
      contextTokens: CONTEXT_LIMIT_TOKENS,
    })
    const after = p.snapshot(T0)
    expect(after.counters).toEqual(before.counters)
    expect(after.quota).toEqual(before.quota)
  })

  it('the global stagger spaces sweep nudges apart without a stamp', () => {
    const p = policy()
    expect(lastDecision(p.onBootSweep({ sessionId: 'A', at: T0 }))).toMatchObject({ plannedAt: T0 })
    expect(lastDecision(p.onBootSweep({ sessionId: 'B', at: T0 }))).toMatchObject({
      plannedAt: T0 + STAGGER_MIN_MS,
    })
    expect(p.snapshot(T0).quota).toEqual([])
  })

  it('an unexpired wall suspension still holds a sweep revival; an expired one falls through', () => {
    const p = policy()
    p.onError({ sessionId: 'W', code: 'QUOTA', at: T0 })
    expect(lastDecision(p.onBootSweep({ sessionId: 'W', at: T0 + MIN }))).toMatchObject({
      action: 'skip',
      reason: 'wall-suspended',
      code: BOOT_SWEEP_CODE,
    })
    const q = policy()
    q.onError({ sessionId: 'W', code: 'QUOTA', providerRetryAfterMs: 30_000, at: T0 })
    expect(lastDecision(q.onBootSweep({ sessionId: 'W', at: T0 + MIN }))).toMatchObject({
      action: 'revive',
      code: BOOT_SWEEP_CODE,
    })
    expect(q.snapshot(T0 + MIN).suspended).toBe(0)
  })
})

describe('件3 案 A — turn-open-stall crossing sends through the ruled gates', () => {
  it('admits the crossing as revive-class with a quota stamp (ruling-granted, not selfLearn)', () => {
    const p = policy()
    const records = p.onStall({ sessionId: 'A', at: T0 })
    expect(records[0]).toMatchObject({ kind: 'detect', code: 'turn-open-stall', cls: 'revive' })
    expect(lastDecision(records)).toMatchObject({
      action: 'revive',
      reason: 'ok',
      chainId: 'A',
      code: 'turn-open-stall',
      quotaUsed: 1,
      quotaLimit: 4,
    })
  })

  it('rides the same 4h×4 can as error deaths — fifth crossing exhausts it', () => {
    const p = policy()
    const stamps = [0, 16, 32, 48, 64].map((min) => T0 + min * MIN)
    for (const [index, at] of stamps.slice(0, 4).entries()) {
      expect(lastDecision(p.onStall({ sessionId: 'A', at }))).toMatchObject({ action: 'revive', quotaUsed: index + 1 })
    }
    expect(lastDecision(p.onStall({ sessionId: 'A', at: stamps[4] }))).toMatchObject({
      action: 'skip',
      reason: 'quota-exhausted',
      quotaUsed: 4,
    })
  })

  it('shares its own wave window (跨回合过波冷却); other causes run their own probe', () => {
    const p = policy()
    expect(lastDecision(p.onStall({ sessionId: 's1', at: T0 }))).toMatchObject({ action: 'revive', quotaUsed: 1 })
    const open = p.onStall({ sessionId: 's2', at: T0 + MIN })
    expect(open.find((r) => r.kind === 'wave')).toMatchObject({ event: 'open', cause: 'turn-open-stall', count: 2 })
    expect(lastDecision(open)).toMatchObject({ action: 'hold', reason: 'wave-hold', quotaUsed: 0 })
    expect(lastDecision(p.onError({ sessionId: 't1', code: 'TRANSPORT', at: T0 + 2 * MIN }))).toMatchObject({
      action: 'revive',
      code: 'TRANSPORT',
    })
  })

  it('carries origin attribution into the detect record', () => {
    const p = policy()
    expect(p.onStall({ sessionId: 'c1', at: T0, origin: 'subagent' })[0]).toMatchObject({
      kind: 'detect',
      origin: 'subagent',
    })
  })
})

// ── quota-wall-revive-1217 · design §4.2 规则三/四 (拍板账⑯, 2026-12-17) ──

describe('§4.2 规则三 — 同线路成功轮解墙 (quota-wall-revive-1217)', () => {
  const routeA = { provider: 'deepseek', model: 'deepseek-v4-pro' }

  it('正态: same-route success releases the QUOTA wall and re-enters decide with the original code', () => {
    const p = policy()
    // The user-reported shape: QUOTA wall, provider gave no reset moment (+∞).
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'QUOTA', at: T0, route: routeA }))).toMatchObject({
      action: 'skip',
      reason: 'wall-class',
      resetsAt: null,
      quotaUsed: 0, // 判据③-②: QUOTA stays a zero-consumption wall class
    })
    expect(p.snapshot(T0).suspended).toBe(1)

    // B completes a turn on the EXACT same route: the provider answered, so
    // the quota A hit on that route is proven back (规则三, route scope).
    const released = p.onSuccess('B', T0 + MIN, routeA)
    expect(released).toContainEqual(
      expect.objectContaining({
        kind: 'log',
        event: 'wall-success-release',
        sessionId: 'A',
        detail: expect.objectContaining({ releasedCode: 'QUOTA', by: 'B', route: routeA }),
      }),
    )
    expect(lastDecision(released)).toMatchObject({
      action: 'revive',
      reason: 'ok',
      sessionId: 'A',
      chainId: 'A',
      quotaUsed: 1, // the can still counts: a release is a candidate, not a free pass
      quotaLimit: 4,
    })
    expect(p.snapshot(T0 + MIN).suspended).toBe(0)
  })

  it('反态: another provider/model (or a route missing one field) releases nothing — fail-closed compare', () => {
    const p = policy()
    p.onError({ sessionId: 'A', code: 'QUOTA', at: T0, route: routeA })
    const otherModel = p.onSuccess('B', T0 + MIN, { provider: 'deepseek', model: 'other-model' })
    expect(otherModel).not.toContainEqual(expect.objectContaining({ event: 'wall-success-release' }))
    const otherProvider = p.onSuccess('B', T0 + 2 * MIN, { provider: 'mimo', model: 'deepseek-v4-pro' })
    expect(otherProvider).not.toContainEqual(expect.objectContaining({ event: 'wall-success-release' }))
    const missingModel = p.onSuccess('B', T0 + 3 * MIN, { provider: 'deepseek' })
    expect(missingModel).not.toContainEqual(expect.objectContaining({ event: 'wall-success-release' }))
    expect(p.snapshot(T0 + 3 * MIN).suspended).toBe(1) // the hold stands until real evidence arrives
  })

  it('干烧防线 (判据③): untouched gates still bind the re-entry — breaker trips, nothing is sent', () => {
    expect(WALL_CODES).toContain('QUOTA') // QUOTA never left the wall list
    const p = policy()
    // A revived just now and immediately hit the wall again.
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 }))).toMatchObject({ action: 'revive' })
    p.onError({ sessionId: 'A', code: 'QUOTA', at: T0 + MIN, route: routeA })
    // Released 2 min after the revival: the 10-min breaker still binds the
    // re-entry → trip + skip, the nudge is never sent (no bypass, no burn).
    const released = p.onSuccess('B', T0 + 2 * MIN, routeA)
    expect(released).toContainEqual(expect.objectContaining({ kind: 'breaker', event: 'trip', sessionId: 'A' }))
    expect(lastDecision(released)).toMatchObject({ action: 'skip', reason: 'breaker-trip' })
    expect(p.snapshot(T0 + 2 * MIN).suspended).toBe(0) // released, then stopped by the breaker
  })
})

// ── revive-step-release-1223 · §4.2 规则三证据扩面（2026-12-23 扩面随注）──
// 证据从「同线路一整轮 completed」扩为并集「一次带 usage 的成功应答」；
// 应答级只做三件（自身墙+hold 解除 / 同线路 peer 解除 / 重入 decide），
// ⛔ 不喂 self-learning（拍板⑭）、⛔ 不动轮级计数面（onSuccessTurn / 拍板⑮）、
// ⛔ 零新探针/定时器/参数（拍板⑯三否）。index.ts 接线 = assistant/message
// 的 `usage !== undefined` 分支内调 onStepSuccess（无 usage 不进分支 = fail-closed）。

describe('§4.2 规则三证据扩面 — 应答级解墙 (revive-step-release-1223)', () => {
  const routeA = { provider: 'deepseek', model: 'deepseek-v4-pro' }

  it('正态: 同线路一次成功应答即解 QUOTA 墙并按原码重入 decide', () => {
    const p = policy()
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'QUOTA', at: T0, route: routeA }))).toMatchObject({
      action: 'skip',
      reason: 'wall-class',
      resetsAt: null,
      quotaUsed: 0, // 判据③-②: QUOTA stays a zero-consumption wall class
    })
    expect(p.snapshot(T0).suspended).toBe(1)

    // B's answer rides the EXACT same route: the provider answered and billed,
    // so the quota A hit on that route is proven back — at step level, without
    // waiting for a whole turn to complete.
    const released = p.onStepSuccess('B', T0 + MIN, routeA)
    expect(released).toContainEqual(
      expect.objectContaining({
        kind: 'log',
        event: 'wall-success-release',
        sessionId: 'A',
        detail: expect.objectContaining({ releasedCode: 'QUOTA', by: 'B', route: routeA }),
      }),
    )
    expect(lastDecision(released)).toMatchObject({
      action: 'revive',
      reason: 'ok',
      sessionId: 'A',
      chainId: 'A',
      quotaUsed: 1, // the can still counts: a release is a candidate, not a free pass
      quotaLimit: 4,
    })
    expect(p.snapshot(T0 + MIN).suspended).toBe(0)
  })

  it('正态: 应答级也解除自身 wave hold（三件之一）', () => {
    const p = policy()
    p.onStall({ sessionId: 's1', at: T0 })
    const held = p.onStall({ sessionId: 's2', at: T0 + MIN })
    expect(lastDecision(held)).toMatchObject({ action: 'hold', reason: 'wave-hold' })
    const cleared = p.onStepSuccess('s2', T0 + 2 * MIN, routeA)
    expect(cleared).toContainEqual(
      expect.objectContaining({ kind: 'state', event: 'clear', sessionId: 's2', cleared: ['held'] }),
    )
  })

  it('反态: 无墙零足迹 — 无墙应答零记录零日志', () => {
    const p = policy()
    expect(p.onStepSuccess('B', T0, routeA)).toEqual([])
  })

  it('反态: 线路比对 fail-closed — 换 provider/model 或缺字段不释放', () => {
    const p = policy()
    p.onError({ sessionId: 'A', code: 'QUOTA', at: T0, route: routeA })
    const otherModel = p.onStepSuccess('B', T0 + MIN, { provider: 'deepseek', model: 'other-model' })
    expect(otherModel).not.toContainEqual(expect.objectContaining({ event: 'wall-success-release' }))
    const otherProvider = p.onStepSuccess('B', T0 + 2 * MIN, { provider: 'mimo', model: 'deepseek-v4-pro' })
    expect(otherProvider).not.toContainEqual(expect.objectContaining({ event: 'wall-success-release' }))
    const missingModel = p.onStepSuccess('B', T0 + 3 * MIN, { provider: 'deepseek' })
    expect(missingModel).not.toContainEqual(expect.objectContaining({ event: 'wall-success-release' }))
    expect(p.snapshot(T0 + 3 * MIN).suspended).toBe(1) // the wall stands until real evidence arrives
  })

  it('⛔ 应答级不喂 self-learning（拍板⑭ trail 仍只认轮级 completed）', () => {
    const p = policy()
    p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 }) // pending sample opens
    const stat = (at: number) => p.snapshot(at).selflearn.codes.find((c) => c.code === 'TRANSPORT')
    expect(stat(T0 + MIN)).toMatchObject({ n: 0, recovered: 0 })
    p.onStepSuccess('A', T0 + MIN, routeA) // step-level success must NOT close the sample
    expect(stat(T0 + 2 * MIN)).toMatchObject({ n: 0, recovered: 0 })
    p.onSuccess('A', T0 + 3 * MIN) // turn-level completed closes it recovered
    expect(stat(T0 + 4 * MIN)).toMatchObject({ n: 1, recovered: 1 })
  })

  it('干烧防线 (判据③): 重入仍受未动四闸约束 — breaker trip、零直发', () => {
    expect(WALL_CODES).toContain('QUOTA') // QUOTA never left the wall list
    const p = policy()
    // A revived just now and immediately hit the wall again.
    expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 }))).toMatchObject({ action: 'revive' })
    p.onError({ sessionId: 'A', code: 'QUOTA', at: T0 + MIN, route: routeA })
    // Released 2 min after the revival: the 10-min breaker still binds the
    // re-entry → trip + skip, the nudge is never sent (no bypass, no burn).
    const released = p.onStepSuccess('B', T0 + 2 * MIN, routeA)
    expect(released).toContainEqual(expect.objectContaining({ kind: 'breaker', event: 'trip', sessionId: 'A' }))
    expect(lastDecision(released)).toMatchObject({ action: 'skip', reason: 'breaker-trip' })
    expect(p.snapshot(T0 + 2 * MIN).suspended).toBe(0) // released, then stopped by the breaker
  })
})

describe('§4.2 规则四 — resetsAt 到期经 wake 通路自动重入 (quota-wall-revive-1217)', () => {
  it('正态: the wake deadline arms at the wall; expiry re-enters decide with the original code', () => {
    const p = policy()
    p.onError({
      sessionId: 'A',
      code: 'QUOTA',
      at: T0,
      providerRetryAfterMs: 60_000,
      route: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    })
    expect(p.nextWakeAt()).toBe(T0 + 60_000) // the host's ONE timer now covers the wall too
    expect(p.releaseDue(T0 + 59_999)).toEqual([]) // not yet: the hold stands
    expect(p.snapshot(T0 + 59_999).suspended).toBe(1)

    const expired = p.releaseDue(T0 + 60_000)
    expect(expired).toContainEqual(
      expect.objectContaining({
        kind: 'log',
        event: 'wall-expired',
        sessionId: 'A',
        detail: expect.objectContaining({ code: 'QUOTA', resetsAt: T0 + 60_000 }),
      }),
    )
    expect(lastDecision(expired)).toMatchObject({ action: 'revive', sessionId: 'A', chainId: 'A', quotaUsed: 1 })
    expect(p.snapshot(T0 + 60_000).suspended).toBe(0)
    expect(p.nextWakeAt()).toBeNull()
  })

  it('反态: an unknown-reset (+∞) wall never enters the tick — no expiry without evidence', () => {
    const p = policy()
    p.onError({ sessionId: 'A', code: 'QUOTA', at: T0 }) // no provider reset moment
    expect(p.nextWakeAt()).toBeNull()
    expect(p.releaseDue(T0 + 365 * 24 * 60 * MIN)).toEqual([])
    expect(p.snapshot(T0 + 365 * 24 * 60 * MIN).suspended).toBe(1)
  })

  it('干烧防线 (判据③): an expired wall whose can is full parks as quota-exhausted — no send', () => {
    const p = policy()
    for (const min of [0, 16, 32, 48]) {
      // 16 min spacing: past the breaker, outside the 15 min wave window.
      expect(lastDecision(p.onError({ sessionId: 'A', code: 'TRANSPORT', at: T0 + min * MIN }))).toMatchObject({
        action: 'revive',
      })
    }
    p.onError({ sessionId: 'A', code: 'QUOTA', at: T0 + 64 * MIN, providerRetryAfterMs: 60_000 })
    const expired = p.releaseDue(T0 + 64 * MIN + 60_000)
    expect(expired).toContainEqual(expect.objectContaining({ kind: 'log', event: 'wall-expired', sessionId: 'A' }))
    expect(lastDecision(expired)).toMatchObject({
      action: 'skip',
      reason: 'quota-exhausted',
      quotaUsed: 4,
      quotaLimit: 4,
    })
  })
})
