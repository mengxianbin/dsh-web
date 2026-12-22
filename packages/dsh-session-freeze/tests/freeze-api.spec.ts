/**
 * `/api/session-freeze/*` route fixture (fsm-retire-closeout-1219 L8b 批1):
 * the REAL handlers over a recording fake `FreezeSide` and a scripted native
 * session face — the post-FSM half's contract, in one place:
 *
 *  ① surface: four exact routes under FREEZE_API_PREFIX (wake / freeze /
 *     freeze-control / session), loopback-fenced 403 + method guards 405;
 *  ② master switch off → the three WRITE entries 403 loud before any body
 *     parsing, zero face calls (机检③ 关态三面全拒);
 *  ③ dual-form key resolution (裁定 B, NATIVE replacement): session-form
 *     answers itself; record-form asks `idForTaskRef`; no row = 404 +
 *     HINT_UNKNOWN_TASKREF; a native failure THROWS to 500 loud (⛔ never a
 *     phantom 404);
 *  ④ write semantics byte-parity with the legacy half (二值口径判据源 =
 *     row-perm-triaxis-1221, date 实读 2026-12-21): wake's trigger /
 *     control / actor validation, 409 not-frozen / already-frozen, the
 *     `control` single-write landing the BINARY gear `human` (legacy
 *     `human-thaw`/`human-freeze` accepted and normalized on read-in — never
 *     400), freeze's default reason '' and actor `web-ui` with control
 *     `human`, freeze-control's binary whitelist (legacy spellings read in
 *     as `human`), face write failure → 500;
 *  ⑤ response shapes keep the legacy KEYS with record faces nulled
 *     (`record: null`, `queue: null`);
 *  ⑥ GET /session: exact-404 stop rule (empty id / unknown / ARCHIVED row →
 *     `{ok:false,found:false}`), view = {taskRef, session, freezeControl,
 *     [frozen], freezeEnabled} with the record-only fields GONE, batch =
 *     one native call + trim/dedupe + the native 64 cap.
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user role
 * exists for a loopback route contract (bdd-title would be fiction).
 */
import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  FREEZE_API_PREFIX,
  HINT_UNKNOWN_TASKREF,
  makeFreezeApiRoutes,
  type FreezeApiDeps,
  type FreezeNativeRow,
  type FreezeNativeSource,
} from '../src/host/freeze-api.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'

const SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const SID_B = 'session-bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
const REF = 'content/tech/ai/dsh/tasks.md#freeze-api-target'
const REF_B = 'content/tech/ai/dsh/tasks.md#freeze-api-target-b'
const UNKNOWN_REF = 'content/tech/ai/dsh/tasks.md#freeze-api-unknown'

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

type Route = ReturnType<typeof makeFreezeApiRoutes>[number]

async function call(route: Route, req: IncomingMessage): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = fakeRes()
  await route.handler(req, res as unknown as ServerResponse)
  return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as Record<string, unknown> }
}

function fakeReq(route: Route, method: string, body: unknown, host = '127.0.0.1:3080', remoteAddress = '127.0.0.1'): IncomingMessage {
  return Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]), {
    method,
    url: route.path,
    headers: { host, 'content-type': 'application/json' },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage
}

function fakeGet(route: Route, url: string, host = '127.0.0.1:3080', remoteAddress = '127.0.0.1'): IncomingMessage {
  return Object.assign(Readable.from([]), {
    method: 'GET',
    url,
    headers: { host },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage
}

/** Scripted native face: bindings (taskRef → sessionId) + rows by id. */
function scriptedNative(): FreezeNativeSource & {
  bindings: Map<string, string>
  rows: Map<string, FreezeNativeRow>
} {
  const bindings = new Map<string, string>()
  const rows = new Map<string, FreezeNativeRow>()
  const native = {
    bindings,
    rows,
    async idForTaskRef(taskRef: string): Promise<string | undefined> {
      return bindings.get(taskRef)
    },
    async rowsByIds(ids: readonly string[]): Promise<readonly FreezeNativeRow[]> {
      return ids.map((id) => rows.get(id)).filter((row): row is FreezeNativeRow => row !== undefined)
    },
  }
  return native
}

function row(id: string, taskRef: string, extra: Partial<FreezeNativeRow> = {}): FreezeNativeRow {
  return { id, running: true, archived: false, extensions: { taskRef }, ...extra }
}

function setup(options?: { freezeEnabled?: boolean, native?: Partial<FreezeNativeSource> }) {
  const side: FakeFreezeSide = makeFakeFreezeSide()
  const scripted = scriptedNative()
  const native: FreezeNativeSource = { ...scripted, ...options?.native }
  const deps: FreezeApiDeps = {
    freezeSide: side,
    freezeEnabled: options?.freezeEnabled ?? true,
    native,
  }
  const routes = makeFreezeApiRoutes(deps)
  const byPath = (path: string): Route => {
    const route = routes.find((r) => r.path === path)
    if (route === undefined) throw new Error(`route missing: ${path}`)
    return route
  }
  return {
    side,
    scripted,
    routes,
    wake: byPath(`${FREEZE_API_PREFIX}/wake`),
    freeze: byPath(`${FREEZE_API_PREFIX}/freeze`),
    control: byPath(`${FREEZE_API_PREFIX}/freeze-control`),
    session: byPath(`${FREEZE_API_PREFIX}/session`),
  }
}

describe('freeze-api 表面与围栏 (①)', () => {
  it('registers exactly the four post-FSM routes under the new prefix', () => {
    const h = setup()
    expect(h.routes.map((r) => [r.kind, r.path])).toEqual([
      ['exact', `${FREEZE_API_PREFIX}/wake`],
      ['exact', `${FREEZE_API_PREFIX}/freeze`],
      ['exact', `${FREEZE_API_PREFIX}/freeze-control`],
      ['exact', `${FREEZE_API_PREFIX}/session`],
    ])
    expect(FREEZE_API_PREFIX).toBe('/api/session-freeze')
  })

  it('refuses a non-loopback caller 403 with zero face calls', async () => {
    const h = setup()
    const res = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free' }, 'evil.example', '203.0.113.7'))
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: 'loopback only' })
    expect(h.side.wakeCalls).toHaveLength(0)
    expect(h.side.setFrozenCalls).toHaveLength(0)
  })

  it('guards the method (405): GET on a write entry, POST on the read entry', async () => {
    const h = setup()
    expect((await call(h.wake, fakeGet(h.wake, h.wake.path))).status).toBe(405)
    expect((await call(h.session, fakeReq(h.session, 'POST', {}))).status).toBe(405)
  })
})

describe('freeze-api 总闸关态 (② 三面全拒、先于 body)', () => {
  it('answers 403 on wake / freeze / freeze-control with zero face calls', async () => {
    const h = setup({ freezeEnabled: false })
    const wake = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free' }))
    const freeze = await call(h.freeze, fakeReq(h.freeze, 'POST', { taskRef: SID }))
    const control = await call(h.control, fakeReq(h.control, 'POST', { taskRef: SID, control: 'auto' }))
    for (const res of [wake, freeze, control]) {
      expect(res.status).toBe(403)
      expect(String(res.body.error)).toContain('sessionFreezeEnabled=false')
    }
    expect(h.side.wakeCalls).toHaveLength(0)
    expect(h.side.freezeCalls).toHaveLength(0)
    expect(h.side.setControlCalls).toHaveLength(0)
  })
})

describe('freeze-api 双形键解析 (③ native 换源)', () => {
  it('wake: session-form answers itself; record-form resolves through the native face', async () => {
    const h = setup()
    h.scripted.bindings.set(REF, SID_B)
    h.side.state.set(SID, { control: null, frozen: { mode: 'frozen', reason: '夹具' } })
    h.side.state.set(SID_B, { control: null, frozen: { mode: 'frozen', reason: '夹具' } })

    const sessionForm = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free' }))
    expect(sessionForm.status).toBe(200)
    expect(sessionForm.body).toEqual({ ok: true, woke: true, sessionId: SID, record: null })

    const recordForm = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: REF, trigger: 'prereq-terminal' }))
    expect(recordForm.status).toBe(200)
    expect(recordForm.body.sessionId).toBe(SID_B)
  })

  it('record-form with no binding → 404 + hint (never a silent success)', async () => {
    const h = setup()
    const res = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: UNKNOWN_REF, trigger: 'quota-free' }))
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('unknown taskRef')
    expect(res.body.hint).toBe(HINT_UNKNOWN_TASKREF)
  })

  it('a native face failure → 500 loud (⛔ never a phantom 404)', async () => {
    const h = setup({ native: { idForTaskRef: async () => { throw new Error('session.query down') } } })
    const res = await call(h.control, fakeReq(h.control, 'POST', { taskRef: REF, control: 'auto' }))
    expect(res.status).toBe(500)
    expect(String(res.body.error)).toContain('session.query down')
  })
})

describe('freeze-api POST /wake (④ 写语义 byte-parity)', () => {
  it('409 when nothing is frozen; 200 clears the frozen dim and keeps record:null', async () => {
    const h = setup()
    const refused = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free' }))
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('not frozen (nothing to wake)')
    expect(h.side.setFrozenCalls).toHaveLength(0)

    h.side.state.set(SID, { control: null, frozen: { mode: 'frozen', reason: '夹具' } })
    const ok = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free' }))
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ ok: true, woke: true, sessionId: SID, record: null })
    expect(h.side.state.get(SID)?.frozen).toBeNull()
  })

  it("legacy control:'human-thaw' rides the single write and lands the binary gear 'human'", async () => {
    const h = setup()
    h.side.state.set(SID, { control: 'auto', frozen: { mode: 'frozen', reason: '夹具' } })
    const res = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free', control: 'human-thaw', actor: 'op' }))
    expect(res.status).toBe(200)
    expect(h.side.wakeCalls).toEqual([{ sessionId: SID, actor: 'op' }])
    // 读入归一 + 落面二值: the route normalizes BEFORE the single write, so the
    // side records (and lands) `human` — the retired `human-thaw` echo is gone.
    expect(h.side.state.get(SID)?.control).toBe('human')
    expect(h.side.state.get(SID)?.frozen).toBeNull()
    expect(h.side.audits.get(SID)).toEqual([expect.objectContaining({ who: 'op', from: 'auto', to: 'human' })])
  })

  it("control:'human' is the normal path (verbatim → the same single write)", async () => {
    const h = setup()
    h.side.state.set(SID, { control: 'auto', frozen: { mode: 'frozen', reason: '夹具' } })
    const res = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free', control: 'human', actor: 'op' }))
    expect(res.status).toBe(200)
    expect(h.side.wakeCalls).toEqual([{ sessionId: SID, actor: 'op' }])
    expect(h.side.state.get(SID)?.control).toBe('human')
    expect(h.side.state.get(SID)?.frozen).toBeNull()
  })

  it('validates body shape: trigger / control value / actor (400, zero writes)', async () => {
    const h = setup()
    const noTrigger = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID }))
    // Legacy spellings are ACCEPTED now; an out-of-vocabulary value stays a 400.
    const badControl = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free', control: 'bogus' }))
    const badActor = await call(h.wake, fakeReq(h.wake, 'POST', { taskRef: SID, trigger: 'quota-free', actor: 7 }))
    expect(noTrigger.status).toBe(400)
    expect(badControl.status).toBe(400)
    expect(String(badControl.body.error)).toContain("must be 'human' (legacy 'human-thaw'/'human-freeze' also accepted)")
    expect(badActor.status).toBe(400)
    expect(h.side.wakeCalls).toHaveLength(0)
    expect(h.side.setFrozenCalls).toHaveLength(0)
  })
})

describe('freeze-api POST /freeze (④)', () => {
  it('session-form: 200 with default reason "" / actor web-ui, record+queue keys null', async () => {
    const h = setup()
    const res = await call(h.freeze, fakeReq(h.freeze, 'POST', { taskRef: SID }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, record: null, queue: null })
    expect(h.side.freezeCalls).toEqual([{ sessionId: SID, reason: '', control: 'human', actor: 'web-ui' }])
    expect(h.side.state.get(SID)?.control).toBe('human')
  })

  it('body.reason rides verbatim; already frozen → 409 kind not-applicable', async () => {
    const h = setup()
    const ok = await call(h.freeze, fakeReq(h.freeze, 'POST', { taskRef: SID, reason: '人工冻结', actor: 'row-menu' }))
    expect(ok.status).toBe(200)
    expect(h.side.freezeCalls[0]).toEqual({ sessionId: SID, reason: '人工冻结', control: 'human', actor: 'row-menu' })

    const again = await call(h.freeze, fakeReq(h.freeze, 'POST', { taskRef: SID }))
    expect(again.status).toBe(409)
    expect(again.body.kind).toBe('not-applicable')
    expect(h.side.freezeCalls).toHaveLength(1)
  })

  it('record-form unbound → 404 + hint', async () => {
    const h = setup()
    const res = await call(h.freeze, fakeReq(h.freeze, 'POST', { taskRef: UNKNOWN_REF }))
    expect(res.status).toBe(404)
    expect(res.body.hint).toBe(HINT_UNKNOWN_TASKREF)
  })
})

describe('freeze-api POST /freeze-control (④ 二值白名单 + legacy 读入归一)', () => {
  it('binary whitelist: anything else → 400 with the binary message, zero face calls', async () => {
    const h = setup()
    const res = await call(h.control, fakeReq(h.control, 'POST', { taskRef: SID, control: 'nope' }))
    expect(res.status).toBe(400)
    expect(String(res.body.error)).toContain('control: auto|human')
    expect(h.side.setControlCalls).toHaveLength(0)
  })

  it('legacy spellings read in as `human` (never 400); `control: human` passes through verbatim', async () => {
    const h = setup()
    const freezeGear = await call(h.control, fakeReq(h.control, 'POST', { taskRef: SID, control: 'human-freeze', actor: 'op' }))
    expect(freezeGear.status).toBe(200)
    expect(h.side.setControlCalls[0]).toEqual({ key: SID, control: 'human', actor: 'op' })

    const direct = await call(h.control, fakeReq(h.control, 'POST', { taskRef: SID, control: 'human' }))
    expect(direct.status).toBe(200)
    expect(h.side.setControlCalls[1]).toEqual({ key: SID, control: 'human', actor: 'web-ui' })
  })

  it('forwards {key, control, actor} for both key forms; response keeps record:null', async () => {
    const h = setup()
    h.scripted.bindings.set(REF, SID)

    const sessionForm = await call(h.control, fakeReq(h.control, 'POST', { taskRef: SID, control: 'auto' }))
    expect(sessionForm.status).toBe(200)
    expect(sessionForm.body).toEqual({ ok: true, record: null })
    expect(h.side.setControlCalls[0]).toEqual({ key: SID, control: 'auto', actor: 'web-ui' })

    // record-form + legacy spelling: read-in normalizes to the binary gear.
    const recordForm = await call(h.control, fakeReq(h.control, 'POST', { taskRef: REF, control: 'human-thaw', actor: 'op' }))
    expect(recordForm.status).toBe(200)
    expect(h.side.setControlCalls[1]).toEqual({ key: SID, control: 'human', actor: 'op' })
  })

  it('record-form unbound → 404 + hint; a face write failure → 500', async () => {
    const h = setup()
    const missing = await call(h.control, fakeReq(h.control, 'POST', { taskRef: UNKNOWN_REF, control: 'auto' }))
    expect(missing.status).toBe(404)
    expect(missing.body.hint).toBe(HINT_UNKNOWN_TASKREF)

    h.side.failNext = 'setControl'
    const failed = await call(h.control, fakeReq(h.control, 'POST', { taskRef: SID, control: 'auto' }))
    expect(failed.status).toBe(500)
    expect(String(failed.body.error)).toContain('freeze-side write failed')
  })
})

describe('freeze-api GET /session (⑥ found 语义 + view 形 + 批量)', () => {
  it('empty id → 404 found:false (binding-gap seal)', async () => {
    const h = setup()
    const res = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=`))
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ ok: false, found: false })
  })

  it('unknown id → 404; known id → view with the surviving faces (binary gear) and NO record-only fields', async () => {
    const h = setup()
    h.scripted.rows.set(SID, row(SID, REF))
    h.side.state.set(SID, { control: 'human', frozen: null })

    const missing = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=${SID_B}`))
    expect(missing.status).toBe(404)
    expect(missing.body).toEqual({ ok: false, found: false })

    const found = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=${SID}`))
    expect(found.status).toBe(200)
    expect(found.body.found).toBe(true)
    const view = found.body.view as Record<string, unknown>
    expect(view.taskRef).toBe(REF)
    expect(view.session).toEqual({ id: SID })
    expect(view.freezeControl).toBe('human')
    expect(view.freezeEnabled).toBe(true)
    expect('frozen' in view).toBe(false)
    for (const dropped of ['title', 'state', 'queue', 'subreasons', 'pendingAck']) {
      expect(dropped in view).toBe(false) // record-only faces die with the FSM file
    }
  })

  it('a gear-less row answers the 分档 default on the view (binary, never a legacy echo)', async () => {
    // The REAL legacy→view path (a pre-cut record → `human`) is covered where
    // the record actually parses — freeze-side.spec's legacy fold test; this
    // fake's state map is binary-typed, so the honest face here is the
    // default leg: control null → `defaultFreezeControl(undefined)` = `human`.
    const h = setup()
    h.scripted.rows.set(SID, row(SID, REF))
    h.side.state.set(SID, { control: null, frozen: null })
    const res = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=${SID}`))
    expect(res.status).toBe(200)
    expect((res.body.view as Record<string, unknown>).freezeControl).toBe('human')
  })

  it('a frozen session carries the frozen face on the view', async () => {
    const h = setup()
    h.scripted.rows.set(SID, row(SID, REF))
    h.side.state.set(SID, { control: null, frozen: { mode: 'frozen', reason: '夹具' } })
    const res = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=${SID}`))
    expect((res.body.view as Record<string, unknown>).frozen).toEqual({ mode: 'frozen', reason: '夹具' })
  })

  it('an ARCHIVED row answers 404 found:false (exact-404 stop rule, re-filtered here)', async () => {
    const h = setup()
    h.scripted.rows.set(SID, row(SID, REF, { archived: true }))
    const res = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=${SID}`))
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ ok: false, found: false })
  })

  it('batch: one native call, trim/dedupe, found:false for misses', async () => {
    const h = setup()
    h.scripted.rows.set(SID, row(SID, REF))
    const res = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?ids=${SID}%20,${SID},,%20${SID_B}`))
    expect(res.status).toBe(200)
    const results = res.body.results as { id: string, found: boolean, view?: Record<string, unknown> }[]
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ id: SID, found: true })
    expect(results[0].view?.taskRef).toBe(REF)
    expect(results[1]).toEqual({ id: SID_B, found: false })
  })

  it('batch: the native 64 cap and the empty set are loud 400s', async () => {
    const h = setup()
    const many = Array.from({ length: 65 }, (_, i) => `session-${String(i).padStart(8, '0')}-bbbb-cccc-dddd-eeeeeeeeeeee`).join(',')
    const over = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?ids=${many}`))
    expect(over.status).toBe(400)
    expect(String(over.body.error)).toContain('capped at 64')

    const empty = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?ids=,,%20,`))
    expect(empty.status).toBe(400)
    expect(String(empty.body.error)).toContain('at least one')
  })

  it('a native row read failure → 500 loud', async () => {
    const h = setup({ native: { rowsByIds: async () => { throw new Error('session.query down') } } })
    const res = await call(h.session, fakeGet(h.session, `${FREEZE_API_PREFIX}/session?id=${SID}`))
    expect(res.status).toBe(500)
    expect(String(res.body.error)).toContain('session.query down')
  })
})
