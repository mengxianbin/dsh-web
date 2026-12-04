/**
 * Freeze master switch (freeze-master-switch-1128 分期3) — one key, three
 * faces 同开同关, 机检③ 关态三面全拒. The REAL handlers over a REAL FsmStore
 * with `freezeEnabled` driven from the same config key the watcher reads
 * (index.ts `sessionFreezeEnabled`, schema default true = absent = open).
 *
 * Contract under test:
 *  ① 关态 wake → 403 BEFORE the body parse, loud console.warn, store file
 *     byte-identical across the refused POST (zero动作).
 *  ② 关态 freeze-control → 403 + loud warn + `freezeControl` stays unset and
 *     the ledger is byte-identical (nothing written, nothing marked).
 *  ③ 关态 session view → projects `freezeEnabled:false`, so the client hides
 *     its action faces — card pointer lines and the row-end gear button
 *     (0 动作 0 指引; the occupant half is tri-state-button.spec.tsx).
 *  ④ 开态 session view → projects `freezeEnabled:true`, and wake reaches the
 *     real handler (never the 403 gate) — the third face (watcher
 *     construction) is index.ts `sessionFreezeEnabled === false ? null`,
 *     rg-checked alongside these routes in the closeout readings.
 *  ⑤ 关态 transition E7 → 403 (2026-11-29 返工·动作即置态 adds a fourth
 *     face: the human freeze body rides the transition route, so the gate
 *     closes it too — otherwise sessionFreezeEnabled=false still allowed a
 *     manual E7 = 关态半开). Open state passes E7 through to the handler.
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — no user role
 * exists for a loopback route contract (bdd-title would be fiction, the
 * script header says so itself); bodies are seed -> act -> assert (corpus
 * style).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'

const SCOPE = 'content/tech/ai/dsh'
const GATED_REF = 'content/tech/ai/dsh/tasks.md#freeze-gate-fixture'
const SESSION_A = 'session-freeze-gate-0000-0000-0000-000000000000'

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

type Route = ReturnType<typeof makeTaskFsmRoutes>[number]

async function call(
  route: Route,
  req: IncomingMessage,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = fakeRes()
  await route.handler(req, res as unknown as ServerResponse)
  return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as Record<string, unknown> }
}

async function post(route: Route, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
    method: 'POST',
    url: route.path,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  return call(route, req)
}

async function get(route: Route, query: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from([]), {
    method: 'GET',
    url: `${route.path}?${query}`,
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  return call(route, req)
}

function setup(freezeEnabled: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-freeze-gate-'))
  const store = new FsmStore(join(dir, 'task-fsm-state.json'))
  // 分期 3: a permissive fake face so open-state legs (E7 / wake) reach the
  // handler's own verdict instead of the NULL face's loud 500 — the gate
  // assertions below never consult it (403 fires before any face read/write).
  const side: FakeFreezeSide = makeFakeFreezeSide()
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled, freezeSide: side })
  const byPath = (p: string): Route => {
    const route = routes.find((r) => r.path === p)
    if (route === undefined) throw new Error(`route missing: ${p}`)
    return route
  }
  return {
    dir,
    store,
    side,
    statePath: join(dir, 'task-fsm-state.json'),
    scope: byPath('/api/task-fsm/scope'),
    create: byPath('/api/task-fsm/create'),
    transition: byPath('/api/task-fsm/transition'),
    session: byPath('/api/task-fsm/session'),
    wake: byPath('/api/task-fsm/wake'),
    freezeControl: byPath('/api/task-fsm/freeze-control'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** scope → create → E1 (sessionId inline): land a bound record the way dispatch does. */
async function seed(t: ReturnType<typeof setup>, taskRef: string, title: string): Promise<void> {
  const sc = await post(t.scope, { key: SCOPE, prio: 'yellow', intent: 'dsh 板（freeze-gate 夹具）' })
  expect([200, 409]).toContain(sc.status)
  const cr = await post(t.create, {
    taskRef,
    worktreePlan: '开 worktree .wt/freeze-gate-fixture 再动手（worktree 预案）',
    scope: SCOPE,
    title,
  })
  expect(cr.status).toBe(200)
  const e1 = await post(t.transition, { taskRef, event: 'E1', payload: { sessionId: SESSION_A } })
  expect(e1.status).toBe(200)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('总闸关态 (freezeEnabled=false) — 三面全拒 0动作 (机检③)', () => {
  it('wake refuses 403 before the body parse, loud warn, store byte-identical', async () => {
    const t = setup(false)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·wake 关态')
      const before = readFileSync(t.statePath, 'utf8')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const hit = await post(t.wake, { taskRef: GATED_REF, trigger: 'quota-free' })

      expect(hit.status).toBe(403)
      expect(hit.body.ok).toBe(false)
      expect(String(hit.body.error)).toContain('freeze master switch off')
      expect(
        warn.mock.calls.map(([m]) => String(m)).some((m) => m.includes('wake REFUSED status=403')),
      ).toBe(true)
      // zero动作: the refused POST left the ledger byte-identical (no E4, no write).
      expect(readFileSync(t.statePath, 'utf8')).toBe(before)
    } finally {
      t.cleanup()
    }
  })

  it('freeze-control refuses 403, loud warn, freezeControl stays unset', async () => {
    const t = setup(false)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·人冻关态')
      const before = readFileSync(t.statePath, 'utf8')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const hit = await post(t.freezeControl, { taskRef: GATED_REF, control: 'human-freeze' })

      expect(hit.status).toBe(403)
      expect(hit.body.ok).toBe(false)
      expect(String(hit.body.error)).toContain('freeze master switch off')
      expect(
        warn.mock.calls.map(([m]) => String(m)).some((m) => m.includes('freeze-control REFUSED status=403')),
      ).toBe(true)
      // zero动作: no control位 written, no history entry, ledger byte-identical.
      expect(t.store.load().tasks[GATED_REF]?.freezeControl).toBeUndefined()
      expect(readFileSync(t.statePath, 'utf8')).toBe(before)
    } finally {
      t.cleanup()
    }
  })

  it('session view projects freezeEnabled:false (the client hides its entries)', async () => {
    const t = setup(false)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·视图关态')
      const hit = await get(t.session, `id=${encodeURIComponent(SESSION_A)}`)
      expect(hit.status).toBe(200)
      const view = hit.body.view as { freezeEnabled?: boolean } | undefined
      expect(view?.freezeEnabled).toBe(false)
    } finally {
      t.cleanup()
    }
  })

  it('transition E7 refuses 403 (the human-freeze body rides this route too)', async () => {
    const t = setup(false)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·E7 关态')
      const before = readFileSync(t.statePath, 'utf8')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const hit = await post(t.transition, {
        taskRef: GATED_REF,
        event: 'E7',
        payload: { reason: '人工冻结（人冻 · 行尾三态下拉）' },
      })

      expect(hit.status).toBe(403)
      expect(hit.body.ok).toBe(false)
      expect(String(hit.body.error)).toContain('freeze master switch off')
      expect(
        warn.mock.calls.map(([m]) => String(m)).some((m) => m.includes('transition REFUSED status=403')),
      ).toBe(true)
      // zero动作: no history entry, no mode change, ledger byte-identical.
      expect(readFileSync(t.statePath, 'utf8')).toBe(before)
    } finally {
      t.cleanup()
    }
  })
})

describe('总闸开态 (freezeEnabled=true) — 同键全在', () => {
  it('session view projects freezeEnabled:true (same key as routes + watcher)', async () => {
    const t = setup(true)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·视图开态')
      const hit = await get(t.session, `id=${encodeURIComponent(SESSION_A)}`)
      expect(hit.status).toBe(200)
      const view = hit.body.view as { freezeEnabled?: boolean } | undefined
      expect(view?.freezeEnabled).toBe(true)
    } finally {
      t.cleanup()
    }
  })

  it('wake reaches the real handler when open (never the 403 gate)', async () => {
    const t = setup(true)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·wake 开态')
      const hit = await post(t.wake, { taskRef: GATED_REF, trigger: 'quota-free' })
      // The gate is the only difference: open = the handler answers its own
      // verdict (active row → 409 "not frozen"; never the switch's 403).
      expect(hit.status).not.toBe(403)
      expect([200, 409]).toContain(hit.status)
    } finally {
      t.cleanup()
    }
  })

  it('transition E7 reaches the real handler when open (never the 403 gate)', async () => {
    const t = setup(true)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·E7 开态')
      const hit = await post(t.transition, {
        taskRef: GATED_REF,
        event: 'E7',
        payload: { reason: '人工冻结（人冻 · 行尾三态下拉）' },
      })
      // Same shape as the wake-open case: the gate is the only difference —
      // open state answers the handler's own verdict (active row → the
      // 会话侧人冻腿 lands 200), never the switch's 403.
      expect(hit.status).not.toBe(403)
      expect([200, 409]).toContain(hit.status)
      // 分期 3: the freeze body went through the face (zero E7 emission).
      expect(t.side.freezeCalls.map((c) => c.sessionId)).toContain(SESSION_A)
      expect(hit.body.ok).toBe(true)
    } finally {
      t.cleanup()
    }
  })
})
