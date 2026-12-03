/**
 * Transition payload stage whitelist (legA-stage-overreach-1203): the REAL
 * /api/task-fsm/transition handler over a REAL FsmStore on a scratch file.
 * A well-formed payload.stage lands on the persisted history entry (the
 * carrier the legA per-cell evidence reader consumes); a malformed one is
 * dropped without refusing the transition — the whitelist tolerance shape
 * shared with to/at. Guards and E8 semantics are untouched (additive fact).
 *
 * test-standards-allow: route unit tests over a synthetic FSM record; titles state the contract, not user roles
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'

const TASK_REF = 'content/tech/ai/dsh/tasks.md#stage-evidence-route-fixture'
const SCOPE = 'content/tech/ai/dsh'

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
  // Buffer chunk: readBoundedJson concats chunks — string chunks would throw
  // inside the route's body reader and surface as a spurious 400.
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
  const dir = mkdtempSync(join(tmpdir(), 'fsm-stage-evidence-'))
  const file = join(dir, 'task-fsm-state.json')
  const store = new FsmStore(file)
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true })
  const transition = routes.find((r) => r.path === '/api/task-fsm/transition')
  const scope = routes.find((r) => r.path === '/api/task-fsm/scope')
  const create = routes.find((r) => r.path === '/api/task-fsm/create')
  if (transition === undefined || scope === undefined || create === undefined) {
    throw new Error('route missing')
  }
  return { file, store, scope, create, transition, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** scope → create → E1: land the record in `active` the way dispatch does. */
async function seedActive(t: ReturnType<typeof setup>): Promise<void> {
  const sc = await call(t.scope, { key: SCOPE, prio: 'red', intent: 'dsh 板（stage 载体夹具）' })
  expect(sc.status).toBe(200)
  const cr = await call(t.create, {
    taskRef: TASK_REF,
    worktreePlan: '开 worktree .wt/stage-evidence-route-fixture 再动手（worktree 预案）',
    scope: SCOPE,
    title: 'stage 载体夹具',
  })
  expect(cr.status).toBe(200)
  const e1 = await call(t.transition, { taskRef: TASK_REF, event: 'E1' })
  expect(e1.status).toBe(200)
}

function lastEntry(t: ReturnType<typeof setup>) {
  return t.store.load().tasks[TASK_REF]?.history.at(-1)
}

describe('stage evidence payload whitelist (legA-stage-overreach-1203)', () => {
  it('persists a well-formed payload.stage onto the history entry', async () => {
    const t = setup()
    try {
      await seedActive(t)
      const res = await call(t.transition, {
        taskRef: TASK_REF,
        event: 'E10',
        payload: { stage: { i: 2, n: '写码' } },
      })
      expect(res.status).toBe(200)
      expect(lastEntry(t)).toMatchObject({ event: 'E10', stage: { i: 2, n: '写码' } })
      // E10 修 N 轮熔断 = active → blocked（无守卫）：stage 是附加事实，转移本体照走。
      expect(t.store.load().tasks[TASK_REF]?.state).toBe('blocked')
    } finally {
      t.cleanup()
    }
  })

  it('drops a malformed stage without refusing the transition (whitelist tolerance)', async () => {
    const t = setup()
    try {
      await seedActive(t)
      const res = await call(t.transition, {
        taskRef: TASK_REF,
        event: 'E10',
        payload: { stage: { i: 2.5, n: '' } },
      })
      expect(res.status).toBe(200)
      const entry = lastEntry(t)
      expect(entry?.event).toBe('E10')
      expect(Object.hasOwn(entry ?? {}, 'stage')).toBe(false)
    } finally {
      t.cleanup()
    }
  })

  it('rejects an out-of-range stage index by dropping it too (i must be 1..99)', async () => {
    const t = setup()
    try {
      await seedActive(t)
      const res = await call(t.transition, {
        taskRef: TASK_REF,
        event: 'E10',
        payload: { stage: { i: 150, n: '写码' } },
      })
      expect(res.status).toBe(200)
      expect(Object.hasOwn(lastEntry(t) ?? {}, 'stage')).toBe(false)
    } finally {
      t.cleanup()
    }
  })
})
