/**
 * §6.4 双阈值滞回 + 三态门控 夹具 (freeze-reclaim-phase2-1127 分期3, 验收②):
 * the three line readings (进场线 800M / 中带 800–1600M / 唤醒线 1600M) each
 * drive the watcher's zone, the 30s time axis gates every action (anti-
 * jitter), the dead band proves 进场与唤醒不来回抖 (hysteresis: freezing at
 * <800M never flips back before ≥1600M, and a wake never re-freezes above
 * the enter line), and the §6.4 三态 gates (human-thaw exempt from
 * auto-freeze / human-freeze locked against auto-wake / an UNSET gear = 按会话
 * 类分档 — `defaultFreezeControl` 单源: bot 类 → auto, human 类 → human-thaw)
 * are asserted on the real sustained pass. Wave 2 (freeze-exit-fsm-1203
 * 分期 3): the gates read `freezeSide.controlOf` and both legs WRITE the
 * session side — zero E emission, zero history rows. Phase A
 * (freeze-out-fsm-1216, 摘镜像写): the record face keeps ONLY the binding —
 * zero mirror writes, frozen-state assertions read `frozenOf`单源.
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — no user role
 * exists for a memory-threshold reading (bdd-title would be fiction, the
 * script header says so itself); bodies are seed -> act -> assert (corpus style).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FsmStore } from '../../dsh-task-fsm/src/host/store.ts'
import {
  DEFAULT_TIME_AXIS_MS, ENTER_LINE_BYTES, MemFloorWatcher, WAKE_LINE_BYTES,
} from '../src/host/mem-floor-watcher.ts'
import type { ScopeDecl, TaskRecord } from '../../dsh-task-fsm/src/core/schema.ts'
import type { SessionClass } from '../src/host/freeze-permission.ts'
import { defaultFreezeControl } from '../src/host/freeze-side.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from '../../dsh-task-fsm/tests/freeze-side-fixture.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const TOTAL = 16 * GB
const BELOW_ENTER = 799 * MB // < 800M 进场线
const MID_BAND = 1000 * MB // 800–1600M 中带死区
const NEAR_WAKE = 1599 * MB // 中带内、贴着唤醒线（死区仍不动作）
const ABOVE_WAKE = 1601 * MB // ≥ 1600M 唤醒线
const TIME_AXIS = DEFAULT_TIME_AXIS_MS

let dir: string
let store: FsmStore
let free: number
let now: number
/** Wave 2 读源夹具: 三态读口 = freezeSide.controlOf（写面同源，freeze-exit-fsm-1203 分期 3）. */
let freezeSide: FakeFreezeSide
/** seed() 的 attention 账（session → 类）——§6.2 分档缺省的类维输入. */
let classOf: Map<string, SessionClass>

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

function seed(tasks: TaskRecord[], classOverrides: Partial<Record<string, SessionClass>> = {}): void {
  const scopes = Object.fromEntries(
    [...new Set(tasks.map((t) => t.scope).filter((s) => s !== ''))]
      .map((s): [string, ScopeDecl] => [s, { intent: '', prio: 'yellow', declaredAt: '2026-11-27T00:00:00.000Z' }]),
  )
  store.save({ version: 1, scopes, tasks: Object.fromEntries(tasks.map((t) => [t.taskRef, t])) })
  // 读源改道夹具：种子行标 frozen/locked 的，会话侧同值种上（判据读 `frozenOf`
  // 单源）——要构造单侧脱钩的回归用例在 seed 后直接改 `freezeSide.state`。
  for (const task of tasks) {
    const sid = task.session?.id
    const mode = task.session?.mode
    if (sid === undefined || sid === '' || (mode !== 'frozen' && mode !== 'locked')) continue
    freezeSide.state.set(sid, { control: null, frozen: { mode, reason: task.session?.reason ?? '' } })
  }
  // Default: every session id → bot-worker (permission table always eligible,
  // so the only variable under test is the threshold / 三态 gate itself);
  // `classOverrides` exists for the §6.2 分档 default case (human → human-thaw).
  const classes = {
    ...Object.fromEntries(
      tasks.flatMap((t): [string, SessionClass][] => (t.session?.id ? [[t.session.id, 'bot-worker']] : [])),
    ),
    ...classOverrides,
  } as Record<string, SessionClass>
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

function makeWatcher(): MemFloorWatcher {
  return new MemFloorWatcher({
    store,
    dshHome: dir,
    maxRedisp: 3,
    freezeSide,
    readFreeMem: () => free,
    readTotalMem: () => TOTAL,
    now: () => now,
    // 档1 信号座钉进本测试 tmp（sustained 测试会写信号——绝不落真机 LOCALAPPDATA）
    tier1SignalPath: join(dir, 'tier1-hold'),
    // 甲案（m-note #freeze-running-only-1216）：种子行会话视为运行中——本档钉
    // 双阈值/时间轴机制面，不重述候选谓词（谓词本体归 freeze-order.spec）。
    readOrderContext: () => ({
      holderSessionId: null,
      footprint: new Map(),
      running: new Set(
        Object.values(store.load().tasks)
          .map((t) => t.session?.id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
      grace: new Set(),
    }),
  })
}

/** Enter the zone, hold the reading past the 30s axis, tick again. */
function tickSustained(watcher: MemFloorWatcher) {
  watcher.tick()
  now += TIME_AXIS
  return watcher.tick()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-dualthreshold-'))
  store = new FsmStore(join(dir, 'task-fsm-state.json'))
  free = 4 * GB
  now = 1_700_000_000_000
  freezeSide = makeFakeFreezeSide()
  classOf = new Map()
  // 三态读源夹具 = 生产同构：已存档位胜，未设值按 §6.2 分档（类 = seed 的 attention 账）。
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

  it('进场线 (free < 800M): sustained ≥30s freezes; the time axis holds it back before that', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    free = BELOW_ENTER
    const watcher = makeWatcher()

    const first = watcher.tick()
    expect(first.verdict).toBe('below-enter')
    expect(first.zoneHeldMs).toBe(0)
    expect(first.frozen).toEqual([]) // 越线即刻不动作 — 时间轴未满

    now += TIME_AXIS - 1
    const pending = watcher.tick()
    expect(pending.zoneHeldMs).toBe(TIME_AXIS - 1)
    expect(pending.frozen).toEqual([])

    now += 1
    const fired = watcher.tick()
    expect(fired.zoneHeldMs).toBe(TIME_AXIS)
    expect(fired.frozen).toEqual(['t-run'])
    // Phase A（摘镜像写）: 冻结只落会话侧（by=mem-reclaim），记录面零碰。
    expect(freezeSide.frozenOf('s-run')).toMatchObject({ mode: 'frozen', by: 'mem-reclaim' })
    expect(store.load().tasks['t-run'].session?.mode).toBe('active')
    expect(store.load().tasks['t-run'].cause).toBeUndefined()
  })

  it('中带 800–1600M: 新照常旧排队 — active runs, frozen queues, no action ever', () => {
    seed([
      record('t-new', { session: { id: 's-new', mode: 'active', reason: '' } }),
      record('t-old', { session: { id: 's-old', mode: 'frozen', reason: '排队位' }, cause: 'quota-wait' }),
    ])
    free = MID_BAND
    const watcher = makeWatcher()

    const info1 = watcher.tick()
    expect(info1.verdict).toBe('mid-band')
    now += TIME_AXIS * 10 // 死区里待再久也两向零动作
    const info2 = watcher.tick()
    expect(info2.verdict).toBe('mid-band')
    expect(info2.frozen).toEqual([])
    expect(info2.woken).toEqual([])

    const file = store.load()
    expect(file.tasks['t-new'].session?.mode).toBe('active') // 新照常
    expect(file.tasks['t-old'].session?.mode).toBe('frozen') // 旧排队
    expect(file.tasks['t-new'].history).toHaveLength(0)
    expect(file.tasks['t-old'].history).toHaveLength(0)
  })

  it('唤醒线 (free ≥ 1600M): sustained ≥30s wakes quota-wait; before that the freeze holds', () => {
    seed([record('t-old', { session: { id: 's-old', mode: 'frozen', reason: '内存让路' }, cause: 'quota-wait' })])
    free = ABOVE_WAKE
    const watcher = makeWatcher()

    const first = watcher.tick()
    expect(first.verdict).toBe('above-wake')
    expect(first.woken).toEqual([]) // 时间轴未满 → 冻结保持（判据读会话侧）
    expect(freezeSide.frozenOf('s-old')).toMatchObject({ mode: 'frozen' })

    now += TIME_AXIS - 1
    expect(watcher.tick().woken).toEqual([])

    now += 1
    const fired = watcher.tick()
    expect(fired.woken).toEqual(['t-old'])
    const after = store.load().tasks['t-old']
    // Phase A（摘镜像写）: 记录面零碰（种子 frozen 原样），置醒只清会话侧。
    expect(after.session?.mode).toBe('frozen')
    expect(after.history).toHaveLength(0) // 分期 3: 唤醒腿⛔ 零 E 发射 = 零 history 行
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-old', frozen: null }])
    expect(freezeSide.frozenOf('s-old')).toBeNull()
  })
})

describe('滞回不来回抖（验收②：死区 + 时间轴双防）', () => {
  it('freeze at <800M, then dead-band readings (even 1599M) never wake it — only ≥1600M does', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    const watcher = makeWatcher()

    free = BELOW_ENTER
    expect(tickSustained(watcher).frozen).toEqual(['t-run'])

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
    expect(tickSustained(watcher).woken).toEqual(['t-run'])
  })

  it('after a wake, dead-band readings never re-freeze — only <800M does', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    const watcher = makeWatcher()

    free = BELOW_ENTER
    expect(tickSustained(watcher).frozen).toEqual(['t-run'])
    free = ABOVE_WAKE
    expect(tickSustained(watcher).woken).toEqual(['t-run'])

    // 醒后回到中带：不回冻（进场线之上新照常）
    for (const reading of [MID_BAND, NEAR_WAKE, MID_BAND]) {
      free = reading
      watcher.tick()
      now += TIME_AXIS * 3
      const info = watcher.tick()
      expect(info.verdict).toBe('mid-band')
      expect(info.frozen).toEqual([])
      expect(store.load().tasks['t-run'].session?.mode).toBe('active')
    }

    // 只有重新跌破进场线（且满轴）才再次冻
    free = BELOW_ENTER
    expect(tickSustained(watcher).frozen).toEqual(['t-run'])
  })

  it('oscillation across the enter line without sustaining 30s never freezes (时间轴防抖)', () => {
    seed([record('t-run', { session: { id: 's-run', mode: 'active', reason: '' } })])
    const watcher = makeWatcher()

    // 799M ↔ 801M 每 10s 摆动：越区即重数时间轴，任何一侧都攒不满 30s
    for (let i = 0; i < 6; i++) {
      free = BELOW_ENTER
      watcher.tick()
      now += 10_000
      free = 801 * MB
      watcher.tick()
      now += 10_000
    }
    const info = watcher.tick()
    expect(info.frozen).toEqual([])
    expect(store.load().tasks['t-run'].session?.mode).toBe('active')
    expect(store.load().tasks['t-run'].history).toHaveLength(0)
  })

  it('oscillation across the wake line without sustaining 30s never wakes (时间轴防抖)', () => {
    seed([record('t-old', { session: { id: 's-old', mode: 'frozen', reason: '内存让路' }, cause: 'quota-wait' })])
    const watcher = makeWatcher()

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
    expect(store.load().tasks['t-old'].session?.mode).toBe('frozen') // 记录面零碰（种子原值）
    expect(store.load().tasks['t-old'].history).toHaveLength(0)
  })
})

describe('三态 freezeControl 门控（§6.4 裁定 #16，watcher 面 · Wave 2 读源 = 会话侧档位）', () => {
  it('human-thaw 豁免期不入自动冻列 — a sustained below-enter pass skips the row', () => {
    seed([record('t-kept', { session: { id: 's-kept', mode: 'active', reason: '' } })])
    freezeSide.state.set('s-kept', { control: 'human-thaw', frozen: null }) // 人解在案 = 会话侧投影键
    free = BELOW_ENTER

    const info = tickSustained(makeWatcher()) // 满轴 → 选行真跑过，三态是唯一拦截
    expect(info.verdict).toBe('below-enter')
    expect(info.frozen).toEqual([])
    expect(freezeSide.freezeCalls).toHaveLength(0) // 会话侧零写
    const after = store.load().tasks['t-kept']
    expect(after.session?.mode).toBe('active')
    expect(after.history).toHaveLength(0)
  })

  it('human-freeze 只有人能解 — a sustained above-wake pass never auto-wakes it', () => {
    seed([record('t-locked', {
      session: { id: 's-locked', mode: 'frozen', reason: '内存让路' },
      cause: 'quota-wait',
    })])
    freezeSide.state.set('s-locked', { control: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路' } })
    free = ABOVE_WAKE

    const info = tickSustained(makeWatcher())
    expect(info.verdict).toBe('above-wake')
    expect(info.woken).toEqual([])
    expect(freezeSide.setFrozenCalls).toHaveLength(0) // 人工冻结锁 = 会话侧零写
    const after = store.load().tasks['t-locked']
    expect(after.session?.mode).toBe('frozen')
    expect(after.history).toHaveLength(0)
  })

  it('缺省 = 按会话类分档：bot 类未设值 → 自动托管，双向照常 (positive control)', () => {
    seed([record('t-auto', { session: { id: 's-auto', mode: 'active', reason: '' } })]) // 默认类 bot-worker
    const watcher = makeWatcher()

    free = BELOW_ENTER
    expect(tickSustained(watcher).frozen).toEqual(['t-auto'])
    expect(freezeSide.freezeCalls).toHaveLength(1)
    free = ABOVE_WAKE
    expect(tickSustained(watcher).woken).toEqual(['t-auto'])
    expect(freezeSide.setFrozenCalls).toEqual([{ sessionId: 's-auto', frozen: null }])
    expect(store.load().tasks['t-auto'].session?.mode).toBe('active')
    expect(store.load().tasks['t-auto'].history).toHaveLength(0) // 双腿都零 history
  })

  it('缺省 = 按会话类分档：human 类未设值 → human-thaw → 不入自动冻列（§6.2 底线）', () => {
    seed([record('t-human', { session: { id: 's-hd', mode: 'active', reason: '' } })], { 's-hd': 'human' })
    free = BELOW_ENTER

    const info = tickSustained(makeWatcher()) // 档位面未设值 ⇒ 走 defaultFreezeControl 单源
    expect(info.verdict).toBe('below-enter')
    expect(info.frozen).toEqual([])
    expect(freezeSide.freezeCalls).toHaveLength(0)
    expect(store.load().tasks['t-human'].session?.mode).toBe('active')
    expect(store.load().tasks['t-human'].history).toHaveLength(0)
  })

  it('explicit auto = 自动托管 (撤豁免后回托管，双向照常)', () => {
    seed([record('t-revoked', {
      session: { id: 's-revoked', mode: 'active', reason: '' },
    })])
    freezeSide.state.set('s-revoked', { control: 'auto', frozen: null })
    const watcher = makeWatcher()

    free = BELOW_ENTER
    expect(tickSustained(watcher).frozen).toEqual(['t-revoked'])
    expect(freezeSide.freezeCalls).toHaveLength(1)
  })
})
