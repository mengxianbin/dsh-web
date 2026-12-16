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
 *  ⑤ 关态 `POST /freeze` → 403 (freeze-exit-fsm-1203 分期 3: 人冻腿整腿迁出
 *     transition，403 总闸随腿同迁 —— 否则 sessionFreezeEnabled=false 仍留
 *     手动冻结口 = 关态半开). Open state reaches the real handler.
 *  ⑥ transition 收到 E7/E4/E6 → 409 kind=retired（三事件退役, 分期 3）: 退役拦
 *     在 body 解析后、applyTransition 前，零写（含 freeze 面零调用）；关态也走
 *     退役拦（403 已随腿迁 /freeze，transition 不再有该事件的门）。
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
import { freezeRouteDeps, makeTaskFsmRoutes } from '../src/host/routes.ts'
import { makeSessionFreezeRoutes } from 'dsh-session-freeze'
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
  // 分期 3: a permissive fake face so open-state legs (freeze / wake) reach the
  // handler's own verdict instead of the NULL face's loud 500 — the gate
  // assertions below never consult it (403 fires before any face read/write).
  const side: FakeFreezeSide = makeFakeFreezeSide()
  // freeze-out-fsm-1216 Phase B: /freeze + /wake mount from dsh-session-freeze.
  const services = { store, dshHome: dir, maxRedisp: 3, freezeEnabled, freezeSide: side }
  const routes = [...makeTaskFsmRoutes(services), ...makeSessionFreezeRoutes(freezeRouteDeps(services))]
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
    freeze: byPath('/api/task-fsm/freeze'),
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

  it('freeze refuses 403 (人冻腿迁 /freeze, 总闸随腿同关)', async () => {
    const t = setup(false)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·/freeze 关态')
      const before = readFileSync(t.statePath, 'utf8')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const hit = await post(t.freeze, {
        taskRef: GATED_REF,
        reason: '人工冻结（人冻 · 行尾三态下拉）',
      })

      expect(hit.status).toBe(403)
      expect(hit.body.ok).toBe(false)
      expect(String(hit.body.error)).toContain('freeze master switch off')
      expect(
        warn.mock.calls.map(([m]) => String(m)).some((m) => m.includes('freeze REFUSED status=403')),
      ).toBe(true)
      // zero动作: the refused POST left the ledger byte-identical, face untouched.
      expect(readFileSync(t.statePath, 'utf8')).toBe(before)
      expect(t.side.freezeCalls).toEqual([])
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

  it('freeze reaches the real handler when open (never the 403 gate)', async () => {
    const t = setup(true)
    try {
      await seed(t, GATED_REF, 'freeze-gate 夹具·/freeze 开态')
      const hit = await post(t.freeze, {
        taskRef: GATED_REF,
        reason: '人工冻结（人冻 · 行尾三态下拉）',
      })
      // Same shape as the wake-open case: the gate is the only difference —
      // open state answers the handler's own verdict (active row → the
      // 会话侧人冻腿 lands 200), never the switch's 403.
      expect(hit.status).not.toBe(403)
      expect([200, 409]).toContain(hit.status)
      // 分期 3: the freeze body went through the face (零事件发射, 记录只做镜像).
      expect(t.side.freezeCalls.map((c) => c.sessionId)).toContain(SESSION_A)
      expect(hit.body.ok).toBe(true)
    } finally {
      t.cleanup()
    }
  })
})

describe('transition 退役三事件 (freeze-exit-fsm-1203) — 409 kind=retired, 零写', () => {
  const RETIRED_DETAIL = 'E7/E4/E6 retired from transition (freeze-exit-fsm-1203): use POST /api/task-fsm/freeze or /api/task-fsm/wake'

  it.each(['E7', 'E4', 'E6'])('transition %s → 409 retired (never reaches applyTransition, zero write)', async (event) => {
    const t = setup(true)
    try {
      await seed(t, GATED_REF, `freeze-gate 夹具·${event} 退役`)
      const before = readFileSync(t.statePath, 'utf8')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const hit = await post(t.transition, { taskRef: GATED_REF, event })

      expect(hit.status).toBe(409)
      expect(hit.body).toEqual({ ok: false, kind: 'retired', detail: RETIRED_DETAIL })
      expect(
        warn.mock.calls.map(([m]) => String(m)).some((m) => m.includes('transition REFUSED status=409') && m.includes('kind=retired')),
      ).toBe(true)
      // zero动作: no history/mode write (byte-identical) and the freeze face
      // was never consulted — the guard fires before applyTransition.
      expect(readFileSync(t.statePath, 'utf8')).toBe(before)
      expect(t.side.freezeCalls).toEqual([])
    } finally {
      t.cleanup()
    }
  })

  it('退役拦先于通用转移：unknown taskRef × retired event 也 409（不落 404）', async () => {
    const t = setup(true)
    try {
      const hit = await post(t.transition, { taskRef: 'content/tech/ai/dsh/tasks.md#never-created', event: 'E7' })
      expect(hit.status).toBe(409)
      expect(hit.body).toEqual({ ok: false, kind: 'retired', detail: RETIRED_DETAIL })
    } finally {
      t.cleanup()
    }
  })

  it('关态 transition 退役事件同样 409 retired（403 总闸已随腿迁 /freeze, transition 只余退役拦）', async () => {
    const t = setup(false)
    try {
      const hit = await post(t.transition, { taskRef: GATED_REF, event: 'E7' })
      expect(hit.status).toBe(409)
      expect(hit.body).toEqual({ ok: false, kind: 'retired', detail: RETIRED_DETAIL })
    } finally {
      t.cleanup()
    }
  })
})

// 放行 (2026-12-05 用户裁定「依赖记录 = 旧判据」+「原地施工修」): 会话形无记录
// 的 freeze / wake 走会话侧直判 —— 冻结态/置活单源本就在会话侧 (裁定 B), 记录
// 格判只是老 E7/E4/E6 的记录面遗留。非会话形查无仍 404 (语义与 hint 不变)。
// freeze-gate-retire-1209「全退」后记录形路径的格判也已撤除 —— 有/无记录统一
// 同一问（冻没冻着）, 本节的会话形读数与记录形读数自此同语义。
describe('会话形无记录 → 会话侧直判 (2026-12-05 放行)', () => {
  // 必须过 SESSION_ID_RE (纯 hex UUID): 会话形键解析的前置判据。
  const NOREC = 'session-00000009-0000-4000-8000-000000000009'

  it('freeze: 无记录 → 200 落会话侧, FSM 账本零记录零写', async () => {
    const t = setup(true)
    try {
      const hit = await post(t.freeze, { taskRef: NOREC, reason: '人工冻结（无记录会话直判）' })
      expect(hit.status).toBe(200)
      expect(hit.body.ok).toBe(true)
      expect(t.side.freezeCalls.map((c) => c.sessionId)).toContain(NOREC)
      expect(t.side.frozenOf(NOREC)?.mode).toBe('frozen')
      // 零建记录: 直判不碰账本 (无 store.update 路径)。
      expect(Object.keys(t.store.load().tasks)).toHaveLength(0)
    } finally {
      t.cleanup()
    }
  })

  it('freeze: 已冻再冻 → 409 not-applicable (镜像格判语义), 零重复写', async () => {
    const t = setup(true)
    try {
      const first = await post(t.freeze, { taskRef: NOREC, reason: 'x' })
      expect(first.status).toBe(200)
      const hit = await post(t.freeze, { taskRef: NOREC, reason: 'x' })
      expect(hit.status).toBe(409)
      expect(hit.body.kind).toBe('not-applicable')
      expect(t.side.freezeCalls).toHaveLength(1)
    } finally {
      t.cleanup()
    }
  })

  it('wake: 无记录没冻着 → 409 not frozen; 先冻后醒 → 200 会话侧置活', async () => {
    const t = setup(true)
    try {
      const miss = await post(t.wake, { taskRef: NOREC, trigger: 'quota-free' })
      expect(miss.status).toBe(409)
      expect(String(miss.body.error)).toContain('not frozen')

      await post(t.freeze, { taskRef: NOREC, reason: 'x' })
      const hit = await post(t.wake, { taskRef: NOREC, trigger: 'quota-free' })
      expect(hit.status).toBe(200)
      expect(hit.body.woke).toBe(true)
      expect(hit.body.sessionId).toBe(NOREC)
      expect(t.side.frozenOf(NOREC)).toBeNull()
      expect(Object.keys(t.store.load().tasks)).toHaveLength(0)
    } finally {
      t.cleanup()
    }
  })

  it('非会话形查无 → 404 照旧 (语义与 hint 不变, 放行不外溢)', async () => {
    const t = setup(true)
    try {
      const unknown = 'content/tech/ai/dsh/tasks.md#never-created'
      const fz = await post(t.freeze, { taskRef: unknown })
      expect(fz.status).toBe(404)
      expect(fz.body.error).toBe('unknown taskRef')
      expect(fz.body.hint).toBeDefined()
      const wk = await post(t.wake, { taskRef: unknown, trigger: 'quota-free' })
      expect(wk.status).toBe(404)
      expect(wk.body.hint).toBeDefined()
      expect(t.side.freezeCalls).toHaveLength(0)
    } finally {
      t.cleanup()
    }
  })
})
