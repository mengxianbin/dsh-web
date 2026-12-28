/**
 * auto-freeze-restore-1228 施工判据 specs —— 托管冻结恢复（归因 running 读面 +
 * 接回 auto-freeze 腿, 判据源 = 用户 2026-12-28 原话「要下线的是 FSM, 不是
 * 已经从 FSM 分离出去的冻结功能」）:
 *
 *  · 判据② 红拍打通: 夹具构造「free<800M ∧ running 读面健康」经
 *    `refreshAndTick`（生产刷新路径）→ 账上 `action=stop-red` 行
 *    （全史 0 → ≥1）；running 面空 → `stop-red-skip=no-running` 同路径留痕;
 *  · 归因修复回归（refreshAndTick 分腿 fail-open）: 一腿抛错（session.query
 *    HTTP 503 形态）不再丢弃另一腿的新鲜结果 —— loadRunning 照常落地、红拍照出
 *    stop-red（旧 all-or-nothing catch 会把两者一起丢掉 = skip=no-running 全史）;
 *  · 判据③ 自动冻腿恢复: below-enter 持续满轴 → 每拍头 1（D4）冻结 eligible
 *    running 会话（`freezeSide.freeze` 写入 + `frozen` 读数）；深线阀 D5
 *    （free < 400M）当拍绕轴全冻；豁免矩阵（control=human / 停轮 / 已冻 /
 *    写入·git grace）零写入;
 *  · 判据③ 阈值常量钉死: ENTER 800M / WAKE 1600M / DEEP 400M / 轴 30s =
 *    `git diff` 零改的运行时同值;
 *  · freezeOrder / isFreezeEligible 恢复面单测: 豁免矩阵（含读口缺席 =
 *    不可冻 fail toward 保护, 无第二类源）+ §6.6.3 序（持闸者 → 足迹降序 →
 *    taskRef 平局）。
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — memory
 * thresholds have no user role (bdd-title would be fiction); bodies are
 * seed → act → assert (corpus style), same header convention as tier1-stop.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TIME_AXIS_MS,
  DEEP_LINE_BYTES,
  ENTER_LINE_BYTES,
  MemFloorWatcher,
  WAKE_LINE_BYTES,
} from '../src/host/mem-floor-watcher.ts'
import { RECLAIM_AUDIT_NAME } from '../src/host/reclaim-audit.ts'
import { TIER1_SIGNAL_NAME } from '../src/host/tier1-signal.ts'
import { freezeOrder, isFreezeEligible } from '../src/host/freeze-order.ts'
import type { FreezeOrderContext, FreezeRow } from '../src/host/freeze-order.ts'
import { makeFakeFreezeSide } from './freeze-side-fixture.ts'
import type { FakeFreezeSide } from './freeze-side-fixture.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const TOTAL = 16 * GB
const HEALTHY = 4 * GB // ≥ 1600M 唤醒线
const BELOW = 799 * MB // < 800M 硬地板（越线当拍 = 红）
const DEEP = DEEP_LINE_BYTES - 1 // < 400M 深线阀（当拍绕轴）
const TIME_AXIS_MS = DEFAULT_TIME_AXIS_MS

let dir: string
let signalPath: string
let free: number
let now: number

/** The seams this suite injects (loaders feed `refreshAndTick`, like the plugin wiring). */
interface WatcherSeams {
  cancelRunning?: (sessionIds: readonly string[]) => void
  loadRunning?: () => Promise<ReadonlySet<string>>
  loadNativeRows?: () => Promise<readonly FreezeRow[]>
  readOrderContext?: () => FreezeOrderContext
  freezeSide?: FakeFreezeSide
}

function makeWatcher(seams: WatcherSeams = {}): MemFloorWatcher {
  return new MemFloorWatcher({
    dshHome: dir,
    readFreeMem: () => free,
    readTotalMem: () => TOTAL,
    now: () => now,
    tier1SignalPath: signalPath,
    ...seams,
  })
}

/** §5.4 审计行全文读（红腿判据读口, 同 tier1-stop）。 */
function readAudit(): Record<string, unknown>[] {
  return readFileSync(join(dir, RECLAIM_AUDIT_NAME), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'auto-freeze-restore-'))
  signalPath = join(dir, TIER1_SIGNAL_NAME)
  free = HEALTHY
  now = 1_700_000_000_000
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('running 读面 → 红拍（判据② + 归因修复回归, refreshAndTick 生产路径）', () => {
  it('running 读面健康 → 当拍 cancel + 账上 action=stop-red（targets=读面行）', async () => {
    free = BELOW
    const cancel = vi.fn()
    const watcher = makeWatcher({
      cancelRunning: cancel,
      loadRunning: async () => new Set(['s-run']),
      loadNativeRows: async () => [],
    })

    await watcher.refreshAndTick() // 红 = 越 800M 当拍即红（轴未满也 cancel）

    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith(['s-run'])
    const rows = readAudit()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'stop-red',
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier1-red',
      freeMb: 799,
      targets: ['s-run'],
    })
  })

  it('running 面空 → fail-open 留 stop-red-skip=no-running（同刷新路径）', async () => {
    free = BELOW
    const cancel = vi.fn()
    const watcher = makeWatcher({
      cancelRunning: cancel,
      loadRunning: async () => new Set(),
      loadNativeRows: async () => [],
    })

    await watcher.refreshAndTick()

    expect(cancel).not.toHaveBeenCalled()
    expect(readAudit()[0]).toMatchObject({ action: 'stop-red-skip', detail: 'skip=no-running', targets: [] })
  })

  it('归因修复回归: loadNativeRows 抛错不丢 loadRunning 新鲜结果 → 红拍照出 stop-red', async () => {
    free = BELOW
    const cancel = vi.fn()
    const watcher = makeWatcher({
      cancelRunning: cancel,
      loadRunning: async () => new Set(['s-run']),
      loadNativeRows: async () => {
        throw new Error('session.query HTTP 503')
      },
    })

    await watcher.refreshAndTick() // 旧 all-or-nothing catch: 两腿一起丢 → skip=no-running

    expect(cancel).toHaveBeenCalledWith(['s-run'])
    const stopRed = readAudit().filter((row) => row.action === 'stop-red')
    expect(stopRed).toHaveLength(1)
    expect(stopRed[0]).toMatchObject({ freeMb: 799, targets: ['s-run'] })
  })
})

describe('托管自动冻结腿恢复（判据③, freezeOrder → freezeSide.freeze 写入 + frozen 读数）', () => {
  it('below-enter 持续满轴 → 每拍头 1 冻结 eligible running 会话（D4）', async () => {
    free = BELOW
    const fake = makeFakeFreezeSide()
    fake.state.set('s-a', { control: 'auto', frozen: null })
    fake.state.set('s-b', { control: 'auto', frozen: null })
    const watcher = makeWatcher({
      freezeSide: fake,
      loadRunning: async () => new Set(['s-a', 's-b']),
      loadNativeRows: async () => [
        { taskRef: 't-a', sessionId: 's-a' },
        { taskRef: 't-b', sessionId: 's-b' },
      ],
    })

    await watcher.refreshAndTick() // 轴未满 → 只报数、零写入
    expect(fake.freezeCalls).toHaveLength(0)

    now += TIME_AXIS_MS
    const first = watcher.tick()
    expect(first.frozen).toEqual(['t-a']) // §6.6.3 序: 无持闸者/足迹同 0 → taskRef 平局
    expect(fake.freezeCalls).toHaveLength(1)
    expect(fake.freezeCalls[0]).toMatchObject({ sessionId: 's-a', actor: 'mem-reclaim' })
    expect(fake.freezeCalls[0]?.reason).toContain('内存让路')
    expect(fake.state.get('s-a')?.frozen).toMatchObject({ mode: 'frozen', by: 'mem-reclaim' })

    now += TIME_AXIS_MS
    const second = watcher.tick()
    expect(second.frozen).toEqual(['t-b']) // D4 每拍头 1: 第二拍轮到第二行
    expect(fake.freezeCalls).toHaveLength(2)
    expect(fake.state.get('s-b')?.frozen).not.toBeNull()
  })

  it('深线阀 D5（free < 400M）→ 第一拍绕轴全冻, reason 带「深线阀」', async () => {
    free = DEEP
    const fake = makeFakeFreezeSide()
    fake.state.set('s-a', { control: 'auto', frozen: null })
    fake.state.set('s-b', { control: 'auto', frozen: null })
    const watcher = makeWatcher({
      freezeSide: fake,
      loadRunning: async () => new Set(['s-a', 's-b']),
      loadNativeRows: async () => [
        { taskRef: 't-a', sessionId: 's-a' },
        { taskRef: 't-b', sessionId: 's-b' },
      ],
    })

    await watcher.refreshAndTick() // 无轴等待：当拍全冻

    expect(fake.freezeCalls.map((call) => call.sessionId)).toEqual(['s-a', 's-b'])
    expect(fake.freezeCalls[0]?.reason).toContain('深线阀')
    expect(fake.freezeCalls.every((call) => call.actor === 'mem-reclaim')).toBe(true)
  })

  it('豁免矩阵: control=human / 停轮 / 已冻 / grace → 只冻 eligible 行', async () => {
    free = BELOW
    const fake = makeFakeFreezeSide()
    fake.state.set('s-human', { control: 'human', frozen: null })
    fake.state.set('s-frozen', { control: 'auto', frozen: { mode: 'frozen', reason: '人冻', by: 'web-ui' } })
    fake.state.set('s-idle', { control: 'auto', frozen: null })
    fake.state.set('s-grace', { control: 'auto', frozen: null })
    fake.state.set('s-ok', { control: 'auto', frozen: null })
    const running = new Set(['s-human', 's-frozen', 's-grace', 's-ok']) // s-idle 不在 running 面
    const watcher = makeWatcher({
      freezeSide: fake,
      readOrderContext: () => ({
        holderSessionId: null,
        footprint: new Map(),
        running,
        grace: new Set(['s-grace']),
      }),
      loadNativeRows: async () => [
        { taskRef: 't-human', sessionId: 's-human' },
        { taskRef: 't-frozen', sessionId: 's-frozen' },
        { taskRef: 't-idle', sessionId: 's-idle' },
        { taskRef: 't-grace', sessionId: 's-grace' },
        { taskRef: 't-ok', sessionId: 's-ok' },
      ],
    })

    await watcher.refreshAndTick() // 轴未满 → 零冻结
    expect(fake.freezeCalls).toHaveLength(0)

    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.frozen).toEqual(['t-ok'])
    expect(fake.freezeCalls).toHaveLength(1)
    expect(fake.freezeCalls[0]).toMatchObject({ sessionId: 's-ok', actor: 'mem-reclaim' })
    expect(fake.state.get('s-ok')?.frozen).not.toBeNull()
    expect(fake.state.get('s-human')?.frozen).toBeNull()
    expect(fake.state.get('s-idle')?.frozen).toBeNull()
    expect(fake.state.get('s-grace')?.frozen).toBeNull()
  })
})

describe('阈值常量（判据③: git diff 零改的运行时同值）', () => {
  it('ENTER 800M / WAKE 1600M / DEEP 400M / 时间轴 30s', () => {
    expect(ENTER_LINE_BYTES).toBe(800 * MB)
    expect(WAKE_LINE_BYTES).toBe(1600 * MB)
    expect(DEEP_LINE_BYTES).toBe(400 * MB)
    expect(DEFAULT_TIME_AXIS_MS).toBe(30_000)
  })
})

describe('freezeOrder / isFreezeEligible 恢复面（豁免矩阵 + §6.6.3 序）', () => {
  const ctxWith = (over: Partial<FreezeOrderContext>): FreezeOrderContext => ({
    holderSessionId: null,
    footprint: new Map(),
    running: new Set(),
    grace: new Set(),
    ...over,
  })
  const auto: FreezeOrderContext['sessionControl'] = () => 'auto'
  const notFrozen: FreezeOrderContext['sessionFrozen'] = () => null

  it('读口缺席 = 不可冻（fail toward 保护, 不自立第二类源）', () => {
    expect(isFreezeEligible({ taskRef: 't-1', sessionId: 's-1' }, ctxWith({ running: new Set(['s-1']) }))).toBe(false)
  })

  it('running + auto + 未冻 + 非 grace → 可冻', () => {
    expect(
      isFreezeEligible({ taskRef: 't-1', sessionId: 's-1' }, ctxWith({
        running: new Set(['s-1']),
        sessionControl: auto,
        sessionFrozen: notFrozen,
      })),
    ).toBe(true)
  })

  it('豁免五路: 无绑定会话 / 停轮 / human / 已冻 / grace → 全 false', () => {
    const ctx = ctxWith({
      running: new Set(['s-1', 's-2', 's-3', 's-4']),
      sessionControl: (sessionId) => (sessionId === 's-2' ? 'human' : 'auto'),
      sessionFrozen: (sessionId) => (sessionId === 's-3' ? { mode: 'frozen', reason: 'x' } : null),
      grace: new Set(['s-4']),
    })
    expect(isFreezeEligible({ taskRef: 't-0', sessionId: '' }, ctx)).toBe(false) // 无绑定会话
    expect(isFreezeEligible({ taskRef: 't-1', sessionId: 's-idle' }, ctx)).toBe(false) // 停轮（1216 甲案）
    expect(isFreezeEligible({ taskRef: 't-2', sessionId: 's-2' }, ctx)).toBe(false) // control=human
    expect(isFreezeEligible({ taskRef: 't-3', sessionId: 's-3' }, ctx)).toBe(false) // 已冻
    expect(isFreezeEligible({ taskRef: 't-4', sessionId: 's-4' }, ctx)).toBe(false) // 写入·git grace
  })

  it('冻结序: 持闸者 → 足迹降序 → taskRef 平局; 过滤段出局', () => {
    const rows: FreezeRow[] = [
      { taskRef: 't-small', sessionId: 's-small' },
      { taskRef: 't-holder', sessionId: 's-holder' },
      { taskRef: 't-big', sessionId: 's-big' },
      { taskRef: 't-idle', sessionId: 's-idle' },
    ]
    const ordered = freezeOrder(rows, ctxWith({
      holderSessionId: 's-holder',
      footprint: new Map([
        ['s-big', 500],
        ['s-small', 100],
      ]),
      running: new Set(['s-holder', 's-big', 's-small']),
      sessionControl: auto,
      sessionFrozen: notFrozen,
    }))
    expect(ordered.map((row) => row.taskRef)).toEqual(['t-holder', 't-big', 't-small'])
  })
})
