/**
 * revive-recheck-1211 — 放行当刻三层重查 + 记账零重放 + ④ pending 作废.
 *
 * The 15 ruled veto predicates used to run once, at decision time, while the
 * send landed 48s / 46s / 6m22s later (`session-f98411a5`, 2026-12-11, 3/3
 * zero counter-examples). These fixtures pin the four things the recheck must
 * get right:
 *
 *   1. 扫描层 / policy 层 / 第 16 条 each veto a release before any attempt opens;
 *   2. `breaker-10min` is judged from the DECISION-TIME snapshot — a 40s gap
 *      must never self-trip on the `lastRevivalAt` the decision itself wrote;
 *   3. the release path replays NO accounting side effect (`lastRevivalAt` /
 *      `counters` stay byte-identical);
 *   4. `stall-cleared` voids the parked decision: no pending, zero `v2-attempt`.
 *
 * test-standards-allow: gate fixtures over a synthetic premise reader —
 * role-titled BDD names are fiction for a state machine's wake gate, the
 * same rationale `ask-pending.spec.ts` carries for its own gate.
 */
import { describe, expect, it } from 'vitest'
import { STAGGER_MIN_MS } from '../src/config.ts'
import { RevivalPolicy, STALL_CODE, type DecisionRecord, type PolicyRecord } from '../src/policy.ts'
import { checkReleasePremise, type ReleasePremise } from '../src/release-recheck.ts'
import { StallTracker } from '../src/stall.ts'
import { ReviveV2Machine, type V2Record } from '../src/v2-machine.ts'
import type { TranscriptFirstGate } from '../src/v2-transcript.ts'

/** Fixed epoch so every arithmetic in the expectations is exact. */
const T0 = 1_760_000_000_000
const SEC = 1_000
const MIN = 60_000
const SESSION = 'session-s'
/** The park-to-release gap every fixture below rides (stagger slot). */
const PARKED = 60_000

const GATE: TranscriptFirstGate = { ok: true, detail: 'archived transcript readable: session-s frames=2 events=9' }

function kinds(records: readonly V2Record[]): string[] {
  return records.map((record) => record.kind)
}

/** The one revive decision a policy batch carries. */
function reviveDecision(records: PolicyRecord[]): DecisionRecord {
  const list = records.filter((record): record is DecisionRecord => record.kind === 'decision' && record.action === 'revive')
  expect(list).toHaveLength(1)
  return list[0]
}

/** Green-path preamble: a named route whose probe result is cached green. */
function greenPath(m: ReviveV2Machine): void {
  m.setRoute({ provider: 'p', model: 'm' })
  m.onProbeResult('p', { ok: true })
}

/**
 * Park one decision the way the shell does: the decision time is now, the
 * stagger slot is in the future, so `onReviveDecision` defers with a pending
 * and `releaseDue` on the deadline is what opens the attempt.
 * @param machine - machine under test.
 * @param code - decision code (defaults to a plain error-style code).
 */
function parkDecision(machine: ReviveV2Machine, code?: string): void {
  machine.onReviveDecision({
    sessionId: SESSION,
    at: T0,
    plannedAt: T0 + PARKED,
    ...(code === undefined ? {} : { code }),
  })
}

/** A machine whose release gate re-reads the injected premise verbatim. */
function harness(releaseRecheck?: (sessionId: string, at: number, code?: string) => ReleasePremise): {
  m: ReviveV2Machine
  clock: { value: number }
} {
  const clock = { value: T0 }
  const m = new ReviveV2Machine({
    gate: GATE,
    resolveBaseURL: (route) => `https://api.example.com/${route.provider}`,
    now: () => clock.value,
    ...(releaseRecheck === undefined ? {} : { releaseRecheck }),
  })
  greenPath(m)
  return { m, clock }
}

describe('放行当刻三层重查 — releaseDue 打开 attempt 之前重读前提', () => {
  it('扫描层：turn open AND owner attached → 否决 turn-running，零 v2-attempt，pending 作废', () => {
    const { m, clock } = harness(() => ({ scan: { open: true, attached: true } }))
    parkDecision(m)
    clock.value = T0 + PARKED

    const records = m.releaseDue(clock.value)
    expect(records).toEqual([{ kind: 'v2-gate', at: T0 + PARKED, sessionId: SESSION, verdict: 'deny', why: 'turn-running' }])
    expect(kinds(records)).not.toContain('v2-attempt')
    // 作废而非 defer：下一轮 wake 不再有东西可放（不是推到 60s 后再试）。
    expect(m.releaseDue(clock.value + MIN)).toEqual([])
    expect(m.hasPending(SESSION)).toBe(false)
  })

  it('扫描层：两个半句都要 — turn 关着照发、owner 没附着照发（同 sweep.ts:453 的 BOTH 语义）', () => {
    const closed = harness(() => ({ scan: { open: false, attached: true } }))
    parkDecision(closed.m)
    closed.clock.value = T0 + PARKED
    expect(kinds(closed.m.releaseDue(closed.clock.value))).toContain('v2-attempt')

    const unattached = harness(() => ({ scan: { open: true, attached: false } }))
    parkDecision(unattached.m)
    unattached.clock.value = T0 + PARKED
    expect(kinds(unattached.m.releaseDue(unattached.clock.value))).toContain('v2-attempt')
  })

  it('policy 层：tripped / 未到期 wall-suspended / ≥1M 水位各否决一次，全部零 attempt', () => {
    const cases: Array<{ premise: ReleasePremise; why: string }> = [
      { premise: { policy: { tripped: true } }, why: 'policy-tripped' },
      { premise: { policy: { tripped: false, suspendedUntil: T0 + PARKED + MIN } }, why: 'policy-wall-suspended' },
      { premise: { policy: { tripped: false, contextTokens: 1_000_000 } }, why: 'policy-context-limit' },
    ]
    for (const { premise, why } of cases) {
      const { m, clock } = harness(() => premise)
      parkDecision(m)
      clock.value = T0 + PARKED
      const records = m.releaseDue(clock.value)
      expect(records).toEqual([{ kind: 'v2-gate', at: T0 + PARKED, sessionId: SESSION, verdict: 'deny', why }])
      expect(kinds(records)).not.toContain('v2-attempt')
    }
  })

  it('policy 层：已到期的 wall suspension 不再否决（实时值，不是决策时刻的旧值）', () => {
    const { m, clock } = harness(() => ({ policy: { tripped: false, suspendedUntil: T0 + PARKED - SEC } }))
    parkDecision(m)
    clock.value = T0 + PARKED
    expect(kinds(m.releaseDue(clock.value))).toContain('v2-attempt')
  })

  it('第 16 条：stall 已 cleared → 否决 stall-premise-lost，零 attempt', () => {
    const { m, clock } = harness(() => ({ stall: { cleared: true } }))
    parkDecision(m, STALL_CODE)
    clock.value = T0 + PARKED
    const records = m.releaseDue(clock.value)
    expect(records).toEqual([
      { kind: 'v2-gate', at: T0 + PARKED, sessionId: SESSION, verdict: 'deny', why: 'stall-premise-lost' },
    ])
    expect(kinds(records)).not.toContain('v2-attempt')
    expect(m.hasPending(SESSION)).toBe(false)
  })

  it('第 16 条只对 stall 起源生效：reader 按 code 决定是否断言 stall 层', () => {
    // The discrimination lives in the shell (index.ts `releaseRecheck`): a
    // decision that never came from a stall has no stall to lose, so the
    // reader simply does not assert that layer for it.
    const shellReader = (_sessionId: string, _at: number, code?: string): ReleasePremise =>
      code === STALL_CODE ? { stall: { cleared: true } } : {}
    for (const code of ['TRANSPORT', 'boot-sweep']) {
      const { m, clock } = harness(shellReader)
      parkDecision(m, code)
      clock.value = T0 + PARKED
      expect(kinds(m.releaseDue(clock.value))).toContain('v2-attempt')
    }
    // Same reader, stall origin: the layer applies and vetoes.
    const stalled = harness(shellReader)
    parkDecision(stalled.m, STALL_CODE)
    stalled.clock.value = T0 + PARKED
    expect(kinds(stalled.m.releaseDue(stalled.clock.value))).not.toContain('v2-attempt')
  })

  it('reader 收到 (sessionId, at, code)，code 透传决策来源', () => {
    const seen: Array<{ sessionId: string; at: number; code?: string }> = []
    const { m, clock } = harness((sessionId, at, code) => {
      seen.push({ sessionId, at, ...(code === undefined ? {} : { code }) })
      return {}
    })
    parkDecision(m, STALL_CODE)
    clock.value = T0 + PARKED
    m.releaseDue(clock.value)
    expect(seen).toEqual([{ sessionId: SESSION, at: T0 + PARKED, code: STALL_CODE }])
  })

  it('未注入 releaseRecheck = 闸关闭，行为与改前逐字一致（legacy path）', () => {
    const { m, clock } = harness()
    parkDecision(m)
    clock.value = T0 + PARKED
    expect(kinds(m.releaseDue(clock.value))).toContain('v2-attempt')
  })

  it('三层同时通过时照常放行（重查不是净拦截）', () => {
    const { m, clock } = harness(() => ({
      scan: { open: false, attached: false },
      policy: { tripped: false },
      stall: { cleared: false },
    }))
    parkDecision(m, STALL_CODE)
    clock.value = T0 + PARKED
    expect(kinds(m.releaseDue(clock.value))).toContain('v2-attempt')
  })
})

/** The shell's reader, verbatim (index.ts `releaseRecheck`): live scan term.
 * Module scope — oxlint consistent-function-scoping (ghost-turn-deny-1213). */
function liveShellReader(stall: StallTracker, attached: () => boolean) {
  return (sessionId: string): ReleasePremise => ({
    scan: { open: stall.isLiveTurnOpen(sessionId), attached: attached() },
    policy: { tripped: false },
  })
}

/** Fresh tracker on a supplied clock. Module scope (named `liveTracker` so it
 * never shadows the describe-scoped `tracker` fixtures) — same lint rule. */
function liveTracker(now: { value: number }): StallTracker {
  return new StallTracker({ heartbeatGraceMs: 900_000, turnOpenStallMs: 1_800_000 }, () => undefined, () => now.value)
}

describe('ghost-turn-deny-1213 — 放行判面改 live 口径：播种轮不再构成 turn-running', () => {
  it('放行重查夹具：seed 播种 + attached → 照发 v2-attempt；turn/start 实开 + attached → 仍 deny turn-running', () => {
    const clock = { value: T0 }
    const stall = liveTracker(clock)
    const reader = liveShellReader(stall, () => true)

    // 播种轮（挂载播种的崩溃遗留开轮，镜像永不被 repair 关闭）+ 用户点开查看
    // ——改前这里读到 open=true → turn-running → dispose；改后放行。
    stall.seedTurn(SESSION, T0)
    const seeded = harness(reader)
    parkDecision(seeded.m)
    seeded.clock.value = T0 + PARKED
    const seededRecords = seeded.m.releaseDue(seeded.clock.value)
    expect(kinds(seededRecords)).toContain('v2-attempt')
    expect(seededRecords).not.toContainEqual(
      expect.objectContaining({ kind: 'v2-gate', verdict: 'deny', why: 'turn-running' }),
    )

    // 反态不放水：本进程实开的轮（turn/start 后无 turn/end）+ attached 仍否决。
    stall.onEvent(SESSION, 'turn/start', T0)
    const live = harness(reader)
    parkDecision(live.m)
    live.clock.value = T0 + PARKED
    expect(live.m.releaseDue(live.clock.value)).toEqual([
      { kind: 'v2-gate', at: T0 + PARKED, sessionId: SESSION, verdict: 'deny', why: 'turn-running' },
    ])
    expect(live.m.hasPending(SESSION)).toBe(false)
  })

  it('发送腿同口径（scanRunning 的 inProcess 项）+ checkReleasePremise 输入层：raw 关轮时 seeded→open=false、live→true', () => {
    const clock = { value: T0 }
    const stall = liveTracker(clock)
    const rawClosed = false // scanOpenTurn(raw).open for a closed tail (raw half unchanged)

    // seeded: 探针面仍算开轮（isTurnOpen=true），但 live 项为 false →
    // union(raw false, live false) = open=false → attached 也不再否决。
    stall.seedTurn(SESSION, T0)
    expect(stall.isTurnOpen(SESSION)).toBe(true)
    const seededOpen = rawClosed || stall.isLiveTurnOpen(SESSION)
    expect(seededOpen).toBe(false)
    expect(checkReleasePremise({ scan: { open: seededOpen, attached: true }, policy: { tripped: false } }, T0)).toEqual({
      ok: true,
    })

    // live: union(raw false, live true) = open=true → attached 照旧否决。
    stall.onEvent(SESSION, 'turn/start', T0)
    const liveOpen = rawClosed || stall.isLiveTurnOpen(SESSION)
    expect(liveOpen).toBe(true)
    expect(checkReleasePremise({ scan: { open: liveOpen, attached: true }, policy: { tripped: false } }, T0)).toEqual({
      ok: false,
      why: 'turn-running',
    })
  })
})

describe('④ stall-cleared / ask-settle 作废 state.pending', () => {
  it('stall-cleared(activity) → pending 作废 + 零 v2-attempt（2026-12-11 事故形态）', () => {
    const clock = { value: T0 }
    const m = new ReviveV2Machine({
      gate: GATE,
      resolveBaseURL: (route) => `https://api.example.com/${route.provider}`,
      now: () => clock.value,
    })
    greenPath(m)
    parkDecision(m, STALL_CODE)
    expect(m.hasPending(SESSION)).toBe(true)

    // The tracker's own clear line (activity while the turn stays open) is
    // what the shell feeds `disposePending` — same record, same moment.
    const stall = new StallTracker(
      { heartbeatGraceMs: 900_000, turnOpenStallMs: 1_800_000 },
      () => undefined,
      () => clock.value,
    )
    stall.seedTurn(SESSION, T0)
    clock.value = T0 + 40 * MIN
    const detected = stall.sweep(clock.value)
    expect(detected.some((record) => record.event === 'stall-detected')).toBe(true)
    clock.value += 48 * SEC
    const clearedRecords = stall.onEvent(SESSION, 'assistant/message', clock.value)
    expect(clearedRecords).toEqual([
      {
        kind: 'log',
        at: clock.value,
        event: 'stall-cleared',
        sessionId: SESSION,
        detail: { cause: 'turn-open-stall', reason: 'activity' },
      },
    ])

    const disposed = m.disposePending(SESSION, 'stall-cleared')
    expect(disposed).toEqual([
      { kind: 'v2-gate', at: clock.value, sessionId: SESSION, verdict: 'deny', why: 'stall-cleared' },
    ])
    expect(m.hasPending(SESSION)).toBe(false)
    // The nudge that used to land +48s later: nothing left to release.
    expect(m.releaseDue(clock.value)).toEqual([])
    expect(kinds(m.releaseDue(clock.value))).not.toContain('v2-attempt')
  })

  it('ask-settled 同样作废：dispose 后 releaseDue 什么都不放', () => {
    const clock = { value: T0 }
    const m = new ReviveV2Machine({
      gate: GATE,
      resolveBaseURL: (route) => `https://api.example.com/${route.provider}`,
      now: () => clock.value,
    })
    greenPath(m)
    parkDecision(m)
    expect(m.disposePending(SESSION, 'ask-settled')).toEqual([
      { kind: 'v2-gate', at: T0, sessionId: SESSION, verdict: 'deny', why: 'ask-settled' },
    ])
    clock.value = T0 + PARKED
    expect(m.releaseDue(clock.value)).toEqual([])
  })

  it('没有 parked 决策时 dispose 是空操作（幂等，重复调用不产记录）', () => {
    const { m } = harness()
    expect(m.disposePending(SESSION, 'stall-cleared')).toEqual([])
    parkDecision(m)
    expect(m.disposePending(SESSION, 'stall-cleared')).toHaveLength(1)
    expect(m.disposePending(SESSION, 'stall-cleared')).toEqual([])
  })
})

describe('policy.releaseVeto — A 类实时 / B 类决策时刻快照 / C 类零重放', () => {
  it('快照反态：breaker 用决策时刻快照，决策后 40s 放行不自我触发（不重放 10min 窗口比较）', () => {
    const policy = new RevivalPolicy({ staggerMs: STAGGER_MIN_MS })
    // The decision itself stamps `lastRevivalAt = T0` (policy.ts:603/:902) —
    // that write is the B-class side effect. Replaying the window comparison
    // here would read `40_000 < BREAKER_WINDOW_MS` → tripped → the breaker
    // would kill the very session it protects.
    reviveDecision(policy.onStall({ sessionId: SESSION, at: T0 }))
    const veto = policy.releaseVeto(SESSION)
    expect(veto.tripped).toBe(false)
    // The snapshot's residue is all release may see: no window field leaks out.
    expect(veto).not.toHaveProperty('lastRevivalAt')
    expect(veto).not.toHaveProperty('breaker')
  })

  it('记账零重放：放行前后 counters deep-equal，且 lastRevivalAt 仍是决策那一下（gapMs 40s）', () => {
    const policy = new RevivalPolicy({ staggerMs: STAGGER_MIN_MS })
    reviveDecision(policy.onStall({ sessionId: SESSION, at: T0 }))
    const releaseAt = T0 + 40 * SEC
    const before = { counters: { ...policy.snapshot(releaseAt).counters }, veto: policy.releaseVeto(SESSION) }

    // Replaying the release check N times must write nothing (C 类绝不重放).
    for (let i = 0; i < 3; i++) policy.releaseVeto(SESSION)

    const after = { counters: { ...policy.snapshot(releaseAt).counters }, veto: policy.releaseVeto(SESSION) }
    expect(after).toEqual(before)

    // `lastRevivalAt` deep-equal, proven through the breaker it feeds: a sweep
    // re-entry 40s after the decision still measures from T0 (gapMs 40_000),
    // not from the release calls above (which would read gapMs 0).
    const trip = policy.onBootSweep({ sessionId: SESSION, at: releaseAt })
    expect(trip.some((record) => record.kind === 'breaker' && record.event === 'trip' && record.gapMs === 40 * SEC)).toBe(
      true,
    )
  })

  it('A 类实时：外部翻转后下一次 releaseVeto 立刻读到（tripped / suspension / watermark）', () => {
    const policy = new RevivalPolicy({ staggerMs: STAGGER_MIN_MS })
    reviveDecision(policy.onStall({ sessionId: SESSION, at: T0 }))
    expect(policy.releaseVeto(SESSION)).toEqual({ tripped: false })

    // A later death inside the breaker window trips it (the durable residue
    // release re-reads) — the very next veto call sees the flip.
    policy.onError({ sessionId: SESSION, code: 'TRANSPORT', at: T0 + 40 * SEC })
    expect(policy.releaseVeto(SESSION)).toEqual({ tripped: true })
  })

  it('未知 session 返回空否决面，且不新建 state（status 零增）', () => {
    const policy = new RevivalPolicy({ staggerMs: STAGGER_MIN_MS })
    const before = policy.snapshot(T0)
    expect(policy.releaseVeto('session-never-seen')).toEqual({ tripped: false })
    expect(policy.snapshot(T0)).toEqual(before)
  })
})

describe('stall 探针读面 — 扫描层同步镜像 + 第 16 条 cleared 标记', () => {
  function tracker(now: { value: number }): StallTracker {
    return new StallTracker({ heartbeatGraceMs: 900_000, turnOpenStallMs: 1_800_000 }, () => undefined, () => now.value)
  }

  it('isTurnOpen 跟着 turn/start 与 turn/end 走（放行当刻扫描层同步面）', () => {
    const now = { value: T0 }
    const stall = tracker(now)
    expect(stall.isTurnOpen(SESSION)).toBe(false)
    stall.onEvent(SESSION, 'turn/start', now.value)
    expect(stall.isTurnOpen(SESSION)).toBe(true)
    stall.onEvent(SESSION, 'turn/end', now.value + SEC)
    expect(stall.isTurnOpen(SESSION)).toBe(false)
    stall.seedTurn(SESSION, now.value + 2 * SEC)
    expect(stall.isTurnOpen(SESSION)).toBe(true)
  })

  it('第 16 条：越线时未 cleared，activity 一到就 cleared，新一越线把旧 clear 摘掉', () => {
    const now = { value: T0 }
    const stall = tracker(now)
    stall.seedTurn(SESSION, now.value)
    now.value = T0 + 40 * MIN
    stall.sweep(now.value)
    expect(stall.isStallCleared(SESSION)).toBe(false)

    // Any event while the turn stays open clears the episode (the very
    // `stall-cleared(reason=activity)` line the 2026-12-11 incident logged).
    stall.onEvent(SESSION, 'assistant/message', now.value + 48 * SEC)
    expect(stall.isStallCleared(SESSION)).toBe(true)

    // A new episode re-opens the premise: the old clear must not veto the
    // decision the new crossing produces.
    stall.onEvent(SESSION, 'turn/end', now.value + 49 * SEC)
    stall.onEvent(SESSION, 'turn/start', now.value + 50 * SEC)
    now.value = now.value + 50 * SEC + 40 * MIN
    stall.sweep(now.value)
    expect(stall.isStallCleared(SESSION)).toBe(false)
  })

  it('disposal drops both the episode and its clear marker', () => {
    const now = { value: T0 }
    const stall = tracker(now)
    stall.seedTurn(SESSION, now.value)
    now.value = T0 + 40 * MIN
    stall.sweep(now.value)
    stall.onEvent(SESSION, 'assistant/message', now.value + SEC)
    expect(stall.isStallCleared(SESSION)).toBe(true)
    stall.onDisposed(SESSION)
    expect(stall.isStallCleared(SESSION)).toBe(false)
    expect(stall.isTurnOpen(SESSION)).toBe(false)
  })
})

describe('checkReleasePremise — 纯判定的层序与放行面', () => {
  it('按 scan → policy → stall → ask 取第一个否决', () => {
    const premise: ReleasePremise = {
      scan: { open: true, attached: true },
      policy: { tripped: true },
      stall: { cleared: true },
      ask: 'pending',
    }
    expect(checkReleasePremise(premise, T0)).toEqual({ ok: false, why: 'turn-running' })
    expect(checkReleasePremise({ ...premise, scan: { open: false, attached: false } }, T0)).toEqual({
      ok: false,
      why: 'policy-tripped',
    })
    expect(checkReleasePremise({ policy: { tripped: false }, stall: { cleared: true } }, T0)).toEqual({
      ok: false,
      why: 'stall-premise-lost',
    })
    expect(checkReleasePremise({ ask: 'unknown' }, T0)).toEqual({ ok: false, why: 'ask-unknown' })
    // stale-askcard-park-1228: archived is its own terminal veto, never ask-unknown.
    expect(checkReleasePremise({ ask: 'archived' }, T0)).toEqual({ ok: false, why: 'archived' })
  })

  it('缺层不断言、全绿放行（每层可选，注入什么查什么）', () => {
    expect(checkReleasePremise({}, T0)).toEqual({ ok: true })
    expect(checkReleasePremise({ scan: { open: false, attached: true }, policy: { tripped: false }, stall: { cleared: false }, ask: 'clear' }, T0)).toEqual({ ok: true })
  })
})
