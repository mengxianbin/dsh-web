/**
 * 死会话释放通路（fsm-release-path-1205）—— E13/G5 极性与释放红绿夹具：
 * ① 断链证据在场（evidence.stalled=true）→ E13 放行并释放 session.id，
 *    派发 409 闸判据（countLiveTaskSessions，闸① 同口径）读数清零 = 死绑定可重派；
 * ② 活链（stalled=false；无证据经 sources.ts 映射同此值）→ E13 照拒 G5
 *    （正向不误放，且 fail-closed：零证据不判死）；
 * ③ 双跑反例：旧绑定仍在（live=1）→ E14 被 G2 拒（释放 ≠ 放开双跑）；
 * ④ 释放后 E14 机械重派认领新会话 → active + 新 session.id（换人重派通）；
 * ⑤ 路由级复跑：REAL /api/task-fsm/transition 两向读数——活链 409 G5 / 断链 200
 *    且释放落盘（现场 409 的绿读数面）。
 *
 * test-standards-allow: route unit tests over a synthetic FSM record; titles state the contract, not user roles
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyTransition } from '../src/core/fsm.ts'
import type { GuardDeps } from '../src/core/guards.ts'
import type { FsmFile, TaskRecord } from '../src/core/schema.ts'
import { countLiveTaskSessions } from '../src/host/sources.ts'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'

const TASK_REF = 'content/tech/ai/dsh/tasks.md#release-path-fixture'
const SCOPE = 'content/tech/ai/dsh'
const at = '2026-12-05T06:00:00.000Z'

/** 死/活绑定记录：active + 绑定 session.id（G2 活口径的输入形状）。 */
function bound(id: string): TaskRecord {
  return {
    version: 1,
    taskRef: TASK_REF,
    scope: SCOPE,
    state: 'active',
    queue: 'none',
    attempts: { redisp: 0, autofix: 0 },
    history: [],
    session: { id, mode: 'active', reason: '' },
  }
}

function fileOf(record: TaskRecord): FsmFile {
  return { version: 1, scopes: { [SCOPE]: { prio: 'red', intent: '夹具', declaredAt: '2026-12-05' } }, tasks: { [TASK_REF]: record } }
}

/**
 * 守卫依赖——与 makeHostDeps 同构：G2 的 liveTaskSessions 走真 countLiveTaskSessions
 * （按被测记录现算，双跑反例不靠手工注入），G5 的 heartbeat = evidence.stalled 映射面。
 */
function deps(record: TaskRecord, stalled: boolean, redisp = 0, maxRedisp = 3): GuardDeps {
  return {
    taskbookHasWorktreePlan: () => true,
    liveTaskSessions: (ref) => countLiveTaskSessions(fileOf(record), ref),
    scopeRegistered: () => true,
    acceptanceReadings: () => [{ name: 'vitest', ok: true }],
    heartbeat: () => ({ stalled, redisp, maxRedisp }),
    writer: () => 'acceptance-gate',
  }
}

describe('死会话释放通路（fsm-release-path-1205，E13/G5 极性）', () => {
  it('① 断链判死在场 → E13 放行并释放 session.id（派发 409 闸读数清零）', () => {
    const record = bound('session-dead-1205')
    const result = applyTransition(record, 'E13', deps(record, true), { at })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('blocked')
    expect(result.record.session?.id).toBe('')
    expect(result.record.attempts.redisp).toBe(1)
    expect(result.record.cause).toBe('chain-dead')
    // 闸① 判据（fsm-seam fsmLiveGateOf 同口径）：释放后 = clear，dispatch 不再 409。
    expect(countLiveTaskSessions(fileOf(result.record), TASK_REF)).toBe(0)
  })

  it('② 活链上 E13 照拒：stalled=false（无证据同值）→ guard G5，记录原样、绑定不释放', () => {
    const record = bound('session-live-1205')
    const result = applyTransition(record, 'E13', deps(record, false), { at })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('guard-refused')
    expect(result.guard).toBe('G5')
    // 活绑定仍是 live → 派发 409 闸照拒（防双跑保持）。
    expect(countLiveTaskSessions(fileOf(record), TASK_REF)).toBe(1)
  })

  it('③ 双跑反例：旧绑定仍在（blocked ∧ id 非空，live=1）→ E14 被 G2 拒', () => {
    const record: TaskRecord = {
      ...bound('session-still-alive-1205'),
      state: 'blocked',
      cause: 'chain-dead',
      attempts: { redisp: 1, autofix: 0 },
    }
    const result = applyTransition(record, 'E14', deps(record, true), { at })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('guard-refused')
    expect(result.guard).toBe('G2')
    expect(countLiveTaskSessions(fileOf(record), TASK_REF)).toBe(1)
  })

  it('④ 释放后 E14 机械重派认领新会话 → active + 新 session.id（换人重派通）', () => {
    const released: TaskRecord = {
      ...bound(''),
      state: 'blocked',
      cause: 'chain-dead',
      attempts: { redisp: 1, autofix: 0 },
    }
    const result = applyTransition(released, 'E14', deps(released, true, 1), { at, sessionId: 'session-new-1205' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('active')
    expect(result.record.session?.id).toBe('session-new-1205')
    expect(result.record.cause).toBeUndefined()
    expect(countLiveTaskSessions(fileOf(result.record), TASK_REF)).toBe(1)
  })
})

// ---- 路由级复跑（REAL transition handler × REAL FsmStore，现场 409 的绿读数面） ----

interface FakeRes {
  status: number
  body: string
  writeHead(status: number, headers?: Record<string, string>): void
  end(body?: string | Buffer): void
}

function fakeRes(): FakeRes {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      if (body !== undefined) this.body = body.toString()
    },
  }
}

function post(url: string, payload: unknown): IncomingMessage {
  // Buffer chunk: readBoundedJson concats chunks — string chunks throw inside
  // the route's body reader and surface as a spurious 400.
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

type Route = ReturnType<typeof makeTaskFsmRoutes>[number]

async function call(route: Route, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = fakeRes()
  await route.handler(post(route.path, payload), res as unknown as ServerResponse)
  return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as Record<string, unknown> }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-release-path-'))
  const file = join(dir, 'task-fsm-state.json')
  const store = new FsmStore(file)
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true })
  const transition = routes.find((r) => r.path === '/api/task-fsm/transition')
  const scope = routes.find((r) => r.path === '/api/task-fsm/scope')
  const create = routes.find((r) => r.path === '/api/task-fsm/create')
  if (transition === undefined || scope === undefined || create === undefined) throw new Error('route missing')
  return { store, scope, create, transition, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** scope → create → E1 带 sessionId：按派发缝形态落一条 active 死绑定记录。 */
async function seedDeadBinding(t: ReturnType<typeof setup>): Promise<void> {
  const sc = await call(t.scope, { key: SCOPE, prio: 'red', intent: 'dsh 板（释放夹具）' })
  expect(sc.status).toBe(200)
  const cr = await call(t.create, {
    taskRef: TASK_REF,
    worktreePlan: '开 worktree .wt/release-path-fixture 再动手（worktree 预案）',
    scope: SCOPE,
    title: '死会话释放夹具',
  })
  expect(cr.status).toBe(200)
  const e1 = await call(t.transition, { taskRef: TASK_REF, event: 'E1', payload: { sessionId: 'session-dead-1205' } })
  expect(e1.status).toBe(200)
}

describe('E13 路由级两向读数（现场复跑面，fsm-release-path-1205）', () => {
  it('⑤a 活链（stalled:false）→ 409 guard G5 拒；断链（stalled:true）→ 200 且释放落盘', async () => {
    const t = setup()
    try {
      await seedDeadBinding(t)
      // 活链照拒（正向不误放）：与现场同一门，方向按定性修正——断链证据在场才放行。
      const alive = await call(t.transition, { taskRef: TASK_REF, event: 'E13', evidence: { stalled: false } })
      expect(alive.status).toBe(409)
      expect(alive.body).toMatchObject({ kind: 'guard-refused', guard: 'G5' })
      let record = t.store.load().tasks[TASK_REF]
      expect(record?.state).toBe('active')
      expect(record?.session?.id).toBe('session-dead-1205')
      // 断链判死在场 → 放行 + 释放（现场 stalled:true 那次 409 的绿读数）。
      const dead = await call(t.transition, { taskRef: TASK_REF, event: 'E13', evidence: { stalled: true } })
      expect(dead.status).toBe(200)
      record = t.store.load().tasks[TASK_REF]
      expect(record?.state).toBe('blocked')
      expect(record?.session?.id).toBe('')
      expect(record?.attempts.redisp).toBe(1)
      expect(countLiveTaskSessions(t.store.load(), TASK_REF)).toBe(0)
      // 解阻认领：E14 → active（id 空 = 派发 attach 路可认领）。
      const redis = await call(t.transition, { taskRef: TASK_REF, event: 'E14', evidence: { stalled: true } })
      expect(redis.status).toBe(200)
      record = t.store.load().tasks[TASK_REF]
      expect(record?.state).toBe('active')
      expect(record?.session?.id).toBe('')
    } finally {
      t.cleanup()
    }
  })

  it('⑤b 零证据（不带 evidence）不判死 → 409 G5（fail-closed，无证据不放断链）', async () => {
    const t = setup()
    try {
      await seedDeadBinding(t)
      const bare = await call(t.transition, { taskRef: TASK_REF, event: 'E13' })
      expect(bare.status).toBe(409)
      expect(bare.body).toMatchObject({ kind: 'guard-refused', guard: 'G5' })
      expect(t.store.load().tasks[TASK_REF]?.session?.id).toBe('session-dead-1205')
    } finally {
      t.cleanup()
    }
  })
})
