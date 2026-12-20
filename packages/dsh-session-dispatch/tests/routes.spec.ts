import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { liveGateOfRows, type DispatchLiveGate, type LiveGateVerdict } from '../src/host/native-live-gate.ts'
import {
  makeDispatchRoutes,
  makeHealthRoute,
  makeSessionSendRoute,
  makeSessionStopRoute,
  parseDispatchBody,
  parseSessionSendBody,
  parseSessionStopBody,
  SESSION_SEND_API_PREFIX,
  SESSION_STOP_API_PREFIX,
  type DispatchBinding,
  type DispatchBindingStore,
  type DispatchServices,
  type SessionSendServices,
  type SessionStopServices,
} from '../src/host/routes.ts'

/** Minimal req/res doubles: the routes only read method/url/headers/socket and write one JSON response. */
function fakeReq(method: string, body: unknown, opts: { loopback?: boolean; url?: string } = {}): IncomingMessage {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const stream = Readable.from([Buffer.from(payload)]) as IncomingMessage
  stream.method = method
  stream.url = opts.url ?? '/api/session-dispatch'
  stream.headers = { host: '127.0.0.1:3080' }
  stream.socket = { remoteAddress: opts.loopback === false ? '203.0.113.7' : '127.0.0.1' } as IncomingMessage['socket']
  return stream
}

interface Captured { status: number; body: unknown }
function fakeRes(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: undefined }
  const res = {
    writeHead(status: number) { captured.status = status; return res },
    end(payload?: string) { if (payload !== undefined) captured.body = JSON.parse(payload) },
  } as unknown as ServerResponse
  return { res, captured }
}

function happyServices(overrides: Partial<DispatchServices> = {}): DispatchServices {
  return {
    sessions: {
      async create() { return { sessionId: 'session-abc' } },
      async rename() { return {} },
      async prompt() { return { accepted: true } },
      async cancel() { return { accepted: true } },
    },
    workspaces: { get: (id: string) => (id === 'ws-1' ? { id: 'ws-1' } : undefined) },
    ...overrides,
  }
}

async function run(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void, req: IncomingMessage): Promise<Captured> {
  const { res, captured } = fakeRes()
  await handler(req, res)
  return captured
}

describe('parseDispatchBody', () => {
  it('accepts a minimal request and trims fields', () => {
    const parsed = parseDispatchBody({ workspaceId: ' ws-1 ', prompt: 'do the thing' })
    expect(parsed).toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'do the thing' } })
  })

  it('carries optional title, mode, and permission through', () => {
    const parsed = parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', title: 'T', mode: 'standard', permission: 'danger-full-access' })
    expect(parsed).toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'x', title: 'T', mode: 'standard', permission: 'danger-full-access' } })
  })

  it('rejects a non-object body', () => {
    expect(parseDispatchBody('nope').ok).toBe(false)
    expect(parseDispatchBody(null).ok).toBe(false)
    expect(parseDispatchBody([]).ok).toBe(false)
  })

  it('rejects a missing or blank workspaceId', () => {
    expect(parseDispatchBody({ prompt: 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('workspaceId') })
    expect(parseDispatchBody({ workspaceId: '  ', prompt: 'x' })).toMatchObject({ ok: false })
  })

  it('rejects a missing or blank prompt', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1' })).toMatchObject({ ok: false, error: expect.stringContaining('prompt') })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: '   ' })).toMatchObject({ ok: false })
  })

  it('rejects an oversized prompt', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x'.repeat(900_001) })).toMatchObject({ ok: false, error: expect.stringContaining('900000') })
  })

  it('rejects an unknown permission preset', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', permission: 'root' })).toMatchObject({ ok: false, error: expect.stringContaining('permission') })
  })

  it('rejects a blank title or mode', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', title: ' ' })).toMatchObject({ ok: false })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', mode: '' })).toMatchObject({ ok: false })
  })

  it('carries an optional taskRef through and trims it', () => {
    const parsed = parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', taskRef: ' content/tasks/todo-series.md#L144 ' })
    expect(parsed).toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'x', taskRef: 'content/tasks/todo-series.md#L144' } })
  })

  it('rejects a blank or oversized taskRef', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', taskRef: ' ' })).toMatchObject({ ok: false, error: expect.stringContaining('taskRef') })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', taskRef: 'r'.repeat(2001) })).toMatchObject({ ok: false, error: expect.stringContaining('taskRef') })
  })
})

describe('dispatch route', () => {
  const route = makeDispatchRoutes(happyServices())[0]

  it('creates, renames, and prompts, answering the sessionId', async () => {
    const calls: string[] = []
    const services = happyServices({
      sessions: {
        async create(request) { calls.push(`create:${JSON.stringify(request)}`); return { sessionId: 'session-abc' } },
        async rename(request) { calls.push(`rename:${request.title}`); return {} },
        async prompt(request) { calls.push(`prompt:${request.mode}:${request.content[0]?.text}`); return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it', title: 'Dispatch test' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
    expect(calls).toEqual(['create:{"workspaceId":"ws-1"}', 'rename:Dispatch test', 'prompt:queue:do it'])
  })

  it('passes the agent preset through create', async () => {
    let seen: Record<string, unknown> | undefined
    const services = happyServices({
      sessions: {
        async create(request) { seen = request as unknown as Record<string, unknown>; return { sessionId: 's' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x', mode: 'ptc' }))
    expect(seen).toEqual({ workspaceId: 'ws-1', agentPreset: 'ptc' })
  })

  it('rides the task binding on the create extension area', async () => {
    let seen: Record<string, unknown> | undefined
    const services = happyServices({
      sessions: {
        async create(request) { seen = request as unknown as Record<string, unknown>; return { sessionId: 'session-abc' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    // 业务层键名住业务层：绑定骑新建会话的扩展区，create 协议面零 task 词
    // （session-ext-area-design-1217 §二.2；taskRef 无单底线对 human 缺省不触发）。
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it', taskRef: 'board.md#x' }))
    expect(captured.status).toBe(200)
    expect(seen).toEqual({ workspaceId: 'ws-1', extensions: { taskRef: 'board.md#x' } })
  })

  it('pins the permission through the command executor before prompting', async () => {
    const calls: string[] = []
    const services = happyServices({
      agents: { get: () => ({ id: 'agent' }) },
      commands: {
        async execute(_agent, line) { calls.push(line); return { result: { kind: 'success' } } },
      },
      sessions: {
        async create() { return { sessionId: 'session-abc' } },
        async rename() { return {} },
        async prompt() { calls.push('prompt'); return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x', permission: 'read-only' }))
    expect(captured.status).toBe(200)
    expect(calls).toEqual(['/permission read-only', 'prompt'])
  })

  it('answers 400 when a permission pin fails, without prompting', async () => {
    let prompted = false
    const services = happyServices({
      agents: { get: () => ({ id: 'agent' }) },
      commands: { async execute() { return { result: { kind: 'error', text: 'no such preset' } } } },
      sessions: {
        async create() { return { sessionId: 'session-abc' } },
        async rename() { return {} },
        async prompt() { prompted = true; return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x', permission: 'read-only' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('permission pin failed') })
    expect(prompted).toBe(false)
  })

  it('rejects an unknown workspace with 404 before creating anything', async () => {
    let created = false
    const services = happyServices({
      sessions: {
        async create() { created = true; return { sessionId: 's' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'missing', prompt: 'x' }))
    expect(captured.status).toBe(404)
    expect(created).toBe(false)
  })

  it('rejects an invalid body with 400', async () => {
    const handler = makeDispatchRoutes(happyServices())[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('prompt') })
  })

  it('rejects invalid JSON with 400', async () => {
    const handler = makeDispatchRoutes(happyServices())[0].handler!
    const req = fakeReq('POST', undefined)
    const stream = Readable.from([Buffer.from('{not json')]) as IncomingMessage
    stream.method = 'POST'
    stream.url = '/api/session-dispatch'
    stream.headers = { host: '127.0.0.1:3080' }
    stream.socket = { remoteAddress: '127.0.0.1' } as IncomingMessage['socket']
    const captured = await run(handler, stream)
    expect(captured.status).toBe(400)
    void req
  })

  it('rejects non-POST methods with 405', async () => {
    const handler = makeDispatchRoutes(happyServices())[0].handler!
    const captured = await run(handler, fakeReq('GET', undefined))
    expect(captured.status).toBe(405)
  })

  it('rejects non-loopback callers with 403', async () => {
    const handler = makeDispatchRoutes(happyServices())[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x' }, { loopback: false }))
    expect(captured.status).toBe(403)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('loopback') })
  })

  it('surfaces a session-controller rejection with its mapped status', async () => {
    const services = happyServices({
      sessions: {
        async create() { const error = new Error('workspace "ws-1" not found') as Error & { code: string }; error.code = 'workspace/not-found'; throw error },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x' }))
    expect(captured.status).toBe(404)
    expect(captured.body).toMatchObject({ ok: false })
  })
})

describe('health route', () => {
  it('answers 200 for loopback GET and 403 otherwise', async () => {
    const handler = makeHealthRoute().handler!
    const ok = await run(handler, fakeReq('GET', undefined, { url: '/api/session-dispatch/health' }))
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ ok: true, service: 'dsh-session-dispatch' })
    const denied = await run(handler, fakeReq('GET', undefined, { url: '/api/session-dispatch/health', loopback: false }))
    expect(denied.status).toBe(403)
  })

  it('rejects non-GET methods with 405', async () => {
    const handler = makeHealthRoute().handler!
    const captured = await run(handler, fakeReq('POST', undefined, { url: '/api/session-dispatch/health' }))
    expect(captured.status).toBe(405)
  })
})

/** In-memory binding store double: records every record() call for assertions. */
function fakeBindings(overrides: Partial<DispatchBindingStore> = {}): DispatchBindingStore & { recorded: DispatchBinding[] } {
  const recorded: DispatchBinding[] = []
  return {
    recorded,
    async findAlive() { return undefined },
    async record(binding) { recorded.push(binding) },
    ...overrides,
  }
}

/** A task book prompt (G1 预案门已随 E1 摘 — fsm-retire L8b 批3a; 保留字面 = 夹具沿革). */
const PLAN_PROMPT = '# 任务书\n\nworktree 预案 = 开 .wt/gate-fixture 后动手\n正文'

const GATE_REF = 'board.md#item-1'

/**
 * 闸① native 活行 double (fsm-retire L8b 批3a): the verdict derives from the
 * very row fixtures the real `session.query` would answer, via the production
 * predicate (`liveGateOfRows`) — the gate verdict is the unit under test; the
 * real HTTP round-trip has its own integration spec (release-dispatch.spec).
 */
function fakeGateRows(rows: readonly unknown[]): DispatchLiveGate {
  return async () => liveGateOfRows(rows)
}

/** 闸① unreadable double: readfail → 503 fail-closed arm (fsm-state-readfail-1201 合同源换). */
function fakeGateUnreadable(detail: string): DispatchLiveGate {
  return async (): Promise<LiveGateVerdict> => ({ kind: 'unreadable', detail })
}

describe('dispatch route taskRef bindings', () => {
  it('writes no quick-ledger row for a taskRef dispatch (writer removed: bindings-writer-drop-1203)', async () => {
    const bindings = fakeBindings()
    const services = happyServices({ bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', {
      workspaceId: 'ws-1',
      prompt: 'do it',
      title: 'Batch item',
      taskRef: 'content/tasks/todo-series.md#L144',
    }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
    expect(bindings.recorded).toHaveLength(0)
  })

  it('operator gets 409 with the existing sessionId when the taskRef holds a live native row', async () => {
    // Given an open (unarchived) session.query row bound to the taskRef
    const liveGate = fakeGateRows([{ id: 'session-live', archived: false, running: false }])
    let created = false
    const services = happyServices({
      liveGate,
      sessions: {
        async create() { created = true; return { sessionId: 's' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    // When the operator dispatches that taskRef
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then it answers 409 with the unchanged body shape and mints no session
    expect(captured.status).toBe(409)
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF, sessionId: 'session-live' })
    expect(String((captured.body as { error: string }).error)).toBe('taskRef already has a live session: session-live')
    expect(created).toBe(false)
  })

  it('gate clear on absent and durably-archived rows → re-dispatch proceeds (清态放行)', async () => {
    // Given no row, then a row whose session is durably archived (not executing)
    // When the operator dispatches the taskRef against each
    const absentServices = happyServices({ liveGate: fakeGateRows([]) })
    const absentHandler = makeDispatchRoutes(absentServices)[0].handler!
    const absent = await run(absentHandler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    const archivedServices = happyServices({ liveGate: fakeGateRows([{ id: 'session-dead', archived: true, running: false }]) })
    const archivedHandler = makeDispatchRoutes(archivedServices)[0].handler!
    const archived = await run(archivedHandler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then the gate clears both (no live session) and both dispatch
    expect(absent.status).toBe(200)
    expect(absent.body).toEqual({ ok: true, sessionId: 'session-abc' })
    expect(archived.status).toBe(200)
  })

  it('dispatches without taskRef exactly as before, recording nothing', async () => {
    const bindings = fakeBindings()
    const services = happyServices({ bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it', title: 'Dispatch test' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
    expect(bindings.recorded).toHaveLength(0)
  })

  it('operator is refused 503 when the native live query fails (fail-closed, fsm-state-readfail-1201 合同源换)', async () => {
    // Given a gate whose session.query read cannot be answered (fetch failed / non-200 / bad envelope)
    const services = happyServices({ liveGate: fakeGateUnreadable('session.query fetch failed: fetch failed') })
    const handler = makeDispatchRoutes(services)[0].handler!
    // When the operator dispatches the taskRef
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then it refuses 503 with the fail-closed wording instead of dispatching
    expect(captured.status).toBe(503)
    expect(String((captured.body as { error: string }).error)).toContain('fail-closed')
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF })
  })

  it('a gate that THROWS also refuses 503 fail-closed (⛔ 永不静默放行)', async () => {
    const services = happyServices({
      liveGate: async () => { throw new Error('gate blew up') },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    expect(captured.status).toBe(503)
    expect(String((captured.body as { error: string }).error)).toContain('fail-closed')
    expect(String((captured.body as { error: string }).error)).toContain('gate blew up')
  })

  it('still dispatches a taskRef when no binding store is composed', async () => {
    const services = happyServices()
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x', taskRef: 'board.md#item-1' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })

  it('answers one single 200 shape with no bindingRecorded field (the failure branch left with the writer)', async () => {
    // bindings-writer-drop-1203: the writer is never called, so a store whose
    // record() would throw cannot produce a second response shape any more.
    const bindings = fakeBindings({
      async record() { throw new Error('disk full') },
    })
    const services = happyServices({ bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'x', taskRef: 'board.md#item-1' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
    expect(bindings.recorded).toHaveLength(0)
  })

  it('双跑回归门：native 无活行（extensions 前存量会话对 meta.taskRef 盲）∧ 快账活绑定 → 重派 409 拒、零建会话（20:48 事故反向门）', async () => {
    // Given the 20:48 accident shape: the bound session predates extensions.taskRef
    // (no native row → 闸① 判 clear), while the quick ledger still holds a LIVE
    // binding — the second session was minted exactly through this gap.
    const liveGate = fakeGateRows([])
    const bindings = fakeBindings({
      async findAlive() {
        return { taskRef: GATE_REF, sessionId: 'session-alive-binding', workspaceId: 'ws-1', createdAt: '2026-11-27T12:48:48.000Z' }
      },
    })
    let created = false
    const services = happyServices({
      liveGate,
      bindings,
      sessions: {
        async create() { created = true; return { sessionId: 's' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    // When the operator re-dispatches that taskRef
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then it answers 409 with the unchanged live-session body shape and mints no session
    expect(captured.status).toBe(409)
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF, sessionId: 'session-alive-binding' })
    expect(String((captured.body as { error: string }).error)).toBe('taskRef already has a live session: session-alive-binding')
    expect(created).toBe(false)
  })

  it('回归门只看活绑定：快账无活绑定（死绑定/无绑定）→ 闸放行，派发照走', async () => {
    const liveGate = fakeGateRows([])
    const bindings = fakeBindings({ async findAlive() { return undefined } })
    const services = happyServices({ liveGate, bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })

  it('快账读失败 → 503 fail-closed（回归门与 native 读同向，不静默放行）', async () => {
    const liveGate = fakeGateRows([])
    const bindings = fakeBindings({
      async findAlive() { throw new Error('ledger corrupt') },
    })
    const services = happyServices({ liveGate, bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    expect(captured.status).toBe(503)
    expect(String((captured.body as { error: string }).error)).toContain('fail-closed')
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF })
  })
})

describe('dispatch gate serialization', () => {
  it('operator sees exactly one of two concurrent same-taskRef dispatches pass; the loser answers 409 with the winner sessionId', async () => {
    // Given a stateful native gate that turns live only once the winner's
    // session exists (its extensions.taskRef row is what session.query serves).
    let created = 0
    const liveGate: DispatchLiveGate = async () => (created > 0
      ? { kind: 'live', sessionId: 'session-1' }
      : { kind: 'clear' })
    const services = happyServices({
      liveGate,
      sessions: {
        async create() {
          // Widen the check-then-act window: without in-process serialization
          // both requests clear the gate before either one's row exists.
          await new Promise((resolve) => setTimeout(resolve, 10))
          created += 1
          return { sessionId: `session-${created}` }
        },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const body = { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }
    const [first, second] = await Promise.all([
      run(handler, fakeReq('POST', body)),
      run(handler, fakeReq('POST', body)),
    ])
    // Then exactly one passes; the loser's queued gate read observes the winner's row and answers 409
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409])
    const winner = first.status === 200 ? first : second
    const loser = first.status === 200 ? second : first
    const winnerId = (winner.body as { sessionId: string }).sessionId
    expect(winner.body).toMatchObject({ ok: true, sessionId: expect.stringMatching(/^session-/) })
    expect(loser.body).toMatchObject({ ok: false, taskRef: GATE_REF, sessionId: winnerId })
    expect(created).toBe(1)
  })
})

describe('bindings route removal (bindings-retire-consumers-1202)', () => {
  it('makeDispatchRoutes registers no bindings endpoint, with or without a store composed', () => {
    expect(makeDispatchRoutes(happyServices())).toHaveLength(2)
    expect(makeDispatchRoutes(happyServices({ bindings: fakeBindings() }))).toHaveLength(2)
  })

  it('the store surface keeps only the gate faces (findAlive/record; list() removed with the endpoint)', () => {
    const store = fakeBindings()
    expect(typeof store.findAlive).toBe('function')
    expect(typeof store.record).toBe('function')
    expect('list' in store).toBe(false)
  })
})

/** Send-services double: captures every prompt request for queue-semantics assertions. */
function fakeSendServices(receipt: { accepted: true; parked?: 'user-question' } = { accepted: true }): SessionSendServices & { requests: Record<string, unknown>[] } {
  const requests: Record<string, unknown>[] = []
  return {
    requests,
    sessions: {
      async prompt(request) {
        requests.push(request as unknown as Record<string, unknown>)
        return receipt
      },
    },
  }
}

function sendReq(body: unknown, opts: { loopback?: boolean; url?: string } = {}): IncomingMessage {
  return fakeReq('POST', body, { url: SESSION_SEND_API_PREFIX, ...opts })
}

/** Raw-bytes variant: bypasses JSON.stringify so a legacy-coded body travels verbatim. */
function rawSendReq(payload: Buffer): IncomingMessage {
  const stream = Readable.from([payload]) as IncomingMessage
  stream.method = 'POST'
  stream.url = SESSION_SEND_API_PREFIX
  stream.headers = { host: '127.0.0.1:3080' }
  stream.socket = { remoteAddress: '127.0.0.1' } as IncomingMessage['socket']
  return stream
}

describe('parseSessionSendBody', () => {
  it('accepts a minimal request, trims sessionId, and defaults mode to queue', () => {
    expect(parseSessionSendBody({ sessionId: ' session-1 ', prompt: 'hello' }))
      .toEqual({ ok: true, value: { sessionId: 'session-1', prompt: 'hello', mode: 'queue' } })
  })

  it('rejects a non-object body', () => {
    expect(parseSessionSendBody('nope').ok).toBe(false)
    expect(parseSessionSendBody(null).ok).toBe(false)
    expect(parseSessionSendBody([]).ok).toBe(false)
  })

  it('rejects a missing or blank sessionId', () => {
    expect(parseSessionSendBody({ prompt: 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('sessionId') })
    expect(parseSessionSendBody({ sessionId: '  ', prompt: 'x' })).toMatchObject({ ok: false })
  })

  it('rejects a missing or blank prompt', () => {
    expect(parseSessionSendBody({ sessionId: 's' })).toMatchObject({ ok: false, error: expect.stringContaining('prompt') })
    expect(parseSessionSendBody({ sessionId: 's', prompt: '   ' })).toMatchObject({ ok: false })
  })

  it('rejects an oversized prompt', () => {
    expect(parseSessionSendBody({ sessionId: 's', prompt: 'x'.repeat(900_001) }))
      .toMatchObject({ ok: false, error: expect.stringContaining('900000') })
  })

  it('carries an explicit mode through and rejects an unknown one by name', () => {
    expect(parseSessionSendBody({ sessionId: 's', prompt: 'x', mode: 'steer' }))
      .toEqual({ ok: true, value: { sessionId: 's', prompt: 'x', mode: 'steer' } })
    expect(parseSessionSendBody({ sessionId: 's', prompt: 'x', mode: 'queue' }))
      .toEqual({ ok: true, value: { sessionId: 's', prompt: 'x', mode: 'queue' } })
    expect(parseSessionSendBody({ sessionId: 's', prompt: 'x', mode: 'whatever' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('mode') })
    expect(parseSessionSendBody({ sessionId: 's', prompt: 'x', mode: 7 }))
      .toMatchObject({ ok: false, error: expect.stringContaining('mode') })
  })
})

describe('session-send route', () => {
  it('queues the prompt onto the existing session, answering the sessionId', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 'session-1', prompt: 'look at this' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-1' })
    expect(captures.requests).toHaveLength(1)
    const request = captures.requests[0]!
    expect(request.requestId).toMatch(/^session-send-/)
    expect(request.sessionId).toBe('session-1')
    expect(request.mode).toBe('queue')
    expect(request.content).toEqual([{ type: 'text', text: 'look at this' }])
  })

  it('positive park fixture: an unsettled-ask receipt rides through as parked plus the inline hint (session-send-park-visibility-1201)', async () => {
    const captures = fakeSendServices({ accepted: true, parked: 'user-question' })
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 'session-1', prompt: 'notice' }))
    expect(captured.status).toBe(200)
    // 读数（贴收口）: {"ok":true,"sessionId":"session-1","parked":"user-question","hint":"已入队，待 ask 结清"}
    console.log(`SESSION_SEND_PARK_BODY=${JSON.stringify(captured.body)}`)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-1', parked: 'user-question', hint: '已入队，待 ask 结清' })
    expect(JSON.stringify(captured.body)).toBe('{"ok":true,"sessionId":"session-1","parked":"user-question","hint":"已入队，待 ask 结清"}')
    expect(captures.requests).toHaveLength(1)
  })

  it('negative park fixture: without a card the body is byte-identical to the pre-field shape (A/B)', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 'session-1', prompt: 'notice' }))
    expect(captured.status).toBe(200)
    // 读数（贴收口）: {"ok":true,"sessionId":"session-1"} — the exact bytes the
    // pre-change route wrote; neither parked nor hint appears, not even undefined.
    console.log(`SESSION_SEND_PLAIN_BODY=${JSON.stringify(captured.body)}`)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-1' })
    expect(JSON.stringify(captured.body)).toBe('{"ok":true,"sessionId":"session-1"}')
    expect(captures.requests).toHaveLength(1)
  })

  it('rejects a non-UTF-8 body with E_CHARSET_INVALID plus guidance, without prompting (bad sample)', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    // GBK bytes for "中文" inside an otherwise well-formed session-send body:
    // the old toString("utf8") path parsed this and queued a mojibake prompt.
    const gbk = Buffer.concat([
      Buffer.from('{"sessionId":"session-1","prompt":"'),
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
      Buffer.from('"}'),
    ])
    const captured = await run(handler, rawSendReq(gbk))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({
      ok: false,
      code: 'E_CHARSET_INVALID',
      error: expect.stringContaining('E_CHARSET_INVALID'),
    })
    expect((captured.body as { error: string }).error).toContain('Fix the sender')
    // Nothing is stored and nothing is transcoded: the prompt call never runs.
    expect(captures.requests).toHaveLength(0)
  })

  it('queues a valid UTF-8 Chinese prompt with 200 (good sample)', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 'session-1', prompt: '继续' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-1' })
    expect(captures.requests[0]!.content).toEqual([{ type: 'text', text: '继续' }])
  })

  it('defaults to queue when the wire carries no mode field (pre-mode callers unchanged)', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: 'x' }))
    expect(captured.status).toBe(200)
    expect(captures.requests.map(request => request.mode)).toEqual(['queue'])
  })

  it('passes an explicit steer mode through to the prompt call', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: 'x', mode: 'steer' }))
    expect(captured.status).toBe(200)
    expect(captures.requests.map(request => request.mode)).toEqual(['steer'])
  })

  it('rejects an unknown mode with 400 before touching the session service', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: 'x', mode: 'yolo' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('mode') })
    expect(captures.requests).toHaveLength(0)
  })

  it('never creates a session: the services surface exposes no create path', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    await run(handler, sendReq({ sessionId: 'session-1', prompt: 'x' }))
    expect(Object.keys(captures.sessions)).toEqual(['prompt'])
  })

  it('rejects a non-object body with 400', async () => {
    const handler = makeSessionSendRoute(fakeSendServices()).handler!
    const captured = await run(handler, sendReq('nope'))
    expect(captured.status).toBe(400)
  })

  it('rejects a missing sessionId with 400 before touching the session service', async () => {
    const captures = fakeSendServices()
    const handler = makeSessionSendRoute(captures).handler!
    const captured = await run(handler, sendReq({ prompt: 'x' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('sessionId') })
    expect(captures.requests).toHaveLength(0)
  })

  it('rejects a blank prompt with 400', async () => {
    const handler = makeSessionSendRoute(fakeSendServices()).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: '  ' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('prompt') })
  })

  it('rejects an oversized prompt with 400', async () => {
    const handler = makeSessionSendRoute(fakeSendServices()).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: 'x'.repeat(900_001) }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('900000') })
  })

  it('rejects invalid JSON with 400', async () => {
    const handler = makeSessionSendRoute(fakeSendServices()).handler!
    const stream = Readable.from([Buffer.from('{not json')]) as IncomingMessage
    stream.method = 'POST'
    stream.url = SESSION_SEND_API_PREFIX
    stream.headers = { host: '127.0.0.1:3080' }
    stream.socket = { remoteAddress: '127.0.0.1' } as IncomingMessage['socket']
    const captured = await run(handler, stream)
    expect(captured.status).toBe(400)
  })

  it('rejects non-POST methods with 405', async () => {
    const handler = makeSessionSendRoute(fakeSendServices()).handler!
    const stream = fakeReq('GET', undefined, { url: SESSION_SEND_API_PREFIX })
    const captured = await run(handler, stream)
    expect(captured.status).toBe(405)
  })

  it('rejects non-loopback callers with 403', async () => {
    const handler = makeSessionSendRoute(fakeSendServices()).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: 'x' }, { loopback: false }))
    expect(captured.status).toBe(403)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('loopback') })
  })

  it('maps a session/not-found rejection to 400 with the Host error text', async () => {
    const services: SessionSendServices = {
      sessions: {
        async prompt() {
          const error = new Error('session "gone" is not available') as Error & { code: string }
          error.code = 'session/not-found'
          throw error
        },
      },
    }
    const handler = makeSessionSendRoute(services).handler!
    const captured = await run(handler, sendReq({ sessionId: 'gone', prompt: 'x' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('session "gone" is not available') })
  })

  it('maps an unmapped Host rejection to 500', async () => {
    const services: SessionSendServices = {
      sessions: {
        async prompt() {
          const error = new Error('disk exploded') as Error & { code: string }
          error.code = 'gateway/internal'
          throw error
        },
      },
    }
    const handler = makeSessionSendRoute(services).handler!
    const captured = await run(handler, sendReq({ sessionId: 's', prompt: 'x' }))
    expect(captured.status).toBe(500)
  })
})

function stopReq(body: unknown, opts: { loopback?: boolean; url?: string } = {}): IncomingMessage {
  return fakeReq('POST', body, { url: SESSION_STOP_API_PREFIX, ...opts })
}

/** Stop-services double: records every cancel request for actor-isolation assertions. */
function fakeStopServices(): SessionStopServices & { requests: { sessionId: string }[] } {
  const requests: { sessionId: string }[] = []
  return {
    requests,
    sessions: {
      cancel(request) {
        requests.push(request)
        return { accepted: true }
      },
    },
  }
}

describe('parseSessionStopBody', () => {
  it('accepts a minimal request and trims sessionId', () => {
    expect(parseSessionStopBody({ sessionId: ' session-1 ' }))
      .toEqual({ ok: true, value: { sessionId: 'session-1' } })
  })

  it('carries an optional actor through', () => {
    expect(parseSessionStopBody({ sessionId: 's', actor: 'successor' }))
      .toEqual({ ok: true, value: { sessionId: 's', actor: 'successor' } })
  })

  it('rejects a non-object body', () => {
    expect(parseSessionStopBody('nope').ok).toBe(false)
    expect(parseSessionStopBody(null).ok).toBe(false)
    expect(parseSessionStopBody([]).ok).toBe(false)
  })

  it('rejects a missing or blank sessionId', () => {
    expect(parseSessionStopBody({})).toMatchObject({ ok: false, error: expect.stringContaining('sessionId') })
    expect(parseSessionStopBody({ sessionId: '  ' })).toMatchObject({ ok: false })
  })

  it('rejects a non-string actor', () => {
    expect(parseSessionStopBody({ sessionId: 's', actor: 42 })).toMatchObject({ ok: false, error: expect.stringContaining('actor') })
  })
})

describe('session-stop route', () => {
  it('cancels the active turn and answers accepted, without letting actor steer', async () => {
    const captures = fakeStopServices()
    const handler = makeSessionStopRoute(captures).handler!
    const captured = await run(handler, stopReq({ sessionId: 'session-1', actor: 'successor' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, accepted: true })
    // The cancel call carries the target only: actor never reaches it.
    expect(captures.requests).toEqual([{ sessionId: 'session-1' }])
  })

  it('logs one structured audit line with actor and target', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const handler = makeSessionStopRoute(fakeStopServices()).handler!
      const captured = await run(handler, stopReq({ sessionId: 'session-1', actor: 'successor' }))
      expect(captured.status).toBe(200)
      expect(spy).toHaveBeenCalledWith('[session-stop] actor=successor target=session-1')
    } finally {
      spy.mockRestore()
    }
  })

  it('logs a dash placeholder when the actor is absent', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const handler = makeSessionStopRoute(fakeStopServices()).handler!
      await run(handler, stopReq({ sessionId: 'session-1' }))
      expect(spy).toHaveBeenCalledWith('[session-stop] actor=- target=session-1')
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects a missing sessionId with 400 before touching cancel', async () => {
    const captures = fakeStopServices()
    const handler = makeSessionStopRoute(captures).handler!
    const captured = await run(handler, stopReq({ actor: 'x' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('sessionId') })
    expect(captures.requests).toHaveLength(0)
  })

  it('rejects a non-string actor with 400 before touching cancel', async () => {
    const captures = fakeStopServices()
    const handler = makeSessionStopRoute(captures).handler!
    const captured = await run(handler, stopReq({ sessionId: 's', actor: 42 }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('actor') })
    expect(captures.requests).toHaveLength(0)
  })

  it('rejects invalid JSON with 400', async () => {
    const handler = makeSessionStopRoute(fakeStopServices()).handler!
    const stream = Readable.from([Buffer.from('{not json')]) as IncomingMessage
    stream.method = 'POST'
    stream.url = SESSION_STOP_API_PREFIX
    stream.headers = { host: '127.0.0.1:3080' }
    stream.socket = { remoteAddress: '127.0.0.1' } as IncomingMessage['socket']
    const captured = await run(handler, stream)
    expect(captured.status).toBe(400)
  })

  it('rejects non-POST methods with 405', async () => {
    const handler = makeSessionStopRoute(fakeStopServices()).handler!
    const captured = await run(handler, fakeReq('GET', undefined, { url: SESSION_STOP_API_PREFIX }))
    expect(captured.status).toBe(405)
  })

  it('rejects non-loopback callers with 403', async () => {
    const captures = fakeStopServices()
    const handler = makeSessionStopRoute(captures).handler!
    const captured = await run(handler, stopReq({ sessionId: 's' }, { loopback: false }))
    expect(captured.status).toBe(403)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('loopback') })
    expect(captures.requests).toHaveLength(0)
  })

  it('passes a session/not-found rejection through as 4xx with the Host error text', async () => {
    const services: SessionStopServices = {
      sessions: {
        cancel() {
          const error = new Error('session "gone" not found (not attached)') as Error & { code: string }
          error.code = 'session/not-found'
          throw error
        },
      },
    }
    const handler = makeSessionStopRoute(services).handler!
    const captured = await run(handler, stopReq({ sessionId: 'gone' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('session "gone" not found (not attached)') })
  })

  it('passes the subagent ownership refusal through as 4xx', async () => {
    const services: SessionStopServices = {
      sessions: {
        cancel() {
          const error = new Error('session "child" is owned by subagent routing') as Error & { code: string }
          error.code = 'session/agent-busy'
          throw error
        },
      },
    }
    const handler = makeSessionStopRoute(services).handler!
    const captured = await run(handler, stopReq({ sessionId: 'child' }))
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('owned by subagent routing') })
  })

  it('maps an unmapped Host rejection to 500', async () => {
    const services: SessionStopServices = {
      sessions: {
        cancel() {
          const error = new Error('disk exploded') as Error & { code: string }
          error.code = 'gateway/internal'
          throw error
        },
      },
    }
    const handler = makeSessionStopRoute(services).handler!
    const captured = await run(handler, stopReq({ sessionId: 's' }))
    expect(captured.status).toBe(500)
  })
})

describe('dispatch sessionClass (attention ledger)', () => {
  it('accepts the three classes plus the legacy bot alias, rejects anything else', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', sessionClass: 'human' }))
      .toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'x', sessionClass: 'human' } })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', sessionClass: 'bot-boss' }))
      .toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'x', sessionClass: 'bot-boss' } })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', sessionClass: 'bot-worker' }))
      .toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'x', sessionClass: 'bot-worker' } })
    // Legacy wire `bot` (pre-triclass callers) normalizes to bot-worker.
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', sessionClass: 'bot' }))
      .toEqual({ ok: true, value: { workspaceId: 'ws-1', prompt: 'x', sessionClass: 'bot-worker' } })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', sessionClass: 'ai' }))
      .toMatchObject({ ok: false, error: 'sessionClass must be one of human | bot-boss | bot-worker' })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', sessionClass: 1 }))
      .toMatchObject({ ok: false, error: 'sessionClass must be one of human | bot-boss | bot-worker' })
  })

  it('declares the wire default human when the field is absent', async () => {
    const declared: [string, string][] = []
    const services = happyServices({
      attention: {
        async declare(sessionId, sessionClass) { declared.push([sessionId, sessionClass]) },
        async classes() { return {} },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it' }))
    expect(captured.status).toBe(200)
    expect(declared).toEqual([['session-abc', 'human']])
    // Success shape stays clean: no attention fields when nothing failed.
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })

  it('declares a legacy bot dispatch as bot-worker, before the prompt is queued', async () => {
    const order: string[] = []
    const services = happyServices({
      attention: {
        async declare(_sessionId, sessionClass) { order.push(`declare:${sessionClass}`) },
        async classes() { return {} },
      },
      sessions: {
        async create() { order.push('create'); return { sessionId: 'session-abc' } },
        async rename() { return {} },
        async prompt() { order.push('prompt'); return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    // 载体带 taskRef：worker 有单底线（no-ticket-scan-1203②）拦无单派发——本测试
    // 的主体是 legacy `bot` 折叠面，补单保原意（happyServices 无 path → 板行核跳过）。
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it', sessionClass: 'bot', taskRef: 'board.md#x' }))
    expect(captured.status).toBe(200)
    expect(order).toEqual(['create', 'declare:bot-worker', 'prompt'])
  })

  it('declares a bot-boss dispatch as bot-boss, before the prompt is queued', async () => {
    const order: string[] = []
    const services = happyServices({
      attention: {
        async declare(_sessionId, sessionClass) { order.push(`declare:${sessionClass}`) },
        async classes() { return {} },
      },
      sessions: {
        async create() { order.push('create'); return { sessionId: 'session-abc' } },
        async rename() { return {} },
        async prompt() { order.push('prompt'); return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it', sessionClass: 'bot-boss' }))
    expect(captured.status).toBe(200)
    expect(order).toEqual(['create', 'declare:bot-boss', 'prompt'])
  })

  it('reports a ledger failure as attentionRecorded:false without failing the dispatch', async () => {
    const services = happyServices({
      attention: {
        async declare() { throw new Error('ledger disk full') },
        async classes() { return {} },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toMatchObject({
      ok: true,
      sessionId: 'session-abc',
      attentionRecorded: false,
      attentionError: expect.stringContaining('ledger disk full'),
    })
  })

  it('touches no attention service when the profile mounts none', async () => {
    const handler = makeDispatchRoutes(happyServices())[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: 'do it' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })
})

describe('worker 有单底线 (no-ticket-scan-1203 ②)', () => {
  const BOARD = 'content/tech/ai/dsh/tasks.md'
  const HIT = `${BOARD}#worker-row-hit`
  let root = ''

  const pathfulWorkspaces = (): DispatchServices['workspaces'] => ({
    get: (id: string) => (id === 'ws-1' ? { id: 'ws-1', path: root } : undefined),
  })

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dispatch-board-gate-'))
    mkdirSync(join(root, 'content/tech/ai/dsh'), { recursive: true })
    writeFileSync(
      join(root, BOARD),
      [
        '# 任务看板',
        '',
        `- [x] 已落地的行 \`${HIT}\` 收口于 2026-12-04`,
        `- [ ] 待办行 \`${BOARD}#worker-row-open\`（两态·放半）`,
        `- [-] 已取消行 \`${BOARD}#worker-row-cancelled\``,
        `- [/] 在途行 \`${BOARD}#worker-row-active\``,
        `- [?] 四值外的行 \`${BOARD}#worker-row-weird\`（fail-closed 锁底）`,
        '- [ ] 无锚行（行内不含反引号引用）',
        '```',
        `- [ ] 围栏里的伪行 \`${BOARD}#worker-row-fenced\` 不算数`,
        '```',
        '- [ ] 行头无引用的行（引用只在续行）',
        `  续行写着 \`${BOARD}#worker-row-continuation\``,
        `- [ ] 首引用在前的行 \`${BOARD}#worker-row-first\`，自身引用 \`${BOARD}#worker-row-second\``,
        '',
      ].join('\n'),
    )
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const dispatch = async (services: DispatchServices, payload: Record<string, unknown>): Promise<Captured> => {
    const handler = makeDispatchRoutes(services)[0].handler!
    return run(handler, fakeReq('POST', { workspaceId: 'ws-1', ...payload }))
  }

  it('判据③夹具: bot-worker 不带 taskRef 派发被拒 (400 TICKET_REQUIRED, 零会话)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const create = vi.fn(async () => ({ sessionId: 'session-abc' }))
    const services = happyServices({
      workspaces: pathfulWorkspaces(),
      sessions: {
        create,
        async rename() {},
        async prompt() { return { accepted: true as const } },
        async cancel() {},
      },
    })
    const captured = await dispatch(services, { prompt: '开工', sessionClass: 'bot-worker' })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('TICKET_REQUIRED') })
    expect(create).not.toHaveBeenCalled() // 拒在建会话之前 —— 无单不得开工
  })

  it('legacy `bot` 无 taskRef 同样被拒 (parse 已折叠为 bot-worker)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot' })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('TICKET_REQUIRED') })
  })

  it('夹具两态·[x] 终态行 → 400 拒派 (响亮带因, create 零调用)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const create = vi.fn(async () => ({ sessionId: 'session-abc' }))
    const captured = await dispatch(happyServices({
      workspaces: pathfulWorkspaces(),
      sessions: {
        create,
        async rename() {},
        async prompt() { return { accepted: true as const } },
        async cancel() {},
      },
    }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: HIT })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED'), taskRef: HIT })
    expect(String((captured.body as { error: string }).error)).toContain('终态拒派')
    expect(create).not.toHaveBeenCalled() // 拒在建会话之前 —— 终态行不得派
  })

  it('夹具两态·[ ] 未终态行 → 200 放行', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#worker-row-open` })
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })

  it('[-] 终态行 → 400 拒派 (dispatch-gate-add-1216)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#worker-row-cancelled` })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED'), taskRef: `${BOARD}#worker-row-cancelled` })
    expect(String((captured.body as { error: string }).error)).toContain('终态拒派')
  })

  it('[/] 在途行 → 200 放行 (非终态不误伤)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#worker-row-active` })
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })

  it('四值外 [?] 行 → 400 拒 (fail-closed 锁底, dispatch-gate-add-1216)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#worker-row-weird` })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED'), taskRef: `${BOARD}#worker-row-weird` })
    expect(String((captured.body as { error: string }).error)).toContain('四值外')
  })

  it('bot-worker 引用的板行不存在 → 400 BOARD_ROW_BLOCKED', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#no-such-row` })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED'), taskRef: `${BOARD}#no-such-row` })
  })

  it('bot-worker 板文件读不到 → 400 (fail-closed)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: 'content/nowhere/tasks.md#x' })
    expect(captured.status).toBe(400)
    expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED') })
  })

  it('围栏伪行与续行引用都不算板行 (与 task-block-parse 行首行同构)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    for (const taskRef of [`${BOARD}#worker-row-fenced`, `${BOARD}#worker-row-continuation`]) {
      const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef })
      expect(captured.status).toBe(400)
      expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED'), taskRef })
    }
  })

  it('行首条反引号引用才是该行的 task_ref (首引用在前, 自身引用不计)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#worker-row-second` })
    expect(captured.status).toBe(400)
    const first = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#worker-row-first` })
    expect(first.status).toBe(200)
  })

  it('缺锚 / 路径逃逸 / 绝对路径一律拒 (worker 带 path 时)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const services = happyServices({ workspaces: pathfulWorkspaces() })
    for (const taskRef of ['bare-slug-no-anchor', 'content/../../../etc/tasks.md#x', '/etc/tasks.md#x']) {
      const captured = await dispatch(services, { prompt: '开工', sessionClass: 'bot-worker', taskRef })
      expect(captured.status).toBe(400)
      expect(captured.body).toMatchObject({ ok: false, error: expect.stringContaining('BOARD_ROW_BLOCKED') })
    }
  })

  it('human / bot-boss 不受 worker 底线约束 (无 taskRef 照常 200)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    for (const sessionClass of ['human', 'bot-boss']) {
      const captured = await dispatch(happyServices({ workspaces: pathfulWorkspaces() }), { prompt: 'hi', sessionClass })
      expect(captured.status).toBe(200)
    }
  })

  it('registry 不带 path → 板行核跳过放行 (可选面口径; 生产 Workspace.path 恒在)', async () => { // test-standards-allow: no-ticket-scan-1203 worker-gate cases mirror the file's dispatch-ledger title style
    const captured = await dispatch(happyServices(), { prompt: '开工', sessionClass: 'bot-worker', taskRef: `${BOARD}#anything` })
    expect(captured.status).toBe(200)
  })
})

