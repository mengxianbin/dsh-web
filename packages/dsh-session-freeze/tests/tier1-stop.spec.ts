/**
 * 档1 Stop specs (Phase-3 施工序 step 5; freeze-reclaim-design-1127 §6.6.6
 * C 案回执 id=`yellow-landing-4`「C」+ 裁定 red-trigger「越 800M 当拍即红」,
 * date 实读 2026-12-02):
 *
 *  · 黄 = the tier-1 signal file lifecycle the harness gate reads at its
 *    stage boundary: below-1600 sustained ≥30s → write; ≥1600 sustained
 *    ≥30s → delete; a zone change resets the axis but NEVER flips the file
 *    early (hysteresis both ways, zero new watcher state);
 *  · 红 = cancel of open turns on the very tick free dips under 800M (no
 *    axis wait), through the injected seam, with the §5.4 audit line
 *    (`mem-reclaim:hard-floor`, targets, freeMb);
 *  · failure directions: no seam / no running / fs trouble all fail open —
 *    and since freeze-tier1-nofire-1217 a no-op red tick is no longer silent:
 *    every red tick appends exactly one line, `stop-red` when the cancel ran
 *    or `stop-red-skip` (detail names the branch) when it did not.
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — a memory
 * threshold has no user role (bdd-title would be the fiction); bodies are
 * seed → act → assert (corpus style), same header convention as the
 * watcher spec.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsmStore } from '../../dsh-task-fsm/src/host/store.ts'
import { DEFAULT_TIME_AXIS_MS, MemFloorWatcher } from '../src/host/mem-floor-watcher.ts'
import type { MemFloorTickInfo } from '../src/host/mem-floor-watcher.ts'
import { RECLAIM_AUDIT_NAME } from '../src/host/reclaim-audit.ts'
import { TIER1_SIGNAL_NAME, reconcileTier1Signal, tier1SignalPath } from '../src/host/tier1-signal.ts'
import type { ScopeDecl, TaskRecord } from '../../dsh-task-fsm/src/core/schema.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const TOTAL = 16 * GB
const HEALTHY = 4 * GB // ≥ 1600M 唤醒线
const MID = 1000 * MB // 800–1600M 中带
const BELOW = 799 * MB // < 800M 硬地板（越线当拍 = 红）
const TIME_AXIS_MS = DEFAULT_TIME_AXIS_MS

let dir: string
let store: FsmStore
let signalPath: string
let free: number
let now: number

function record(taskRef: string, extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    version: 1,
    taskRef,
    scope: 'content/tech/ai/dsh',
    state: 'active',
    queue: 'none',
    attempts: { redisp: 0, autofix: 0 },
    history: [],
    ...extra,
  }
}

function seed(tasks: TaskRecord[]): void {
  const scopes = Object.fromEntries(
    [...new Set(tasks.map((t) => t.scope).filter((s) => s !== ''))]
      .map((s): [string, ScopeDecl] => [s, { intent: '', prio: 'yellow', declaredAt: '2026-11-27T00:00:00.000Z' }]),
  )
  store.save({ version: 1, scopes, tasks: Object.fromEntries(tasks.map((t) => [t.taskRef, t])) })
  const classes = Object.fromEntries(
    tasks.flatMap((t): [string, string][] => (t.session?.id ? [[t.session.id, 'bot-worker']] : [])),
  )
  writeFileSync(
    join(dir, 'session-attention.json'),
    JSON.stringify({
      version: 1,
      sessions: Object.fromEntries(Object.entries(classes).map(([id, cls]) =>
        [id, { class: cls, defaultApplied: true, source: 'dispatch', updatedAt: '' }])),
    }),
    'utf8',
  )
}

interface WatcherExtras {
  cancelRunning?: (sessionIds: readonly string[]) => void
  running?: readonly string[]
}

function makeWatcher(extras: WatcherExtras = {}): MemFloorWatcher {
  const running = new Set(extras.running ?? [])
  return new MemFloorWatcher({
    store,
    dshHome: dir,
    maxRedisp: 3,
    readFreeMem: () => free,
    readTotalMem: () => TOTAL,
    now: () => now,
    tier1SignalPath: signalPath,
    readOrderContext: () => ({
      holderSessionId: null,
      footprint: new Map(),
      running,
      grace: new Set<string>(),
    }),
    ...(extras.cancelRunning === undefined ? {} : { cancelRunning: extras.cancelRunning }),
  })
}

function tickSustained(watcher: MemFloorWatcher): MemFloorTickInfo {
  watcher.tick()
  now += TIME_AXIS_MS
  return watcher.tick()
}

/** §5.4 审计行全文读（档1 红腿零足迹面 freeze-tier1-nofire-1217 的判据读口）。 */
function readAudit(): Record<string, unknown>[] {
  return readFileSync(join(dir, RECLAIM_AUDIT_NAME), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-tier1-'))
  store = new FsmStore(join(dir, 'task-fsm-state.json'))
  signalPath = join(dir, TIER1_SIGNAL_NAME)
  free = HEALTHY
  now = 1_700_000_000_000
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('档1 黄信号（C 案：闸级段边界协作停的写方，§6.6.6 <1600M 30s）', () => {
  it('信号生命周期：健康无文件 → 中带满轴写入 → 越区重数轴不提前删 → 唤醒满轴删除', () => {
    seed([])
    const watcher = makeWatcher()

    // 健康期：唤醒线之上，无文件
    expect(watcher.tick().verdict).toBe('above-wake')
    expect(tickSustained(watcher).woken).toEqual([])
    expect(() => readFileSync(signalPath, 'utf8')).toThrow() // 不存在

    // 中带 <1600M 持续满轴 → 写信号（档1 开启）
    free = MID
    const enterPending = watcher.tick() // 越区重数轴
    expect(enterPending.verdict).toBe('mid-band')
    expect(() => readFileSync(signalPath, 'utf8')).toThrow() // 未满轴不写
    now += TIME_AXIS_MS
    const enterHeld = watcher.tick()
    expect(enterHeld.zoneHeldMs).toBe(TIME_AXIS_MS)
    const written = JSON.parse(readFileSync(signalPath, 'utf8')) as { on: boolean; zone: string; freeMb: number }
    expect(written).toMatchObject({ on: true, zone: 'mid-band', freeMb: 1000 })

    // 继续跌破 800M：轴被重数，但信号保持（滞回 —— 绝不提前删）
    free = BELOW
    expect(watcher.tick().zoneHeldMs).toBe(0)
    expect(() => readFileSync(signalPath, 'utf8')).not.toThrow()

    // 回到唤醒线：轴重数期间信号仍在；满 30s 才删（档1 解除）
    free = HEALTHY
    expect(watcher.tick().zoneHeldMs).toBe(0)
    expect(() => readFileSync(signalPath, 'utf8')).not.toThrow()
    now += TIME_AXIS_MS
    expect(watcher.tick().zoneHeldMs).toBe(TIME_AXIS_MS)
    expect(() => readFileSync(signalPath, 'utf8')).toThrow() // 满轴 → 删除
  })

  it('信号面关闭（tier1SignalPath: null）= 全程零文件', () => {
    seed([])
    const watcher = new MemFloorWatcher({
      store, dshHome: dir, maxRedisp: 3, now: () => now,
      readFreeMem: () => MID, readTotalMem: () => TOTAL, tier1SignalPath: null,
    })
    tickSustained(watcher)
    expect(() => readFileSync(signalPath, 'utf8')).toThrow()
  })

  it('fs 故障 fail-open：信号路径被目录占位 → reconcile 不抛、判 unchanged', () => {
    mkdirSync(signalPath) // 占住路径（写/删都会 EISDIR）
    expect(reconcileTier1Signal({ path: signalPath, zone: 'mid-band', zoneHeldMs: TIME_AXIS_MS, timeAxisMs: TIME_AXIS_MS })).toBe('unchanged')
    expect(reconcileTier1Signal({ path: signalPath, zone: 'above-wake', zoneHeldMs: TIME_AXIS_MS, timeAxisMs: TIME_AXIS_MS })).toBe('unchanged')
    rmSync(signalPath, { recursive: true, force: true })
  })

  it('env 解析：DSH_HEAVY_IO_TIER1 显式座优先，缺 LOCALAPPDATA = null（信号面关闭）', () => {
    expect(tier1SignalPath({ DSH_HEAVY_IO_TIER1: 'D:/x/tier1-hold' })).toBe('D:/x/tier1-hold')
    expect(tier1SignalPath({ LOCALAPPDATA: 'C:/Users/u/AppData/Local' }))
      .toBe(join('C:/Users/u/AppData/Local', 'dsh-heavy-io-gate', TIER1_SIGNAL_NAME))
    expect(tier1SignalPath({})).toBeNull()
  })
})

describe('档1 红 cancel（red-trigger「越 800M 当拍即红」+ §5.4 留痕）', () => {
  it('第一拍（轴未满）就 cancel 在跑会话，并落 mem-reclaim:hard-floor 审计行', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    free = BELOW
    const cancel = vi.fn()
    const watcher = makeWatcher({ cancelRunning: cancel, running: ['s-run', 's-idle-lookalike'] })

    const info = watcher.tick() // 当拍即红：zoneHeldMs = 0 也照 cancel
    expect(info.zoneHeldMs).toBe(0)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith(['s-run', 's-idle-lookalike'])

    const audit = readAudit()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: 'stop-red',
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier1-red',
      freeMb: 799,
      targets: ['s-run', 's-idle-lookalike'],
    })
  })

  it('水位在线上（中带/健康）→ 零 cancel、零审计', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    const cancel = vi.fn()
    const watcher = makeWatcher({ cancelRunning: cancel, running: ['s-run'] })

    free = MID
    tickSustained(watcher)
    free = HEALTHY
    tickSustained(watcher)
    expect(cancel).not.toHaveBeenCalled()
    expect(() => readFileSync(join(dir, RECLAIM_AUDIT_NAME), 'utf8')).toThrow() // 无行
  })

  it('无在跑会话 → 不 cancel，但当拍留一条 stop-red-skip（skip=no-running）', () => {
    seed([])
    free = BELOW
    const cancel = vi.fn()
    makeWatcher({ cancelRunning: cancel, running: [] }).tick()
    expect(cancel).not.toHaveBeenCalled()
    const audit = readAudit()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: 'stop-red-skip',
      tier: 'tier1-red',
      freeMb: 799,
      targets: [],
      detail: 'skip=no-running',
    })
  })

  it('未配置 cancel 缝（降级面）→ 深红照常不抛，留 stop-red-skip（skip=cancel-seam-absent）', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    free = BELOW
    const watcher = makeWatcher({ running: ['s-run'] }) // 无 cancelRunning
    expect(() => watcher.tick()).not.toThrow()
    const audit = readAudit()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'stop-red-skip', detail: 'skip=cancel-seam-absent', targets: [] })
  })

  it('cancel 缝同步抛错 → fail-open 不抛 + stop-red-skip(error=cancel-seam) + 告警按状态去重', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    free = BELOW
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const watcher = makeWatcher({
      running: ['s-run'],
      cancelRunning: () => { throw new Error('origin not bound') },
    })

    expect(() => watcher.tick()).not.toThrow()
    expect(() => watcher.tick()).not.toThrow() // 同状态第二拍：不重复告警

    const audit = readAudit()
    expect(audit).toHaveLength(2) // 每拍恰一条，红腿零足迹面已闭合
    expect(audit[0]).toMatchObject({ action: 'stop-red-skip', detail: 'error=cancel-seam: origin not bound' })
    expect(audit[1]).toMatchObject({ action: 'stop-red-skip', detail: 'error=cancel-seam: origin not bound' })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('读排序数据面抛错 → 与「真没有在跑」分开记（error=read-order-context）', () => {
    seed([])
    free = BELOW
    const watcher = new MemFloorWatcher({
      store,
      dshHome: dir,
      maxRedisp: 3,
      readFreeMem: () => free,
      readTotalMem: () => TOTAL,
      now: () => now,
      tier1SignalPath: signalPath,
      readOrderContext: () => { throw new Error('ledger torn') },
      cancelRunning: vi.fn(),
    })
    expect(() => watcher.tick()).not.toThrow()
    const audit = readAudit()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'stop-red-skip', detail: 'error=read-order-context: ledger torn' })
  })
})
