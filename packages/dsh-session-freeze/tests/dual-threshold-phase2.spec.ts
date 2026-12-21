/**
 * §6.4 双阈值滞回 + 三态门控 夹具 (freeze-reclaim-phase2-1127 分期3, 验收②):
 * the three line readings (进场线 800M / 中带 800–1600M / 唤醒线 1600M) each
 * drive the watcher's zone, the 30s time axis gates every action (anti-
 * jitter), the dead band proves 进场与唤醒不来回抖 (a dead-band reading never
 * wakes a frozen session — only a sustained ≥1600M does), and the §6.4 三态
 * gate that still steers the wake leg (human-freeze locked against auto-wake
 * / an UNSET gear = 按会话类分档 — `defaultFreezeControl` 单源: bot 类 → auto,
 * human 类 → human-thaw) is asserted on the real sustained pass. Wave 2
 * (freeze-exit-fsm-1203 分期 3): the gate reads `freezeSide.controlOf` and the
 * wake leg WRITES the session side — zero E emission. 醒腿候选 = native 会话行
 * （批4 换源）: 播种经 `loadNativeRows` 注入、`await refreshAndTick()` 进缓存。
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user role
 * exists for a memory-threshold reading (bdd-title would be fiction, the
 * script header says so itself); bodies are seed -> act -> assert (corpus style).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TIME_AXIS_MS, ENTER_LINE_BYTES, MemFloorWatcher, WAKE_LINE_BYTES,
} from '../src/host/mem-floor-watcher.ts'
import type { MemFloorTickInfo } from '../src/host/mem-floor-watcher.ts'
import type { FreezeRow } from '../src/host/freeze-order.ts'
import type { KillTickInput } from '../src/host/reclaim-kill.ts'
import {
  defaultFreezeControl,
  type FreezeControl, type FreezeSessionClass, type FrozenState,
} from '../src/host/freeze-side.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const TOTAL = 16 * GB
const BELOW_ENTER = 799 * MB // < 800M 进场线
const MID_BAND = 1000 * MB // 800–1600M 中带死区
const NEAR_WAKE = 1599 * MB // 中带内、贴着唤醒线（死区仍不动作）
const ABOVE_WAKE = 1601 * MB // ≥ 1600M 唤醒线
const TIME_AXIS = DEFAULT_TIME_AXIS_MS

let dir: string
let free: number
let now: number
/** Wave 2 读源夹具: 三态读口 = freezeSide.controlOf（写面同源，freeze-exit-fsm-1203 分期 3）. */
let freezeSide: FakeFreezeSide
/** seed() 的类账（session → 类）——§6.2 分档缺省的类维输入. */
let classOf: Map<string, FreezeSessionClass>
/** 醒腿候选（批4 换源）: native 会话行 —— 经 `loadNativeRows` 进 watcher 缓存. */
let nativeRows: FreezeRow[]

/** One wake-candidate seed row: the native row plus its session-side state. */
interface SeedRow {
  readonly taskRef: string
  readonly sessionId: string
  /** 会话侧冻结态（`frozenOf` 单源）；缺席 = 没冻着. */
  readonly frozen?: FrozenState
  /** 会话侧档位；缺席 = 未设值（读口按 `defaultFreezeControl` 分档）. */
  readonly control?: FreezeControl
}

/**
 * 播种醒腿候选（批4 换源）: rows land in the `loadNativeRows` loader；带
 * `frozen`/`control` 的会话同步种进会话侧（判据读 `frozenOf`/`controlOf`
 * 单源）。类维缺省 = bot-worker（分档唯一变量是阈值/三态门本身），
 * `classOverrides` 存在给 §6.2 分档缺省用例（human → human-thaw）。
 */
function seed(rows: readonly SeedRow[], classOverrides: Partial<Record<string, FreezeSessionClass>> = {}): void {
  nativeRows = rows.map((row) => ({ taskRef: row.taskRef, sessionId: row.sessionId }))
  classOf = new Map(rows.flatMap((row): [string, FreezeSessionClass][] =>
    (row.sessionId === '' ? [] : [[row.sessionId, 'bot-worker']])))
  for (const [id, cls] of Object.entries(classOverrides)) {
    if (cls !== undefined) classOf.set(id, cls)
  }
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
    tier1SignalPath: join(dir, 'tier1-hold'),
    // 醒腿候选 loader（批4 换源）: 播种的 native 行经 refreshAndTick 进缓存.
    loadNativeRows: async () => nativeRows,
    // 甲案（m-note #freeze-running-only-1216）：播种行会话视为运行中——本档钉
    // 双阈值/时间轴机制面，不重述候选谓词（谓词本体归 freeze-order.spec）。
    readOrderContext: () => ({
      holderSessionId: null,
      footprint: new Map(),
      running: new Set(nativeRows.map((row) => row.sessionId)),
      grace: new Set(),
    }),
    ...overrides,
  })
}

/** Enter the zone through `refreshAndTick()`（同拍播种候选缓存）, hold past the 30s axis, tick again. */
async function tickSustained(watcher: MemFloorWatcher): Promise<MemFloorTickInfo> {
  await watcher.refreshAndTick()
  now += TIME_AXIS
  return watcher.tick()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-dualthreshold-'))
  free = 4 * GB
  now = 1_700_000_000_000
  freezeSide = makeFakeFreezeSide()
  classOf = new Map()
  nativeRows = []
  // 三态读源夹具 = 生产同构：已存档位胜，未设值按 §6.2 分档（类 = seed 的类账）。
  freezeSide.controlOf = (id) => freezeSide.state.get(id)?.control ?? defaultFreezeControl(classOf.get(id))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('三线各构读数（验收②：进场 / 中带 / 唤醒 → §6.4 行为）', () => {
  it('the constants pin the ruling: 800M enter / 1600M wake / 30s time axis', () => {
    expect(ENTER_LINE_BYTES).toBe(800 * MB)
    expect(WAKE_LINE_BYTES).toBe(1600 * MB)
    expect(DEFAULT_TIME_AXIS_MS).toBe(30_000)
    expect(ENTER_LINE_BYTES).toBeLessThan(WAKE_LINE_BYTES) // 800M gap = the hysteresis band
  })

  it('进场线 (free < 800M): sustained ≥30s 才进档2 kill 分支；时间轴先拦住（frozen 恒空）', async () => {
    seed([])
    free = BELOW_ENTER
    const seen: MemFloorTickInfo[] = []
    const killTick = vi.fn((input: KillTickInput) => ({ state: input.state, killed: null, escalated: false }))
    const watcher = makeWatcher({ killTick, onTick: (info) => seen.push(info) })

    await watcher.refreshAndTick()
    expect(seen.at(-1)).toMatchObject({ verdict: 'below-enter', zoneHeldMs: 0, frozen: [] })
    expect(killTick).not.toHaveBeenCalled() // 越线即刻不动作 — 时间轴未满

    now += TIME_AXIS - 1
    watcher.tick()
    expect(seen.at(-1)).toMatchObject({ zoneHeldMs: TIME_AXIS - 1, frozen: [] })
    expect(killTick).not.toHaveBeenCalled()

    now += 1
    watcher.tick()
    expect(seen.at(-1)).toMatchObject({ zoneHeldMs: TIME_AXIS, frozen: [] })
    expect(killTick).toHaveBeenCalledTimes(1)
    expect(freezeSide.freezeCalls).toHaveLength(0) // 自动冻腿退役（ask-l8b-1 甲）：冻结写面零调
  })

  it('中带 800–1600M: 新照常旧排队 — active runs, frozen queues, no action ever', async () => {
    seed([
      { taskRef: 't-new', sessionId: 's-new' },
      { taskRef: 't-old', sessionId: 's-old', frozen: { mode: 'frozen', reason: '排队位', by: 'mem-reclaim' } },
    ])
    free = MID_BAND
    const seen: MemFloorTickInfo[] = []
    const watcher = makeWatcher({ onTick: (info) => seen.push(info) })

    await watcher.refreshAndTick()
    expect(seen.at(-1)).toMatchObject({ verdict: 'mid-band', frozen: [], woken: [] })
    now += TIME_AXIS * 10 // 死区里待再久也两向零动作
    const info2 = watcher.tick()
    expect(info2.verdict).toBe('mid-band')
    expect(info2.frozen).toEqual([])
    expect(info2.woken).toEqual([])

    expect(freezeSide.frozenOf('s-new')).toBeNull() // 新照常（没冻着）
    expect(freezeSide.frozenOf('s-old')).toMatchObject({ mode: 'frozen' }) // 旧排队
    expect(freezeSide.setFrozenCalls).toEqual([])
    expect(freezeSide.freezeCalls).toEqual([])
  })

  it('唤醒线 (free ≥ 1600M): sustained ≥30s wakes 机冻行; before that the freeze holds', async () => {
    seed([{ taskRef: 't-old', sessionId: 's-old', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' } }])
    free = ABOVE_WAKE
    const seen: MemFloorTickInfo[] = []
    const watcher = makeWatcher({ onTick: (info) => seen.push(info) })

    await watcher.refreshAndTick()
    expect(seen.at(-1)).toMatchObject({ verdict: 'above-wake', woken: [] }) // 时间轴未满 → 冻结保持（判据读会话侧）
    expect(freezeSide.frozenOf('s-old')).toMatchObject({ mode: 'frozen' })

    now += TIME_AXIS - 1
    watcher.tick()
    expect(seen.at(-1)?.woken).toEqual([])

    now += 1
    const fired = watcher.tick()
    expect(fired.woken).toEqual(['t-old'])
    // 置醒只清会话侧（记录面随批4退役）。
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-old', frozen: null }])
    expect(freezeSide.frozenOf('s-old')).toBeNull()
  })
})

describe('滞回不来回抖（验收②：死区 + 时间轴双防）', () => {
  it('死区读数（含 1599M）永不放行 —— 只有 ≥1600M 才醒（进场与唤醒不来回抖）', async () => {
    seed([{ taskRef: 't-run', sessionId: 's-run', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' } }])
    const watcher = makeWatcher()

    free = BELOW_ENTER
    await watcher.refreshAndTick() // 进区（本拍零动作，候选缓存播种）

    // 801M–1599M 全段 = 死区：冻结保持，零唤醒（进场与唤醒不来回抖）
    for (const reading of [MID_BAND, NEAR_WAKE, MID_BAND, NEAR_WAKE]) {
      free = reading
      watcher.tick()
      now += TIME_AXIS * 3
      const info = watcher.tick()
      expect(info.verdict).toBe('mid-band')
      expect(info.woken).toEqual([])
      expect(freezeSide.frozenOf('s-run')).toMatchObject({ mode: 'frozen' }) // 判据读会话侧（Phase A 单源）
    }

    free = ABOVE_WAKE
    expect((await tickSustained(watcher)).woken).toEqual(['t-run'])
  })

  it('oscillation across the enter line without sustaining 30s never fires the kill leg (时间轴防抖)', async () => {
    seed([])
    free = BELOW_ENTER
    const killTick = vi.fn((input: KillTickInput) => ({ state: input.state, killed: null, escalated: false }))
    const watcher = makeWatcher({ killTick })

    // 799M ↔ 801M 每 10s 摆动：越区即重数时间轴，任何一侧都攒不满 30s
    for (let i = 0; i < 6; i++) {
      free = BELOW_ENTER
      watcher.tick()
      now += 10_000
      free = 801 * MB
      watcher.tick()
      now += 10_000
    }
    free = BELOW_ENTER
    await watcher.refreshAndTick()
    expect(killTick).not.toHaveBeenCalled() // 从未攒满 30s → kill 腿零进
    expect(watcher.tick().frozen).toEqual([]) // 自动冻腿退役：frozen 恒空
  })

  it('oscillation across the wake line without sustaining 30s never wakes (时间轴防抖)', async () => {
    seed([{ taskRef: 't-old', sessionId: 's-old', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' } }])
    const watcher = makeWatcher()
    await watcher.refreshAndTick() // 进区拍（候选缓存播种）

    // 1601M ↔ 1599M 每 10s 摆动：唤醒线两侧来回，攒不满 30s
    for (let i = 0; i < 6; i++) {
      free = ABOVE_WAKE
      watcher.tick()
      now += 10_000
      free = NEAR_WAKE
      watcher.tick()
      now += 10_000
    }
    const info = watcher.tick()
    expect(info.woken).toEqual([])
    expect(freezeSide.frozenOf('s-old')).toMatchObject({ mode: 'frozen' }) // 判据读会话侧（Phase A 单源）
    expect(freezeSide.setFrozenCalls).toEqual([])
  })
})

describe('三态 freezeControl 门控（§6.4 裁定 #16，watcher 面 · Wave 2 读源 = 会话侧档位）', () => {
  it('human-freeze 只有人能解 — a sustained above-wake pass never auto-wakes it', async () => {
    seed([{
      taskRef: 't-locked', sessionId: 's-locked',
      frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' },
      control: 'human-freeze',
    }])
    free = ABOVE_WAKE

    const info = await tickSustained(makeWatcher())
    expect(info.verdict).toBe('above-wake')
    expect(info.woken).toEqual([])
    expect(freezeSide.setFrozenCalls).toHaveLength(0) // 人工冻结锁 = 会话侧零写
  })

  it('缺省 = 按会话类分档：bot 类未设值 → auto → 唤醒照常放行 (positive control)', async () => {
    seed([{ taskRef: 't-auto', sessionId: 's-auto', frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' } }]) // 默认类 bot-worker
    const watcher = makeWatcher()

    free = ABOVE_WAKE
    expect((await tickSustained(watcher)).woken).toEqual(['t-auto'])
    expect(freezeSide.controlOf('s-auto')).toBe('auto') // 分档单源（`defaultFreezeControl`）
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-auto', frozen: null }])
  })
})
