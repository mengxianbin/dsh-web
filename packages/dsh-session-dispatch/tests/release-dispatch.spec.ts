/**
 * 409 活行闸端到端（fsm-retire L8b 批3a）：REAL dispatch route × scratch
 * loopback serving a FAKE `session.query` — the production gate code
 * (`readNativeLiveGate`) builds the URL, parses the envelope and applies the
 * live-row predicate against real HTTP responses, while the route keeps its
 * 409/503 wire shapes.
 *
 * ① 清态（无行 / 行全归档）→ dispatch 200 且恰铸 1 个新会话；
 * ② 活行（开着或在跑）→ 409 拦、零建会话（响应体形状不变）；
 * ③ query 读挂（服务端 500）→ 503 fail-closed、零建会话；
 * ④ 豁免（无 '#' 合成锚 / bot-boss）→ 零 query 命中、照常放行。
 *
 * 沿革：本夹具原为「死会话释放→重派」E13/E14 × REAL FSM 路由端到端
 * （fsm-release-path-1205）—— FSM 记录面随包退役，E13/E14 流断言移入
 * FSM 包内 release-path.spec（覆盖至批4 包摘）；dispatch 侧合同（清态放行 /
 * 活行 409 / 读挂 503 / 豁免零查）由本文件承接。行级谓词矩阵另在
 * native-live-gate.spec。
 *
 * test-standards-allow: route unit tests over synthetic session rows; titles state the contract, not user roles
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeDispatchRoute, type DispatchServices } from '../src/host/routes.ts'
import { readNativeLiveGate } from '../src/host/native-live-gate.ts'

const WORKSPACE = 'workspace-release-fixture'
const TASK_REF = 'content/tech/ai/dsh/tasks.md#release-dispatch-fixture'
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
}

/** Fake `session.query` state: per-taskRef rows, plus an error switch. */
interface QueryFixture {
  rowsByTaskRef: Map<string, unknown[]>
  failWith?: number
  hits: string[]
}

describe('409 活行闸端到端（fsm-retire L8b 批3a，REAL gate × scratch session.query）', () => {
  let dir = ''
  let server: Server | undefined
  let host = ''
  let route: ReturnType<typeof makeDispatchRoute>
  const counters = { created: 0, prompted: 0, renamed: 0 }
  const fixture: QueryFixture = { rowsByTaskRef: new Map(), hits: [] }

  const dispatch = async (payload: Record<string, unknown>): Promise<{ status: number; body: DispatchBody }> => {
    const res = fakeRes()
    await route.handler(
      fakeReq(route.path, { workspaceId: WORKSPACE, prompt: PROMPT, title: '活行闸夹具', ...payload }, host),
      res as unknown as ServerResponse,
    )
    return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as DispatchBody }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'native-gate-e2e-'))
    const scratch = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${host}`)
      if (url.pathname !== '/api/session.query') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"ok":false,"error":"no route"}')
        return
      }
      fixture.hits.push(url.search)
      if (fixture.failWith !== undefined) {
        res.writeHead(fixture.failWith, { 'content-type': 'application/json' })
        res.end('{"ok":false,"error":"boom"}')
        return
      }
      const taskRef = url.searchParams.get('meta.taskRef') ?? ''
      const rows = fixture.rowsByTaskRef.get(taskRef) ?? []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, rows }))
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
      },
      // Production gate — the very function index.ts binds.
      liveGate: readNativeLiveGate,
    }
    route = makeDispatchRoute(services)
  })

  afterAll(() => {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('① 清态（无行）→ 200 恰铸 1 个新会话；query URL 带编码后的 meta.taskRef', async () => {
    fixture.hits = []
    const before = counters.created
    const r = await dispatch({ taskRef: TASK_REF })
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
    expect(r.body.sessionId).toBeTruthy()
    expect(counters.created - before).toBe(1)
    expect(fixture.hits).toHaveLength(1)
    expect(fixture.hits[0]).toBe(`?meta.taskRef=${encodeURIComponent(TASK_REF)}`)
  })

  it('①b 行全归档（archived ∧ ¬running）→ 同清态放行', async () => {
    fixture.rowsByTaskRef.set(TASK_REF, [{ id: 'session-archived', archived: true, running: false }])
    const before = counters.created
    const r = await dispatch({ taskRef: TASK_REF })
    expect(r.status).toBe(200)
    expect(counters.created - before).toBe(1)
    fixture.rowsByTaskRef.delete(TASK_REF)
  })

  it('② 活行（开着或在跑）→ 409 拦、零建会话（响应体形状不变）', async () => {
    fixture.rowsByTaskRef.set(TASK_REF, [{ id: 'session-live-1205', archived: false, running: false }])
    const before = counters.created
    const r = await dispatch({ taskRef: TASK_REF })
    expect(r.status).toBe(409)
    expect(String(r.body.error)).toBe('taskRef already has a live session: session-live-1205')
    expect(r.body).toMatchObject({ ok: false, taskRef: TASK_REF, sessionId: 'session-live-1205' })
    expect(counters.created).toBe(before)
    fixture.rowsByTaskRef.delete(TASK_REF)
  })

  it('②b 归档但在跑（archived ∧ running）→ 仍算活（执行中的会话不放双跑进来）', async () => {
    fixture.rowsByTaskRef.set(TASK_REF, [{ id: 'session-executing', archived: true, running: true }])
    const before = counters.created
    const r = await dispatch({ taskRef: TASK_REF })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ sessionId: 'session-executing' })
    expect(counters.created).toBe(before)
    fixture.rowsByTaskRef.delete(TASK_REF)
  })

  it('③ query 读挂（服务端 500）→ 503 fail-closed、零建会话', async () => {
    fixture.failWith = 500
    const before = counters.created
    try {
      const r = await dispatch({ taskRef: TASK_REF })
      expect(r.status).toBe(503)
      expect(String(r.body.error)).toContain('fail-closed')
      expect(r.body).toMatchObject({ ok: false, taskRef: TASK_REF })
      expect(counters.created).toBe(before)
    } finally {
      delete fixture.failWith
    }
  })

  it('④ 豁免（无 # 合成锚 / bot-boss）→ 零 query 命中、照常放行（boss 轮换不被双跑拦）', async () => {
    fixture.hits = []
    const before = counters.created
    const synthetic = await dispatch({ taskRef: 'taskbot-takeover-1125', sessionClass: 'bot-boss' })
    expect(synthetic.status).toBe(200)
    const plain = await dispatch({ taskRef: 'plain-conversation-ref', sessionClass: 'bot-worker' })
    expect(plain.status).toBe(200)
    const anchoredBoss = await dispatch({ taskRef: 'content/tech/ai/dsh/tasks.md#boss-anchored', sessionClass: 'bot-boss' })
    expect(anchoredBoss.status).toBe(200)
    expect(fixture.hits).toHaveLength(0)
    expect(counters.created - before).toBe(3)
  })
})
