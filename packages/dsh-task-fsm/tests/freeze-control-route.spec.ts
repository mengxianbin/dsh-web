/**
 * POST /api/task-fsm/freeze-control route fixture (freeze-reclaim-phase2-1127
 * 分期3 §6.4 三态裁定 #16 + freeze-exit-fsm-1203 分期 3 迁会话侧): the REAL
 * handler over a REAL FsmStore and a recording fake `FreezeSide`.
 *
 * 分期 3 单源: the control state lives on the SESSION side — the route
 * resolves the dual-form key (裁定 B) and writes through
 * `freezeSide.setControl`; the FSM ledger is NEVER written (反双写/双账判据),
 * and no history row appears (HistoryEventSchema whitelist semantics untouched).
 *
 * Contract under test:
 *  ① 200 forwards `{key, control, actor}` to the face and **history is
 *     byte-identical** — the control state is a structural per-session field
 *     (谁改: 人), not a state transition; the record-side field stays
 *     undefined and the session node is untouched (冻结本体不被代跑).
 *  ② all three states switch (human-freeze / human-thaw / auto); `auto` is the
 *     revocable "回自动托管" position (缺省语义 = face 默认分档).
 *  ③ idempotent: same value re-POST → 200 with zero ledger drift.
 *  ④ 404 unknown taskRef (+ hint), 400 bad body / non-whitelist control /
 *     session-less record, 405 non-POST, 403 non-loopback (zero write).
 *  ⑤ session-form taskRef with NO record → key = 本尊, no record fabricated.
 *  ⑥ actor: default `web-ui`, explicit forwarded verbatim, present-but-invalid
 *     = 400 before any write (fail-closed, 不静默改写).
 *  ⑦ a face write failure answers 500 loud (fail loud, ⛔ 不静默吞).
 *  Audit CONTENT semantics (who/when/from→to, 同值不追加, cap 100) live in
 *  freeze-side.spec.ts — this fixture has no Session store, so it asserts the
 *  seam (args forwarded), not the fold.
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — no user role
 * exists for a loopback route contract (bdd-title would be fiction, the
 * script header says so itself); bodies are seed -> act -> assert (corpus style).
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'
import type { HistoryEntry } from '../src/core/schema.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'

const SCOPE = 'content/tech/ai/dsh'
const TARGET_REF = 'content/tech/ai/dsh/tasks.md#freeze-control-target'
const UNKNOWN_REF = 'content/tech/ai/dsh/tasks.md#freeze-control-unknown'
const SESSION_A = 'session-freeze-control-a'
const SESSION_FORM = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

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

async function post(
  route: Route,
  payload: unknown,
  host = '127.0.0.1:3080',
  extra?: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const merged = extra === undefined ? payload : { ...(payload as Record<string, unknown>), ...extra }
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(merged), 'utf8')]), {
    method: 'POST',
    url: route.path,
    headers: { host, 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  return call(route, req)
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-freeze-control-'))
  const store = new FsmStore(join(dir, 'task-fsm-state.json'))
  const side: FakeFreezeSide = makeFakeFreezeSide()
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true, freezeSide: side })
  const byPath = (p: string): Route => {
    const route = routes.find((r) => r.path === p)
    if (route === undefined) throw new Error(`route missing: ${p}`)
    return route
  }
  return {
    dir,
    store,
    side,
    scope: byPath('/api/task-fsm/scope'),
    create: byPath('/api/task-fsm/create'),
    transition: byPath('/api/task-fsm/transition'),
    attach: byPath('/api/task-fsm/session/attach'),
    freezeControl: byPath('/api/task-fsm/freeze-control'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** scope → create → E1 → attach: an active, session-bound record the way dispatch lands it. */
async function seed(t: ReturnType<typeof setup>, taskRef: string, title: string): Promise<void> {
  const sc = await post(t.scope, { key: SCOPE, prio: 'yellow', intent: 'dsh 板（freeze-control 路由夹具）' })
  expect([200, 409]).toContain(sc.status)
  const cr = await post(t.create, {
    taskRef,
    worktreePlan: '开 worktree .wt/freeze-control-fixture 再动手（worktree 预案）',
    scope: SCOPE,
    title,
  })
  expect(cr.status).toBe(200)
  const e1 = await post(t.transition, { taskRef, event: 'E1' })
  expect(e1.status).toBe(200)
  const at = await post(t.attach, { taskRef, sessionId: SESSION_A })
  expect(at.status).toBe(200)
}

describe('POST /api/task-fsm/freeze-control (§6.4 三态人面写入口, 分期 3 会话侧单源)', () => {
  it('sets the session-side control without writing the ledger (结构字段 ≠ 状态转移, 记录侧/文件侧零写)', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·目标')
      const before = t.store.load()
      const beforeHistory: HistoryEntry[] = [...(before.tasks[TARGET_REF]?.history ?? [])]

      const hit = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-thaw' })
      expect(hit.status).toBe(200)
      expect(hit.body.ok).toBe(true)
      expect((hit.body.record as { taskRef?: string } | undefined)?.taskRef).toBe(TARGET_REF)

      // 双形键解析（裁定 B）: 记录在场 → 键 = record.session.id（本夹具 = SESSION_A）。
      expect(t.side.controlOf(SESSION_A)).toBe('human-thaw')
      expect(t.side.setControlCalls).toEqual([{ key: SESSION_A, control: 'human-thaw', actor: 'web-ui' }])
      const after = t.store.load()
      // ⛔ 反双写：记录侧字段与顶层档位键永不再写（会话侧唯一写面）。
      expect(after.tasks[TARGET_REF]?.freezeControl).toBeUndefined()
      // ⛔ 不写 history：控制态是结构字段（HistoryEventSchema 白名单会 fail-closed 拒整账）。
      expect(after.tasks[TARGET_REF]?.history).toEqual(beforeHistory)
      // 冻结/解冻本体没被代跑：session 原样（只写门控位）。
      expect(after.tasks[TARGET_REF]?.session).toEqual(before.tasks[TARGET_REF]?.session)
    } finally {
      t.cleanup()
    }
  })

  it('switches through all three states (human-freeze / human-thaw / auto)', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·三态')
      const seedHistory = JSON.stringify(t.store.load().tasks[TARGET_REF]?.history ?? [])
      const first = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-freeze' })
      expect(first.status).toBe(200)
      expect(t.side.controlOf(SESSION_A)).toBe('human-freeze')
      const second = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-thaw' })
      expect(second.status).toBe(200)
      expect(t.side.controlOf(SESSION_A)).toBe('human-thaw')
      const third = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'auto' })
      expect(third.status).toBe(200)
      expect(t.side.controlOf(SESSION_A)).toBe('auto')
      expect(JSON.stringify(t.store.load().tasks[TARGET_REF]?.history ?? [])).toBe(seedHistory)
      expect(t.side.setControlCalls.map((c) => c.control)).toEqual(['human-freeze', 'human-thaw', 'auto'])
    } finally {
      t.cleanup()
    }
  })

  it('is idempotent: same value re-POST answers 200 with zero ledger drift', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·幂等')
      expect((await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-freeze' })).status).toBe(200)
      const once = JSON.stringify(t.store.load())
      const again = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-freeze' })
      expect(again.status).toBe(200)
      // 路由不落文件（会话侧单源）：整册一字不动 = 零漂移。
      expect(JSON.stringify(t.store.load())).toBe(once)
      expect(t.side.controlOf(SESSION_A)).toBe('human-freeze')
    } finally {
      t.cleanup()
    }
  })

  it('rejects a malformed body (400) and any control outside the three-state whitelist (400), zero face calls', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·400')
      expect((await post(t.freezeControl, { taskRef: TARGET_REF })).status).toBe(400)
      expect((await post(t.freezeControl, { control: 'human-thaw' })).status).toBe(400)
      expect((await post(t.freezeControl, { taskRef: TARGET_REF, control: 'lock' })).status).toBe(400)
      expect((await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human' })).status).toBe(400)
      expect((await post(t.freezeControl, { taskRef: TARGET_REF, control: null })).status).toBe(400)
      expect(t.side.setControlCalls).toHaveLength(0)
      expect(t.side.controlOf(SESSION_A)).toBe('human-thaw') // face 默认分档，未被写
      expect(t.store.load().tasks[TARGET_REF]?.freezeControl).toBeUndefined()
    } finally {
      t.cleanup()
    }
  })

  it('an unknown taskRef answers 404 with the dispatch hint (且零写)', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·404')
      const miss = await post(t.freezeControl, { taskRef: UNKNOWN_REF, control: 'human-thaw' })
      expect(miss.status).toBe(404)
      expect(miss.body.ok).toBe(false)
      expect(String(miss.body.hint ?? '')).toContain('POST /api/task-fsm/create')
      expect(t.side.setControlCalls).toHaveLength(0)
    } finally {
      t.cleanup()
    }
  })

  it('a record WITHOUT a session id answers 400 loud (会话无键不落, 零写)', async () => {
    const t = setup()
    try {
      // E1 不带 sessionId → 记录在场但 session.id 空：无会话键可落，响亮拒而非静默造键。
      const sc = await post(t.scope, { key: SCOPE, prio: 'yellow', intent: 'dsh 板（freeze-control 夹具）' })
      expect([200, 409]).toContain(sc.status)
      const cr = await post(t.create, {
        taskRef: UNKNOWN_REF,
        worktreePlan: '开 worktree .wt/freeze-control-fixture 再动手（worktree 预案）',
        scope: SCOPE,
        title: 'freeze-control 夹具·无会话',
      })
      expect(cr.status).toBe(200)
      expect((await post(t.transition, { taskRef: UNKNOWN_REF, event: 'E1' })).status).toBe(200)
      expect(t.store.load().tasks[UNKNOWN_REF]?.session?.id).toBe('')

      const hit = await post(t.freezeControl, { taskRef: UNKNOWN_REF, control: 'human-thaw' })
      expect(hit.status).toBe(400)
      expect(hit.body.ok).toBe(false)
      expect(String(hit.body.error ?? '')).toContain('session')
      expect(t.side.setControlCalls).toHaveLength(0)
    } finally {
      t.cleanup()
    }
  })

  it('a session-form taskRef with NO record writes the session key itself (合成回路写面, 绝不造记录)', async () => {
    const t = setup()
    try {
      const hit = await post(t.freezeControl, { taskRef: SESSION_FORM, control: 'human-freeze' })
      expect(hit.status).toBe(200)
      expect(hit.body.ok).toBe(true)
      expect(t.side.setControlCalls).toEqual([{ key: SESSION_FORM, control: 'human-freeze', actor: 'web-ui' }])
      expect(t.side.controlOf(SESSION_FORM)).toBe('human-freeze')
      const file = t.store.load()
      expect(file.tasks[SESSION_FORM]).toBeUndefined() // 绝不造记录（反伪记录）
      expect(file.tasks[SESSION_FORM]?.freezeControl).toBeUndefined()
    } finally {
      t.cleanup()
    }
  })

  it('refuses non-POST (405) and non-loopback callers (403), both zero-write', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·405/403')
      const getReq = Object.assign(Readable.from([]), {
        method: 'GET',
        url: t.freezeControl.path,
        headers: { host: '127.0.0.1:3080' },
        socket: { remoteAddress: '127.0.0.1' },
      }) as unknown as IncomingMessage
      expect((await call(t.freezeControl, getReq)).status).toBe(405)

      const remote = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-freeze' }, '10.0.0.5:9999')
      expect(remote.status).toBe(403)
      expect(remote.body.ok).toBe(false)
      expect(t.side.setControlCalls).toHaveLength(0)
      expect(t.store.load().tasks[TARGET_REF]?.freezeControl).toBeUndefined()
    } finally {
      t.cleanup()
    }
  })

  it('a face write failure answers 500 loud (fail loud, ⛔ 不静默吞)', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·500')
      t.side.failNext = 'no session write surface (test)'
      const hit = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-thaw' })
      expect(hit.status).toBe(500)
      expect(hit.body.ok).toBe(false)
      expect(String(hit.body.error ?? '')).toContain('freeze-side write failed')
      expect(t.store.load().tasks[TARGET_REF]?.freezeControl).toBeUndefined()
      // E1 三灯在场；session-attach 留痕已随 S3 停写（裁定丙）→ 恰 1 行、零新增。
      expect(t.store.load().tasks[TARGET_REF]?.history).toHaveLength(1)
    } finally {
      t.cleanup()
    }
  })
})

describe('freeze-control 调用面 actor (分期④ 审计留痕的 who, 分期 3 随值迁会话侧)', () => {
  it('forwards actor verbatim (缺省 = web-ui; 显式 = 原样)', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·who')
      const dflt = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-thaw' })
      expect(dflt.status).toBe(200)
      expect(t.side.setControlCalls[0]?.actor).toBe('web-ui')

      const explicit = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-freeze' }, '127.0.0.1:3080', { actor: 'script-probe' })
      expect(explicit.status).toBe(200)
      expect(t.side.setControlCalls[1]?.actor).toBe('script-probe')
      // 审计内容（who/when/from→to、同值不追加、cap 100）归 freeze-side.spec ——
      // 本夹具无 Session 存储，只验缝（args 转发）。
      expect(t.side.auditOf(SESSION_A).length).toBeGreaterThanOrEqual(1)
    } finally {
      t.cleanup()
    }
  })

  it('actor 在场但非法 = 400 且零写 (fail-closed，不静默改写)', async () => {
    const t = setup()
    try {
      await seed(t, TARGET_REF, 'freeze-control 夹具·非法actor')
      const blank = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-thaw' }, '127.0.0.1:3080', { actor: '   ' })
      expect(blank.status).toBe(400)
      const nonString = await post(t.freezeControl, { taskRef: TARGET_REF, control: 'human-thaw' }, '127.0.0.1:3080', { actor: 42 })
      expect(nonString.status).toBe(400)
      expect(t.side.setControlCalls).toHaveLength(0)
      expect(t.store.load().tasks[TARGET_REF]?.freezeControl).toBeUndefined()
    } finally {
      t.cleanup()
    }
  })
})
