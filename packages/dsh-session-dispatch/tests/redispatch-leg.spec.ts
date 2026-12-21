/**
 * fsm-e14-redispatch-1205 死会话机械重派端到端（L8b 批3c 新合同）：REAL
 * dispatch 路由 × REAL 发射腿（`dsh-session-revive/src/redispatch.ts`，跨包
 * 相对 import = release-dispatch.spec 同款施工取舍）× native 面夹具
 * （session.query 行 + 归档 POST —— harness 侧宿主 API，本仓不可 REAL）。
 *
 * ① 死会话全链：decision=skip → 腿反查 native 行（extensions.taskRef）→
 *    归档释放死会话行 → REAL dispatch 409 活行闸读到已归档 → 派新恰 1（不双跑）；
 * ② 释放步承重实证：同一死会话行未归档时直接派发 = 409 拦（闸读活行），
 *    腿先归档再派 = 放行 —— 旧「E13 清 record.session.id」的 native 对应物。
 *    （原② 熔断归人边界随 G5/E13 死；原代际链随批3a 记录回写死、批3c 换源后
 *    反查与记录回写解耦，见本档旧注留档于 git 历史。）
 *
 * test-standards-allow: route unit tests over a fixture native face; titles state the contract, not user roles
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeDispatchRoute, type DispatchServices } from '../src/host/routes.ts'
import { readNativeLiveGate } from '../src/host/native-live-gate.ts'
import {
  createRedispatchLeg,
  type RedispatchLeg,
  type RedispatchLogRecord,
  type RedispatchPorts,
} from '../../dsh-session-revive/src/redispatch.ts'

const WORKSPACE = 'workspace-redispatch-fixture'
const TASK_A = 'content/tech/ai/dsh/tasks.md#redispatch-e2e-fixture-a'

/** One native session row the fixture face serves (harness session.query 形). */
interface NativeRow {
  id: string
  archived: boolean
  running: boolean
  extensions: Record<string, unknown>
}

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

describe('死会话机械重派发射腿端到端（fsm-e14-redispatch-1205，L8b 批3c）', () => {
  let dir = ''
  let server: Server | undefined
  let host = ''
  let route: ReturnType<typeof makeDispatchRoute>
  let leg: RedispatchLeg
  let previousDshHome: string | undefined
  const counters = { created: 0, prompted: 0, renamed: 0 }
  const logs: RedispatchLogRecord[] = []
  const archiveBodies: Array<Record<string, unknown>> = []
  /** The fixture native face: dead sessions live here until the leg archives them. */
  const nativeRows = new Map<string, NativeRow>()

  /** `session.query` 检索面（ids= 与 meta.taskRef= 两形；行含 archived，谓词归读方）。 */
  const sessionQuery = (search: string): { ok: true; rows: NativeRow[] } => {
    const params = new URLSearchParams(search)
    const ids = params.get('ids')
    const metaTaskRef = params.get('meta.taskRef')
    let rows = [...nativeRows.values()]
    if (ids !== null) {
      const wanted = new Set(ids.split(','))
      rows = rows.filter((row) => wanted.has(row.id))
    } else if (metaTaskRef !== null) {
      rows = rows.filter((row) => row.extensions.taskRef === metaTaskRef)
    }
    return { ok: true, rows }
  }

  /** 归档面：把行翻 archived（POST /api/dsh-session-archive/archive 夹具形）。 */
  const archiveFace = async (body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
    archiveBodies.push(body)
    const ids = Array.isArray(body.ids) ? (body.ids as string[]) : []
    const results = ids.map((id) => {
      const row = nativeRows.get(id)
      if (row === undefined) return { id, status: 'failed', reason: 'not-found' }
      row.archived = true
      return { id, status: 'ok' }
    })
    return { status: 200, json: { ok: true, results } }
  }

  const dispatchDirect = async (body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = fakeRes()
    await route.handler(fakeReq(route.path, body, host), res as unknown as ServerResponse)
    return { status: res.status, json: res.body === '' ? {} : (JSON.parse(res.body) as Record<string, unknown>) }
  }

  /** 发射腿端口接线（同进程零 HTTP 面）：反查/归档走夹具面、派发走 REAL 路由 handler。 */
  const legPorts: RedispatchPorts = {
    getJson: async (path) => {
      const url = new URL(path, 'http://fixture')
      if (url.pathname !== '/api/session.query') throw new Error(`unexpected GET ${path}`)
      return { status: 200, json: sessionQuery(url.search) }
    },
    postJson: async (path, body) => {
      if (path === '/api/dsh-session-archive/archive') return archiveFace(body)
      if (path === '/api/session-dispatch') return dispatchDirect(body)
      throw new Error(`unexpected POST ${path}`)
    },
  }

  /** native 面落一行绑定（extensions.taskRef = 腿的反查活源；FSM 记录面随批3c 死）。 */
  const seed = (sessionId: string): void => {
    nativeRows.set(sessionId, { id: sessionId, archived: false, running: false, extensions: { taskRef: TASK_A } })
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
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir

    // scratch HTTP 面只服务 REAL liveGate 的 session.query 读（release-dispatch 同款）。
    const scratch = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fixture')
      if (url.pathname === '/api/session.query') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(sessionQuery(url.search)))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"ok":false,"error":"no route"}')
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
      // REAL 409 活行闸 × scratch session.query（批3a 同款）——释放步的承重墙：
      // 死行未归档 = live → 409；腿归档后 = clear → 放行（定案 2）。
      liveGate: readNativeLiveGate,
    }
    route = makeDispatchRoute(services)
    leg = createRedispatchLeg(legPorts, {
      enabled: true,
      turnOpenMs: 30 * 60 * 1000,
      dshHome: dir,
      log: (record) => logs.push(record),
    })
  })

  afterAll(() => {
    server?.close()
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('① 死会话全链：skip 决定 → native 反查 → 归档释放 → REAL dispatch 放行派新恰 1（不双跑）', async () => {
    seed('session-dead-a')
    appendWorkspace('session-dead-a')

    await leg.onStallDeath({ sessionId: 'session-dead-a', at: Date.now(), records: skipDecision('session-dead-a'), relaying: false })

    // 释放步在场且生效：腿先归档死行（actor=revive-host、⛔ 无 force）。
    expect(archiveBodies).toHaveLength(1)
    expect(archiveBodies[0]).toEqual({ ids: ['session-dead-a'], actor: 'revive-host', managedOnly: true })
    expect(nativeRows.get('session-dead-a')?.archived).toBe(true)
    // 派发恰 1 = 不双跑；prompt 携 taskRef 权威行、无 E13 事件名（定案 5/2）。
    expect(counters.created).toBe(1)
    expect(counters.prompted).toBe(1)
    expect(logs.filter((line) => line.event === 'redispatch-ok')).toHaveLength(1)
    expect(logs.at(-1)).toMatchObject({ event: 'redispatch-ok', sessionId: 'session-dead-a' })
  })

  it('② 释放步承重：行未归档时直接派发 = 409 拦（活行闸），腿归档后同调用放行', async () => {
    seed('session-dead-b')
    appendWorkspace('session-dead-b')

    // 直派（无释放）→ REAL liveGate 读到未归档死行 = live → 409、零建会话。
    const before = counters.created
    const refused = await dispatchDirect({
      workspaceId: WORKSPACE,
      prompt: '机械重派顶上（直派对照，未释放）',
      taskRef: TASK_A,
      sessionClass: 'bot-worker',
      permission: 'danger-full-access',
    })
    expect(refused.status).toBe(409)
    expect(counters.created).toBe(before)

    // 腿链：归档释放 → 同一路由放行。
    await leg.onStallDeath({ sessionId: 'session-dead-b', at: Date.now(), records: skipDecision('session-dead-b'), relaying: false })
    expect(nativeRows.get('session-dead-b')?.archived).toBe(true)
    expect(counters.created).toBe(before + 1)
    expect(logs.at(-1)).toMatchObject({ event: 'redispatch-ok', sessionId: 'session-dead-b' })
  })
})
