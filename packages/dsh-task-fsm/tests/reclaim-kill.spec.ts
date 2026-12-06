/**
 * 档2 kill fixtures (freeze-phase3-1202 · design §6.6.6/§6.6.7 step 6):
 * 自账池 (#15) / #4 白名单分区 / 每拍 1 杀 + D12 下一拍回读 / D7 K=3 停手
 * 升级（板验收 ④ kill-budget fixture）/ 档1 前置合取 / 回线复位。
 *
 * Isolation discipline (已排除#15 同课): every seat — metrics, history
 * (`env.LOCALAPPDATA`), signal — is pinned to a per-test tmp dir, and
 * `killPid` / `isAlive` are always injected: zero real taskkill, zero real
 * process probes, zero writes outside tmp.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  collectKillPool,
  reclaimKillTick,
  EMPTY_KILL_STATE,
  KILL_BUDGET,
  type KillTickInput,
  type KillTickResult,
} from '../src/host/reclaim-kill.ts'
import type { ReclaimAuditEntry } from '../src/host/reclaim-audit.ts'

const MB = 1024 * 1024
const NOW = Date.parse('2026-12-02T12:00:30.000Z')
const ENTER = 800 * MB

interface Fixture {
  dshHome: string
  env: NodeJS.ProcessEnv
  signal: string
  history: string
  audit: string
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'reclaim-kill-'))
  const dshHome = join(root, 'dsh')
  mkdirSync(dshHome, { recursive: true })
  const gateDir = join(root, 'appdata', 'dsh-heavy-io-gate')
  mkdirSync(gateDir, { recursive: true })
  return {
    dshHome,
    env: { LOCALAPPDATA: join(root, 'appdata') },
    signal: join(gateDir, 'tier1-hold'),
    history: join(gateDir, 'history.log'),
    audit: join(dshHome, 'mem-reclaim-audit.jsonl'),
  }
}

const metric = (pid: number, cmd: string, peakWS_MB: number, heldMs: number): Record<string, unknown> => ({
  ts: new Date(NOW - heldMs).toISOString(), pid, cmd, heldMs, peakWS_MB,
})
const acquire = (pid: number, cmd: string, agoMs: number): string =>
  `${new Date(NOW - agoMs).toISOString()} acquire pid=${pid} cmd=${cmd}`
const release = (pid: number): string => `${new Date(NOW).toISOString()} release pid=${pid} heldMs=60000`

function writeMetrics(f: Fixture, rows: readonly Record<string, unknown>[]): void {
  writeFileSync(join(f.dshHome, 'gate-run-metrics.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
}
function appendHistory(f: Fixture, lines: readonly string[]): void {
  appendFileSync(f.history, `${lines.join('\n')}\n`, 'utf8')
}
function armSignal(f: Fixture): void {
  writeFileSync(f.signal, `${JSON.stringify({ on: true, zone: 'below-enter' })}\n`, 'utf8')
}
function readAudit(f: Fixture): ReclaimAuditEntry[] {
  if (!existsSync(f.audit)) return []
  return readFileSync(f.audit, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as ReclaimAuditEntry)
}

function makeTick(f: Fixture, over: Partial<KillTickInput> = {}): KillTickInput {
  return {
    free: 500 * MB,
    now: NOW,
    dshHome: f.dshHome,
    env: f.env,
    tier1Path: f.signal,
    zoneHeldMs: 30_000,
    timeAxisMs: 30_000,
    enterLineBytes: ENTER,
    state: EMPTY_KILL_STATE,
    isAlive: () => true,
    killPid: () => true,
    ...over,
  }
}

describe('collectKillPool (自账池, protection #15)', () => {
  it('merges metrics footprint with history live acquires, alive-filtered and attributed', () => {
    const f = makeFixture()
    writeMetrics(f, [
      metric(101, 'pnpm run build', 500, 120_000),
      metric(102, 'git push origin main', 800, 60_000),
      metric(104, 'pnpm run typecheck', 300, 10_000),
    ])
    appendHistory(f, [acquire(103, 'vitest run tests/foo.spec.ts', 60_000), acquire(104, 'pnpm run typecheck', 90_000), release(104)])
    const pool = collectKillPool({
      dshHome: f.dshHome,
      env: f.env,
      now: NOW,
      pidTable: new Map([[101, { sessionId: 'session-aaa', source: 'shell' as const }]]),
      isAlive: (pid) => pid !== 104, // released + dead → filtered
    })
    expect(pool.map((c) => c.pid).sort((a, b) => a - b)).toEqual([101, 102, 103])
    const live = pool.find((c) => c.pid === 103)
    expect(live).toMatchObject({ releaseMB: 0, heldMs: 60_000, cmd: 'vitest run tests/foo.spec.ts' })
    expect(pool.find((c) => c.pid === 101)).toMatchObject({ sessionId: 'session-aaa', releaseMB: 500 })
  })

  it('answers an empty pool when no dsh file names a pid — nothing enumerates processes (#15)', () => {
    const f = makeFixture()
    // isAlive says yes to everything: a process scan would surface pids here.
    expect(collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })).toEqual([])
  })
})

describe('reclaimKillTick (档2)', () => {
  it('kills the auto head once per tick and audits it — the human row is never touched (#4)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000), metric(102, 'git push origin main', 800, 60_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result: KillTickResult = reclaimKillTick(makeTick(f, { killPid }))
    expect(result.killed).toBe(101)
    expect(result.state).toEqual({ streak: 1, escalated: false })
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(killPid).toHaveBeenCalledWith(101) // 102 (git) never reaches the executor
    const audit = readAudit(f)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: 'kill',
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier2-kill',
      targets: ['101'],
      freeMb: 500,
    })
  })

  // ——— intent-before-kill（kill-preaudit-1204）：kill-audit 单账本 pending→outcome 成对 ———
  interface KillAuditRow {
    ts: string
    actor: string
    pid: number
    creation_ft: number
    name: string
    cmd: string
    reason: string
    outcome: string
    detail?: string
  }
  const readKillAudit = (seat: string): KillAuditRow[] =>
    existsSync(seat)
      ? readFileSync(seat, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as KillAuditRow)
      : []

  it('writes the pending intent row before the executor runs and closes it with an outcome (kill-preaudit-1204)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const seat = join(f.dshHome, 'kill-audit.log')
    let atKill: KillAuditRow[] = []
    const killPid = vi.fn(() => {
      atKill = readKillAudit(seat) // 回读：executor 落地时刻账本已有什么
      return true
    })
    const result = reclaimKillTick(makeTick(f, { killPid, killAuditPath: seat }))
    expect(result.killed).toBe(101)
    // 先写后杀：taskkill 落地时 pending 意图行已在场
    const pendingAtKill = atKill.filter((row) => row.outcome === 'pending' && row.pid === 101)
    expect(pendingAtKill).toHaveLength(1)
    expect(pendingAtKill[0]).toMatchObject({
      actor: 'reclaim-kill',
      reason: 'mem-reclaim:hard-floor',
      creation_ft: 0,
      cmd: 'pnpm run build',
    })
    // 杀后补 outcome 成对（pending 先于 killed，同 actor+pid）
    const rows = readKillAudit(seat)
    const pendingIdx = rows.findIndex((row) => row.outcome === 'pending' && row.pid === 101)
    const killedIdx = rows.findIndex((row) => row.outcome === 'killed' && row.pid === 101)
    expect(pendingIdx).toBeGreaterThanOrEqual(0)
    expect(killedIdx).toBeGreaterThan(pendingIdx)
    expect(rows[killedIdx]).toMatchObject({ actor: 'reclaim-kill', pid: 101, outcome: 'killed' })
  })

  it('a failed kill still leaves the intent row — pending → kill-failed pair (反例: 杀失败零账被破)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const seat = join(f.dshHome, 'kill-audit.log')
    const result = reclaimKillTick(makeTick(f, { killPid: () => false, killAuditPath: seat }))
    expect(result.killed).toBe(101) // 失败照耗预算（语义零改）
    const rows = readKillAudit(seat)
    expect(rows.filter((row) => row.outcome === 'pending')).toHaveLength(1)
    expect(rows.filter((row) => row.outcome === 'kill-failed')).toHaveLength(1)
  })

  it('an unwritable audit seat never blocks the kill (fail-open)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    // 父目录不存在 → appendFileSync ENOENT → recordKillIntent/Outcome 吞掉
    const seat = join(f.dshHome, 'no-such-dir', 'kill-audit.log')
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid, killAuditPath: seat }))
    expect(result.killed).toBe(101)
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(existsSync(seat)).toBe(false)
  })

  it('no seat passed → zero kill-audit writes (tests stay write-free by default)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const seat = join(f.dshHome, 'kill-audit.log')
    reclaimKillTick(makeTick(f, { killPid: () => true, killAuditPath: null }))
    expect(existsSync(seat)).toBe(false)
  })

  it('three kills with no recovery → the 4th tick stops and escalates (D7 · acceptance ④)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000), metric(102, 'git push origin main', 800, 60_000)])
    appendHistory(f, [acquire(103, 'vitest run tests/foo.spec.ts', 60_000)])
    armSignal(f)
    const dead = new Set<number>()
    const killPid = vi.fn((pid: number): boolean => {
      if (pid === 101) {
        dead.add(101) // 第 1 杀成功 → 死（下拍起出池）
        return true
      }
      return false // 103 杀不动（taskkill 失败）→ 预算照耗（停手判据 = 拍数非成败）
    })
    const isAlive = (pid: number): boolean => !dead.has(pid)

    const t1 = reclaimKillTick(makeTick(f, { killPid, isAlive }))
    expect(t1).toMatchObject({ killed: 101, state: { streak: 1, escalated: false } })
    const t2 = reclaimKillTick(makeTick(f, { killPid, isAlive, state: t1.state }))
    expect(t2).toMatchObject({ killed: 103, state: { streak: 2, escalated: false } })
    const t3 = reclaimKillTick(makeTick(f, { killPid, isAlive, state: t2.state }))
    expect(t3).toMatchObject({ killed: 103, state: { streak: 3, escalated: false } })
    // 4th below-enter observation still < enter line = 水位未回 evidence → stop.
    const t4 = reclaimKillTick(makeTick(f, { killPid, isAlive, state: t3.state }))
    expect(t4).toMatchObject({ killed: null, escalated: true, state: { streak: KILL_BUDGET, escalated: true } })
    const t5 = reclaimKillTick(makeTick(f, { killPid, isAlive, state: t4.state }))
    expect(t5).toMatchObject({ killed: null, escalated: true })
    expect(killPid).toHaveBeenCalledTimes(3) // no 4th attempt — 停手归人

    const audit = readAudit(f)
    expect(audit.filter((entry) => entry.action === 'kill')).toHaveLength(3)
    expect(audit.filter((entry) => entry.action === 'escalate')).toHaveLength(1)
    expect(audit.find((entry) => entry.action === 'escalate')).toMatchObject({ reason: 'mem-reclaim:hard-floor', tier: 'tier2-kill' })
  })

  it('does not arm without the tier1 signal (档1 已生效是档2 的前置)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid })) // signal file never written
    expect(result).toEqual({ state: EMPTY_KILL_STATE, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([])
  })

  it('does not arm before the time axis holds (D12 与冻结同轴)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid, zoneHeldMs: 10_000 }))
    expect(result.killed).toBeNull()
    expect(killPid).not.toHaveBeenCalled()
  })

  it('crossing back ≥ enter line resets the budget (回线即复位)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid, free: 900 * MB, state: { streak: 2, escalated: false } }))
    expect(result).toEqual({ state: EMPTY_KILL_STATE, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([])
  })

  it('stays silent once escalated (no audit spam, no attempts)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid, state: { streak: KILL_BUDGET, escalated: true } }))
    expect(result).toEqual({ state: { streak: KILL_BUDGET, escalated: true }, killed: null, escalated: true })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([])
  })

  it('a human-only pool never gets killed (#4)', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(102, 'git push origin main', 800, 60_000), metric(105, 'gh pr create --fill', 400, 30_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid }))
    expect(result).toEqual({ state: EMPTY_KILL_STATE, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([]) // no attempt → budget untouched, no line
  })

  it('falls to the next candidate when the head pid is already dead', () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000), metric(104, 'pnpm run typecheck', 300, 10_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = reclaimKillTick(makeTick(f, { killPid, isAlive: (pid) => pid === 104 }))
    expect(result.killed).toBe(104)
    expect(killPid).toHaveBeenCalledWith(104)
  })
})
