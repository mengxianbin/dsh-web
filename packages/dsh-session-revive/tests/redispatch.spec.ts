/**
 * fsm-e14-redispatch-1205 发射腿单元夹具（Q1=B「救不活才动账」行为面）：
 * ① decision=skip → E13→E14→派新一气呵成（顺序 + evidence + taskRef 断言）；
 * ② decision=revive → 零写挂起，救活（stall-cleared activity）零成本；
 * ③ 挂起的失败分支（nudge-failed / disposed / 救援窗口耗尽）才走链；
 * ④ 闸3 relay 在飞 = 让路零写；preflight 三拒（无绑定记录 / 无 workspace 行 /
 *    无 worktree 预案）= 零写响亮报；⑤ G5 熔断 409 = redispatch-blowout 停手；
 * ⑥ shadow（enabled:false）零动作。
 *
 * test-standards-allow: unit fixture over injected ports; titles state the contract
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRedispatchLeg,
  type RedispatchLeg,
  type RedispatchLogRecord,
  type RedispatchObserved,
  type RedispatchPorts,
} from '../src/redispatch.ts'

const TASK = 'content/tech/ai/dsh/tasks.md#redispatch-unit-fixture'
const DEAD = 'session-dead-unit'
const WORKSPACE = 'workspace-unit'
const TURN_OPEN_MS = 30 * 60 * 1000

interface Script {
  tasks?: Record<string, Record<string, unknown>>
  e13?: { status: number; json: Record<string, unknown> }
  e14?: { status: number; json: Record<string, unknown> }
  dispatch?: { status: number; json: Record<string, unknown> }
}

interface Harness {
  leg: RedispatchLeg
  calls: Array<{ method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }>
  logs: RedispatchLogRecord[]
  dispose: () => void
}

const defaultTasks = (): Record<string, Record<string, unknown>> => ({
  [TASK]: {
    state: 'active',
    session: { id: DEAD, mode: 'active', reason: '' },
    worktreePlan: '开 worktree .wt/unit-fixture 再动手',
    title: '单元夹具',
    attempts: { redisp: 0, autofix: 0 },
  },
})

function makeHarness(script: Script = {}, options: { workspace?: boolean; enabled?: boolean } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'redispatch-unit-'))
  mkdirSync(join(dir, 'storages'), { recursive: true })
  if (options.workspace !== false) {
    writeFileSync(
      join(dir, 'storages', 'workspace.json'),
      JSON.stringify({ tables: { workspaces: { [WORKSPACE]: { sessionIds: [DEAD] } } } }),
    )
  }
  const calls: Harness['calls'] = []
  const logs: RedispatchLogRecord[] = []
  const ports: RedispatchPorts = {
    getJson: async (path) => {
      calls.push({ method: 'GET', path })
      return { status: 200, json: { ok: true, file: { tasks: script.tasks ?? defaultTasks() } } }
    },
    postJson: async (path, body) => {
      calls.push({ method: 'POST', path, body })
      if (path === '/api/task-fsm/transition') {
        return body.event === 'E13'
          ? (script.e13 ?? { status: 200, json: { ok: true } })
          : (script.e14 ?? { status: 200, json: { ok: true } })
      }
      if (path === '/api/session-dispatch') {
        return script.dispatch ?? { status: 200, json: { ok: true, sessionId: 'session-new-unit' } }
      }
      return { status: 404, json: { ok: false, error: `unexpected path: ${path}` } }
    },
  }
  const leg = createRedispatchLeg(ports, {
    enabled: options.enabled ?? true,
    turnOpenMs: TURN_OPEN_MS,
    dshHome: dir,
    log: (record) => logs.push(record),
  })
  return { leg, calls, logs, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

const decision = (action: string, at = 1_000): RedispatchObserved[] =>
  [{ kind: 'decision', at, sessionId: DEAD, action, ...(action === 'revive' ? { plannedAt: at + 60_000 } : { reason: 'breaker-trip' }) } as RedispatchObserved]

const posts = (h: Harness): Harness['calls'] => h.calls.filter((call) => call.method === 'POST')

const disposers: Array<() => void> = []
afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.()
})
const harness = (script?: Script, options?: { workspace?: boolean; enabled?: boolean }): Harness => {
  const h = makeHarness(script, options)
  disposers.push(h.dispose)
  return h
}

describe('redispatch 发射腿（fsm-e14-redispatch-1205，Q1=B）', () => {
  it('① decision=skip → 一气 E13→E14→派新：顺序、evidence、taskRef、sessionClass 全在', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(h.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/task-fsm/state',
      'POST /api/task-fsm/transition',
      'POST /api/task-fsm/transition',
      'POST /api/session-dispatch',
    ])
    const [e13, e14] = posts(h)
    expect(e13.body).toMatchObject({ taskRef: TASK, event: 'E13', evidence: { stalled: true } })
    expect(e14.body).toMatchObject({ taskRef: TASK, event: 'E14', evidence: { stalled: true } })
    const dispatch = h.calls[3]!
    expect(dispatch.body).toMatchObject({
      workspaceId: WORKSPACE,
      taskRef: TASK,
      sessionClass: 'bot-worker',
      permission: 'danger-full-access',
    })
    expect(String(dispatch.body?.prompt)).toContain('开 worktree .wt/unit-fixture 再动手') // 记录预案行原文入 prompt（planSeam G1 面：开 worktree 命中）
    expect(String(dispatch.body?.prompt)).toContain(TASK)
    expect(h.logs.map((line) => line.event)).toContain('redispatch-ok')
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-ok', sessionId: DEAD })
  })

  it('② decision=revive → 零写挂起；同会话救活（activity）→ 挂起清零零成本', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    expect(posts(h)).toHaveLength(0) // Q1-B：救援在飞 = 一笔 FSM 写都没有
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { reason: 'decision-revive' } })
    await h.leg.observe({
      kind: 'log',
      at: 2_000,
      event: 'stall-cleared',
      sessionId: DEAD,
      detail: { cause: 'turn-open-stall', reason: 'activity' },
    })
    expect(h.logs.map((line) => line.event)).toContain('redispatch-rescued')
    await h.leg.tick(9_999_999) // 挂起已清 → 窗口耗尽也不再发
    expect(posts(h)).toHaveLength(0)
  })

  it('③a 挂起 + nudge-failed → 救不活走链', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.observe({ kind: 'log', at: 2_000, event: 'nudge-failed', sessionId: DEAD, detail: { error: 'E_SEND' } })
    expect(posts(h).map((call) => call.body?.event ?? call.path)).toEqual(['E13', 'E14', '/api/session-dispatch'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-ok' })
  })

  it('③b 挂起 + 会话已处置（disposed）→ 救不活走链', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.observe({
      kind: 'log',
      at: 2_000,
      event: 'stall-cleared',
      sessionId: DEAD,
      detail: { cause: 'turn-open-stall', reason: 'disposed' },
    })
    expect(posts(h).map((call) => call.body?.event ?? call.path)).toEqual(['E13', 'E14', '/api/session-dispatch'])
    expect(h.calls[0]?.path).toBe('/api/task-fsm/state')
  })

  it('③c 挂起 + 救援窗口耗尽（tick 骑既有 sweep）→ 救不活走链', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.tick(1_000 + TURN_OPEN_MS - 1) // 窗口内不发
    expect(posts(h)).toHaveLength(0)
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h).map((call) => call.body?.event ?? call.path)).toEqual(['E13', 'E14', '/api/session-dispatch'])
    expect(h.logs.some((line) => line.event === 'redispatch-ok')).toBe(true)
  })

  it('④ 闸3：relay 意图在飞 → 让路零写（防双派）', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: true })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { reason: 'relay-in-flight' } })
  })

  it('⑤a preflight：无绑定记录 → 零写跳过（第一笔 FSM 写之前）', async () => {
    const h = harness({ tasks: {} })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(h.calls.map((call) => call.path)).toEqual(['/api/task-fsm/state'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-skip', detail: { reason: 'no-bound-record' } })
  })

  it('⑤b preflight：workspace.json 无该会话行 → 零写跳过（响亮）', async () => {
    const h = harness({}, { workspace: false })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-skip', detail: { reason: 'no-workspace-row' } })
  })

  it('⑤c preflight：记录缺 worktree 预案（G1 必拒）→ 零写跳过', async () => {
    const tasks = defaultTasks()
    tasks[TASK]!.worktreePlan = ''
    const h = harness({ tasks })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-skip', detail: { reason: 'no-worktree-plan' } })
  })

  it('⑥ G5 熔断 409 → redispatch-blowout 响亮停手（不发 E14、不派）', async () => {
    const h = harness({
      e13: { status: 409, json: { ok: false, kind: 'guard-refused', guard: 'G5', detail: '重派 3/3 已熔断（停手人裁）' } },
    })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h).map((call) => call.body?.event)).toEqual(['E13'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-blowout', detail: { guard: 'G5' } })
  })

  it('⑦ E14 段失败（非熔断）→ 响亮停手，派发不发', async () => {
    const h = harness({ e14: { status: 409, json: { ok: false, kind: 'guard-refused', guard: 'G2', detail: '同任务活会话在册' } } })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h).map((call) => call.body?.event ?? call.path)).toEqual(['E13', 'E14'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-e14-refused', detail: { guard: 'G2' } })
  })

  it('⑧ shadow（enabled:false）零动作 —— 与发 nudge 同门', async () => {
    const h = harness(undefined, { enabled: false })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    await h.leg.tick(9_999_999)
    expect(h.calls).toHaveLength(0)
    expect(h.logs).toHaveLength(0)
  })
})
