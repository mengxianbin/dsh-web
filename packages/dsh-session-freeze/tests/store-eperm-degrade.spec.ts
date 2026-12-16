/**
 * fsm-save-eperm-1212 — write-segment degradation specs (任务书判据①②③).
 *
 * The 2026-12-12 03:45 host death: `renameSync` threw `EPERM` (antivirus
 * scan window) inside `FsmStore.save()`, the throw travelled the uncought
 * `MemFloorWatcher.tick` path to the event-loop top and the host exited 1.
 * `save()` now separates the two failure kinds — schema violations still
 * throw (fail-closed, zero regression), transient environmental IO errors
 * (`EPERM`/`EBUSY`/`EACCES`/`EAGAIN`) degrade after a bounded retry. These
 * specs pin the contract:
 *
 *   1. (判据①) rename EPERM → `save()` does not throw, one loud
 *      `console.error` is on the face, disk stays byte-identical, temp is
 *      cleaned — the process cannot die of it (also asserted through the
 *      former crash path `MemFloorWatcher.tick`: since Phase A
 *      freeze-out-fsm-1216 the freeze leg carries ZERO store writes, so the
 *      EPERM seam is never reached — stronger than surviving it).
 *   2. (判据②) a rename that fails continuously stops **bounded** — exactly
 *      3 attempts, wall time ≤ the 150 ms backoff cap, no infinite retry.
 *   3. (判据③) a schema violation still throws with the ledger untouched,
 *      even while the fs is failing — the two paths never mix (zero
 *      regression on fail-closed).
 *   4. (裁定 Q3) non-transient fs errors (ENOSPC) keep the old behaviour:
 *      throw, no retry — only the closed transient set degrades.
 *
 * `renameSync` is the single mocked seam (`vi.mock('node:fs')` partial);
 * every other fs call runs for real against a per-test tmp dir.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyFsmFile, type FsmFile, type TaskRecord } from '../../dsh-task-fsm/src/core/schema.ts'
import { FsmStore } from '../../dsh-task-fsm/src/host/store.ts'
import {
  DEFAULT_TIME_AXIS_MS,
  MemFloorWatcher,
} from '../src/host/mem-floor-watcher.ts'
import { TIER1_SIGNAL_NAME } from '../src/host/tier1-signal.ts'
import { defaultFreezeControl } from '../src/host/freeze-side.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from '../../dsh-task-fsm/tests/freeze-side-fixture.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3
const BELOW = 500 * MB // < 800M 进场线
const TOTAL = 16 * GB

/** Hoisted control board for the one mocked fs seam. */
const fsControl = vi.hoisted(() => ({
  /** Flip on to make every `renameSync` throw `nextCode`. */
  failRename: false,
  /** Attempts observed since the last reset (bounded-retry counter). */
  renameCalls: 0,
  /** Errno code thrown while failing (transient or not). */
  nextCode: 'EPERM',
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const renameSync = ((oldPath: import('node:fs').PathLike, newPath: import('node:fs').PathLike) => {
    fsControl.renameCalls += 1
    if (fsControl.failRename) {
      const err = new Error(
        `${fsControl.nextCode}: operation not permitted, rename '${String(oldPath)}' -> '${String(newPath)}'`,
      ) as NodeJS.ErrnoException
      err.code = fsControl.nextCode
      err.errno = -4048
      err.syscall = 'rename'
      throw err
    }
    return actual.renameSync(oldPath, newPath)
  }) as typeof actual.renameSync
  return { ...actual, renameSync }
})

function sample(): FsmFile {
  const file = emptyFsmFile()
  file.scopes['content/tech/ai/dsh'] = { intent: '施工', prio: 'yellow', declaredAt: '2026-12-12T00:00:00.000Z' }
  file.tasks['content/tech/ai/dsh/tasks.md#demo'] = record('content/tech/ai/dsh/tasks.md#demo')
  return file
}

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

/** A structurally invalid ledger: the schema check must reject it. */
function invalidSample(): FsmFile {
  const bad = sample()
  // @ts-expect-error deliberately invalid enum value
  bad.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'running'
  return bad
}

let dir: string
let store: FsmStore
let ledgerPath: string
let errSpy: ReturnType<typeof vi.spyOn>

function degradedCalls(): number {
  return (errSpy.mock.calls as unknown[][]).filter((c) => String(c[0]).includes('save degraded')).length
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'task-fsm-eperm-'))
  ledgerPath = join(dir, 'task-fsm-state.json')
  store = new FsmStore(ledgerPath)
  fsControl.failRename = false
  fsControl.renameCalls = 0
  fsControl.nextCode = 'EPERM'
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('fsm-save-eperm-1212 判据①: transient EPERM degrades loudly, never throws', () => {
  it('rename EPERM → save() does not throw, logs one loud line, leaves the ledger byte-identical, cleans the temp', () => {
    store.save(sample())
    const before = readFileSync(ledgerPath, 'utf8')

    fsControl.failRename = true
    fsControl.renameCalls = 0
    const next = sample()
    next.tasks['content/tech/ai/dsh/tasks.md#another'] = record('content/tech/ai/dsh/tasks.md#another')

    expect(() => store.save(next)).not.toThrow() // 进程不退出的保存面：不逃逸 = 不可能打死事件循环顶层
    expect(degradedCalls()).toBe(1) // 响亮日志在场（恰一行）
    expect(String(errSpy.mock.calls[0]?.[0])).toMatch(/save degraded \(fsm-save-eperm-1212\)/)
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before) // 磁盘账本保持原样
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]) // 孤儿 tmp 已清
    expect(store.load().tasks['content/tech/ai/dsh/tasks.md#another']).toBeUndefined() // 丢弃的写没进读面
  })

  it('former crash path: MemFloorWatcher.tick (freeze below-enter) never touches the store face — EPERM unreachable (Phase A 摘镜像写), keeps ticking', () => {
    // —— 夹具 = watcher 规格同构：一颗绑定会话的活跃行 + attention 账 ——
    const doc = emptyFsmFile()
    doc.scopes['content/tech/ai/dsh'] = { intent: '', prio: 'yellow', declaredAt: '2026-12-12T00:00:00.000Z' }
    doc.tasks['content/tech/ai/dsh/tasks.md#t-freeze'] = record('content/tech/ai/dsh/tasks.md#t-freeze', {
      session: { id: 'session-a', mode: 'active', reason: '' },
    })
    store.save(doc)
    writeFileSync(
      join(dir, 'session-attention.json'),
      JSON.stringify({
        version: 1,
        sessions: { 'session-a': { class: 'bot-worker', defaultApplied: true, source: 'dispatch', updatedAt: '' } },
      }),
      'utf8',
    )

    const freezeSide: FakeFreezeSide = makeFakeFreezeSide()
    freezeSide.controlOf = (id) => freezeSide.state.get(id)?.control ?? defaultFreezeControl('bot-worker')
    let free = BELOW
    let now = 1_700_000_000_000
    const watcher = new MemFloorWatcher({
      store,
      dshHome: dir,
      maxRedisp: 3,
      freezeSide,
      readFreeMem: () => free,
      readTotalMem: () => TOTAL,
      now: () => now,
      tier1SignalPath: join(dir, TIER1_SIGNAL_NAME),
      // 甲案（m-note #freeze-running-only-1216）：种子行会话视为运行中——本档钉
      // 的是 store EPERM 降级面，不重述候选谓词（谓词本体归 freeze-order.spec）。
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

    // 首拍时间轴未满 → 零动作；第二拍真正走冻腿（Phase A 摘镜像写后零 store 面）。
    watcher.tick()
    now += DEFAULT_TIME_AXIS_MS
    fsControl.failRename = true
    fsControl.renameCalls = 0

    const info = watcher.tick() // 崩溃栈原路径的 Phase A 形态：冻腿不再 save → EPERM 打不到 watcher
    expect(info.verdict).toBe('below-enter')
    expect(info.frozen).toEqual(['content/tech/ai/dsh/tasks.md#t-freeze']) // 决策照常产出
    expect(degradedCalls()).toBe(0) // 镜像写已摘 → 零 store.save → 零降级日志（比「幸存」更强 = 根本没碰）
    expect(fsControl.renameCalls).toBe(0) // 注入武装下 rename 零调 = 记录面零写自证
    // 磁盘仍是原账本（冻腿不写盘），进程活着且能继续 tick：
    expect(JSON.parse(readFileSync(ledgerPath, 'utf8')).tasks['content/tech/ai/dsh/tasks.md#t-freeze'].session.mode).toBe('active')
    expect(() => watcher.tick()).not.toThrow()
  })
})

describe('fsm-save-eperm-1212 判据②: bounded retry — no infinite loop', () => {
  it('rename fails continuously → exactly 3 attempts and a bounded stop (backoff ≤150 ms)', () => {
    store.save(sample())
    fsControl.failRename = true
    fsControl.renameCalls = 0

    const t0 = Date.now()
    store.save(sample())
    const elapsed = Date.now() - t0

    expect(fsControl.renameCalls).toBe(3) // 有界停止：恰 3 次，不无限重试
    expect(elapsed).toBeLessThan(1000) // 总时长受50→100ms 退避帽约束（≤150ms + 3 次 IO，余量）
    expect(degradedCalls()).toBe(1)
  })

  it('a degraded write self-heals: the next save (fs recovered) lands the document', () => {
    store.save(sample())
    const next = sample()
    next.tasks['content/tech/ai/dsh/tasks.md#later'] = record('content/tech/ai/dsh/tasks.md#later')

    fsControl.failRename = true
    store.save(next) // 第一笔被丢弃
    expect(store.load().tasks['content/tech/ai/dsh/tasks.md#later']).toBeUndefined()

    fsControl.failRename = false
    store.save(next) // 下次写再试 →落盘
    expect(store.load().tasks['content/tech/ai/dsh/tasks.md#later']).toBeDefined()
    expect(JSON.parse(readFileSync(ledgerPath, 'utf8')).tasks['content/tech/ai/dsh/tasks.md#later']).toBeDefined()
  })
})

describe('fsm-save-eperm-1212 判据③: schema fail-closed zero regression', () => {
  it('a schema-invalid document still throws with the ledger untouched (fs healthy)', () => {
    store.save(sample())
    const before = readFileSync(ledgerPath, 'utf8')
    fsControl.renameCalls = 0

    expect(() => store.save(invalidSample() as unknown as FsmFile)).toThrow(/unknown state/)
    expect(fsControl.renameCalls).toBe(0) // 校验在任何 fs 触碰之前
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before)
    expect(degradedCalls()).toBe(0) // 绝不被降级路径吞掉
  })

  it('a schema-invalid document still throws even while the fs is failing — the two paths never mix', () => {
    store.save(sample())
    const before = readFileSync(ledgerPath, 'utf8')
    fsControl.failRename = true
    fsControl.renameCalls = 0

    expect(() => store.save(invalidSample() as unknown as FsmFile)).toThrow(/unknown state/)
    expect(fsControl.renameCalls).toBe(0) // schema 错误根本不进重试/降级段
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before)
    expect(degradedCalls()).toBe(0)
  })
})

describe('fsm-save-eperm-1212 裁定 Q3: only the closed transient set degrades', () => {
  it('a non-transient fs error (ENOSPC) still throws, with no retry — unchanged pre-existing behaviour', () => {
    store.save(sample())
    fsControl.failRename = true
    fsControl.nextCode = 'ENOSPC'
    fsControl.renameCalls = 0

    expect(() => store.save(sample())).toThrow(/ENOSPC/)
    expect(fsControl.renameCalls).toBe(1) // 非瞬时族零重试、照旧穿顶
    expect(degradedCalls()).toBe(0)
  })
})
