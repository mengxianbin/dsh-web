/**
 * fsm-e14-redispatch-1205 死会话机械重派端到端：REAL task-fsm 路由 × REAL
 * dispatch 路由 × REAL 发射腿（`dsh-session-revive/src/redispatch.ts`，跨包
 * 相对 import = release-dispatch.spec 同款施工取舍）。
 *
 * ① 死会话全链：decision=skip → 腿发 E13（断链释放 + redisp 递增）→ E14（解阻）
 *    → 派新会话（恰 1）+ attach 认领 —— 断链判死读数到新会话顶上全自动；
 * ② 熔断归人边界（Q2=a core 翻因）：第 3 次重派那次 E13 写账把 cause 翻
 *    `redisp-blowout` 进红（queue=red），E14 被 G5 帽拒（409 拒且不写），腿
 *    `redispatch-blowout` 响亮停手、零派发；再来 E13 照拒（帽保持归人）。
 *
 * test-standards-allow: route unit tests over a synthetic FSM record; titles state the contract, not user roles
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeDispatchRoute, type DispatchServices } from '../src/host/routes.ts'
import { makeLoopbackFsmSeam } from '../src/host/fsm-seam.ts'
// Cross-package fixture（release-dispatch.spec 同款）：REAL task-fsm 路由 + REAL 发射腿。
import { makeTaskFsmRoutes } from '../../dsh-task-fsm/src/host/routes.ts'
import { FsmStore } from '../../dsh-task-fsm/src/host/store.ts'
import {
  createRedispatchLeg,
  type RedispatchLeg,
  type RedispatchLogRecord,
  type RedispatchPorts,
} from '../../dsh-session-revive/src/redispatch.ts'

const WORKSPACE = 'workspace-redispatch-fixture'
const SCOPE = 'content/tech/ai/dsh'
const TASK_A = 'content/tech/ai/dsh/tasks.md#redispatch-e2e-fixture-a'
const TASK_B = 'content/tech/ai/dsh/tasks.md#redispatch-e2e-fixture-b'
const PLAN = '开 worktree .wt/redispatch-e2e-fixture 再动手（worktree 预案）'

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

function fakeReq(url: string, payload: unknown, host: string, method = 'POST'): IncomingMessage {
  const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')]
  return Object.assign(Readable.from(chunks), {
    method,
    url,
    headers: { host, 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

describe('死会话机械重派发射腿端到端（fsm-e14-redispatch-1205）', () => {
  let dir = ''
  let server: Server | undefined
  let host = ''
  let store: FsmStore
  let route: ReturnType<typeof makeDispatchRoute>
  let leg: RedispatchLeg
  let previousDshHome: string | undefined
  const counters = { created: 0, prompted: 0, renamed: 0 }
  const logs: RedispatchLogRecord[] = []

  const fsmRoutes: Array<ReturnType<typeof makeTaskFsmRoutes>[number]> = []

  const fsmCall = async (path: string, payload: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const target = fsmRoutes.find((r) => r.kind === 'exact' && r.path === path)
    if (target === undefined) throw new Error(`route missing: ${path}`)
    const res = fakeRes()
    await target.handler(fakeReq(path, payload, host), res as unknown as ServerResponse)
    return { status: res.status, json: res.body === '' ? {} : (JSON.parse(res.body) as Record<string, unknown>) }
  }

  const dispatchDirect = async (body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = fakeRes()
    await route.handler(fakeReq(route.path, body, host), res as unknown as ServerResponse)
    return { status: res.status, json: res.body === '' ? {} : (JSON.parse(res.body) as Record<string, unknown>) }
  }

  /** 发射腿端口接线：FSM 走 REAL 路由、派发走 REAL 路由 handler（同进程零 HTTP 面）。 */
  const legPorts: RedispatchPorts = {
    getJson: async (path) => {
      if (path !== '/api/task-fsm/state') throw new Error(`unexpected GET ${path}`)
      const target = fsmRoutes.find((r) => r.kind === 'exact' && r.path === path)
      if (target === undefined) throw new Error(`route missing: ${path}`)
      const res = fakeRes()
      await target.handler(fakeReq(path, undefined, host, 'GET'), res as unknown as ServerResponse)
      return { status: res.status, json: res.body === '' ? {} : (JSON.parse(res.body) as Record<string, unknown>) }
    },
    postJson: async (path, body) => {
      if (path === '/api/task-fsm/transition') return fsmCall(path, body)
      if (path === '/api/session-dispatch') return dispatchDirect(body)
      throw new Error(`unexpected POST ${path}`)
    },
  }

  /** 派发缝形态落一条绑定记录：create → E1 带 sessionId（release-dispatch 同款）。 */
  const seed = async (taskRef: string, sessionId: string): Promise<void> => {
    const cr = await fsmCall('/api/task-fsm/create', { taskRef, worktreePlan: PLAN, scope: SCOPE, title: '机械重派端到端夹具' })
    expect(cr.status).toBe(200)
    const e1 = await fsmCall('/api/task-fsm/transition', { taskRef, event: 'E1', payload: { sessionId } })
    expect(e1.status).toBe(200)
  }

  /** workspace.json 反查面补一行（腿的 workspaceId 活源）。 */
  const appendWorkspace = (...sessionIds: string[]): void => {
    const path = join(dir, 'storages', 'workspace.json')
    const doc = JSON.parse(readFileSync(path, 'utf8')) as {
      tables: { workspaces: Record<string, { sessionIds: string[] }> }
    }
    doc.tables.workspaces[WORKSPACE]!.sessionIds.push(...sessionIds)
    writeFileSync(path, JSON.stringify(doc))
  }

  const skipDecision = (sessionId: string): Array<{ kind: string; at: number; sessionId: string; action: string; reason: string }> => [
    { kind: 'decision', at: Date.now(), sessionId, action: 'skip', reason: 'breaker-trip' },
  ]

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fsm-redispatch-leg-'))
    mkdirSync(join(dir, 'storages'), { recursive: true })
    writeFileSync(
      join(dir, 'storages', 'workspace.json'),
      JSON.stringify({ tables: { workspaces: { [WORKSPACE]: { sessionIds: [] } } } }),
    )
    // 腿② hermetic credentials（release-dispatch 同款）：seam 从夹具 secret 签回环 cookie。
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    writeFileSync(
      join(dir, '.credentials.yaml'),
      `client-connection/browser-session:\n  secret: ${Buffer.alloc(32, 7).toString('base64url')}\n`,
    )
    store = new FsmStore(join(dir, 'task-fsm-state.json'))
    fsmRoutes.push(...makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true }))
    const scratch = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0]
      const fsmRoute = fsmRoutes.find((r) => r.kind === 'exact' && r.path === path)
      if (fsmRoute === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"ok":false,"error":"no route"}')
        return
      }
      void Promise.resolve(fsmRoute.handler(req, res)).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end('{"ok":false}')
        }
      })
    })
    server = scratch
    await new Promise<void>((resolve) => scratch.listen(0, '127.0.0.1', resolve))
    host = `127.0.0.1:${(scratch.address() as AddressInfo).port}`

    const services: DispatchServices = {
      sessions: {
        create: async () => ({ sessionId: `session-fresh-${++counters.created}` }),
        rename: async () => { counters.renamed += 1 },
        prompt: async () => { counters.prompted += 1; return { accepted: true as const } },
        cancel: () => undefined,
      },
      workspaces: { get: (id) => ({ id }) },
      // 权限钉面（腿按派发快照先例带 permission=danger-full-access）：桩住 execute。
      agents: { get: () => ({}) },
      commands: { execute: async () => ({ result: { kind: 'success' } }) },
      bindings: {
        findAlive: async () => undefined,
        record: async () => undefined,
        list: async () => [],
      },
      fsm: makeLoopbackFsmSeam(),
    }
    route = makeDispatchRoute(services)
    leg = createRedispatchLeg(legPorts, {
      enabled: true,
      turnOpenMs: 30 * 60 * 1000,
      dshHome: dir,
      log: (record) => logs.push(record),
    })

    // G3 输入：scope 经 REAL 路由声明（直调，不进断言面）。
    const sc = await fsmCall('/api/task-fsm/scope', { key: SCOPE, prio: 'red', intent: '机械重派端到端夹具' })
    expect(sc.status).toBe(200)
  })

  afterAll(() => {
    server?.close()
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('① 死会话全链：skip 决定 → E13 释放+计数 → E14 解阻 → 派新恰 1 + attach 认领', async () => {
    await seed(TASK_A, 'session-dead-a')
    appendWorkspace('session-dead-a')

    await leg.onStallDeath({ sessionId: 'session-dead-a', at: Date.now(), records: skipDecision('session-dead-a'), relaying: false })

    const record = store.load().tasks[TASK_A]
    expect(record).toBeDefined()
    expect(record!.state).toBe('active') // E14 解阻
    expect(record!.session?.id).toBe('session-fresh-1') // B案 attach 认领
    expect(record!.attempts.redisp).toBe(1) // E13 递增
    const events = (record!.history ?? []).map((entry) => entry.event)
    expect(events.indexOf('E13')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('E13')).toBeLessThan(events.indexOf('E14'))
    expect(counters.created).toBe(1) // 恰一新会话 = 不双跑
    expect(counters.prompted).toBe(1)
    expect(logs.filter((line) => line.event === 'redispatch-ok')).toHaveLength(1)
    expect(logs.at(-1)).toMatchObject({ event: 'redispatch-ok', sessionId: 'session-dead-a' })
  })

  it('② 熔断归人边界：第 3 次重派 E13 翻因 redisp-blowout 进红 → E14 帽拒 → 腿停手零派发', async () => {
    await seed(TASK_B, 'session-dead-b0')
    appendWorkspace('session-dead-b0')

    // 第 1 次重派：红isp 0→1，新会话 session-fresh-2 认领。
    await leg.onStallDeath({ sessionId: 'session-dead-b0', at: Date.now(), records: skipDecision('session-dead-b0'), relaying: false })
    expect(store.load().tasks[TASK_B]!.attempts.redisp).toBe(1)
    expect(store.load().tasks[TASK_B]!.session?.id).toBe('session-fresh-2')

    // 第 2 次重派：session-fresh-2 死 → redisp 1→2，session-fresh-3 认领。
    appendWorkspace('session-fresh-2')
    await leg.onStallDeath({ sessionId: 'session-fresh-2', at: Date.now(), records: skipDecision('session-fresh-2'), relaying: false })
    expect(store.load().tasks[TASK_B]!.attempts.redisp).toBe(2)
    expect(store.load().tasks[TASK_B]!.session?.id).toBe('session-fresh-3')

    // 第 3 次：E13 落到帽上（2→3）→ core 翻因进红；E14 被 G5 帽拒 → 腿停手。
    appendWorkspace('session-fresh-3')
    const before = counters.created
    logs.length = 0
    await leg.onStallDeath({ sessionId: 'session-fresh-3', at: Date.now(), records: skipDecision('session-fresh-3'), relaying: false })

    const record = store.load().tasks[TASK_B]!
    expect(record.attempts.redisp).toBe(3)
    expect(record.cause).toBe('redisp-blowout') // Q2=a core 翻因（queue.ts:52 缺席写者补上）
    expect(record.state).toBe('blocked')
    expect(record.queue).toBe('red') // 归人面：红行可见
    expect(counters.created).toBe(before) // 熔断后零派发
    expect(logs.at(-1)).toMatchObject({ event: 'redispatch-blowout', sessionId: 'session-fresh-3', detail: { guard: 'G5' } })

    // 帽保持：再来 E13 照拒（409 拒且不写），红行不回退。
    const again = await fsmCall('/api/task-fsm/transition', { taskRef: TASK_B, event: 'E13', evidence: { stalled: true } })
    expect(again.status).toBe(409)
    expect(again.json).toMatchObject({ kind: 'guard-refused', guard: 'G5' })
    expect(store.load().tasks[TASK_B]!.cause).toBe('redisp-blowout')
    expect(store.load().tasks[TASK_B]!.attempts.redisp).toBe(3)
  })
})
