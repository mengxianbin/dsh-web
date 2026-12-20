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
      // fsm-retire L8b 批3a：dispatch 闸① 换源 native session.query —— 夹具面
      // 恒清态（腿侧 FSM 绑定读在批3c 才随腿摘；此处只服务 dispatch 的活行读）。
      if (path === '/api/session.query') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true,"rows":[]}')
        return
      }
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
      },
      // fsm-retire L8b 批3a：services.fsm 退役 —— 闸① 走 native session.query
      // （scratch 服务恒清态），腿侧 E13/E14 仍打 REAL FSM 路由（批3c 摘）。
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

  it('① 死会话全链：skip 决定 → E13 释放（史停写） → E14 解阻 → 派新恰 1（不双跑）', async () => {
    await seed(TASK_A, 'session-dead-a')
    appendWorkspace('session-dead-a')

    await leg.onStallDeath({ sessionId: 'session-dead-a', at: Date.now(), records: skipDecision('session-dead-a'), relaying: false })

    const record = store.load().tasks[TASK_A]
    expect(record).toBeDefined()
    expect(record!.state).toBe('active') // E14 解阻
    // 批3a：dispatch 不再 E1/attach 回写 session id（记录面随 FSM 死，批3c 随腿摘）——
    // E13 释放后 binding 空洞保持空洞，派新由 counters/logs 断言（恰 1 = 不双跑）。
    expect(record!.session?.id).toBe('')
    // E13/E14 非三灯 → history 停写（fsm-carrier-split-1214 S3 裁定丙；计数断言
    // 已随 attempts 字段退场删除）。
    const events = (record!.history ?? []).map((entry) => entry.event)
    expect(events).not.toContain('E13')
    expect(events).not.toContain('E14')
    expect(counters.created).toBe(1) // 恰一新会话 = 不双跑
    expect(counters.prompted).toBe(1)
    expect(logs.filter((line) => line.event === 'redispatch-ok')).toHaveLength(1)
    expect(logs.at(-1)).toMatchObject({ event: 'redispatch-ok', sessionId: 'session-dead-a' })
  })
  // 原②「第 3 次重派照常放行（代际链）」已随批3a 删除：代际反查依赖 dispatch E1
  // 把新会话回写进 record.session.id —— dispatch 该腿随 FSM 记录面死（批3a 摘），
  // 中间态 gen2+ 只会 no-bound-record 跳过、合同不再成立。批3c 腿换源 native
  // `session.query?ids=`（extensions.taskRef 直反查，与记录回写解耦）后按新合同重写。
})
