/**
 * Memory-floor watcher specs (板行判据①–④ + freeze-reclaim-phase2-1127 分期3
 * + Phase-3 细化批 §6.6 验收①③④): fixture-injected memory readings drive the
 * §6.4 dual threshold (below the 800M enter line → the 档2 kill leg, mid-band =
 * dead band, ≥1600M wake line → quota-free wake), each line must be held ≥ the
 * 30s time axis before the watcher acts (anti-jitter), frequency bounds are
 * asserted (period = 10s per D1 拍频, single read sub-ms budget), and the
 * anti-criteria are machine-checked (no subprocess reads, zero E emission,
 * D9/D13 零工作项字段, D10 出生即判 — sort key carries no attempts signal).
 * 醒腿候选 = native 会话行（批4 换源）: 播种经 `loadNativeRows` 注入，先
 * `await watcher.refreshAndTick()` 进缓存，之后同步 `tick()` 读缓存断言。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TIME_AXIS_MS, DEFAULT_WATCH_PERIOD_MS, MemFloorWatcher,
  MIN_WATCH_PERIOD_MS, READ_BUDGET_MS,
} from '../src/host/mem-floor-watcher.ts'
import type { MemFloorTickInfo } from '../src/host/mem-floor-watcher.ts'
import type { FreezeOrderContext, FreezeRow } from '../src/host/freeze-order.ts'
import { TIER1_SIGNAL_NAME } from '../src/host/tier1-signal.ts'
import type { KillState, KillTickInput } from '../src/host/reclaim-kill.ts'
import type { FreezeControl, FrozenState } from '../src/host/freeze-side.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const TOTAL = 16 * GB
const BELOW = 500 * MB // < 800M 进场线
const MID = 1000 * MB // 800–1600M 中带死区
const HEALTHY = 4 * GB // ≥ 1600M 唤醒线
const TIME_AXIS_MS = DEFAULT_TIME_AXIS_MS // 30s（裁定 #17）

let dir: string
let free: number
let now: number
/** Wave 2 读源/写面夹具（freeze-exit-fsm-1203 分期 3）: watcher 唯一的会话侧出口. */
let freezeSide: FakeFreezeSide
/** 醒腿候选（批4 换源）: native 会话行 —— 经 `loadNativeRows` 进 watcher 缓存. */
let nativeRows: FreezeRow[]

/** One wake-candidate seed row: the native row plus its session-side state. */
interface SeedRow {
  readonly taskRef: string
  readonly sessionId: string
  /** 会话侧冻结态（`frozenOf` 单源）；缺席 = 没冻着. */
  readonly frozen?: FrozenState
  /** 会话侧档位；缺席 = 未设值（读口按 `defaultFreezeControl` 单源分档）. */
  readonly control?: FreezeControl
}

/**
 * 播种醒腿候选（批4 换源）: rows land in the `loadNativeRows` loader；带
 * `frozen`/`control` 的会话同步种进会话侧（判据读 `frozenOf`/`controlOf`
 * 单源，⛔ 记录面已随批4退役、这里没有第二个镜像可写）。
 */
function seed(rows: readonly SeedRow[]): void {
  nativeRows = rows.map((row) => ({ taskRef: row.taskRef, sessionId: row.sessionId }))
  for (const row of rows) {
    if (row.frozen === undefined && row.control === undefined) continue
    freezeSide.state.set(row.sessionId, { control: row.control ?? null, frozen: row.frozen ?? null })
  }
}

function makeWatcher(overrides: Partial<ConstructorParameters<typeof MemFloorWatcher>[0]> = {}): MemFloorWatcher {
  return new MemFloorWatcher({
    dshHome: dir,
    freezeSide,
    readFreeMem: () => free,
    readTotalMem: () => TOTAL,
    now: () => now,
    // 档1 信号座钉进本测试 tmp（sustained 测试会写信号——绝不落真机 LOCALAPPDATA）
    tier1SignalPath: join(dir, TIER1_SIGNAL_NAME),
    // 醒腿候选 loader（批4 换源）: 播种的 native 行经 refreshAndTick 进缓存.
    loadNativeRows: async () => nativeRows,
    // 甲案默认（m-note #freeze-running-only-1216, 2026-12-16 只冻结运行中）：
    // 播种行的会话一律视为运行中——候选谓词（停轮豁免）本体的正/负例归
    // freeze-order.spec 与本档 §6.6.3 专例；本档其余用例钉的是水位/时间轴/
    // 排序等机制面，不重述谓词。每 tick 现读 `nativeRows` = 对 re-seed 活。
    readOrderContext: () => orderContext({ running: new Set(nativeRows.map((row) => row.sessionId)) }),
    ...overrides,
  })
}

/**
 * §6.4 时间轴路径: enter the zone through `refreshAndTick()`（同拍播种醒腿
 * 候选缓存）, hold the reading past the 30s axis, tick again — the path where
 * the watcher actually acts (first tick never does).
 */
async function tickSustained(watcher: MemFloorWatcher): Promise<MemFloorTickInfo> {
  await watcher.refreshAndTick()
  now += TIME_AXIS_MS
  return watcher.tick()
}

const WATCHER_SRC = readFileSync(
  fileURLToPath(new URL('../src/host/mem-floor-watcher.ts', import.meta.url)),
  'utf8',
)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-memfloor-'))
  free = HEALTHY
  now = 1_700_000_000_000
  freezeSide = makeFakeFreezeSide()
  nativeRows = []
  // 二值读口 = 生产同构：已存档位胜，未设值按 `defaultFreezeControl` 单源分档
  // （夹具自身同款读口, 类缺省 human/未知 → 非托管 human）——⛔ 夹具不写第二套缺省。
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('双向扳机（判据① 夹具注入假读数，§6.4 双阈值）', () => {
  it('free < 进场线, held ≥30s → 档2 kill 缝进入分支（时间轴未满零动作；frozen 恒空）', async () => {
    seed([])
    free = BELOW
    const seen: MemFloorTickInfo[] = []
    const killTick = vi.fn((input: KillTickInput) => ({
      state: input.state, killed: null, escalated: false,
    }))
    const watcher = makeWatcher({ killTick, onTick: (info) => seen.push(info) })

    await watcher.refreshAndTick() // 进区拍（候选缓存同拍播种）
    expect(seen.at(-1)).toMatchObject({ verdict: 'below-enter', zoneHeldMs: 0, frozen: [] })
    expect(killTick).not.toHaveBeenCalled() // 时间轴未满 → 不动作（防瞬时抖动）

    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.verdict).toBe('below-enter')
    expect(info.zoneHeldMs).toBe(TIME_AXIS_MS)
    expect(info.frozen).toEqual([]) // 自动冻腿退役（ask-l8b-1 甲, 批4）：本分支只剩档2 kill
    expect(killTick).toHaveBeenCalledTimes(1)
  })

  it('中带死区两向零动作（旧冻保持）；唤醒线 held ≥30s 放行 (E4)', async () => {
    seed([{
      taskRef: 't-freeze', sessionId: 'session-a',
      frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' },
      control: 'auto', // 托管机冻显式种档位（夹具类缺省 = human 会挡醒；下同）
    }])
    const watcher = makeWatcher()

    free = BELOW
    await watcher.refreshAndTick() // 进区拍（候选缓存播种；本拍不动作）

    // 中带死区（800–1600M）：新照常旧排队 —— 两向都不动作，冻结保持
    free = MID
    const midPending = watcher.tick() // 越区即重数时间轴
    expect(midPending.verdict).toBe('mid-band')
    now += TIME_AXIS_MS * 10 // 死区里待再久也不动作
    const midHeld = watcher.tick()
    expect(midHeld.verdict).toBe('mid-band')
    expect(midHeld.frozen).toEqual([])
    expect(midHeld.woken).toEqual([])
    expect(freezeSide.frozenOf('session-a')).toMatchObject({ mode: 'frozen' }) // 冻结保持在会话侧（Phase A 判据单源）

    // 唤醒线：时间轴起数 → 满轴才放行
    free = HEALTHY
    const wakePending = watcher.tick()
    expect(wakePending.verdict).toBe('above-wake')
    expect(wakePending.woken).toEqual([])
    expect(freezeSide.frozenOf('session-a')).toMatchObject({ mode: 'frozen' })

    now += TIME_AXIS_MS - 1
    expect(watcher.tick().woken).toEqual([])
    now += 1
    const info = watcher.tick()
    expect(info.verdict).toBe('above-wake')
    expect(info.woken).toEqual(['t-freeze'])

    // 写面单源 = 会话侧清冻（一记整值）；frozen 恒空 = 本拍零冻写。
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 'session-a', frozen: null }])
    expect(freezeSide.frozenOf('session-a')).toBeNull()
    expect(freezeSide.freezeCalls).toHaveLength(0) // 自动冻腿退役：冻结写面零调
  })
})

describe('唤醒边界（⛔ 不动唤醒两触发语义）', () => {
  it('by 来源问（Phase A 取代 cause quota-wait）：机冻 by=mem-reclaim 才醒，非机冻来源不醒', async () => {
    seed([
      { taskRef: 't-mem', sessionId: 's-mem', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-ui', sessionId: 's-ui', frozen: { mode: 'frozen', reason: '人冻', by: 'web-ui' }, control: 'human' },
    ])
    free = HEALTHY
    const watcher = makeWatcher()

    await watcher.refreshAndTick() // 进区拍（候选缓存播种）
    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.verdict).toBe('above-wake')
    expect(info.woken).toEqual(['t-mem'])

    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-mem', frozen: null }])
    expect(freezeSide.frozenOf('s-ui')).toMatchObject({ mode: 'frozen', by: 'web-ui' }) // 人冻仍冻着
  })

  it('读源改道回归：冻结态只信会话侧 —— native 行在列、会话侧冻着的行照常醒（12-15「冻得进醒不出」病灶）', async () => {
    seed([{ taskRef: 't-diverge', sessionId: 's-div', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' }])
    free = HEALTHY
    const watcher = makeWatcher()

    await watcher.refreshAndTick()
    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.woken).toEqual(['t-diverge'])
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-div', frozen: null }])
    expect(freezeSide.frozenOf('s-div')).toBeNull() // 会话侧清冻（权威单源）
  })

  it('native 行在列、会话侧没冻着的行不醒（权威单源，候选行本身唤不醒）', async () => {
    seed([{ taskRef: 't-thawed', sessionId: 's-th' }]) // 冻结态缺席 = `frozenOf` 答 null
    free = HEALTHY
    const watcher = makeWatcher()

    await watcher.refreshAndTick()
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toEqual([])
    expect(freezeSide.setFrozenCalls).toEqual([])
  })

  it('遗留无 by 行按 control 兜底：human（非托管）不被内存线放行、auto（托管）照醒（Phase A 兼容承诺）', async () => {
    seed([
      { taskRef: 't-legacy-ui', sessionId: 's-lui', frozen: { mode: 'frozen', reason: '人冻' }, control: 'human' },
      { taskRef: 't-legacy-mem', sessionId: 's-lmem', frozen: { mode: 'frozen', reason: '内存让路' }, control: 'auto' },
    ])
    free = HEALTHY
    const watcher = makeWatcher()

    await watcher.refreshAndTick()
    now += TIME_AXIS_MS * 2
    const info = watcher.tick()
    expect(info.woken).toEqual(['t-legacy-mem'])
    expect(freezeSide.frozenOf('s-lui')).toMatchObject({ mode: 'frozen' }) // 非托管（human）行仍冻着
  })
})
describe('频率有界（判据③ 代码断言在场 + D1 拍频 10s）', () => {
  it('D1 拍频 10s: period clamps to ≥10s and the constants hold the bound', () => {
    expect(MIN_WATCH_PERIOD_MS).toBe(10_000) // 读数：下限 10_000（30s→10s 裁定 D1）
    expect(DEFAULT_WATCH_PERIOD_MS).toBe(10_000) // 读数：默认 10_000（60s→10s 裁定 D1）
    expect(DEFAULT_WATCH_PERIOD_MS).toBeGreaterThanOrEqual(MIN_WATCH_PERIOD_MS)
    expect(makeWatcher({ periodMs: 5_000 }).periodMs).toBe(MIN_WATCH_PERIOD_MS)
    expect(makeWatcher({ periodMs: 30_000 }).periodMs).toBe(30_000)
    expect(makeWatcher({ periodMs: 120_000 }).periodMs).toBe(120_000)
  })

  it('start() schedules the interval with the clamped period and unrefs it; stop() clears', () => {
    const unref = vi.fn()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
      .mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {})

    const watcher = makeWatcher({ periodMs: 1_000 }) // would-be高频配置 → clamped
    watcher.start()
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000)
    expect(unref).toHaveBeenCalledTimes(1)

    watcher.stop()
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    watcher.stop() // idempotent
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
  })

  it('a single read stays sub-millisecond (real os.freemem path)', () => {
    const watcher = new MemFloorWatcher({ dshHome: dir }) // default readers = os.freemem/totalmem
    watcher.tick()
    expect(watcher.lastReadMs).toBeGreaterThanOrEqual(0)
    expect(watcher.lastReadMs).toBeLessThan(READ_BUDGET_MS)
  })

  it('an over-budget read fails open — no freeze, no wake (反例：读慢了也不砸)', () => {
    seed([{ taskRef: 't-freeze', sessionId: 'session-a' }])
    free = BELOW
    const watcher = makeWatcher({
      readFreeMem: () => {
        const t = performance.now()
        while (performance.now() - t < READ_BUDGET_MS + 2) { /* burn past the budget */ }
        return free
      },
    })
    const info = watcher.tick()
    expect(info.verdict).toBe('anomaly')
    expect(info.detail).toContain('budget')
    expect(info.frozen).toEqual([])
    expect(freezeSide.setFrozenCalls).toEqual([]) // fail-open: 会话侧零写
    expect(freezeSide.frozenOf('session-a')).toBeNull()
  })
})

describe('失败形态 fail-open（判据④ 外部兜底）', () => {
  it('a throwing memory sensor fails open with no freeze', () => {
    seed([{ taskRef: 't-freeze', sessionId: 'session-a' }])
    free = BELOW
    const watcher = makeWatcher({ readFreeMem: () => { throw new Error('sensor down') } })
    const info = watcher.tick()
    expect(info.verdict).toBe('anomaly')
    expect(info.detail).toContain('fail-open')
    expect(freezeSide.frozenOf('session-a')).toBeNull() // fail-open: 会话侧零写
  })

  it('a non-finite reading fails open', () => {
    seed([{ taskRef: 't-freeze', sessionId: 'session-a' }])
    const watcher = makeWatcher({ readFreeMem: () => Number.NaN })
    const info = watcher.tick()
    expect(info.verdict).toBe('anomaly')
    expect(freezeSide.setFrozenCalls).toEqual([])
  })

  it('an idle tick writes nothing to the freeze side (healthy path / no candidate)', async () => {
    free = HEALTHY
    expect((await tickSustained(makeWatcher())).woken).toEqual([]) // 唤醒线满轴但无目标 → 不写
    expect(freezeSide.setFrozenCalls).toEqual([])

    seed([{ taskRef: 't-unfrozen', sessionId: 's1' }]) // 行在列但没冻着 → 不入候选
    free = BELOW
    expect((await tickSustained(makeWatcher())).frozen).toEqual([]) // 进场线满轴：frozen 恒空
    expect(freezeSide.setFrozenCalls).toEqual([])
  })
})

describe('反例机检（spawn 子进程读内存 / 新增 E 事件 → 打回）', () => {
  it('the watcher reads memory with os.freemem only — zero child process', () => {
    expect(WATCHER_SRC).toMatch(/from 'node:os'/)
    expect(WATCHER_SRC).toMatch(/freemem/)
    expect(WATCHER_SRC).not.toMatch(/child_process/)
    expect(WATCHER_SRC).not.toMatch(/spawn\s*\(/)
    expect(WATCHER_SRC).not.toMatch(/exec(?:Sync|File)?\s*\(/)
  })

  it('the watcher consults NO E cell at all (zero emission; 格判退役 freeze-gate-retire-1209)', () => {
    const emitted = [...WATCHER_SRC.matchAll(/'(E\d+)'/g)].map((m) => m[1])
    // 格判退役后源码零事件字面量 = 两腿连格判都不再查（比「只查不发」更强的零发射自证）。
    expect(emitted).toEqual([])
    expect(WATCHER_SRC).not.toMatch(/cellFor\s*\(/)
    // 分期 3 (freeze-exit-fsm-1203) 停发门: 两腿⛔ 不走状态机转移 —— 只有
    // 会话侧写面 + 零 history 结构镜像。
    expect(WATCHER_SRC).not.toMatch(/applyTransition\s*\(/)
    expect(WATCHER_SRC).not.toMatch(/from '\.\.\/core\/fsm\.ts'/)
  })
})

describe('三信号只读接入（分期4 tick 读数，E 事件集 diff = 0）', () => {
  it('every tick face carries the lamp + queueDepth readings', async () => {
    seed([])
    free = BELOW

    const info = await tickSustained(makeWatcher({ readSignals: () => ({ lamp: 'red', queueDepth: 3 }) }))
    expect(info.signals).toEqual({ lamp: 'red', queueDepth: 3 })
    expect(info.verdict).toBe('below-enter') // readings never steer the verdict
    expect(info.frozen).toEqual([]) // 自动冻腿退役：frozen 恒空
  })

  it('readings ride the healthy face too (observability on every verdict)', () => {
    seed([])
    free = HEALTHY

    const info = makeWatcher({ readSignals: () => ({ lamp: 'green', queueDepth: 0 }) }).tick()
    expect(info.verdict).toBe('above-wake')
    expect(info.signals).toEqual({ lamp: 'green', queueDepth: 0 })
  })

  it('a throwing signal reader fails open — empty readings, tick untouched', async () => {
    seed([])
    free = BELOW

    const info = await tickSustained(makeWatcher({ readSignals: () => { throw new Error('lamp socket dead') } }))
    expect(info.signals).toEqual({})
    expect(info.verdict).toBe('below-enter')
    expect(info.frozen).toEqual([])
  })

  it('no signal reader configured = empty readings (default seam)', () => {
    seed([])
    expect(makeWatcher().tick().signals).toEqual({})
  })
})

describe('Phase-3 每拍 1（§6.6 验收①：D3 解冻每拍 1）', () => {
  it('解冻每拍 1：三个机冻冻结行逐拍各放一个（全醒 = 反例）', async () => {
    seed([
      { taskRef: 't-q1', sessionId: 'q1', frozen: { mode: 'frozen', reason: '内存地板', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-q2', sessionId: 'q2', frozen: { mode: 'frozen', reason: '内存地板', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-q3', sessionId: 'q3', frozen: { mode: 'frozen', reason: '内存地板', by: 'mem-reclaim' }, control: 'auto' },
    ])
    free = HEALTHY
    const watcher = makeWatcher()

    const first = await tickSustained(watcher)
    expect(first.woken).toHaveLength(1)
    expect(first.woken.length).toBeLessThan(3) // 反例断言：一次 sustained tick 绝不全醒

    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toHaveLength(1)
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toHaveLength(1)
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toEqual([]) // 全部已醒 → 无行可放
    // 记录面随批4退役；置醒判据读会话侧单源。
    expect(freezeSide.frozenOf('q1')).toBeNull()
    expect(freezeSide.frozenOf('q2')).toBeNull()
    expect(freezeSide.frozenOf('q3')).toBeNull()
    expect(freezeSide.setFrozenCalls).toHaveLength(3) // 每拍恰一记清冻
  })
})

/** Injected order-context builder for the §6.6.3 fixtures (module scope). */
function orderContext(over: Partial<FreezeOrderContext> = {}): FreezeOrderContext {
  return { holderSessionId: null, footprint: new Map(), running: new Set(), grace: new Set(), ...over }
}

describe('§6.6.3 醒序（§6.6 验收③：D14 认稿三断言 + D10 出生即判 + D9/D13 零工作项）', () => {
  it('① 持闸者优先：足迹最小的持闸者也排头（先于 2000MB 的非持闸者）', async () => {
    seed([
      { taskRef: 't-holder', sessionId: 's-holder', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-big', sessionId: 's-big', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
    ])
    free = HEALTHY
    const watcher = makeWatcher({
      readOrderContext: () => orderContext({
        holderSessionId: 's-holder',
        footprint: new Map([['s-holder', 100], ['s-big', 2000]]),
        running: new Set(['s-holder', 's-big']), // 甲案：两行都运行中，序①② 才是唯一变量
      }),
    })
    expect((await tickSustained(watcher)).woken).toEqual(['t-holder'])
  })

  it('② 运行中组按足迹降序，停轮（空闲）行排其后（2026-12-16 甲案改判）；每拍取头递进 = 完整序', async () => {
    seed([
      { taskRef: 't-idle-hi', sessionId: 's-idle-hi', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-run-lo', sessionId: 's-run-lo', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-run-hi', sessionId: 's-run-hi', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
    ])
    free = HEALTHY
    const watcher = makeWatcher({
      readOrderContext: () => orderContext({
        footprint: new Map([['s-idle-hi', 3000], ['s-run-lo', 500], ['s-run-hi', 1500]]),
        running: new Set(['s-run-lo', 's-run-hi']),
      }),
    })
    const order: string[] = []
    order.push(...(await tickSustained(watcher)).woken)
    now += TIME_AXIS_MS
    order.push(...watcher.tick().woken)
    now += TIME_AXIS_MS
    order.push(...watcher.tick().woken)
    // 运行中 1500 → 运行中 500；空闲 3000 足迹最大但不在运行中 → 排尾
    expect(order).toEqual(['t-run-hi', 't-run-lo', 't-idle-hi'])
    expect(freezeSide.frozenOf('s-idle-hi')).toBeNull() // 第三拍放行（排序生效，非准入门）
  })

  it('D10 出生即判：同足迹下只按 taskRef 字典序（attempts 字段已随 S3 退场，资历无特判）', async () => {
    seed([
      { taskRef: 't-aaa-fresh', sessionId: 's-fresh', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
      { taskRef: 't-zzz-veteran', sessionId: 's-vet', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' }, control: 'auto' },
    ])
    free = HEALTHY
    // 同足迹下 taskRef 字典序在前就排前 —— 资历/出生无特判、无插队
    expect((await tickSustained(makeWatcher())).woken).toEqual(['t-aaa-fresh'])
  })

  it('D9/D13 零工作项：源 grep 无批次队列/序号/批间计时器/中间批可见性字段', () => {
    const orderSrc = readFileSync(fileURLToPath(new URL('../src/host/freeze-order.ts', import.meta.url)), 'utf8')
    const both = WATCHER_SRC + orderSrc
    expect(both).not.toMatch(/batchQueue|batchSeq|batchTimer|批次队列|批次序号|批间计时|中间批可见/)
  })
})

describe('档2 kill 接线（§6.6 验收④配套：每拍恰 1 调、state 跨拍流转、离区复位）', () => {
  it('below-enter 持续 → killTick 每拍恰好 1 次，state 从前一拍结果流入，档1 座随行', () => {
    free = BELOW
    const killTick = vi.fn((input: KillTickInput) => ({
      state: { streak: input.state.streak + 1, escalated: false },
      killed: 999,
      escalated: false,
    }))
    const watcher = makeWatcher({ killTick })

    watcher.tick() // 进区（未满轴，不进分支）
    now += TIME_AXIS_MS
    watcher.tick() // 持续满轴 → 分支 → killTick #1
    expect(killTick).toHaveBeenCalledTimes(1)
    expect(killTick.mock.calls[0][0].state).toEqual({ streak: 0, escalated: false })
    expect(killTick.mock.calls[0][0].tier1Path).toBe(join(dir, TIER1_SIGNAL_NAME))
    expect(killTick.mock.calls[0][0].zoneHeldMs).toBeGreaterThanOrEqual(TIME_AXIS_MS)

    now += TIME_AXIS_MS
    watcher.tick() // 仍在区 → killTick #2，state = 上一拍返回值（streak 1）
    expect(killTick).toHaveBeenCalledTimes(2)
    expect(killTick.mock.calls[1][0].state).toEqual({ streak: 1, escalated: false })
  })

  it('zone 离开 below-enter → 预算复位；再进入时从 EMPTY 重新开始（D7 回线即复位）', () => {
    free = BELOW
    const seen: KillState[] = []
    const killTick = vi.fn((input: KillTickInput) => {
      seen.push(input.state)
      return { state: { streak: input.state.streak + 1, escalated: false }, killed: null, escalated: false }
    })
    const watcher = makeWatcher({ killTick })

    watcher.tick()
    now += TIME_AXIS_MS
    watcher.tick() // streak0 → 返回1
    now += TIME_AXIS_MS
    watcher.tick() // 流入1 → 返回2
    expect(seen).toEqual([{ streak: 0, escalated: false }, { streak: 1, escalated: false }])

    free = HEALTHY // 离区（越区即复位）
    watcher.tick()
    now += TIME_AXIS_MS
    watcher.tick() // above-wake 持续（E4 路径，killTick 不进）

    free = BELOW // 再跌回
    watcher.tick()
    now += TIME_AXIS_MS
    watcher.tick() // 分支重入 → state 必须是 EMPTY
    expect(seen.at(-1)).toEqual({ streak: 0, escalated: false })
  })

  it('killTick 未配置 = no-op：信号面照常写、档2 审计面零行（真执行器绝不做类内默认值）', async () => {
    free = BELOW
    const watcher = makeWatcher() // 无 killTick seam
    await tickSustained(watcher)
    // reconcile 照常落档1 信号（armed 本可为真），但 kill 缝缺省零副作用：
    expect(existsSync(join(dir, TIER1_SIGNAL_NAME))).toBe(true)
    // 档2 审计面零行 = 本例钉的 no-op；档1 红拍自 freeze-tier1-nofire-1217 起每拍必留痕
    // （无缝 → stop-red-skip，是「红腿什么也没做」的留痕，不是停轮动作）。
    const rows = existsSync(join(dir, 'mem-reclaim-audit.jsonl'))
      ? readFileSync(join(dir, 'mem-reclaim-audit.jsonl'), 'utf8').split('\n').filter((l) => l !== '')
        .map((l) => JSON.parse(l) as { action?: string; tier?: string })
      : []
    expect(rows.filter((r) => r.tier === 'tier2-kill')).toEqual([])
    expect(rows.filter((r) => r.action === 'stop-red')).toEqual([])
    expect(rows.every((r) => r.action === 'stop-red-skip')).toBe(true)
  })
})
