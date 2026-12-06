// @vitest-environment node
/**
 * 批2 数据面 — the session-local handoff readings on `POST /seal-check`
 * (archive-seal-criteria-1205; spec =
 * m-note `content/tech/ai/dsh/handoff-standard-twolevel-1205.md` §五):
 *
 *  ① a reader that answers RED lands its red `criteria[]` on the row while the
 *     four-tuple `verdict` stays untouched (`report` mode = 只报不拦);
 *  ② a reader that hangs, dies or lies about its shape folds to
 *     `UNKNOWN` + one `unreadable` row — ⛔ never green, never absent;
 *  ③ a session id the host cannot resolve still gets a reading (the
 *     `session-not-found` row keeps its grouping and gains a fail-closed one);
 *  ④ the switches: no `handoff` ask = no field and no spawn (the row-light's
 *     pull pays nothing), `handoffMode: 'block'` echoes while behaving like
 *     `report` (placeholder pending T2), and a non-task session is asked the
 *     same as any other (判据源 = 用户 2026-12-06「Q2 按两层结构判」— the
 *     `4t-non-task` vacuous-green channel is retired in this face).
 *
 * Plus the reader module's own legs: five-field shape stability, the
 * fail-closed folds, and the real spawn timeout.
 * @module tests/handoff-seal-check.spec
 */

import { afterAll, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { failClosedHandoff, parseHandoff, readHandoff, runPython } from '../src/host/handoff.ts'
import type { HandoffCriterion, SealCriterion } from '../src/core/types.ts'
import { createFakeHost, fakeContext, fixtureSources, type FakeHost } from './fixtures.ts'

function startServer(routes: WebRoute[]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = routes.find((candidate) => candidate.kind === 'exact' && candidate.path === url.pathname)
      if (route === undefined) {
        res.writeHead(404).end()
        return
      }
      void route.handler(req, res)
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo
      resolve({ server, url: `http://127.0.0.1:${address.port}` })
    })
  })
}

const servers: Server[] = []
afterAll(() => {
  for (const server of servers) server.close()
})

async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

const GREEN_REF = 'content/tech/ai/dsh/tasks.md#handoff-green'
const NON_TASK_ID = 'session-non-task'
const IDS = ['session-green', 'session-red', NON_TASK_ID]

function gateHost(): FakeHost {
  return createFakeHost({
    feedItems: IDS.map((sessionId) => ({ sessionId, updatedAt: 1 })),
    persistedIds: IDS,
  })
}

/** All-green four-tuple for `session-green`; the red twin fails E8; the third has no binding (非任务). */
function gateSources(): ReturnType<typeof fixtureSources> {
  return fixtureSources({
    bindings: {
      'session-green': { taskRef: GREEN_REF, workspaceId: 'ws-fixture' },
      'session-red': { taskRef: 'content/tech/ai/dsh/tasks.md#handoff-red', workspaceId: 'ws-fixture' },
      [NON_TASK_ID]: undefined,
    },
    fsm: {
      [GREEN_REF]: { state: 'done', history: [{ event: 'E8' }] },
      'content/tech/ai/dsh/tasks.md#handoff-red': { state: 'active', history: [] },
    },
  })
}

/** The reader's own answer shape (spec §五): five fields + `layer`/`lineRef` increments. */
const RED_PAYLOAD = JSON.stringify({
  sessionId: 'session-green',
  verdict: 'RED',
  criteria: [
    { id: 'five-clean', layer: 'session', name: '五清（树/分支/目录/meta/账）', expected: '离场五清', actual: '分支清=fail（合完未删）', state: 'fail' },
    { id: 'ctx', layer: 'session', name: 'ctx 未提交清零', expected: '未提交改动 = 0', actual: '脏行 3', state: 'pass' },
    { id: 'q2', layer: 'line', lineRef: 'content/tech/ai/dsh/tasks.md#handoff-green', name: 'Q2 做到哪', expected: '状态段在场、stage_kn 可算', actual: '分期 —（无分期块）', state: 'fail' },
  ],
})

function serviceWith(reader: (id: string, root: string) => Promise<string>): ArchiveService {
  const host = gateHost()
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    verdictSources: gateSources(),
    handoffReader: reader,
  })
}

/** The five contract field names, verbatim from `SealCriterion` — the shape both sides share. */
const FIVE: readonly (keyof SealCriterion)[] = ['id', 'name', 'expected', 'actual', 'state']

describe('① reader RED → 响应带红 readings（report 模式 verdict 不变）', () => {
  it('a green four-tuple row keeps DONE while its handoff face reports RED', async () => {
    const reader = vi.fn(async () => RED_PAYLOAD)
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })
    expect(response.status).toBe(200)
    const row = response.body.results[0]

    // 四元组语义零动（report = 只报不拦）
    expect(row.verdict).toBe('DONE')
    expect(row.detail).toBe('4t-pass')
    expect(row.readings.contract.state).toBe('pass')

    // 交接读数面带红，且五字段形状与 SealCriterion 逐一对齐
    expect(row.handoff.verdict).toBe('RED')
    expect(row.handoff.mode).toBe('report')
    expect(row.handoff.sessionId).toBe('session-green')
    expect(row.handoff.criteria).toHaveLength(3)
    const failed = row.handoff.criteria.filter((criterion: HandoffCriterion) => criterion.state === 'fail')
    expect(failed).toHaveLength(2)
    expect(failed.map((criterion: HandoffCriterion) => criterion.id)).toEqual(['five-clean', 'q2'])
    expect(row.handoff.criteria[2].lineRef).toBe('content/tech/ai/dsh/tasks.md#handoff-green')
    for (const criterion of row.handoff.criteria as HandoffCriterion[]) {
      for (const key of FIVE) expect(criterion[key]).toEqual(expect.any(String))
    }
    expect(reader).toHaveBeenCalledWith('session-green', expect.any(String))
  })

  it('the reader is asked for a non-task session too (非任务同判，4t-non-task 在本面作废)', async () => {
    const reader = vi.fn(async (id: string) => JSON.stringify({
      sessionId: id,
      verdict: 'RED',
      criteria: [{ id: 'five-clean', layer: 'session', name: '五清', expected: '离场五清', actual: '孤儿目录在场', state: 'fail' }],
    }))
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/seal-check', { ids: [NON_TASK_ID], handoff: true })
    const row = response.body.results[0]

    // No binding record → the four-tuple still answers its own grouping
    // (公式未动), but the readings face asks the reader all the same …
    expect(reader).toHaveBeenCalledWith(NON_TASK_ID, expect.any(String))
    // … and a RED answer lands instead of any vacuous green.
    expect(row.handoff.verdict).toBe('RED')
    expect(row.handoff.criteria[0].state).toBe('fail')
  })
})

describe('② reader 超时/坏输出 → UNKNOWN 不绿', () => {
  it('a reader that times out folds to UNKNOWN + one unreadable row', async () => {
    const service = serviceWith(() => Promise.reject(new Error('timeout')))
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })).body.results[0]
    expect(row.verdict).toBe('DONE')
    expect(row.handoff.verdict).toBe('UNKNOWN')
    expect(row.handoff.error).toContain('timeout')
    expect(row.handoff.criteria).toHaveLength(1)
    expect(row.handoff.criteria[0].state).toBe('unreadable')
    expect(row.handoff.criteria[0].id).toBe('handoff-reader')
    expect(row.handoff.criteria[0].actual).toContain('timeout')
  })

  it('a non-JSON answer and a shape-invalid answer both fold fail-closed', async () => {
    for (const bad of ['not json at all', JSON.stringify({ sessionId: 'session-green', verdict: 'GREEN' })]) {
      const service = serviceWith(async () => bad)
      const { server, url } = await startServer(makeArchiveRoutes(service))
      servers.push(server)
      const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })).body.results[0]
      expect(row.handoff.verdict).toBe('UNKNOWN')
      expect(row.handoff.criteria[0].state).toBe('unreadable')
      expect(row.verdict).toBe('DONE')
    }
  })
})

describe('③ sessionId 缺失路径', () => {
  it('an id the host cannot resolve still carries a fail-closed reading', async () => {
    const reader = vi.fn(async () => RED_PAYLOAD)
    const host = gateHost()
    // No workspace owner for the ghost id → the reader never runs (no cwd),
    // and the row still gains the synthetic UNKNOWN instead of a bare field.
    const sources = { ...gateSources(), workspaceOf: () => undefined }
    const service = new ArchiveService(fakeContext(host) as never, {
      dshHome: host.home,
      verdictSources: sources,
      handoffReader: reader,
    })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-ghost'], handoff: true })).body.results[0]
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.detail).toBe('session-not-found')
    expect(row.handoff.verdict).toBe('UNKNOWN')
    expect(row.handoff.criteria[0].state).toBe('unreadable')
    expect(row.handoff.criteria[0].actual).toContain('workspace-root-unresolved')
    expect(reader).not.toHaveBeenCalled()
  })
})

describe('④ 开关与默认面', () => {
  it('without a handoff ask no field ships and no reader runs (行灯零成本)', async () => {
    const reader = vi.fn(async () => RED_PAYLOAD)
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'] })).body.results[0]
    expect(row.handoff).toBeUndefined()
    expect(reader).not.toHaveBeenCalled()
  })

  it('handoffMode block echoes while behaving like report (占位, 待 T2)', async () => {
    const service = serviceWith(async () => RED_PAYLOAD)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', {
      ids: ['session-red'],
      handoff: true,
      handoffMode: 'block',
    })).body.results[0]
    // The four-tuple red is its own (E8 not done) — the handoff face adds no verdict change.
    expect(row.verdict).toBe('UNSEALED')
    expect(row.detail).toBe('4t-red-e8')
    expect(row.handoff.mode).toBe('block')
    expect(row.handoff.verdict).toBe('RED')
  })
})

describe('reader module legs — shape stability + fail-closed', () => {
  it('parses a valid answer keeping the five contract fields and both increments', () => {
    const reading = parseHandoff(RED_PAYLOAD, 'session-green', 'report')
    expect(reading.verdict).toBe('RED')
    expect(reading.mode).toBe('report')
    expect(reading.error).toBeUndefined()
    for (const criterion of reading.criteria) {
      expect(Object.keys(criterion).filter((key) => FIVE.includes(key as keyof SealCriterion))).toHaveLength(5)
    }
    expect(reading.criteria[2]).toMatchObject({ layer: 'line', lineRef: 'content/tech/ai/dsh/tasks.md#handoff-green' })
  })

  it('folds every shape violation to UNKNOWN + unreadable (never a partial trust)', () => {
    const cases = [
      'not json',
      '[]',
      JSON.stringify({ verdict: 'RED', criteria: [] }),
      JSON.stringify({ sessionId: 's', verdict: 'MAYBE', criteria: [] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'a', name: 'n', expected: 'e', actual: 'x', state: 'maybe' }] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'a' }] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'a', name: 'n', expected: 'e', actual: 'x', state: 'pass', layer: 'planet' }] }),
    ]
    for (const bad of cases) {
      const reading = parseHandoff(bad, 'session-x', 'report')
      expect(reading.verdict, bad).toBe('UNKNOWN')
      expect(reading.criteria, bad).toHaveLength(1)
      expect(reading.criteria[0].state, bad).toBe('unreadable')
      expect(reading.error, bad).toBeTruthy()
    }
  })

  it('a missing workspace root answers fail-closed without calling the reader', async () => {
    const reader = vi.fn(async () => RED_PAYLOAD)
    const reading = await readHandoff('session-x', undefined, 'report', reader)
    expect(reading.verdict).toBe('UNKNOWN')
    expect(reading.criteria[0].actual).toContain('workspace-root-unresolved')
    expect(reader).not.toHaveBeenCalled()
    expect(failClosedHandoff('session-x', '样因', 'block').mode).toBe('block')
  })

  it('the bounded python spawn really times out (真实超时腿)', async () => {
    await expect(runPython(['-c', 'import time; time.sleep(5)'], process.cwd(), 300)).rejects.toThrow('timeout')
  }, 10_000)
})
