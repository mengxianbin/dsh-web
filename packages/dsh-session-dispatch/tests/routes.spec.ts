import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { DispatchFsmSeam } from '../src/host/fsm-seam.ts'
import {
  makeDispatchRoutes,
  makeHealthRoute,
  makeBindingsRoute,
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
    async list() { return recorded.map((binding) => ({ ...binding, alive: true })) },
    ...overrides,
  }
}

/** A task book carrying a G1 worktree 预案 (planSeam → run, so the gate runs). */
const PLAN_PROMPT = '# 任务书\n\nworktree 预案 = 开 .wt/gate-fixture 后动手\n正文'

const GATE_REF = 'board.md#item-1'

/**
 * FSM seam double for 闸① (fsm-rebind-1126): serves GET state from one
 * optional record and answers create/transition 200 (the gate verdict is the
 * unit under test; the create/E1 flow has its own real-server spec).
 */
function fakeFsm(record?: { state: string; session?: { id: string } }): DispatchFsmSeam {
  return {
    async get() {
      const tasks = record === undefined ? {} : { [GATE_REF]: record }
      return { status: 200, json: { ok: true, file: { version: 1, scopes: {}, tasks } } }
    },
    async post() {
      return { status: 200, json: { ok: true } }
    },
  }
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

  it('operator gets 409 with the existing sessionId when the FSM record holds a live session', async () => {
    // Given an FSM record for the taskRef in active state with a bound session
    const fsm = fakeFsm({ state: 'active', session: { id: 'session-live' } })
    let created = false
    const services = happyServices({
      fsm,
      sessions: {
        async create() { created = true; return { sessionId: 's' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    // When the operator dispatches that taskRef (a plan-bearing task book)
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then it answers 409 with the unchanged body shape and mints no session
    expect(captured.status).toBe(409)
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF, sessionId: 'session-live' })
    expect(String((captured.body as { error: string }).error)).toBe('taskRef already has a live session: session-live')
    expect(created).toBe(false)
  })

  it('operator re-dispatches on absent and terminal FSM records (清态放行)', async () => {
    // Given an FSM seam with no record, then one holding a terminal record
    // When the operator dispatches the taskRef against each
    const services = happyServices({ fsm: fakeFsm() })
    const handler = makeDispatchRoutes(services)[0].handler!
    const absent = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    const terminalServices = happyServices({ fsm: fakeFsm({ state: 'done', session: { id: 'session-dead' } }) })
    const terminalHandler = makeDispatchRoutes(terminalServices)[0].handler!
    const terminal = await run(terminalHandler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then the gate clears both (no live session) and both dispatch
    expect(absent.status).toBe(200)
    expect(absent.body).toEqual({ ok: true, sessionId: 'session-abc' })
    expect(terminal.status).toBe(200)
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

  it('operator is refused 503 when the FSM state read fails (fail-closed, 原快账 fail-open 反转)', async () => {
    // Given an FSM seam whose GET state cannot be answered (fetch failed = status 0)
    const fsm: DispatchFsmSeam = {
      async get() { return { status: 0, json: { error: 'fetch failed' } } },
      async post() { return { status: 200, json: { ok: true } } },
    }
    const services = happyServices({ fsm })
    const handler = makeDispatchRoutes(services)[0].handler!
    // When the operator dispatches the taskRef
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then it refuses 503 with the fail-closed wording instead of dispatching
    expect(captured.status).toBe(503)
    expect(String((captured.body as { error: string }).error)).toContain('fail-closed')
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF })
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

  it('双跑回归门：FSM 空洞（active ∧ session.id 空）∧ 快账活绑定 → 重派 409 拒、零建会话（20:48 事故反向门）', async () => {
    // Given the 20:48 accident shape: the hook burned the record to active with an
    // empty session id (闸① fsmLiveGateOf 判 clear), while the quick ledger still
    // holds a LIVE binding — the second session was minted exactly through this gap.
    const fsm = fakeFsm({ state: 'active', session: { id: '' } })
    const bindings = fakeBindings({
      async findAlive() {
        return { taskRef: GATE_REF, sessionId: 'session-alive-binding', workspaceId: 'ws-1', createdAt: '2026-11-27T12:48:48.000Z' }
      },
    })
    let created = false
    const services = happyServices({
      fsm,
      bindings,
      sessions: {
        async create() { created = true; return { sessionId: 's' } },
        async rename() { return {} },
        async prompt() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
    })
    const handler = makeDispatchRoutes(services)[0].handler!
    // When the operator re-dispatches that taskRef (plan-bearing task book)
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    // Then it answers 409 with the unchanged live-session body shape and mints no session
    expect(captured.status).toBe(409)
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF, sessionId: 'session-alive-binding' })
    expect(String((captured.body as { error: string }).error)).toBe('taskRef already has a live session: session-alive-binding')
    expect(created).toBe(false)
  })

  it('回归门只看活绑定：快账无活绑定的空洞记录照常放行（清态语义不回归）', async () => {
    // FSM 空洞 + findAlive → undefined（死绑定/无绑定）→ 闸放行，派发照走
    const fsm = fakeFsm({ state: 'active', session: { id: '' } })
    const bindings = fakeBindings({ async findAlive() { return undefined } })
    const services = happyServices({ fsm, bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, sessionId: 'session-abc' })
  })

  it('快账读失败 → 503 fail-closed（回归门与 FSM 读同向，不静默放行）', async () => {
    const fsm = fakeFsm({ state: 'active', session: { id: '' } })
    const bindings = fakeBindings({
      async findAlive() { throw new Error('ledger corrupt') },
    })
    const services = happyServices({ fsm, bindings })
    const handler = makeDispatchRoutes(services)[0].handler!
    const captured = await run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: PLAN_PROMPT, taskRef: GATE_REF }))
    expect(captured.status).toBe(503)
    expect(String((captured.body as { error: string }).error)).toContain('fail-closed')
    expect(captured.body).toMatchObject({ ok: false, taskRef: GATE_REF })
  })
})

describe('dispatch gate serialization', () => {
  it('operator sees exactly one of two concurrent same-taskRef dispatches pass; the loser answers 409 with the winner sessionId', async () => {
    // Given a stateful FSM seam that turns live only when the winner's E1 lands
    const state: { record?: { state: string; session?: { id: string } } } = {}
    const fsm: DispatchFsmSeam = {
      async get() {
        const tasks = state.record === undefined ? {} : { [GATE_REF]: state.record }
        return { status: 200, json: { ok: true, file: { version: 1, scopes: {}, tasks } } }
      },
      async post(_origin, path, body) {
        if (path === 'create') {
          if (state.record !== undefined) return { status: 409, json: { ok: false, error: 'task already exists' } }
          state.record = { state: 'backlog' }
          return { status: 200, json: { ok: true } }
        }
        if (path === 'transition') {
          const payload = body as { payload?: { sessionId?: string } }
          state.record = { state: 'active', session: { id: payload.payload?.sessionId ?? '' } }
          return { status: 200, json: { ok: true } }
        }
        return { status: 200, json: { ok: true } }
      },
    }
    let created = 0
    const services = happyServices({
      fsm,
      sessions: {
        async create() {
          // Widen the check-then-act window: without in-process serialization
          // both requests clear the gate before either one's E1 lands.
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
    // Then exactly one passes; the loser's queued FSM read observes the winner's E1 and answers 409
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409])
    const winner = first.status === 200 ? first : second
    const loser = first.status === 200 ? second : first
    const winnerId = (winner.body as { sessionId: string }).sessionId
    expect(winner.body).toMatchObject({ ok: true, sessionId: expect.stringMatching(/^session-/) })
    expect(loser.body).toMatchObject({ ok: false, taskRef: GATE_REF, sessionId: winnerId })
    expect(created).toBe(1)
    expect(state.record?.session?.id).toBe(winnerId)
  })
})

describe('bindings route', () => {
  it('serves the ledger with live aliveness, loopback-fenced and GET-only', async () => {
    const bindings = fakeBindings({
      async list() {
        return [
          { taskRef: 'a#1', sessionId: 'session-alive', workspaceId: 'ws-1', createdAt: '2026-10-19T01:00:00.000Z', alive: true },
          { taskRef: 'a#2', sessionId: 'session-dead', workspaceId: 'ws-1', createdAt: '2026-10-19T02:00:00.000Z', alive: false },
        ]
      },
    })
    const handler = makeBindingsRoute(bindings).handler!
    const captured = await run(handler, fakeReq('GET', undefined, { url: '/api/session-dispatch/bindings' }))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({
      ok: true,
      bindings: [
        { taskRef: 'a#1', sessionId: 'session-alive', workspaceId: 'ws-1', createdAt: '2026-10-19T01:00:00.000Z', alive: true },
        { taskRef: 'a#2', sessionId: 'session-dead', workspaceId: 'ws-1', createdAt: '2026-10-19T02:00:00.000Z', alive: false },
      ],
    })
    const denied = await run(handler, fakeReq('GET', undefined, { url: '/api/session-dispatch/bindings', loopback: false }))
    expect(denied.status).toBe(403)
    const wrongMethod = await run(handler, fakeReq('POST', undefined, { url: '/api/session-dispatch/bindings' }))
    expect(wrongMethod.status).toBe(405)
  })

  it('answers 500 when the store list fails', async () => {
    const bindings = fakeBindings({ async list() { throw new Error('corrupt ledger') } })
    const handler = makeBindingsRoute(bindings).handler!
    const captured = await run(handler, fakeReq('GET', undefined, { url: '/api/session-dispatch/bindings' }))
    expect(captured.status).toBe(500)
    expect(captured.body).toMatchObject({ ok: false })
  })

  it('is registered by makeDispatchRoutes only when a store is composed', () => {
    expect(makeDispatchRoutes(happyServices())).toHaveLength(2)
    expect(makeDispatchRoutes(happyServices({ bindings: fakeBindings() }))).toHaveLength(3)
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
    expect(String(captured.body.error)).toContain('终态拒派')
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
    expect(String(captured.body.error)).toContain('终态拒派')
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
    expect(String(captured.body.error)).toContain('四值外')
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

/** E1 超时幂等续投夹具（dispatch-timeout-halfstate-1207 修法 a）：FSM state 读面 double。 */
const e1StateBody = (taskRef: string, record?: { state: string; session?: { id: string } }) => ({
  status: 200,
  json: { ok: true, file: { version: 1, scopes: {}, tasks: record === undefined ? {} : { [taskRef]: record } } },
})

/** Seam double: 第 1 读 = 闸①（记录未建 → 空账 clear），第 2 读 = E1 超时后的复读（opts.reread）。 */
function e1SeamDouble(opts: {
  taskRef: string
  reread: { status: number; json: Record<string, unknown> }
  transition?: { status: number; json: Record<string, unknown> }
  create?: { status: number; json: Record<string, unknown> }
}): { seam: DispatchFsmSeam; gets: () => number; posts: () => string[] } {
  let gets = 0
  const posts: string[] = []
  const seam: DispatchFsmSeam = {
    async get() {
      gets += 1
      return gets === 1 ? e1StateBody(opts.taskRef) : opts.reread
    },
    async post(_origin, path) {
      posts.push(path)
      if (path === 'create') return opts.create ?? { status: 200, json: { ok: true } }
      if (path === 'transition') return opts.transition ?? { status: 200, json: { ok: true } }
      return { status: 200, json: { ok: true } }
    },
  }
  return { seam, gets: () => gets, posts: () => posts }
}

/** services 双：fsm 换 seam double，sessions 四方法记录调用（prompt 恰一次断言的取证面）。 */
function e1ServicesWith(opts: {
  seam: DispatchFsmSeam
  sessionId: string
  prompts: string[]
  creates: string[]
}): DispatchServices {
  return happyServices({
    fsm: opts.seam,
    sessions: {
      async create() { opts.creates.push('create'); return { sessionId: opts.sessionId } },
      async rename() { return {} },
      async prompt(request: { sessionId: string }) { opts.prompts.push(request.sessionId); return { accepted: true } },
      async cancel() { return { accepted: true } },
    },
  })
}

describe('E1 超时幂等续投 (dispatch-timeout-halfstate-1207 修法 a)', () => {
  // 三例同形 = 24h 实证三例的真实 taskRef/sid（板行派发快照在案）；代码路径同一 → 逐例各一夹具。
  const THREE = [
    { label: '#guard-ignored-add-1206 12-06 15:07', taskRef: 'content/tech/ai/dsh/tasks.md#guard-ignored-add-1206', sid: 'session-789be76c-d7c8-4955-a661-ea2541493577' },
    { label: '#handoff-reader-linefind-1207 12-07 02:08', taskRef: 'content/tech/ai/dsh/tasks.md#handoff-reader-linefind-1207', sid: 'session-6cf7c1a4-00ba-44bb-9e86-ecc63636b0b3' },
    { label: '#alert-inbox-cause-i18n-1207 12-07 13:48', taskRef: 'content/tech/ai/dsh/tasks.md#alert-inbox-cause-i18n-1207', sid: 'session-baf79692-94e7-4076-bd65-e2c53149e356' },
  ]
  const TIMEOUT_JSON = { error: 'The operation was aborted due to timeout' }
  const PLAN = 'worktree 预案 = 开 .wt/e1-timeout-fixture 后动手'

  const post = (services: DispatchServices, taskRef: string): Promise<Captured> => {
    const handler = makeDispatchRoutes(services)[0].handler!
    return run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: `${PLAN}\n正文`, taskRef }))
  }

  for (const c of THREE) {
    it(`三例同形 ${c.label}: E1 超时但已落盘 → 续投入队回 200（不再半态）`, async () => {
      const warns: string[] = []
      const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
      const prompts: string[] = []
      const creates: string[] = []
      const { seam, posts } = e1SeamDouble({
        taskRef: c.taskRef,
        reread: e1StateBody(c.taskRef, { state: 'active', session: { id: c.sid } }),
        transition: { status: 0, json: TIMEOUT_JSON },
      })
      try {
        const captured = await post(e1ServicesWith({ seam, sessionId: c.sid, prompts, creates }), c.taskRef)
        expect(captured.status).toBe(200)
        expect(captured.body).toEqual({ ok: true, sessionId: c.sid })
      } finally {
        spy.mockRestore()
      }
      expect(posts()).toEqual(['create', 'transition']) // 走到了 E1 才超时
      expect(creates).toHaveLength(1)
      expect(prompts).toEqual([c.sid]) // 续投恰一次，不多不少
      expect(warns.some((w) => w.includes('idempotent continuation') && w.includes(c.taskRef))).toBe(true) // 修后可观测，不静默
    })
  }

  it('E1 超时且复读未落盘（session.id 空）→ 维持原 503 半态语义，不投递', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const prompts: string[] = []
    const creates: string[] = []
    const taskRef = 'content/tech/ai/dsh/tasks.md#e1-timeout-not-landed'
    const { seam } = e1SeamDouble({
      taskRef,
      reread: e1StateBody(taskRef, { state: 'backlog', session: { id: '' } }),
      transition: { status: 0, json: TIMEOUT_JSON },
    })
    try {
      const captured = await post(e1ServicesWith({ seam, sessionId: 'session-abc', prompts, creates }), taskRef)
      expect(captured.status).toBe(503)
      expect(String((captured.body as { error: string }).error)).toBe('E1_BLOCKED E1=0 The operation was aborted due to timeout')
      expect(warns.some((w) => w.includes('NOT landed') && w.includes('复读=空'))).toBe(true) // 未落可查
      expect(prompts).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('E1 超时且复读本身读不到 → 503 fail-closed（诚实失败，不猜）', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const prompts: string[] = []
    const creates: string[] = []
    const taskRef = 'content/tech/ai/dsh/tasks.md#e1-timeout-reread-unreadable'
    const { seam } = e1SeamDouble({
      taskRef,
      reread: { status: 0, json: { error: 'local state read failed after 3 attempt(s): EBUSY' } },
      transition: { status: 0, json: TIMEOUT_JSON },
    })
    try {
      const captured = await post(e1ServicesWith({ seam, sessionId: 'session-abc', prompts, creates }), taskRef)
      expect(captured.status).toBe(503)
      // 503 body 沿用 e1.json（原语义一字不改）；复读失败走 NOT-landed warn 留痕
      expect(String((captured.body as { error: string }).error)).toBe('E1_BLOCKED E1=0 The operation was aborted due to timeout')
      expect(warns.some((w) => w.includes('NOT landed') && w.includes('复读失败 status=0'))).toBe(true)
      expect(prompts).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('E1 非 0 非超时（服务端 500 拒）→ 原样透传 500 且不复读（复读只给 status 0）', async () => {
    const prompts: string[] = []
    const creates: string[] = []
    const taskRef = 'content/tech/ai/dsh/tasks.md#e1-server-500'
    const { seam, gets } = e1SeamDouble({
      taskRef,
      reread: e1StateBody(taskRef, { state: 'active', session: { id: 'session-other' } }),
      transition: { status: 500, json: { error: 'boom' } },
    })
    const captured = await post(e1ServicesWith({ seam, sessionId: 'session-abc', prompts, creates }), taskRef)
    expect(captured.status).toBe(500) // 原行为：e1.status>=400 透传，非 503
    expect(String((captured.body as { error: string }).error)).toBe('E1_BLOCKED E1=500 boom')
    expect(gets()).toBe(1) // 只有闸①读，无复读
    expect(prompts).toHaveLength(0)
  })

  it('create 超时（会话未建）→ 原样 503 create=0，零会话零 prompt（5c-1b 同形服务端面）', async () => {
    const prompts: string[] = []
    const creates: string[] = []
    const taskRef = 'content/tech/ai/dsh/tasks.md#create-timeout-fixture'
    const { seam, posts } = e1SeamDouble({
      taskRef,
      reread: e1StateBody(taskRef),
      create: { status: 0, json: TIMEOUT_JSON },
    })
    const captured = await post(e1ServicesWith({ seam, sessionId: 'session-abc', prompts, creates }), taskRef)
    expect(captured.status).toBe(503)
    expect(String((captured.body as { error: string }).error)).toBe('E1_BLOCKED create=0 The operation was aborted due to timeout')
    expect(posts()).toEqual(['create']) // 没走到 transition
    expect(creates).toHaveLength(0) // 会话未建
    expect(prompts).toHaveLength(0)
  })
})

/** 复用三分形服务面：done 记录 + 可注入 seam + create/prompt 计数器（模块级定义，不捕获 describe 作用域）。 */
function reuseServices(seam: DispatchFsmSeam, creates: string[], prompts: string[]): DispatchServices {
  return happyServices({
    fsm: seam,
    sessions: {
      async create() { creates.push('create'); return { sessionId: 'session-new' } },
      async rename() { return {} },
      async prompt(request: { sessionId: string }) { prompts.push(request.sessionId); return { accepted: true } },
      async cancel() { return { accepted: true } },
    },
  })
}

describe('常设锚终态记录复用三分形 (record-reuse-1209)', () => {
  const REUSE_REF = 'content/tech/ai/dsh/tasks.md#record-reuse-fixture'
  const PLAN = 'worktree 预案 = 开 .wt/record-reuse-fixture 后动手'
  const doneBody = e1StateBody(REUSE_REF, { state: 'done', session: { id: 'session-dead' } })
  const ORIGINAL_409 = 'E1_BLOCKED 记录态=done 非 backlog/active（终态/冻结拒派）'

  /** done 记录 + create 恒 409（记录在场）的 seam double；E22 回应可注入。 */
  function reuseSeam(opts: { e22?: { status: number; json: Record<string, unknown> } } = {}) {
    const transitions: Array<{ event?: string }> = []
    const seam: DispatchFsmSeam = {
      async get() { return doneBody },
      async post(_origin, path, body) {
        if (path === 'create') return { status: 409, json: { ok: false, error: 'record exists' } }
        if (path === 'transition') {
          const b = body as { event?: string }
          transitions.push(b)
          if (b.event === 'E22') return opts.e22 ?? { status: 200, json: { ok: true } }
        }
        return { status: 200, json: { ok: true } }
      },
    }
    return { seam, transitions }
  }

  const post = (services: DispatchServices, body: Record<string, unknown>): Promise<Captured> => {
    const handler = makeDispatchRoutes(services)[0].handler!
    return run(handler, fakeReq('POST', { workspaceId: 'ws-1', prompt: `${PLAN}\n正文`, taskRef: REUSE_REF, ...body }))
  }

  it('① done + reuse=true → E22 开回队列后续派 200（E22 恰一次先于 E1，REUSED 留痕）', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const { seam, transitions } = reuseSeam()
    const creates: string[] = []
    const prompts: string[] = []
    try {
      const captured = await post(reuseServices(seam, creates, prompts), { reuse: true })
      expect(captured.status).toBe(200)
      expect(captured.body).toEqual({ ok: true, sessionId: 'session-new' })
    } finally {
      spy.mockRestore()
    }
    expect(transitions.map((t) => t.event)).toEqual(['E22', 'E1']) // 先开回、后派发
    expect(creates).toHaveLength(1)
    expect(prompts).toEqual(['session-new'])
    expect(warns.some((w) => w.includes('REUSED') && w.includes('E22'))).toBe(true) // 复用可观测，不静默
  })

  it('② done 无 reuse → 逐字原 409（默认终态门零改），零 transition 零会话', async () => {
    const { seam, transitions } = reuseSeam()
    const creates: string[] = []
    const prompts: string[] = []
    const captured = await post(reuseServices(seam, creates, prompts), {})
    expect(captured.status).toBe(409)
    expect(String((captured.body as { error: string }).error)).toBe(ORIGINAL_409)
    expect(transitions).toHaveLength(0)
    expect(creates).toHaveLength(0)
    expect(prompts).toHaveLength(0)
  })

  it('③ done + reuse 但 E22 被拒（G2 等）→ 回落逐字原 409，E1 不发、会话零建', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const { seam, transitions } = reuseSeam({ e22: { status: 409, json: { ok: false, kind: 'guard-refused', guard: 'G2', detail: 'FSM 记录有 active 会话（409 防双跑）' } } })
    const creates: string[] = []
    const prompts: string[] = []
    try {
      const captured = await post(reuseServices(seam, creates, prompts), { reuse: true })
      expect(captured.status).toBe(409)
      expect(String((captured.body as { error: string }).error)).toBe(ORIGINAL_409) // fail-closed 回落逐字
    } finally {
      spy.mockRestore()
    }
    expect(transitions.map((t) => t.event)).toEqual(['E22']) // 只试了开回，没发 E1
    expect(creates).toHaveLength(0)
    expect(prompts).toHaveLength(0)
    expect(warns.some((w) => w.includes('reuse REFUSED') && w.includes('status=409') && w.includes('E22'))).toBe(true) // 落因响亮
  })

  it('parseDispatchBody：reuse 布尔透传；非布尔 400 拒（协议面）', () => {
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', reuse: true })).toEqual({
      ok: true, value: { workspaceId: 'ws-1', prompt: 'x', reuse: true },
    })
    expect(parseDispatchBody({ workspaceId: 'ws-1', prompt: 'x', reuse: 'yes' })).toMatchObject({
      ok: false, error: expect.stringContaining('reuse'),
    })
  })
})
