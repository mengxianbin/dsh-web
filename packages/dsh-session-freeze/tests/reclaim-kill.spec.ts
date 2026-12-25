/**
 * 档2 kill fixtures (freeze-phase3-1202 · design §6.6.6/§6.6.7 step 6):
 * 自账池 (#15) / #4 白名单分区 / 每拍 1 杀 + D12 下一拍回读 / D7 K=3 停手
 * 升级（板验收 ④ kill-budget fixture）/ 档1 前置合取 / 回线复位。
 *
 * Isolation discipline (已排除#15 同课): every seat — metrics, history
 * (`env.LOCALAPPDATA`), signal — is pinned to a per-test tmp dir, and
 * `killPid` / `isAlive` / `readIdentity` are always injected: zero real
 * taskkill, zero real process probes, zero writes outside tmp.
 *
 * Identity fixtures (kill-pool-identity-1204): `f.live` is the seam's answer —
 * the 自账 write registers pid → {creationFt, cmdline}, so a normal candidate
 * reads back identical identity twice (killed), and a test can swap that entry
 * to forge a recycled pid (creation / cmdline disagree → 剔池留痕不杀).
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  collectKillPool,
  cmdlineSnapshotMatches,
  interpretIdentitySpawn,
  reclaimKillTick,
  relocateRecordedTarget,
  verifyCandidateIdentity,
  EMPTY_KILL_STATE,
  KILL_BUDGET,
  type KillTickInput,
  type KillTickResult,
  type PidIdentity,
  type ProcessRow,
} from '../src/host/reclaim-kill.ts'
import type { ReclaimAuditEntry } from '../src/host/reclaim-audit.ts'

const MB = 1024 * 1024
const NOW = Date.parse('2026-12-02T12:00:30.000Z')
const ENTER = 800 * MB

/** FILETIME-shaped value per pid (kill-audit `creation_ft` 同型; 超 double 尾数, ulp=32 — 夹具差量取 ≥4096). */
const FT = (pid: number): number => 134_000_000_000_000_000 + pid * 1_000

interface LiveEntry {
  creationFt: number
  cmdline: string
}

interface Fixture {
  dshHome: string
  env: NodeJS.ProcessEnv
  signal: string
  history: string
  audit: string
  /** What the identity source answers for a pid (forged = pid-reuse fixture). */
  live: Map<number, LiveEntry>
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
    live: new Map(),
  }
}

const metric = (pid: number, cmd: string, peakWS_MB: number, heldMs: number): Record<string, unknown> => ({
  ts: new Date(NOW - heldMs).toISOString(), pid, cmd, heldMs, peakWS_MB,
})
const acquire = (pid: number, cmd: string, agoMs: number): string =>
  `${new Date(NOW - agoMs).toISOString()} acquire pid=${pid} cmd=${cmd}`
const release = (pid: number): string => `${new Date(NOW).toISOString()} release pid=${pid} heldMs=60000`
/** 闸历史里的「正排队证据」行（waiting / tier1-hold），供排队中候选不入池用例拼 history。 */
const queuedWait = (pid: number, cmd: string, agoMs: number): string =>
  `${new Date(NOW - agoMs).toISOString()} waiting pid=${pid} waitedMs=60000 holderPid=none cmd=${cmd}`
const queuedHold = (pid: number, cmd: string, agoMs: number): string =>
  `${new Date(NOW - agoMs).toISOString()} tier1-hold pid=${pid} waitedMs=60000 cmd=${cmd}`

/** 自账写入同时登记「该进程的身份」——正常情况两读必然一致。 */
function rememberLive(f: Fixture, pid: number, cmd: string): void {
  if (!f.live.has(pid)) f.live.set(pid, { creationFt: FT(pid), cmdline: cmd })
}

function writeMetrics(f: Fixture, rows: readonly Record<string, unknown>[]): void {
  writeFileSync(join(f.dshHome, 'gate-run-metrics.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
  for (const row of rows) {
    if (typeof row.pid === 'number' && typeof row.cmd === 'string') rememberLive(f, row.pid, row.cmd)
  }
}
function appendHistory(f: Fixture, lines: readonly string[]): void {
  appendFileSync(f.history, `${lines.join('\n')}\n`, 'utf8')
  for (const line of lines) {
    const head = /^\S+ (\S+) pid=(\d+)/.exec(line)
    const cmdAt = line.lastIndexOf(' cmd=')
    if (head !== null && head[1] === 'acquire' && cmdAt >= 0) rememberLive(f, Number(head[2]), line.slice(cmdAt + 5))
  }
}
function armSignal(f: Fixture): void {
  writeFileSync(f.signal, `${JSON.stringify({ on: true, zone: 'below-enter' })}\n`, 'utf8')
}
function readAudit(f: Fixture): ReclaimAuditEntry[] {
  if (!existsSync(f.audit)) return []
  return readFileSync(f.audit, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as ReclaimAuditEntry)
}

/** Identity seam: one source, one read shape — answered from `f.live`. */
function makeReadIdentity(f: Fixture): (pid: number) => PidIdentity | null {
  return (pid: number): PidIdentity | null => {
    const live = f.live.get(pid)
    return live === undefined ? null : { ...live, source: 'fixture' }
  }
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
    readIdentity: makeReadIdentity(f),
    // B 类重定位 seam：缺省空表 = 回到重定位前行为（既有 39 例语义零改）；
    // 新增夹具按需覆写成「现场进程表」。
    listProcesses: () => [],
    ...over,
  }
}

describe('collectKillPool (自账池, protection #15)', () => {
  it('merges metrics footprint with history live acquires, alive-filtered and attributed', async () => {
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

  it('answers an empty pool when no dsh file names a pid — nothing enumerates processes (#15)', async () => {
    const f = makeFixture()
    // isAlive says yes to everything: a process scan would surface pids here.
    expect(collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })).toEqual([])
  })
})

describe('reclaimKillTick (档2)', () => {
  it('kills the auto head once per tick and audits it — the human row is never touched (#4)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000), metric(102, 'git push origin main', 800, 60_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result: KillTickResult = await reclaimKillTick(makeTick(f, { killPid }))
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

  it('writes the pending intent row before the executor runs and closes it with an outcome (kill-preaudit-1204)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const seat = join(f.dshHome, 'kill-audit.log')
    let atKill: KillAuditRow[] = []
    const killPid = vi.fn(() => {
      atKill = readKillAudit(seat) // 回读：executor 落地时刻账本已有什么
      return true
    })
    const result = await reclaimKillTick(makeTick(f, { killPid, killAuditPath: seat }))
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

  it('a failed kill still leaves the intent row — pending → kill-failed pair (反例: 杀失败零账被破)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const seat = join(f.dshHome, 'kill-audit.log')
    const result = await reclaimKillTick(makeTick(f, { killPid: () => false, killAuditPath: seat }))
    expect(result.killed).toBe(101) // 失败照耗预算（语义零改）
    const rows = readKillAudit(seat)
    expect(rows.filter((row) => row.outcome === 'pending')).toHaveLength(1)
    expect(rows.filter((row) => row.outcome === 'kill-failed')).toHaveLength(1)
  })

  it('an unwritable audit seat never blocks the kill (fail-open)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    // 父目录不存在 → appendFileSync ENOENT → recordKillIntent/Outcome 吞掉
    const seat = join(f.dshHome, 'no-such-dir', 'kill-audit.log')
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, killAuditPath: seat }))
    expect(result.killed).toBe(101)
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(existsSync(seat)).toBe(false)
  })

  it('no seat passed → zero kill-audit writes (tests stay write-free by default)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const seat = join(f.dshHome, 'kill-audit.log')
    await reclaimKillTick(makeTick(f, { killPid: () => true, killAuditPath: null }))
    expect(existsSync(seat)).toBe(false)
  })

  it('three kills with no recovery → the 4th tick stops and escalates (D7 · acceptance ④)', async () => {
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

    const t1 = await reclaimKillTick(makeTick(f, { killPid, isAlive }))
    expect(t1).toMatchObject({ killed: 101, state: { streak: 1, escalated: false } })
    const t2 = await reclaimKillTick(makeTick(f, { killPid, isAlive, state: t1.state }))
    expect(t2).toMatchObject({ killed: 103, state: { streak: 2, escalated: false } })
    const t3 = await reclaimKillTick(makeTick(f, { killPid, isAlive, state: t2.state }))
    expect(t3).toMatchObject({ killed: 103, state: { streak: 3, escalated: false } })
    // 4th below-enter observation still < enter line = 水位未回 evidence → stop.
    const t4 = await reclaimKillTick(makeTick(f, { killPid, isAlive, state: t3.state }))
    expect(t4).toMatchObject({ killed: null, escalated: true, state: { streak: KILL_BUDGET, escalated: true } })
    const t5 = await reclaimKillTick(makeTick(f, { killPid, isAlive, state: t4.state }))
    expect(t5).toMatchObject({ killed: null, escalated: true })
    expect(killPid).toHaveBeenCalledTimes(3) // no 4th attempt — 停手归人

    const audit = readAudit(f)
    expect(audit.filter((entry) => entry.action === 'kill')).toHaveLength(3)
    expect(audit.filter((entry) => entry.action === 'escalate')).toHaveLength(1)
    expect(audit.find((entry) => entry.action === 'escalate')).toMatchObject({ reason: 'mem-reclaim:hard-floor', tier: 'tier2-kill' })
  })

  it('does not arm without the tier1 signal (档1 已生效是档2 的前置)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid })) // signal file never written
    expect(result).toEqual({ state: EMPTY_KILL_STATE, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([])
  })

  it('does not arm before the time axis holds (D12 与冻结同轴)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, zoneHeldMs: 10_000 }))
    expect(result.killed).toBeNull()
    expect(killPid).not.toHaveBeenCalled()
  })

  it('crossing back ≥ enter line resets the budget (回线即复位)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, free: 900 * MB, state: { streak: 2, escalated: false } }))
    expect(result).toEqual({ state: EMPTY_KILL_STATE, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([])
  })

  it('stays silent once escalated (no audit spam, no attempts)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, state: { streak: KILL_BUDGET, escalated: true } }))
    expect(result).toEqual({ state: { streak: KILL_BUDGET, escalated: true }, killed: null, escalated: true })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([])
  })

  it('a human-only pool never gets killed (#4)', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(102, 'git push origin main', 800, 60_000), metric(105, 'gh pr create --fill', 400, 30_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid }))
    expect(result).toEqual({ state: EMPTY_KILL_STATE, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    expect(readAudit(f)).toEqual([]) // no attempt → budget untouched, no line
  })

  it('falls to the next candidate when the head pid is already dead', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000), metric(104, 'pnpm run typecheck', 300, 10_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, isAlive: (pid) => pid === 104 }))
    expect(result.killed).toBe(104)
    expect(killPid).toHaveBeenCalledWith(104)
  })
})

describe('身份闸 kill-pool-identity-1204（creation 同源复读 + cmdline 快照核对）', () => {
  it('正常存活：两读同源一致、cmdline 快照命中 → 照杀（每候选恰读 2 次、零留痕）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const readIdentity = vi.fn(makeReadIdentity(f))
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity }))
    expect(result).toMatchObject({ killed: 101, state: { streak: 1, escalated: false } })
    expect(killPid).toHaveBeenCalledWith(101)
    expect(readIdentity).toHaveBeenCalledTimes(2) // creation 同源复读 = 一候选两读
    expect(readIdentity.mock.calls.map((call) => call[0])).toEqual([101, 101])
    expect(readAudit(f).filter((entry) => entry.action === 'skip-mismatch')).toHaveLength(0)
  })

  it('pid 复用夹具（creation 两读不等）→ 剔出池 + skip-mismatch 留痕，不杀（误杀回归）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 800, 60_000), metric(104, 'pnpm run typecheck', 300, 10_000)])
    armSignal(f)
    let reads = 0
    const readIdentity = (pid: number): PidIdentity | null => {
      const live = f.live.get(pid)
      if (live === undefined) return null
      if (pid !== 101) return { ...live, source: 'fixture' }
      reads += 1
      // 同一 pid 两次读返回不同 creation_ft = 读窗口内 pid 换了主。
      // 增量取 4096：FILETIME(~1.34e17) 超出 double 尾数（ulp=32），+7 会被舍入吸收。
      return { ...live, creationFt: reads % 2 === 1 ? live.creationFt + 4096 : live.creationFt, source: 'fixture' }
    }
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity }))
    expect(result.killed).toBe(104) // 101 被剔，顺位落到 104
    expect(killPid).not.toHaveBeenCalledWith(101)
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(skips[0]).toMatchObject({ targets: ['101'], reason: 'mem-reclaim:hard-floor', tier: 'tier2-kill' })
    expect(String(skips[0].detail)).toContain('creation 复读不等')
  })

  it('pid 复用夹具（自账记的是构建、现进程已是别人，34624 形）→ cmdline 快照不符不杀', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.client.json', 900, 60_000), metric(104, 'pnpm run build', 400, 60_000)])
    // pid 复用后的现实：cmdline 已是无关进程，creation 却在两次读里一致
    f.live.set(101, { creationFt: FT(101) + 7, cmdline: 'C:\\Windows\\System32\\OpenConsole.exe' })
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid }))
    expect(result.killed).toBe(104)
    expect(killPid).not.toHaveBeenCalledWith(101)
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('skip=cmdline-mismatch')
    expect(String(skips[0].detail)).toContain('recorded=tsc -b tsconfig.client.json')
    expect(String(skips[0].detail)).toContain('live=C:\\Windows\\System32\\OpenConsole.exe')
  })

  it('identity 读不到 = fail-closed：不杀、不耗预算、留痕 identity-unreadable', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity: () => null, state: { streak: 2, escalated: false } }))
    expect(result).toEqual({ state: { streak: 2, escalated: false }, killed: null, escalated: false }) // 预算不动
    expect(killPid).not.toHaveBeenCalled()
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('creation 读不到')
  })

  it('两读不同源（source 漂）= creation 复读不可信 → 剔池不杀', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const sources = ['cim', 'ps']
    let reads = 0
    const readIdentity = (): PidIdentity | null => {
      const live = f.live.get(101)
      if (live === undefined) return null
      return { ...live, source: sources[Math.min(reads++, sources.length - 1)] }
    }
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity }))
    expect(result.killed).toBeNull()
    expect(killPid).not.toHaveBeenCalled()
    expect(String(readAudit(f).find((entry) => entry.action === 'skip-mismatch')?.detail)).toContain('两读不同源')
  })

  it('池准入面不因身份闸变形：collectKillPool 仍只按自账 + isAlive 出池，身份核在杀前', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    f.live.set(101, { creationFt: FT(101) + 7, cmdline: 'C:\\Windows\\System32\\OpenConsole.exe' }) // 身份不符
    const pool = collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })
    expect(pool.map((candidate) => candidate.pid)).toEqual([101])
    armSignal(f)
    const killPid = vi.fn(() => true)
    expect((await reclaimKillTick(makeTick(f, { killPid }))).killed).toBeNull() // 但杀前被剔
    expect(killPid).not.toHaveBeenCalled()
  })

  it('cmdline 快照核对：节点头匹配放行正常行，无快照/读不到 → 不放行', async () => {
    expect(cmdlineSnapshotMatches('tsc -b tsconfig.client.json round 1', 'C:\\node.exe C:\\tsc.js -b tsconfig.client.json')).toBe(true)
    expect(cmdlineSnapshotMatches('pnpm run build', 'C:\\Program Files\\nodejs\\pnpm.CMD run build')).toBe(true)
    expect(cmdlineSnapshotMatches('pnpm run build', 'C:\\Windows\\System32\\OpenConsole.exe')).toBe(false)
    expect(cmdlineSnapshotMatches('', 'C:\\node.exe script.js')).toBe(false) // 无快照可核
    expect(cmdlineSnapshotMatches('pnpm run build', '')).toBe(false) // 读不到 live cmdline
  })

  it('verifyCandidateIdentity 读不到 → identity-unreadable（fail-closed 不杀）', async () => {
    const verdict = await verifyCandidateIdentity(
      { pid: 101, sessionId: null, cmd: 'pnpm run build', releaseMB: 100, heldMs: 1000 },
      () => null,
    )
    expect(verdict).toMatchObject({ ok: false, skip: 'identity-unreadable' })
  })
})

// ——— B 类有效性修（reclaim-skipmismatch-1208）：mismatch → 按自账 cmd 重定位 → 再走一遍同一身份闸 ———
// 事故窗实证（2026-12-08 13:24–13:27Z，28 行 skip = A 23 + B 5）：gate 落账 pid = 作业根进程、
// cmd = 当前子步骤标签 → 根进程自己的 cmdline 永不含快照 → 活着的聚合 tsc 被跳过。
describe('B 类重定位 reclaim-skipmismatch-1208（重定位后再过同一身份闸）', () => {
  const ORCHESTRATOR = 'D:\\Programs\\nodejs\\node.exe --require tsx\\dist\\preflight.cjs scripts/build.ts --scope typecheck'
  const TSC_BODY = 'D:\\Programs\\nodejs\\node.exe C:\\node_modules\\typescript\\bin\\tsc -b tsconfig.host.json'
  const INNOCENT = 'C:\\Windows\\System32\\git.exe push fork master:dsh-local'

  it('活着但快照不符（子步骤标签 vs 作业根进程）→ 重定位到树内真身 → 杀自账根，零 skip 留痕', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.host.json', 900, 60_000)])
    f.live.set(101, { creationFt: FT(101), cmdline: ORCHESTRATOR }) // 快照对不上（B 类形态）
    f.live.set(200, { creationFt: FT(200), cmdline: TSC_BODY }) // 真身 = 根的子进程
    armSignal(f)
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [
      { pid: 101, ppid: 0, cmdline: ORCHESTRATOR },
      { pid: 200, ppid: 101, cmdline: TSC_BODY },
    ])
    const result = await reclaimKillTick(makeTick(f, { killPid, listProcesses }))
    // 杀自账 pid（树杀连带 4.3GB 真身），不是只杀子进程、更不是丢弃
    expect(result).toMatchObject({ killed: 101, state: { streak: 1, escalated: false } })
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(killPid).toHaveBeenCalledWith(101)
    expect(readAudit(f).filter((entry) => entry.action === 'skip-mismatch')).toHaveLength(0)
    expect(readAudit(f)[0]).toMatchObject({ action: 'kill', targets: ['101'] })
    expect(String(readAudit(f)[0].detail)).toContain('cmd=tsc -b tsconfig.host.json')
  })

  it('pid 复用 → 按 cmd 找真身：杀被定位的真身，戴着号的无辜进程零接触', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build:stage-aggregate', 1200, 60_000)])
    f.live.set(101, { creationFt: FT(101) + 7, cmdline: INNOCENT }) // 自账 pid 已换主
    f.live.set(300, { creationFt: FT(300), cmdline: 'C:\\Windows\\System32\\cmd.exe /d /s /c "pnpm run build:stage-aggregate"' })
    armSignal(f)
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [
      { pid: 101, ppid: 0, cmdline: INNOCENT },
      { pid: 300, ppid: 55, cmdline: 'C:\\Windows\\System32\\cmd.exe /d /s /c "pnpm run build:stage-aggregate"' },
    ])
    const result = await reclaimKillTick(makeTick(f, { killPid, listProcesses }))
    expect(result.killed).toBe(300)
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(killPid).toHaveBeenCalledWith(300)
    expect(killPid).not.toHaveBeenCalledWith(101) // 反例判据：不杀被复用的无辜 pid
    const audit = readAudit(f)
    expect(audit.filter((entry) => entry.action === 'skip-mismatch')).toHaveLength(0)
    expect(audit[0]).toMatchObject({ action: 'kill', targets: ['300'] })
    expect(String(audit[0].detail)).toContain('cmd=pnpm run build:stage-aggregate')
  })

  it('A 类（真身已死）→ 重定位 miss → 仍 skip 不误杀，顺位落到下一候选', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.split.client.18.json', 900, 60_000), metric(104, 'pnpm run build', 400, 60_000)])
    f.live.set(101, { creationFt: FT(101) + 7, cmdline: INNOCENT }) // 12-05 的 tsc 早死，pid 被 git 复用
    armSignal(f)
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [{ pid: 101, ppid: 0, cmdline: INNOCENT }])
    const result = await reclaimKillTick(makeTick(f, { killPid, listProcesses }))
    expect(result.killed).toBe(104)
    expect(killPid).not.toHaveBeenCalledWith(101)
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('skip=cmdline-mismatch')
    expect(String(skips[0].detail)).toContain('relocate=miss') // 真身不在场 = A 类，skip 正确
  })

  it('安全不回退：重定位到的真身过不了身份闸（creation 两读不等）→ 依旧不杀', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.host.json', 900, 60_000), metric(104, 'pnpm run build', 400, 60_000)])
    f.live.set(101, { creationFt: FT(101), cmdline: ORCHESTRATOR })
    f.live.set(200, { creationFt: FT(200), cmdline: TSC_BODY })
    armSignal(f)
    let reads200 = 0
    const readIdentity = (pid: number): PidIdentity | null => {
      const live = f.live.get(pid)
      if (live === undefined) return null
      if (pid !== 200) return { ...live, source: 'fixture' }
      reads200 += 1
      return { ...live, creationFt: reads200 % 2 === 1 ? live.creationFt + 4096 : live.creationFt, source: 'fixture' }
    }
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [
      { pid: 101, ppid: 0, cmdline: ORCHESTRATOR },
      { pid: 200, ppid: 101, cmdline: TSC_BODY },
    ])
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity, listProcesses }))
    expect(result.killed).toBe(104) // 顺位落到闸外候选，101/200 都不杀
    expect(killPid).not.toHaveBeenCalledWith(101)
    expect(killPid).not.toHaveBeenCalledWith(200)
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('relocate=gate-refused(creation-mismatch)')
  })

  it('进程表只在 cmdline-mismatch / identity-unreadable 时才读：正常拍零成本（可用性①②读数）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [])
    const result = await reclaimKillTick(makeTick(f, { killPid: () => true, listProcesses }))
    expect(result.killed).toBe(101)
    expect(listProcesses).not.toHaveBeenCalled()
  })

  it('重定位只认最强腿（全句包含）：head 子串撞车一律拒 → 漏杀不误杀', async () => {
    // 身份闸的弱腿会放行（head=node 命中任意 node 行 / head=tsc 命中 tsconfig），
    // 但重定位可能把执行目标换成一个 dsh 账上没有的 pid → 只认全句包含。
    expect(cmdlineSnapshotMatches('node ./node_modules/vitest/vitest.mjs run foo.spec.ts', 'C:\\node.exe server.js --port 3080')).toBe(true)
    expect(relocateRecordedTarget(
      { pid: 101, sessionId: null, cmd: 'node ./node_modules/vitest/vitest.mjs run foo.spec.ts', releaseMB: 900, heldMs: 1000 },
      [{ pid: 9, ppid: 0, cmdline: 'C:\\node.exe server.js --port 3080' }],
    )).toBeNull()
    expect(cmdlineSnapshotMatches('tsc -b tsconfig.host.json', 'C:\\node.exe scripts\\check-tsconfig.ts')).toBe(true)
    expect(relocateRecordedTarget(
      { pid: 101, sessionId: null, cmd: 'tsc -b tsconfig.host.json', releaseMB: 900, heldMs: 1000 },
      [{ pid: 9, ppid: 0, cmdline: 'C:\\node.exe scripts\\check-tsconfig.ts' }],
    )).toBeNull()
    // 真身整句在场 → 照常命中
    expect(relocateRecordedTarget(
      { pid: 101, sessionId: null, cmd: 'tsc -b tsconfig.host.json', releaseMB: 900, heldMs: 1000 },
      [{ pid: 9, ppid: 0, cmdline: 'C:\\node.exe C:\\typescript\\bin\\tsc -b tsconfig.host.json' }],
    )).toMatchObject({ killPid: 9, locatedPid: 9, inTree: false })
  })

  it('relocateRecordedTarget：树内命中优先（杀自账根）、树外命中取真身、无命中返回 null', async () => {
    const candidate = { pid: 101, sessionId: null, cmd: 'tsc -b tsconfig.host.json', releaseMB: 900, heldMs: 1000 }
    const rows: ProcessRow[] = [
      { pid: 101, ppid: 0, cmdline: ORCHESTRATOR },
      { pid: 102, ppid: 101, cmdline: 'cmd.exe /c echo wrapper' }, // 中间包装层
      { pid: 200, ppid: 102, cmdline: TSC_BODY }, // 深两层的真身（树内）
      { pid: 300, ppid: 55, cmdline: TSC_BODY }, // 树外同款（另一条作业）
    ]
    const inTree = relocateRecordedTarget(candidate, rows)
    expect(inTree).toMatchObject({ killPid: 101, locatedPid: 200, inTree: true })

    const external = relocateRecordedTarget(candidate, rows.filter((row) => row.pid !== 102 && row.pid !== 200))
    expect(external).toMatchObject({ killPid: 300, locatedPid: 300, inTree: false })

    expect(relocateRecordedTarget(candidate, [{ pid: 101, ppid: 0, cmdline: INNOCENT }])).toBeNull() // A 类：真身已死
    expect(relocateRecordedTarget(candidate, [])).toBeNull() // 读不到表 = 不重定位
  })
})

/* ——— 排队中候选不入池（auto-repair linked-build 4b6c0d881 · 2026-12-17）————
 * 事故形 = stage1 放锁后 stage2 在闸里排队 26 分钟，metrics 里的 1857.8MB
 * stage1 树峰被当现值排到杀序头部 → 整树被杀（回收近零、毁 33 分钟在建作业，
 * 信号死亡 → exit=1 → failure-class=unknown 报警）。准入谓词只认「最近一次闸
 * 事件 = waiting / tier1-hold」的正排队证据；live（正持有）与尾内查无照旧。
 */
describe('排队中候选不入池（auto-repair linked-build 4b6c0d881 · 2026-12-17）', () => {
  it('metrics 行 pid 最近事件 = waiting → 不准入池（排队树已解体，陈旧峰值非现值）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(5820, 'pnpm run build:stage-packages', 1857.8, 52_684)])
    appendHistory(f, [
      acquire(5820, 'pnpm run build:stage-packages', 1_800_000),
      release(5820),
      queuedWait(5820, 'pnpm run build:stage-aggregate', 60_000),
    ])
    const pool = collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })
    expect(pool).toEqual([])
  })

  it('最近事件 = tier1-hold（软地板排队信号）→ 同样不准入', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(5820, 'pnpm run build:stage-packages', 1857.8, 52_684)])
    appendHistory(f, [
      acquire(5820, 'pnpm run build:stage-packages', 1_800_000),
      release(5820),
      queuedHold(5820, 'pnpm run build:stage-aggregate', 30_000),
    ])
    const pool = collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })
    expect(pool).toEqual([])
  })

  it('最近事件 = release（无排队证据）→ 照旧准入（谓词只认正证据、不缩面）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    appendHistory(f, [acquire(101, 'pnpm run build', 180_000), release(101)])
    const pool = collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })
    expect(pool.map((c) => c.pid)).toEqual([101])
    expect(pool.find((c) => c.pid === 101)).toMatchObject({ releaseMB: 500, heldMs: 120_000 })
  })

  it('history 尾查无该 pid（滚出尾）→ 照旧准入（保守，不因缺证据缩面）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    const pool = collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })
    expect(pool.map((c) => c.pid)).toEqual([101])
  })

  it('live 持有者（acquire 未 release）→ 照旧准入（树已装配 = 真回收面）', async () => {
    const f = makeFixture()
    appendHistory(f, [acquire(8816, 'scripts/build.ts --scope typecheck', 300_000)])
    const pool = collectKillPool({ dshHome: f.dshHome, env: f.env, now: NOW, isAlive: () => true })
    expect(pool.map((c) => c.pid)).toEqual([8816])
    expect(pool.find((c) => c.pid === 8816)).toMatchObject({ releaseMB: 0, heldMs: 300_000 }) // 无 metrics 行 → 0 → 垫底（既有 safe direction）
  })

  it('事故形回归：queued 大峰(1857.8) + live 无峰(0) → 杀 live、queued 零接触', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(5820, 'pnpm run build:stage-packages', 1857.8, 52_684)])
    appendHistory(f, [
      acquire(5820, 'pnpm run build:stage-packages', 1_800_000),
      release(5820),
      queuedWait(5820, 'pnpm run build:stage-aggregate', 60_000),
      acquire(8816, 'scripts/build.ts --scope typecheck', 300_000),
    ])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, { killPid }))
    expect(result.killed).toBe(8816)
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(killPid).toHaveBeenCalledWith(8816)
    expect(killPid).not.toHaveBeenCalledWith(5820)
  })
})

/* ——— B/C 修（reclaim-skipmismatch-recur-1217，2026-12-17 段三）————
 * 现场读数（两日窗 2374 行 skip）：A 方向 2122（89.4%）/ B 197（8.3%）/
 * C 有活证据 55；relocate 命中 = 1/1537（整句匹配拼不上包装壳）。
 * B 修 = relocationMatch 整句 → head + 路径型参数逐个在场（定位者仍过原闸）；
 * C 修 = C0 null 分桶 cause 进 detail + C1 cmd+进程树双闸（整句最严 ∧ 树内）。
 * A 类（已死 / pid 复用）与 creation-mismatch 继续 fail-closed，零回退。
 */
describe('B/C 修 reclaim-skipmismatch-recur-1217（放宽定位 + cause 遥测 + 双闸降级）', () => {
  const REC = 'vitest run apps/web/tests/steering.e2e.ts'
  /** 作业根：tsx 包装壳，命令行里连 `vitest` 字样都没有 → 整句/放宽都拼不上它。 */
  const ROOT_WRAPPER =
    'D:\\Programs\\nodejs\\node.exe D:\\tools\\tsx\\dist\\preflight.cjs --import file:///D:/tech/m-note/scripts/run.mjs run apps/web/tests/steering.e2e.ts'
  /** 真身：vitest.mjs（head 后缀拆不开整句 `vitest run …`，但路径参数齐 → 只有放宽腿能命中）。 */
  const VITEST_BODY =
    'D:\\Programs\\nodejs\\node.exe D:\\repo\\node_modules\\vitest\\vitest.mjs run apps/web/tests/steering.e2e.ts'
  const INNOCENT = 'C:\\Windows\\System32\\git.exe push fork master:dsh-local'
  const ORCHESTRATOR = 'D:\\Programs\\nodejs\\node.exe --require tsx\\dist\\preflight.cjs scripts/build.ts --scope typecheck'
  const TSC_BODY = 'D:\\Programs\\nodejs\\node.exe C:\\node_modules\\typescript\\bin\\tsc -b tsconfig.host.json'

  it('B 类夹具（活着但快照不符 · 整句拼不上）→ 放宽匹配重定位到树内真身 → 杀自账根、零 skip 留痕', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, REC, 1400, 60_000)])
    f.live.set(101, { creationFt: FT(101), cmdline: ROOT_WRAPPER }) // 包装壳快照对不上（B 类形态）
    f.live.set(200, { creationFt: FT(200), cmdline: VITEST_BODY })
    armSignal(f)
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [
      { pid: 101, ppid: 0, cmdline: ROOT_WRAPPER },
      { pid: 200, ppid: 101, cmdline: VITEST_BODY },
    ])
    const result = await reclaimKillTick(makeTick(f, { killPid, listProcesses }))
    expect(result).toMatchObject({ killed: 101, state: { streak: 1, escalated: false } })
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(killPid).toHaveBeenCalledWith(101) // 树杀连带真身
    expect(readAudit(f).filter((entry) => entry.action === 'skip-mismatch')).toHaveLength(0)
    expect(String(readAudit(f)[0]?.detail)).toContain('cmd=vitest run') // 保留：审计仍是自账 cmd
  })

  it('B 放宽不撤闸：放宽定位到的真身过不了身份闸（creation 两读不等）→ 依旧不杀', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, REC, 1400, 60_000)])
    f.live.set(101, { creationFt: FT(101), cmdline: ROOT_WRAPPER })
    f.live.set(200, { creationFt: FT(200), cmdline: VITEST_BODY })
    armSignal(f)
    let reads200 = 0
    const readIdentity = (pid: number): PidIdentity | null => {
      const live = f.live.get(pid)
      if (live === undefined) return null
      if (pid !== 200) return { ...live, source: 'fixture' }
      reads200 += 1
      // 增量取 4096（FILETIME ulp=32，+7 会被 double 尾数吸收）：两读不等 = 读窗口内换主。
      return { ...live, creationFt: reads200 % 2 === 1 ? live.creationFt + 4096 : live.creationFt, source: 'fixture' }
    }
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [
      { pid: 101, ppid: 0, cmdline: ROOT_WRAPPER },
      { pid: 200, ppid: 101, cmdline: VITEST_BODY },
    ])
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity, listProcesses }))
    expect(result.killed).toBeNull()
    expect(killPid).not.toHaveBeenCalled()
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('relocate=gate-refused(creation-mismatch)')
  })

  it('B 放宽有边界：无路径型参数的标签不放宽（head 撞车仍拒）→ relocate=null 漏杀不误杀', async () => {
    const candidate = { pid: 101, sessionId: null, cmd: 'pnpm run build', releaseMB: 900, heldMs: 1000 }
    expect(relocateRecordedTarget(
      candidate,
      [{ pid: 9, ppid: 0, cmdline: 'C:\\pnpm.CMD run build:other' }],
    )).toBeNull()
    // 有路径参数 + head 在场 → 放宽腿命中（整句拼不上的形态）
    expect(relocateRecordedTarget(
      { ...candidate, cmd: REC },
      [{ pid: 9, ppid: 0, cmdline: VITEST_BODY }],
    )).toMatchObject({ locatedPid: 9, inTree: false })
  })

  it('C0 遥测夹具：identity 读不到的分桶 cause 进 detail（仍 fail-closed 不杀、预算不动）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'pnpm run build', 500, 120_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, {
      killPid,
      readIdentity: () => ({ cause: 'timeout' }),
      listProcesses: () => [],
      state: { streak: 2, escalated: false },
    }))
    expect(result).toEqual({ state: { streak: 2, escalated: false }, killed: null, escalated: false })
    expect(killPid).not.toHaveBeenCalled()
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('creation 读不到')
    expect(String(skips[0].detail)).toContain('cause=timeout')
    expect(String(skips[0].detail)).toContain('relocate=miss') // 表读不到 = 维持原 skip
  })

  it('interpretIdentitySpawn 分桶（纯函数，零子进程）：五种 null 因各归各桶', async () => {
    expect(interpretIdentitySpawn(0, null, '')).toEqual({ cause: 'no-process' })
    expect(interpretIdentitySpawn(0, null, '  \n')).toEqual({ cause: 'no-process' })
    const timedOut = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
    expect(interpretIdentitySpawn(null, timedOut, null)).toEqual({ cause: 'timeout' })
    expect(interpretIdentitySpawn(null, new Error('spawn ENOENT'), null)).toEqual({ cause: 'spawn-fail' })
    expect(interpretIdentitySpawn(1, null, '')).toEqual({ cause: 'script-error' })
    expect(interpretIdentitySpawn(0, null, 'not-json')).toEqual({ cause: 'parse-fail' })
    expect(interpretIdentitySpawn(0, null, '{"creationFt":0,"cmdline":"x"}')).toEqual({ cause: 'creation-unreadable' })
    expect(interpretIdentitySpawn(0, null, '{"creationFt":123,"cmdline":"tsc -b x"}'))
      .toEqual({ creationFt: 123, cmdline: 'tsc -b x', source: 'win32-cim' })
  })

  it('C1 降级闸：creation 读不到 → cmd 整句最严匹配 ∧ 树内双闸成立 → 杀自账 pid（树杀连带真身）', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.host.json', 4300, 60_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [
      { pid: 101, ppid: 0, cmdline: ORCHESTRATOR },
      { pid: 200, ppid: 101, cmdline: TSC_BODY },
    ])
    const result = await reclaimKillTick(makeTick(f, {
      killPid,
      readIdentity: () => ({ cause: 'timeout' }), // 身份读全挂（C0 分桶面）
      listProcesses,
    }))
    expect(result).toMatchObject({ killed: 101, state: { streak: 1, escalated: false } })
    expect(killPid).toHaveBeenCalledTimes(1)
    expect(killPid).toHaveBeenCalledWith(101)
    expect(readAudit(f).filter((entry) => entry.action === 'skip-mismatch')).toHaveLength(0)
    expect(String(readAudit(f)[0]?.detail)).toContain('cmd=tsc -b tsconfig.host.json')
  })

  it('C1 fail-closed 保留（A 形）：身份读不到且表里无整句真身 → relocate=miss 仍 skip 不杀', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.host.json', 4300, 60_000), metric(104, 'pnpm run build', 400, 60_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, {
      killPid,
      readIdentity: (pid) => (pid === 101 ? null : (f.live.get(pid) === undefined ? null : { ...f.live.get(pid)!, source: 'fixture' })),
      listProcesses: () => [{ pid: 101, ppid: 0, cmdline: INNOCENT }], // 真身已死、号被 git 复用
    }))
    expect(result.killed).toBe(104) // 顺位落到闸内候选
    expect(killPid).not.toHaveBeenCalledWith(101)
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('identity-unreadable')
    expect(String(skips[0].detail)).toContain('relocate=miss')
  })

  it('C1 第二把钥匙：整句命中但在自账 pid 树外（号被复用）→ relocate=out-of-tree 依旧不杀', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.host.json', 4300, 60_000)])
    armSignal(f)
    const killPid = vi.fn(() => true)
    const result = await reclaimKillTick(makeTick(f, {
      killPid,
      readIdentity: () => ({ cause: 'no-process' }),
      listProcesses: () => [
        { pid: 101, ppid: 0, cmdline: INNOCENT },
        { pid: 300, ppid: 55, cmdline: TSC_BODY }, // 树外同款（另一条作业）
      ],
    }))
    expect(result.killed).toBeNull()
    expect(killPid).not.toHaveBeenCalled() // 树外 = 不杀（防误杀零回退）
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('relocate=out-of-tree')
  })

  it('C 降级不吞 creation-mismatch：pid 换主面照旧 fail-closed，不进降级腿', async () => {
    const f = makeFixture()
    writeMetrics(f, [metric(101, 'tsc -b tsconfig.host.json', 900, 60_000)])
    armSignal(f)
    let reads = 0
    // 同一 pid 两读 creation 不等 = 读窗口内换主（增量 4096，避开 FILETIME ulp 吸收）
    const readIdentity = (pid: number): PidIdentity | null => {
      const live = f.live.get(pid)
      if (live === undefined) return null
      reads += 1
      return { ...live, creationFt: reads % 2 === 1 ? live.creationFt + 4096 : live.creationFt, source: 'fixture' }
    }
    const killPid = vi.fn(() => true)
    const listProcesses = vi.fn((): readonly ProcessRow[] => [{ pid: 101, ppid: 0, cmdline: TSC_BODY }])
    const result = await reclaimKillTick(makeTick(f, { killPid, readIdentity, listProcesses }))
    expect(result.killed).toBeNull()
    expect(killPid).not.toHaveBeenCalled()
    expect(listProcesses).not.toHaveBeenCalled() // creation-mismatch 不碰进程表（不重定位、不降级）
    const skips = readAudit(f).filter((entry) => entry.action === 'skip-mismatch')
    expect(skips).toHaveLength(1)
    expect(String(skips[0].detail)).toContain('skip=creation-mismatch')
    expect(String(skips[0].detail)).toContain('creation 复读不等')
    expect(String(skips[0].detail)).not.toContain('relocate=') // creation-mismatch 不走重定位/降级
  })
})
