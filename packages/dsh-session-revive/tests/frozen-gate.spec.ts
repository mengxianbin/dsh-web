/**
 * §6.3 唤醒对账 frozen gate (freeze-reclaim-design-1127 Phase 1): a
 * frozen/locked session is never auto-woken. The machine gate defers with
 * `why: 'frozen'` (defer ≠ kill) and releaseDue parks the decision in 60s
 * re-check cycles until the session unfreezes; the reader is the sync,
 * fail-open view of the FREEZE projection checkpoint mirror (Wave 2,
 * freeze-exit-fsm-1203 分期 3 — `task-fsm-state.json` 的跨包读腿已删).
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeFrozenSetReader } from '../src/fsm-frozen.ts'
import { StallTracker } from '../src/stall.ts'
import { ReviveV2Machine, type V2Record } from '../src/v2-machine.ts'
import type { TranscriptFirstGate } from '../src/v2-transcript.ts'

/** Fixed epoch so every arithmetic in the expectations is exact. */
const T0 = 1_760_000_000_000
const MIN = 60_000
/** The parked re-check cadence (FSM_RECHECK_MS in v2-machine). */
const RECHECK = 60_000

const GATE: TranscriptFirstGate = { ok: true, detail: 'archived transcript readable: session-s frames=2 events=9' }

function machine(frozen: () => ReadonlySet<string>): { m: ReviveV2Machine; clock: { value: number } } {
  const clock = { value: T0 }
  const m = new ReviveV2Machine({
    gate: GATE,
    resolveBaseURL: (route) => `https://api.example.com/${route.provider}`,
    now: () => clock.value,
    frozenSet: frozen,
  })
  return { m, clock }
}

function kinds(records: readonly V2Record[]): string[] {
  return records.map((record) => record.kind)
}

/** Green-path preamble: a named route whose probe result is cached green. */
function greenPath(m: ReviveV2Machine): void {
  m.setRoute({ provider: 'p', model: 'm' })
  m.onProbeResult('p', { ok: true })
}

describe('frozen gate — onReviveDecision defers with why=frozen and no attempt', () => {
  it('parks an otherwise-openable decision while the session is frozen', () => {
    const frozen = new Set(['session-s'])
    const { m } = machine(() => frozen)
    greenPath(m)
    const records = m.onReviveDecision({ sessionId: 'session-s', at: T0, plannedAt: T0 })
    expect(records).toEqual([{ kind: 'v2-gate', at: T0, sessionId: 'session-s', verdict: 'defer', why: 'frozen' }])
    expect(kinds(records)).not.toContain('v2-attempt')
  })

  it('releaseDue never opens an attempt while frozen — it parks in re-check cycles', () => {
    const frozen = new Set(['session-s'])
    const { m, clock } = machine(() => frozen)
    greenPath(m)
    m.onReviveDecision({ sessionId: 'session-s', at: T0, plannedAt: T0 })
    // Due immediately (plannedAt passed): the release pushes the re-check out.
    clock.value = T0
    const first = m.releaseDue(clock.value)
    expect(first).toEqual([{ kind: 'v2-gate', at: T0, sessionId: 'session-s', verdict: 'defer', why: 'frozen' }])
    // Next cycle at T0+60s: still frozen, still parked, still no attempt.
    clock.value = T0 + RECHECK
    const second = m.releaseDue(clock.value)
    expect(second).toEqual([
      { kind: 'v2-gate', at: T0 + RECHECK, sessionId: 'session-s', verdict: 'defer', why: 'frozen' },
    ])
    // Ten minutes of cycles later: never one attempt.
    clock.value = T0 + 10 * MIN
    expect(kinds(m.releaseDue(clock.value))).not.toContain('v2-attempt')
  })

  it('releases the parked decision on the first due wake after unfreezing', () => {
    const frozen = new Set(['session-s'])
    const { m, clock } = machine(() => frozen)
    greenPath(m)
    m.onReviveDecision({ sessionId: 'session-s', at: T0, plannedAt: T0 })
    clock.value = T0
    expect(kinds(m.releaseDue(clock.value))).toEqual(['v2-gate'])
    // E4 wake / human unfreeze: the authority stops naming the session.
    frozen.delete('session-s')
    clock.value = T0 + RECHECK
    const released = m.releaseDue(clock.value)
    expect(kinds(released)).toContain('v2-attempt')
  })

  it('the unfreeze race: an ignorable freeze-clear record never voids the parked decision (unfreeze-stall-race-1216)', () => {
    // ── Fixed shape (2026-12-16 for session-96873025 / session-1ca1a326) ──
    const frozen = new Set(['session-s'])
    const { m, clock } = machine(() => frozen)
    greenPath(m)
    const stall = new StallTracker(
      { heartbeatGraceMs: 900_000, turnOpenStallMs: 1_800_000 },
      () => undefined,
      () => clock.value,
    )
    stall.seedTurn('session-s', T0)
    clock.value = T0 + 40 * MIN
    expect(stall.sweep(clock.value).some((record) => record.event === 'stall-detected')).toBe(true)
    // An otherwise-open decision parks at the frozen gate (14:21:05 defer form).
    m.onReviveDecision({ sessionId: 'session-s', at: clock.value, plannedAt: clock.value })
    expect(kinds(m.releaseDue(clock.value))).toEqual(['v2-gate'])
    expect(m.hasPending('session-s')).toBe(true)
    // UNFREEZE: freeze-side appends its whole-state record (plugin namespace,
    // `ignorable: true`) and the shell feeds it to the tracker like any event.
    const unfreezeAt = clock.value + 1_000
    const records = stall.onEvent('session-s', 'plugin:dsh-task-fsm/freeze', unfreezeAt, true)
    // The race line: those records are what logStall feeds disposePending —
    // zero records means nothing to void.
    expect(records).toEqual([])
    expect(m.hasPending('session-s')).toBe(true)
    // First due wake after the freeze lifts: the decision releases.
    frozen.delete('session-s')
    clock.value = unfreezeAt + RECHECK
    expect(kinds(m.releaseDue(clock.value))).toContain('v2-attempt')

    // ── Pre-fix counterfactual: the same record read as `activity` ──
    const frozen2 = new Set(['session-s'])
    const { m: m2, clock: c2 } = machine(() => frozen2)
    greenPath(m2)
    const stall2 = new StallTracker(
      { heartbeatGraceMs: 900_000, turnOpenStallMs: 1_800_000 },
      () => undefined,
      () => c2.value,
    )
    stall2.seedTurn('session-s', T0)
    c2.value = T0 + 40 * MIN
    stall2.sweep(c2.value)
    m2.onReviveDecision({ sessionId: 'session-s', at: c2.value, plannedAt: c2.value })
    m2.releaseDue(c2.value)
    const racedAt = c2.value + 1_000
    const raced = stall2.onEvent('session-s', 'plugin:dsh-task-fsm/freeze', racedAt, false)
    expect(raced.map((record) => record.event)).toEqual(['stall-cleared'])
    // The shell fed that record straight into disposePending: the approved
    // revive was denied the same millisecond (14:21:11 → deny stall-cleared)…
    c2.value = racedAt
    expect(m2.disposePending('session-s', 'stall-cleared')).toEqual([
      { kind: 'v2-gate', at: racedAt, sessionId: 'session-s', verdict: 'deny', why: 'stall-cleared' },
    ])
    expect(m2.hasPending('session-s')).toBe(false)
    // …so even after the freeze lifts there is nothing left to release:
    // the session waits for a human (the 49/62-minute windows).
    frozen2.delete('session-s')
    c2.value = racedAt + RECHECK
    expect(m2.releaseDue(c2.value)).toEqual([])
  })

  it('an active session (empty frozen set) passes the gate untouched', () => {
    const { m } = machine(() => new Set<string>())
    greenPath(m)
    const records = m.onReviveDecision({ sessionId: 'session-s', at: T0, plannedAt: T0 })
    expect(kinds(records)).toContain('v2-attempt')
  })
})

/**
 * Checkpoint-mirror fixture: a fresh sessions dir holding the given files.
 * (Production path = `<dsh-home>/storages/session_projcache/sessions/*.json`,
 * freeze-exit-fsm-1203 分期 3; the reader takes an explicit dir seam here.)
 */
function fixture(files: Record<string, unknown>): { dir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'frozen-projcache-'))
  const dir = join(root, 'sessions')
  mkdirSync(dir, { recursive: true })
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  }
  return { dir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** One checkpoint's `frozen` row (`val` = the whole `{mode, reason} | null` value). */
function frozenRow(mode: 'frozen' | 'locked' | null): unknown {
  return { record: { rows: { frozen: { val: mode === null ? null : { mode, reason: '内存让路' } } } } }
}

describe('frozen reader — sync fail-open view of the freeze projection mirror', () => {
  it('collects frozen and locked sessions, skipping null/absent rows; both id spellings answer', () => {
    const { dir, cleanup } = fixture({
      'session-frozen.json': frozenRow('frozen'),
      'session-locked.json': frozenRow('locked'),
      'session-active.json': frozenRow(null),
      'session-norow.json': { record: { rows: { sessionClass: { val: 'human' } } } },
      'f6f0f0-abcd.json': frozenRow('frozen'), // 光身 uuid 文件名 → 两种拼法都入集合
    })
    try {
      const set = makeFrozenSetReader({ dir })()
      // 每个文件按两种 id 拼法入集合（canonical + 光身 uuid，同 ask-pending 先例）。
      expect([...set].sort()).toEqual(
        ['f6f0f0-abcd', 'frozen', 'locked', 'session-f6f0f0-abcd', 'session-frozen', 'session-locked'].sort(),
      )
      expect(set.has('session-active')).toBe(false)
      expect(set.has('session-norow')).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('fails open to the empty set when the authority (directory) is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'frozen-projcache-'))
    try {
      expect(makeFrozenSetReader({ dir: join(root, 'absent') })()).toEqual(new Set())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails open to the empty set when the only checkpoint is corrupt — and one corrupt file never unfreezes a good one', () => {
    const broken = fixture({ 'session-bad.json': '{not json' })
    try {
      expect(makeFrozenSetReader({ dir: broken.dir })()).toEqual(new Set())
    } finally {
      broken.cleanup()
    }
    const mixed = fixture({ 'session-frozen.json': frozenRow('frozen'), 'session-bad.json': '{not json' })
    try {
      expect(makeFrozenSetReader({ dir: mixed.dir })()).toEqual(new Set(['session-frozen', 'frozen']))
    } finally {
      mixed.cleanup()
    }
  })

  it('serves one snapshot per TTL window and revalidates in the background', async () => {
    // Given a reader whose first gate call lands the boot-shot snapshot
    const { dir, cleanup } = fixture({ 'session-frozen.json': frozenRow('frozen') })
    try {
      const clock = { value: 0 }
      let notifyRefresh: (() => void) | undefined
      const refreshed = new Promise<void>((resolve) => { notifyRefresh = resolve })
      const read = makeFrozenSetReader({
        dir,
        now: () => clock.value,
        onScan: (via) => { if (via === 'refresh') notifyRefresh?.() },
      })
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
      // Within the TTL the file change is invisible (cached snapshot).
      writeFileSync(join(dir, 'session-frozen.json'), JSON.stringify(frozenRow(null)), 'utf8')
      clock.value = 999
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
      // Past the TTL the gate call still serves the PREVIOUS snapshot on the
      // spot — the sync re-read moved off the gate path (a gate-time rescan
      // here is exactly the releaseDue stall this change removes).
      clock.value = 1_000
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
      // …and the background refresh lands the updated reading afterwards.
      await refreshed
      expect(read()).toEqual(new Set())
    } finally {
      cleanup()
    }
  })

  it('cold directory: the first scan lands off the gate path (快照在场读数)', async () => {
    // Given a cold directory whose ASYNC prewarm is awaited before any gate call
    const { dir, cleanup } = fixture({ 'session-frozen.json': frozenRow('frozen') })
    try {
      const clock = { value: 0 }
      let notifyPrewarm: (() => void) | undefined
      const prewarmed = new Promise<void>((resolve) => { notifyPrewarm = resolve })
      const read = makeFrozenSetReader({
        dir,
        now: () => clock.value,
        onScan: (via) => { if (via === 'prewarm') notifyPrewarm?.() },
      })
      await prewarmed
      // When the authority disappears before the first gate call — any sync
      // scan AT that call would fail open to the empty set instead.
      rmSync(dir, { recursive: true, force: true })
      // Then the first gate call reads the prewarmed snapshot (首扫不发生在闸门调用当次)…
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
      // …and stays on the snapshot for the rest of the TTL window.
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
    } finally {
      cleanup()
    }
  })

  it('fails open through the background refresh when the authority disappears after the snapshot', async () => {
    // Given a reader that already serves a proven frozen snapshot
    const { dir, cleanup } = fixture({ 'session-frozen.json': frozenRow('frozen') })
    try {
      const clock = { value: 0 }
      let notifyRefresh: (() => void) | undefined
      const refreshed = new Promise<void>((resolve) => { notifyRefresh = resolve })
      const read = makeFrozenSetReader({
        dir,
        now: () => clock.value,
        onScan: (via) => { if (via === 'refresh') notifyRefresh?.() },
      })
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
      // When the whole authority vanishes and the TTL expires
      rmSync(dir, { recursive: true, force: true })
      clock.value = 1_000
      // Then the gate call still serves the previous snapshot (no gate-time scan:
      // a sync scan here would already have failed open to the empty set)…
      expect(read()).toEqual(new Set(['session-frozen', 'frozen']))
      // …and the background refresh lands the fail-open answer (① 语义不变).
      await refreshed
      expect(read()).toEqual(new Set())
    } finally {
      cleanup()
    }
  })
})
