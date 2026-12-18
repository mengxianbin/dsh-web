/**
 * Memory-floor watcher specs (板行判据①–④ + freeze-reclaim-phase2-1127 分期3
 * + Phase-3 细化批 §6.6 验收①②③): fixture-injected memory readings drive the
 * §6.4 dual threshold (below the 800M enter line → E7 freeze, mid-band = dead
 * band, ≥1600M wake line → quota-free wake), each line must be held ≥ the 30s
 * time axis before the watcher acts (anti-jitter), the E event set is pinned
 * against the design doc's §事件集 (diff = 0), frequency bounds are asserted
 * (period = 10s per D1 拍频, single read sub-ms budget), and the anti-criteria
 * are machine-checked (no subprocess reads, no new events, D5 深线阀零状态,
 * D9/D13 零工作项字段, D10 出生即判 — sort key carries no attempts signal).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsmStore } from '../../dsh-task-fsm/src/host/store.ts'
import {
  DEFAULT_TIME_AXIS_MS, DEFAULT_WATCH_PERIOD_MS, MemFloorWatcher,
  MIN_WATCH_PERIOD_MS, READ_BUDGET_MS,
} from '../src/host/mem-floor-watcher.ts'
import type { MemFloorTickInfo } from '../src/host/mem-floor-watcher.ts'
import type { FreezeOrderContext } from '../src/host/freeze-order.ts'
import { TIER1_SIGNAL_NAME } from '../src/host/tier1-signal.ts'
import type { KillState, KillTickInput } from '../src/host/reclaim-kill.ts'
import type { ScopeDecl, TaskRecord, TaskRecordWithHistory } from '../../dsh-task-fsm/src/core/schema.ts'
import type { SessionClass } from '../src/host/freeze-permission.ts'
import { defaultFreezeControl } from '../src/host/freeze-side.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from '../../dsh-task-fsm/tests/freeze-side-fixture.ts'
import { EVENT_LABELS, EVENTS, cellFor } from '../../dsh-task-fsm/src/core/table.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const TOTAL = 16 * GB
const BELOW = 500 * MB // < 800M 进场线
const MID = 1000 * MB // 800–1600M 中带死区
const HEALTHY = 4 * GB // ≥ 1600M 唤醒线
const TIME_AXIS_MS = DEFAULT_TIME_AXIS_MS // 30s（裁定 #17）

let dir: string
let store: FsmStore
let free: number
let now: number
/** Wave 2 读源/写面夹具（freeze-exit-fsm-1203 分期 3）: watcher 唯一的会话侧出口. */
let freezeSide: FakeFreezeSide
/** seed() 的 attention 账（session → 类）——分档缺省的类维输入，生产同源. */
let classOf: Map<string, SessionClass>

function record(taskRef: string, extra: Partial<TaskRecordWithHistory> = {}): TaskRecordWithHistory {
  return {
    version: 1,
    taskRef,
    scope: 'content/tech/ai/dsh',
    state: 'active',
    history: [],
    ...extra,
  }
}

interface SeedOptions {
  /** 人开 scope 声明; default = every non-empty scope carried by the rows. */
  scopes?: Record<string, ScopeDecl>
  /** attention classes; default = every seeded session id → bot-worker (eligible). */
  classes?: Record<string, SessionClass>
}

function seed(tasks: TaskRecordWithHistory[], opts: SeedOptions = {}): void {
  const scopes = opts.scopes ?? Object.fromEntries(
    [...new Set(tasks.map((t) => t.scope).filter((s) => s !== ''))]
      .map((s): [string, ScopeDecl] => [s, { intent: '', prio: 'yellow', declaredAt: '2026-11-27T00:00:00.000Z' }]),
  )
  store.save({ version: 1, scopes, tasks: Object.fromEntries(tasks.map((t) => [t.taskRef, t])) })
  // 读源改道夹具：种子行标 frozen/locked 的，会话侧同值种上（生产 = 冻腿双写
  // 同拍落；判据读 `frozenOf` 单源）。要构造「单侧脱钩」的回归用例在 seed 后
  // 直接改 `freezeSide.state`。
  for (const task of tasks) {
    const sid = task.session?.id
    const mode = task.session?.mode
    if (sid === undefined || sid === '' || (mode !== 'frozen' && mode !== 'locked')) continue
    freezeSide.state.set(sid, { control: null, frozen: { mode, reason: task.session?.reason ?? '' } })
  }
  const classes = opts.classes ?? Object.fromEntries(
    tasks.flatMap((t): [string, SessionClass][] => (t.session?.id ? [[t.session.id, 'bot-worker']] : [])),
  )
  classOf = new Map(Object.entries(classes)) // 分档缺省的类维（与 attention 账同源）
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

function makeWatcher(overrides: Partial<ConstructorParameters<typeof MemFloorWatcher>[0]> = {}): MemFloorWatcher {
  return new MemFloorWatcher({
    store,
    dshHome: dir,
    maxRedisp: 3,
    freezeSide,
    readFreeMem: () => free,
    readTotalMem: () => TOTAL,
    now: () => now,
    // 档1 信号座钉进本测试 tmp（sustained 测试会写信号——绝不落真机 LOCALAPPDATA）
    tier1SignalPath: join(dir, TIER1_SIGNAL_NAME),
    // 甲案默认（m-note #freeze-running-only-1216, 2026-12-16 只冻结运行中）：
    // 种子行会话一律视为运行中——候选谓词（停轮豁免）本体的正/负例归
    // freeze-order.spec 与本档「停轮豁免」专例；本档其余用例钉的是水位/时间轴/
    // 镜像等机制面，不重述谓词。每 tick 现读 store = 对 re-seed 活。
    readOrderContext: () => orderContext({
      running: new Set(
        Object.values(store.load().tasks)
          .map((t) => t.session?.id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    }),
    ...overrides,
  })
}

/**
 * §6.4 时间轴路径: enter the zone, hold the reading past the 30s axis, tick
 * again — the path where the watcher actually acts (first tick never does).
 */
function tickSustained(watcher: MemFloorWatcher): MemFloorTickInfo {
  watcher.tick()
  now += TIME_AXIS_MS
  return watcher.tick()
}

const WATCHER_SRC = readFileSync(
  fileURLToPath(new URL('../src/host/mem-floor-watcher.ts', import.meta.url)),
  'utf8',
)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-memfloor-'))
  store = new FsmStore(join(dir, 'task-fsm-state.json'))
  free = HEALTHY
  now = 1_700_000_000_000
  freezeSide = makeFakeFreezeSide()
  classOf = new Map()
  // 三态读源夹具 = 生产同构：已存档位胜，未设值按 §6.2 分档（类 = seed 的
  // attention 账）——⛔ 夹具不写第二套缺省（`defaultFreezeControl` 单源）。
  freezeSide.controlOf = (id) => freezeSide.state.get(id)?.control ?? defaultFreezeControl(classOf.get(id))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('双向扳机（判据① 夹具注入假读数，§6.4 双阈值）', () => {
  it('free < 进场线, held ≥30s → E7 freezes the active session (D 轴 frozen, cause quota-wait)', () => {
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
    free = BELOW

    const watcher = makeWatcher()
    const first = watcher.tick()
    expect(first.verdict).toBe('below-enter')
    expect(first.zoneHeldMs).toBe(0)
    expect(first.frozen).toEqual([]) // 时间轴未满 → 不动作（防瞬时抖动）

    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.verdict).toBe('below-enter')
    expect(info.zoneHeldMs).toBe(TIME_AXIS_MS)
    expect(info.frozen).toEqual(['t-freeze'])

    const after = store.load().tasks['t-freeze']
    expect(after.state).toBe('active') // 冻结不动任务生命周期（格判退役）
    // Phase A（摘镜像写, freeze-out-fsm-1216）: 记录面零碰 —— mode/cause
    // 保持种子原值（active / 无 cause），冻结只落会话侧单源。
    expect(after.session).toMatchObject({ id: 'session-a', mode: 'active', reason: '' })
    expect(after.cause).toBeUndefined()
    // queue 字段已随 S3 退场（fsm-carrier-split-1214）——零碰断言改查键缺席（写者若写键会现身）
    expect(JSON.stringify(after)).not.toContain('"queue"')
    expect(after.history).toHaveLength(0) // 分期 3: 冻结腿⛔ 零 E 发射 = 零 history 行
    // 写面单源 = 会话侧 freezeSide（机冻不带档位参数 ⇒ 三态不动）。
    expect(freezeSide.freezeCalls).toHaveLength(1)
    expect(freezeSide.freezeCalls[0]).toMatchObject({ sessionId: 'session-a', control: undefined, actor: 'mem-reclaim' })
    expect(freezeSide.freezeCalls[0].reason).toContain('内存让路')
    expect(freezeSide.frozenOf('session-a')).toMatchObject({ mode: 'frozen', by: 'mem-reclaim' })
    expect(freezeSide.frozenOf('session-a')?.reason).toContain('内存让路') // reason 只活在会话侧
  })

  it('中带 keeps the freeze; 唤醒线 held ≥30s fires the quota-free wake (E4)', () => {
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
    const watcher = makeWatcher()

    free = BELOW
    expect(tickSustained(watcher).frozen).toEqual(['t-freeze'])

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

    const after = store.load().tasks['t-freeze']
    // Phase A: 记录面两腿零碰 —— 种子即 active/''，冻·醒全程不改写。
    expect(after.session).toMatchObject({ id: 'session-a', mode: 'active', reason: '' })
    expect(after.cause).toBeUndefined()
    expect(after.history).toHaveLength(0) // 分期 3: 唤醒腿⛔ 零 E 发射 = 零 history 行
    // 写面单源 = 会话侧清冻（一记整值）。
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 'session-a', frozen: null }])
    expect(freezeSide.frozenOf('session-a')).toBeNull()
    expect(freezeSide.freezeCalls).toHaveLength(1) // 早先那一拍的冻结仍在案
  })

  it('freeze is idempotent — a second sustained below-enter tick writes nothing new', () => {
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
    free = BELOW
    const watcher = makeWatcher()
    expect(tickSustained(watcher).frozen).toEqual(['t-freeze'])
    const second = watcher.tick() // 仍越线且已满轴 → 选行跑过、但已冻行被跳过
    expect(second.verdict).toBe('below-enter')
    expect(second.frozen).toEqual([])
    expect(freezeSide.freezeCalls).toHaveLength(1) // 幂等：会话侧不重冻、记录侧不重镜像
    expect(freezeSide.state.get('session-a')?.frozen).toMatchObject({ mode: 'frozen' })
    expect(store.load().tasks['t-freeze'].history).toHaveLength(0)
  })

  it('Phase A 摘镜像写：冻·醒两腿零记录写（store.save 零调用、记录面逐键原样）', () => {
    seed([record('t-mirrorless', { session: { id: 's-ml', mode: 'active', reason: '' } })])
    const saveSpy = vi.spyOn(store, 'save') // seed() 自身写过一次 —— 只数 watcher 拍
    const watcher = makeWatcher()

    free = BELOW
    expect(tickSustained(watcher).frozen).toEqual(['t-mirrorless'])
    expect(saveSpy).not.toHaveBeenCalled() // 冻腿零 store.save（session.mode/cause/queue 镜像已摘）

    free = HEALTHY
    watcher.tick() // 越区即重数时间轴（本拍不动作）
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toEqual(['t-mirrorless'])
    expect(saveSpy).not.toHaveBeenCalled() // 醒腿同样零 store.save

    const after = store.load().tasks['t-mirrorless']
    expect(after.session).toMatchObject({ id: 's-ml', mode: 'active', reason: '' }) // 逐键原样（种子值）
    expect(after.cause).toBeUndefined()
    // queue 字段已随 S3 退场（fsm-carrier-split-1214）——零碰断言改查键缺席
    expect(JSON.stringify(after)).not.toContain('"queue"')
    expect(after.history).toHaveLength(0)
    expect(freezeSide.frozenOf('s-ml')).toBeNull() // 冻·醒权威全程只在会话侧
  })

  it('生命周期状态不再挡自动冻；已冻/无会话行仍出局 (freeze-gate-retire-1209)', () => {
    seed([
      record('t-backlog', { state: 'backlog', session: { id: 's1', mode: 'active', reason: '' } }),
      record('t-deferred', { state: 'deferred', cause: 'prereq-unruled', session: { id: 's2', mode: 'frozen', reason: '等前置' } }),
      record('t-blocked', { state: 'blocked', cause: 'chain-dead', session: { id: 's3', mode: 'active', reason: '' } }),
      record('t-done', { state: 'done', session: { id: 's4', mode: 'active', reason: '' } }),
      record('t-nosession', { session: undefined }),
      record('t-active', { session: { id: 's5', mode: 'active', reason: '' } }),
    ])
    free = 300 * MB // 深线阀 = 当拍全冻（时间轴旁路，一拍看全集，免去逐拍取头）

    const info = makeWatcher().tick() // 第一拍即动作（深线阀不需要满轴）
    // 有绑定会话且没冻着的行全进 —— backlog/blocked/done 不再被记录状态挡
    expect(info.frozen).toEqual(['t-active', 't-backlog', 't-blocked', 't-done'])
    expect(freezeSide.freezeCalls.map((call) => call.sessionId).sort()).toEqual(['s1', 's3', 's4', 's5'])
    const file = store.load()
    // 出局两行: 已冻（session.mode frozen，幂等跳过）与无会话
    expect(file.tasks['t-deferred'].session?.mode).toBe('frozen') // 原样（本拍没碰它）
    expect(file.tasks['t-nosession'].session?.mode).not.toBe('frozen') // session-less rows never freeze
    // 镜像⛔ 不改写 record.state（格判退役同批: 冻结与任务生命周期解耦）
    expect(file.tasks['t-backlog'].state).toBe('backlog')
    expect(file.tasks['t-blocked'].state).toBe('blocked')
    expect(file.tasks['t-done'].state).toBe('done')
    expect(file.tasks['t-active'].state).toBe('active')
    expect(file.tasks['t-done'].history).toHaveLength(0) // 零 E 发射（事件集 diff = 0）
  })

  it('读源改道：会话侧冻着、镜像停 active 的行不入列（不重冻、不重镜像）', () => {
    seed([record('t-frozen-side', { session: { id: 's-fs', mode: 'active', reason: '' } })])
    // 单侧脱钩：会话侧权威在案、记录镜像停 active（2026-12-15 save 丢写形态）
    freezeSide.state.set('s-fs', { control: null, frozen: { mode: 'frozen', reason: '内存让路' } })
    free = BELOW

    expect(tickSustained(makeWatcher()).frozen).toEqual([])
    expect(freezeSide.freezeCalls).toHaveLength(0)
  })

  it('读源改道：镜像喊冻、会话侧已解的行照常入列并重冻（反向脱钩随冻自愈）', () => {
    seed([record('t-reverse', { session: { id: 's-rev', mode: 'frozen', reason: 'stale' }, cause: 'quota-wait' })])
    freezeSide.state.set('s-rev', { control: null, frozen: null }) // 只留镜像残值
    free = BELOW

    expect(tickSustained(makeWatcher()).frozen).toEqual(['t-reverse'])
    expect(freezeSide.freezeCalls).toHaveLength(1)
    // Phase A: 记录面零碰 —— 镜像残值既不再被治愈、也不再被读（判据只信会话侧）。
    expect(store.load().tasks['t-reverse'].session?.mode).toBe('frozen')
  })
})

describe('唤醒边界（⛔ 不动唤醒两触发语义）', () => {
  it('by 来源问（Phase A 取代 cause quota-wait）：机冻 by=mem-reclaim 才醒，非机冻来源不醒', () => {
    seed([
      record('t-mem', { session: { id: 's-mem', mode: 'frozen', reason: '内存让路' } }),
      record('t-ui', { session: { id: 's-ui', mode: 'frozen', reason: '人冻' } }),
    ])
    // 单侧构造来源标记（生产 = freezeSide.freeze 盖 by: 机冻 mem-reclaim / 人冻 actor）。
    freezeSide.state.set('s-mem', { control: null, frozen: { mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' } })
    freezeSide.state.set('s-ui', { control: 'human-freeze', frozen: { mode: 'frozen', reason: '人冻', by: 'web-ui' } })
    free = HEALTHY
    const watcher = makeWatcher()

    expect(watcher.tick().verdict).toBe('above-wake')
    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.verdict).toBe('above-wake')
    expect(info.woken).toEqual(['t-mem'])

    const file = store.load()
    expect(file.tasks['t-ui'].session?.mode).toBe('frozen') // 记录面零碰（Phase A）
    expect(freezeSide.frozenOf('s-ui')).toMatchObject({ mode: 'frozen', by: 'web-ui' }) // 人冻仍冻着
    expect(file.tasks['t-ui'].history).toHaveLength(0)
    expect(cellFor('deferred', 'E4')?.kind).toBe('na') // 格判退役：E4 对 deferred恒 na
  })

  it('读源改道回归：会话侧冻着、镜像停 active 的行照常醒（12-15「冻得进醒不出」病灶）', () => {
    seed([record('t-diverge', { session: { id: 's-div', mode: 'active', reason: '' }, cause: 'quota-wait' })])
    // 单侧脱钩：会话侧权威在案、记录镜像停 active —— 旧判据按镜像筛永远跳过它
    freezeSide.state.set('s-div', { control: null, frozen: { mode: 'frozen', reason: '内存让路' } })
    free = HEALTHY
    const watcher = makeWatcher()

    expect(watcher.tick().verdict).toBe('above-wake')
    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.woken).toEqual(['t-diverge'])
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-div', frozen: null }])
    // Phase A: 记录面零碰（种子即 active，两腿都不改写）。
    expect(store.load().tasks['t-diverge'].session?.mode).toBe('active')
  })

  it('读源改道：镜像喊冻、会话侧已解的行不醒（权威单源，镜像复活不了唤醒）', () => {
    seed([record('t-mirror', { session: { id: 's-mir', mode: 'frozen', reason: 'stale' }, cause: 'quota-wait' })])
    freezeSide.state.set('s-mir', { control: null, frozen: null }) // 只留镜像残值
    free = HEALTHY
    const watcher = makeWatcher()

    expect(watcher.tick().verdict).toBe('above-wake')
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toEqual([])
    expect(freezeSide.setFrozenCalls).toEqual([])
    expect(store.load().tasks['t-mirror'].session?.mode).toBe('frozen') // 镜像原样（本拍没碰它）
  })

  it('遗留无 by 行按 control 兜底：人冻（human-freeze）不被内存线放行、存量机冻（auto 档）照醒（Phase A 兼容承诺）', () => {
    seed([
      record('t-legacy-ui', { session: { id: 's-lui', mode: 'frozen', reason: '人冻' } }),
      record('t-legacy-mem', { session: { id: 's-lmem', mode: 'frozen', reason: '内存让路' } }),
    ])
    // 遗留形态 = `by` 字段上线前冻结（无 by）：来源问退化为 control 兜底 ——
    // human-freeze 挡人冻、其余（存量机冻）放行 = 存量自动解冻承诺。
    freezeSide.state.set('s-lui', { control: 'human-freeze', frozen: { mode: 'frozen', reason: '人冻' } })
    freezeSide.state.set('s-lmem', { control: null, frozen: { mode: 'frozen', reason: '内存让路' } })
    free = HEALTHY
    const watcher = makeWatcher()

    watcher.tick()
    now += TIME_AXIS_MS * 2
    const info = watcher.tick()
    expect(info.woken).toEqual(['t-legacy-mem'])
    expect(freezeSide.frozenOf('s-lui')).toMatchObject({ mode: 'frozen' }) // 遗留人冻仍冻着
    const after = store.load()
    expect(after.tasks['t-legacy-ui'].session?.mode).toBe('frozen') // 记录面零碰（Phase A）
    expect(after.tasks['t-legacy-ui'].history).toHaveLength(0)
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
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
    const watcher = new MemFloorWatcher({ store, dshHome: dir, maxRedisp: 3 }) // default readers = os.freemem/totalmem
    watcher.tick()
    expect(watcher.lastReadMs).toBeGreaterThanOrEqual(0)
    expect(watcher.lastReadMs).toBeLessThan(READ_BUDGET_MS)
  })

  it('an over-budget read fails open — no freeze, no wake (反例：读慢了也不砸)', () => {
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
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
    expect(store.load().tasks['t-freeze'].session?.mode).toBe('active') // fail-open: untouched
  })
})

describe('失败形态 fail-open（判据④ 外部兜底）', () => {
  it('a throwing memory sensor fails open with no freeze', () => {
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
    free = BELOW
    const watcher = makeWatcher({ readFreeMem: () => { throw new Error('sensor down') } })
    const info = watcher.tick()
    expect(info.verdict).toBe('anomaly')
    expect(info.detail).toContain('fail-open')
    expect(store.load().tasks['t-freeze'].session?.mode).toBe('active')
  })

  it('a non-finite reading fails open', () => {
    seed([record('t-freeze', { session: { id: 'session-a', mode: 'active', reason: '' } })])
    const watcher = makeWatcher({ readFreeMem: () => Number.NaN })
    const info = watcher.tick()
    expect(info.verdict).toBe('anomaly')
    expect(store.load().tasks['t-freeze'].session?.mode).toBe('active')
  })

  it('a corrupt store fails open and is never silently rebuilt by the watcher', () => {
    free = BELOW
    writeFileSync(store.path, '{not json', 'utf8')
    const info = makeWatcher().tick()
    expect(info.verdict).toBe('anomaly')
    expect(info.detail).toContain('unreadable')
    expect(readFileSync(store.path, 'utf8')).toBe('{not json') // 静默重建 = 打回（fsm store 口径）
  })

  it('an idle tick writes nothing (no disk churn on the healthy path)', () => {
    const saveSpy = vi.spyOn(store, 'save')
    free = HEALTHY
    expect(tickSustained(makeWatcher()).woken).toEqual([]) // 唤醒线满轴但无目标 → 不写
    expect(saveSpy).not.toHaveBeenCalled()

    seed([record('t-already-frozen', { session: { id: 's1', mode: 'frozen', reason: '排队位' } })])
    free = BELOW
    saveSpy.mockClear() // seed() itself writes once — count only watcher ticks
    expect(tickSustained(makeWatcher()).frozen).toEqual([]) // 进场线满轴但无行可冻 → 不写
    expect(saveSpy).not.toHaveBeenCalled()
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

  it('E event set matches the design doc §事件集 exactly (diff = 0)', () => {
    // pure-worker-design-1123 §事件集，核验过事件已退役（freeze-reclaim-phase2-1127 分期4，裁定 #19）→ 20 事件；
    // +E22 记录复用（常设锚, record-reuse-1209 立单回执 2026-12-09）→ 21 事件，设计文档同步补录
    const DESIGN_EVENT_SET: readonly (readonly [string, string])[] = [
      ['E1', '派发'], ['E3', '开工核验拦'], ['E4', '步进'],
      ['E5', '缺前置发现'], ['E6', '前置终态到达'], ['E7', '配额空到达'], ['E8', '验收过'],
      ['E9', '验收不过（可修）'], ['E10', '修 N 轮熔断'], ['E11', '判据争议'], ['E12', '不可逆损害'],
      ['E13', '断链（心跳死）'], ['E14', '机械重派'], ['E15', '人中止'], ['E16', 'scope 取消'],
      ['E17', '收口 save'], ['E18', '终态通知人'], ['E19', '人查收回执'],
      ['E20', '等待开始（不驻留）'], ['E21', '黄灯人裁完'],
      ['E22', '记录复用（常设锚）'],
    ]
    expect(EVENTS).toEqual(DESIGN_EVENT_SET.map(([id]) => id))
    expect(EVENT_LABELS).toEqual(Object.fromEntries(DESIGN_EVENT_SET))

    // The two cells this watcher rides — both already in the table (no new cell).
    expect(cellFor('active', 'E7')).toMatchObject({ kind: 'transfer', to: 'active', effects: { cause: 'quota-wait' } })
    expect(cellFor('active', 'E4')).toMatchObject({ kind: 'transfer', to: 'active', effects: { sessionMode: 'active' } })
  })
})

describe('权限表 §6.2（分期4 选行夹具，回执 q-perm）', () => {
  it('human 类不入列 — a human-classified session never auto-freezes', () => {
    seed([record('t-human', { session: { id: 'sess-human', mode: 'active', reason: '' } })],
      { classes: { 'sess-human': 'human' } })
    free = BELOW

    const info = tickSustained(makeWatcher()) // 满轴 → 选行真的跑过，权限表是唯一拦截
    expect(info.verdict).toBe('below-enter')
    expect(info.frozen).toEqual([])
    const after = store.load().tasks['t-human']
    expect(after.session?.mode).toBe('active') // 底线: the machine leaves human rows alone
    expect(after.history).toHaveLength(0)
  })

  it('undeclared class reads human — no ledger row means no auto-freeze (fail toward 底线)', () => {
    seed([record('t-ghost', { session: { id: 'sess-ghost', mode: 'active', reason: '' } })], { classes: {} })
    free = BELOW

    expect(tickSustained(makeWatcher()).frozen).toEqual([])
    expect(store.load().tasks['t-ghost'].history).toHaveLength(0)
  })

  it('bot 只在自己 scope 内 — a bot row in an undeclared scope stays out', () => {
    seed(
      [record('t-foreign', { scope: 'content/ghost', session: { id: 'sess-bot', mode: 'active', reason: '' } })],
      { scopes: { 'content/tech/ai/dsh': { intent: '', prio: 'yellow', declaredAt: '2026-11-27T00:00:00.000Z' } } },
    )
    free = BELOW

    expect(tickSustained(makeWatcher()).frozen).toEqual([])
    expect(store.load().tasks['t-foreign'].history).toHaveLength(0)
  })

  it('positive control — a bot row inside its declared scope still freezes', () => {
    seed([record('t-bot', { session: { id: 'sess-bot2', mode: 'active', reason: '' } })])
    free = BELOW

    expect(tickSustained(makeWatcher()).frozen).toEqual(['t-bot'])
  })

  it('解冻永可用 — the wake path is never gated by class (§6.2 防自锁)', () => {
    seed(
      [record('t-human-wake', { session: { id: 'sess-h', mode: 'frozen', reason: '内存地板' }, cause: 'quota-wait' })],
      { classes: { 'sess-h': 'human' } },
    )
    free = HEALTHY
    const watcher = makeWatcher()

    expect(watcher.tick().verdict).toBe('above-wake')
    now += TIME_AXIS_MS
    const info = watcher.tick()
    expect(info.verdict).toBe('above-wake')
    expect(info.woken).toEqual(['t-human-wake'])
    expect(freezeSide.frozenOf('sess-h')).toBeNull() // 会话侧清冻（权威单源）
    // Phase A: 记录面零碰（种子 frozen 原样，两腿不改写）。
    expect(store.load().tasks['t-human-wake'].session?.mode).toBe('frozen')
  })
})

describe('三信号只读接入（分期4 tick 读数，E 事件集 diff = 0）', () => {
  it('every tick face carries the lamp + queueDepth readings', () => {
    seed([record('t-sig', { session: { id: 'sess-sig', mode: 'active', reason: '' } })])
    free = BELOW

    const info = tickSustained(makeWatcher({ readSignals: () => ({ lamp: 'red', queueDepth: 3 }) }))
    expect(info.signals).toEqual({ lamp: 'red', queueDepth: 3 })
    expect(info.verdict).toBe('below-enter') // readings never steer the verdict
    expect(info.frozen).toEqual(['t-sig'])
  })

  it('readings ride the healthy face too (observability on every verdict)', () => {
    seed([])
    free = HEALTHY

    const info = makeWatcher({ readSignals: () => ({ lamp: 'green', queueDepth: 0 }) }).tick()
    expect(info.verdict).toBe('above-wake')
    expect(info.signals).toEqual({ lamp: 'green', queueDepth: 0 })
  })

  it('a throwing signal reader fails open — empty readings, tick untouched', () => {
    seed([record('t-sig2', { session: { id: 'sess-sig2', mode: 'active', reason: '' } })])
    free = BELOW

    const info = tickSustained(makeWatcher({ readSignals: () => { throw new Error('lamp socket dead') } }))
    expect(info.signals).toEqual({})
    expect(info.verdict).toBe('below-enter')
    expect(info.frozen).toEqual(['t-sig2'])
  })

  it('no signal reader configured = empty readings (default seam)', () => {
    seed([])
    expect(makeWatcher().tick().signals).toEqual({})
  })
})

describe('Phase-3 每拍 1（§6.6 验收①：D3 解冻 / D4 冻结各每拍 1）', () => {
  it('冻结每拍 1：三个可冻行逐拍各冻一个（全冻 = 反例）', () => {
    seed([
      record('t-a', { session: { id: 's-a', mode: 'active', reason: '' } }),
      record('t-b', { session: { id: 's-b', mode: 'active', reason: '' } }),
      record('t-c', { session: { id: 's-c', mode: 'active', reason: '' } }),
    ])
    free = BELOW
    const watcher = makeWatcher()

    const first = tickSustained(watcher)
    expect(first.frozen).toHaveLength(1)
    expect(first.frozen.length).toBeLessThan(3) // 反例断言：一次 sustained tick 绝不全冻

    now += TIME_AXIS_MS
    const second = watcher.tick()
    expect(second.frozen).toHaveLength(1)
    expect(second.frozen[0]).not.toBe(first.frozen[0])

    now += TIME_AXIS_MS
    const third = watcher.tick()
    expect(third.frozen).toHaveLength(1)
    expect(new Set([...first.frozen, ...second.frozen, ...third.frozen]).size).toBe(3) // 三拍冻齐 = 流水

    now += TIME_AXIS_MS
    expect(watcher.tick().frozen).toEqual([]) // 全部已冻 → 无行可冻
    // Phase A: 记录面零碰（种子 active 原样）；冻结判据读会话侧单源。
    expect(store.load().tasks['t-a'].session?.mode).toBe('active')
    expect(freezeSide.frozenOf('s-a')).toMatchObject({ mode: 'frozen' })
    expect(freezeSide.frozenOf('s-b')).toMatchObject({ mode: 'frozen' })
    expect(freezeSide.frozenOf('s-c')).toMatchObject({ mode: 'frozen' })
  })

  it('解冻每拍 1：三个 quota-wait 冻结行逐拍各放一个（全醒 = 反例）', () => {
    seed([
      record('t-q1', { session: { id: 'q1', mode: 'frozen', reason: '内存地板' }, cause: 'quota-wait' }),
      record('t-q2', { session: { id: 'q2', mode: 'frozen', reason: '内存地板' }, cause: 'quota-wait' }),
      record('t-q3', { session: { id: 'q3', mode: 'frozen', reason: '内存地板' }, cause: 'quota-wait' }),
    ])
    free = HEALTHY
    const watcher = makeWatcher()

    const first = tickSustained(watcher)
    expect(first.woken).toHaveLength(1)
    expect(first.woken.length).toBeLessThan(3) // 反例断言：一次 sustained tick 绝不全醒

    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toHaveLength(1)
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toHaveLength(1)
    now += TIME_AXIS_MS
    expect(watcher.tick().woken).toEqual([]) // 全部已醒 → 无行可放
    // Phase A: 记录面零碰（种子 frozen 原样）；置醒判据读会话侧单源。
    expect(store.load().tasks['t-q1'].session?.mode).toBe('frozen')
    expect(freezeSide.frozenOf('q1')).toBeNull()
    expect(freezeSide.frozenOf('q2')).toBeNull()
    expect(freezeSide.frozenOf('q3')).toBeNull()
  })
})

describe('400M 深线全冻阀（§6.6 验收②：D5 纯水位零状态）', () => {
  it('free < 400M → 当拍全冻（时间轴旁路；全冻的唯一形态）', () => {
    seed([
      record('t-1', { session: { id: 's-1', mode: 'active', reason: '' } }),
      record('t-2', { session: { id: 's-2', mode: 'active', reason: '' } }),
    ])
    free = 300 * MB
    const watcher = makeWatcher()
    const info = watcher.tick() // 第一拍：zoneHeldMs = 0 —— 时间轴根本没起数
    expect(info.zoneHeldMs).toBe(0)
    expect([...info.frozen].sort()).toEqual(['t-1', 't-2']) // 当拍全冻 = D5 唯一 documented 全冻形态
    const after = store.load()
    // Phase A（摘镜像写）: 记录面零碰（种子 active 原样），深线阀全冻只落会话侧。
    expect(after.tasks['t-1'].session?.mode).toBe('active')
    expect(after.tasks['t-2'].session?.mode).toBe('active')
    expect(after.tasks['t-1'].cause).toBeUndefined()
    expect(after.tasks['t-1'].history).toHaveLength(0) // 零 E 发射（事件集 diff = 0）
    expect(freezeSide.frozenOf('s-1')).toMatchObject({ mode: 'frozen' })
    expect(freezeSide.frozenOf('s-2')).toMatchObject({ mode: 'frozen' })
    expect(freezeSide.freezeCalls.map((call) => call.sessionId).sort()).toEqual(['s-1', 's-2']) // 深线阀 = 会话侧全冻
  })

  it('深线阀候选 = 运行中（2026-12-16 甲案 m-note #freeze-running-only-1216）：停轮行足迹再大也不入全冻面', () => {
    seed([
      record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } }),
      record('t-stop-pending', { session: { id: 's-stop', mode: 'active', reason: '' } }),
    ])
    free = 300 * MB
    const watcher = makeWatcher({
      readOrderContext: () => orderContext({
        footprint: new Map([['s-run', 100], ['s-stop', 9999]]),
        running: new Set(['s-run']), // s-stop = 停轮待处理行
      }),
    })
    const info = watcher.tick() // 深线阀第一拍即动作（时间轴旁路）
    expect([...info.frozen]).toEqual(['t-run']) // 停轮豁免先于全冻面
    expect(freezeSide.freezeCalls.map((call) => call.sessionId)).toEqual(['s-run'])
    expect(store.load().tasks['t-stop-pending'].session?.mode).toBe('active') // 停轮行没被冻
  })

  it('D5/D9 零状态源 grep：watcher 与排序源无持久写、无阀状态字段', () => {
    const orderSrc = readFileSync(fileURLToPath(new URL('../src/host/freeze-order.ts', import.meta.url)), 'utf8')
    for (const src of [WATCHER_SRC, orderSrc]) {
      expect(src).not.toMatch(/writeFileSync\s*\(|appendFileSync\s*\(/) // FSM store.save 之外零持久写（阀不落盘；调用形态 grep，白名单正则字样不算）
      expect(src).not.toMatch(/deep(?:Since|Held|State|Timer)|valve(?:Since|Held|State|Timer)/) // 纯水位：阀无记忆字段
    }
  })
})

/** Injected order-context builder for the §6.6.3 fixtures (module scope). */
function orderContext(over: Partial<FreezeOrderContext> = {}): FreezeOrderContext {
  return { holderSessionId: null, footprint: new Map(), running: new Set(), grace: new Set(), ...over }
}

describe('§6.6.3 冻结序（§6.6 验收③：D14 认稿三断言 + D10 出生即判 + D9/D13 零工作项）', () => {
  it('① 持闸者优先：足迹最小的持闸者也排头（先于 2000MB 的非持闸者）', () => {
    seed([
      record('t-holder', { session: { id: 's-holder', mode: 'active', reason: '' } }),
      record('t-big', { session: { id: 's-big', mode: 'active', reason: '' } }),
    ])
    free = BELOW
    const watcher = makeWatcher({
      readOrderContext: () => orderContext({
        holderSessionId: 's-holder',
        footprint: new Map([['s-holder', 100], ['s-big', 2000]]),
        running: new Set(['s-holder', 's-big']), // 甲案：两行都须运行中才入候选
      }),
    })
    expect(tickSustained(watcher).frozen).toEqual(['t-holder'])
  })

  it('② 运行中组按足迹降序，停轮（空闲）行不入列（2026-12-16 甲案改判）；每拍取头递进 = 完整序', () => {
    seed([
      record('t-idle-hi', { session: { id: 's-idle-hi', mode: 'active', reason: '' } }),
      record('t-run-lo', { session: { id: 's-run-lo', mode: 'active', reason: '' } }),
      record('t-run-hi', { session: { id: 's-run-hi', mode: 'active', reason: '' } }),
    ])
    free = BELOW
    const watcher = makeWatcher({
      readOrderContext: () => orderContext({
        footprint: new Map([['s-idle-hi', 3000], ['s-run-lo', 500], ['s-run-hi', 1500]]),
        running: new Set(['s-run-lo', 's-run-hi']),
      }),
    })
    const order: string[] = []
    order.push(...tickSustained(watcher).frozen)
    now += TIME_AXIS_MS
    order.push(...watcher.tick().frozen)
    now += TIME_AXIS_MS
    order.push(...watcher.tick().frozen)
    // 运行中 1500 → 运行中 500；空闲 3000 永不入列（原第三拍 = t-idle-hi，甲案废止空闲档）
    expect(order).toEqual(['t-run-hi', 't-run-lo'])
    expect(store.load().tasks['t-idle-hi'].session?.mode).toBe('active') // 停轮行没被冻
  })

  it('③ 豁免恒前置于排序：human / human-thaw / grace 足迹再大也不入冻列', () => {
    seed([
      record('t-human', { session: { id: 's-human', mode: 'active', reason: '' } }),
      record('t-thaw', { session: { id: 's-thaw', mode: 'active', reason: '' } }),
      record('t-grace', { session: { id: 's-grace', mode: 'active', reason: '' } }),
      record('t-ok', { session: { id: 's-ok', mode: 'active', reason: '' } }),
    ], { classes: { 's-human': 'human', 's-thaw': 'bot-worker', 's-grace': 'bot-worker', 's-ok': 'bot-worker' } })
    // 三态豁免的读源 = 会话侧档位（Wave 2）：`s-thaw` 人解在案 ⇒ 不入冻列。
    freezeSide.state.set('s-thaw', { control: 'human-thaw', frozen: null })
    free = BELOW
    const watcher = makeWatcher({
      readOrderContext: () => orderContext({
        footprint: new Map([['s-human', 9999], ['s-thaw', 9999], ['s-grace', 9999], ['s-ok', 1]]),
        grace: new Set(['s-grace']),
        running: new Set(['s-human', 's-thaw', 's-grace', 's-ok']), // 甲案：四行都运行中，出局原因才专属各自豁免
      }),
    })
    // 若豁免没前置于排序，9999 足迹的三行之一会排头 —— 断言只放行 t-ok
    expect(tickSustained(watcher).frozen).toEqual(['t-ok'])
  })

  it('D10 出生即判：同足迹下只按 taskRef 字典序（attempts 字段已随 S3 退场，资历无特判）', () => {
    seed([
      record('t-aaa-fresh', { session: { id: 's-fresh', mode: 'active', reason: '' } }),
      record('t-zzz-veteran', { session: { id: 's-vet', mode: 'active', reason: '' } }),
    ])
    free = BELOW
    // 同足迹下 taskRef 字典序在后就排后 —— 资历/出生无特判、无插队
    expect(tickSustained(makeWatcher()).frozen).toEqual(['t-aaa-fresh'])
  })

  it('D9/D13 零工作项：源 grep 无批次队列/序号/批间计时器/中间批可见性字段', () => {
    const orderSrc = readFileSync(fileURLToPath(new URL('../src/host/freeze-order.ts', import.meta.url)), 'utf8')
    const both = WATCHER_SRC + orderSrc
    expect(both).not.toMatch(/batchQueue|batchSeq|batchTimer|批次队列|批次序号|批间计时|中间批可见/)
  })
})

describe('档2 kill 接线（§6.6 验收④配套：每拍恰 1 调、state 跨拍流转、离区复位）', () => {
  it('below-enter 持续 → killTick 每拍恰好 1 次，state 从前一拍结果流入，档1 座随行', () => {
    seed([])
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
    seed([])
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

  it('killTick 未配置 = no-op：信号面照常写、档2 审计面零行（真执行器绝不做类内默认值）', () => {
    seed([])
    free = BELOW
    const watcher = makeWatcher() // 无 killTick seam
    tickSustained(watcher)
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
