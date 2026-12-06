/**
 * 死会话释放→重派端到端（fsm-release-path-1205）：REAL dispatch route × REAL
 * task-fsm routes × scratch loopback（fsm-seam.spec 同款 harness）。
 *
 * ① 死会话绑定：E13 {stalled:true} 释放 → E14 解阻 → **dispatch 200 且恰铸 1 个
 *    新会话**（释放后派发不再 409；不双跑 = 恰一）；
 * ② 双跑反例：活绑定记录（active ∧ session.id 非空）→ dispatch 照旧 409、零建会话；
 * ③ 活链 E13 照拒：stalled:false → 409 guard G5，绑定原样（②的门由此保持）。
 *
 * test-standards-allow: route unit tests over a synthetic FSM record; titles state the contract, not user roles
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeDispatchRoute, type DispatchServices } from '../src/host/routes.ts'
import { makeLoopbackFsmSeam } from '../src/host/fsm-seam.ts'
// Cross-package fixture（fsm-seam.spec 同款施工取舍）：seam 自呼 REAL task-fsm 路由。
import { makeTaskFsmRoutes } from '../../dsh-task-fsm/src/host/routes.ts'
import { FsmStore } from '../../dsh-task-fsm/src/host/store.ts'

const WORKSPACE = 'workspace-release-fixture'
const SCOPE = 'content/tech/ai/dsh'
const TASK_DEAD = 'content/tech/ai/dsh/tasks.md#release-dispatch-dead-fixture'
const TASK_LIVE = 'content/tech/ai/dsh/tasks.md#release-dispatch-live-fixture'
const PROMPT = '# 任务书\n\nworktree 预案 = 开 .wt/release-dispatch-fixture 后动手\n正文'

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

function fakeReq(url: string, payload: unknown, host: string): IncomingMessage {
  // Buffer chunk: readBoundedJson concats chunks — string chunks throw inside
  // the route's body reader and surface as a spurious 400.
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
    method: 'POST',
    url,
    headers: { host, 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

interface DispatchBody {
  ok?: boolean
  sessionId?: string
  taskRef?: string
  error?: string
  guard?: string
}

describe('死会话释放→重派 dispatch 端到端（fsm-release-path-1205）', () => {
  let dir = ''
  let server: Server | undefined
  let host = ''
  let store: FsmStore
  let route: ReturnType<typeof makeDispatchRoute>
  let previousDshHome: string | undefined
  const counters = { created: 0, prompted: 0, renamed: 0 }

  const fsmRoutes: Array<ReturnType<typeof makeTaskFsmRoutes>[number]> = []

  const fsmCall = async (path: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const target = fsmRoutes.find((r) => r.kind === 'exact' && r.path === path)
    if (target === undefined) throw new Error(`route missing: ${path}`)
    const res = fakeRes()
    await target.handler(fakeReq(path, payload, host), res as unknown as ServerResponse)
    return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as Record<string, unknown> }
  }

  const dispatch = async (taskRef: string): Promise<{ status: number; body: DispatchBody }> => {
    const res = fakeRes()
    await route.handler(
      fakeReq(route.path, { workspaceId: WORKSPACE, prompt: PROMPT, taskRef, title: '释放重派夹具', sessionClass: 'bot-worker' }, host),
      res as unknown as ServerResponse,
    )
    return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as DispatchBody }
  }

  /** 派发缝形态落一条绑定记录：create → E1 带 sessionId。 */
  const seed = async (taskRef: string, sessionId: string): Promise<void> => {
    const cr = await fsmCall('/api/task-fsm/create', {
      taskRef,
      worktreePlan: '开 worktree .wt/release-dispatch-fixture 再动手（worktree 预案）',
      scope: SCOPE,
      title: '释放重派夹具',
    })
    expect(cr.status).toBe(200)
    const e1 = await fsmCall('/api/task-fsm/transition', { taskRef, event: 'E1', payload: { sessionId } })
    expect(e1.status).toBe(200)
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fsm-release-dispatch-'))
    // 腿② hermetic credentials（fsm-seam.spec 同款）：seam 从夹具 secret 签回环 cookie。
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
      bindings: {
        findAlive: async () => undefined,
        record: async () => undefined,
        list: async () => [],
      },
      fsm: makeLoopbackFsmSeam(),
    }
    route = makeDispatchRoute(services)

    // G3 输入：scope 经 REAL 路由声明（直调，不进断言面）。
    const sc = await fsmCall('/api/task-fsm/scope', { key: SCOPE, prio: 'red', intent: '释放重派夹具' })
    expect(sc.status).toBe(200)
  })

  afterAll(() => {
    server?.close()
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('① 死会话绑定：E13 释放 → E14 解阻 → dispatch 200 且恰铸 1 个新会话（不再 409、不双跑）', async () => {
    await seed(TASK_DEAD, 'session-dead-1205')
    // 断链判死在场 → 放行 + 释放（现场 stalled:true 那次 409 的绿读数）。
    const rel = await fsmCall('/api/task-fsm/transition', { taskRef: TASK_DEAD, event: 'E13', evidence: { stalled: true } })
    expect(rel.status).toBe(200)
    expect(store.load().tasks[TASK_DEAD]?.session?.id).toBe('')
    // 机械重派解阻 → active ∧ id 空（dispatch attach 路认领形状）。
    const unblock = await fsmCall('/api/task-fsm/transition', { taskRef: TASK_DEAD, event: 'E14', evidence: { stalled: true } })
    expect(unblock.status).toBe(200)
    expect(store.load().tasks[TASK_DEAD]?.state).toBe('active')

    const before = counters.created
    const r = await dispatch(TASK_DEAD)
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
    expect(r.body.sessionId).toBeTruthy()
    expect(counters.created - before).toBe(1) // 恰一新会话 = 不双跑
    expect(store.load().tasks[TASK_DEAD]?.session?.id).toBe(r.body.sessionId) // attach 认领落盘
  })

  it('② 双跑反例：活绑定记录（active ∧ id 非空）→ dispatch 照旧 409、零建会话', async () => {
    await seed(TASK_LIVE, 'session-live-1205')
    const before = counters.created
    const r = await dispatch(TASK_LIVE)
    expect(r.status).toBe(409)
    expect(String(r.body.error)).toContain('taskRef already has a live session: session-live-1205')
    expect(counters.created).toBe(before)
    expect(store.load().tasks[TASK_LIVE]?.session?.id).toBe('session-live-1205') // 绑定未被误释放
  })

  it('③ 活链 E13 照拒：stalled:false → 409 guard G5，记录原样（②的门由此保持）', async () => {
    const rel = await fsmCall('/api/task-fsm/transition', { taskRef: TASK_LIVE, event: 'E13', evidence: { stalled: false } })
    expect(rel.status).toBe(409)
    expect(rel.body).toMatchObject({ kind: 'guard-refused', guard: 'G5' })
    expect(store.load().tasks[TASK_LIVE]?.state).toBe('active')
    expect(store.load().tasks[TASK_LIVE]?.session?.id).toBe('session-live-1205')
    // 活绑定仍在 → 派发闸仍 409（防双跑不因本单松动）。
    const r = await dispatch(TASK_LIVE)
    expect(r.status).toBe(409)
  })
})
