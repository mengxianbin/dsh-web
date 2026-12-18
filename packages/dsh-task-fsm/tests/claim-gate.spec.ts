/**
 * task-share-gate-impl-1212 验收夹具（母档 task-share-gate-1211 §五 N1/N2/N5）:
 * claim 持有者断言 + 同单 takeover 端点 + 三场景不变式回归。
 *
 * Contract under test:
 *  ① E21 `claim-holder` token（N1）：持有者过 / 非持有者 409 token-refused（报文带
 *     takeover 指路）/ 缺 sessionId 拒 / 空 claim 拒（先 attach 认领）——`ruling-receipt`
 *     判据零改且先于 claim-holder 拒。
 *  ② takeover 路由（N2，真实 FsmStore 真 handler）：happy 旧放新占 + `claim-takeover`
 *     史痕（forceReason 必带）/ seal 查不清即拦零写 / force+reason 绕过且 kind:'forced' /
 *     终态 409 / 无主 409 指路 attach / 同 id 幂等零写 / 缺 reason 400 / 未知 404。
 *  ③ 场景回归（N5 不变式）：场景1 = E13 releaseSession 清 claim → E14 G2 可过（交接
 *     不卡死）；场景2 = 接管后旧持有者 E21 被拒、新持有者 E21 过（单活）。
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeTaskFsmRoutes, type SealCheckVerdict } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'
import { applyTransition } from '../src/core/fsm.ts'
import type { GuardDeps } from '../src/core/guards.ts'
import type { TaskRecord, TaskRecordWithHistory } from '../src/core/schema.ts'
import type { State } from '../src/core/table.ts'

const SCOPE = 'content/tech/ai/dsh'
const REF = 'content/tech/ai/dsh/tasks.md#claim-gate-fixture'
const UNKNOWN_REF = 'content/tech/ai/dsh/tasks.md#claim-gate-unknown'
const SESSION_A = 'session-claim-gate-aaaa'
const SESSION_B = 'session-claim-gate-bbbb'
const REASON = '人显式接管 ask 回执=taskgate-reclaim「1. 甲」'

// ---------- N1：E21 claim-holder token（applyTransition 单元面） ----------

function deps(overrides: Partial<GuardDeps> = {}): GuardDeps {
  return {
    taskbookHasWorktreePlan: () => true,
    liveTaskSessions: () => 0,
    scopeRegistered: () => true,
    acceptanceReadings: () => [{ name: 'vitest', ok: true }],
    heartbeat: () => ({ stalled: false, redisp: 0, maxRedisp: 3 }),
    writer: () => 'acceptance-gate',
    ...overrides,
  }
}

function record(state: State, extra: Partial<TaskRecordWithHistory> = {}): TaskRecordWithHistory {
  return {
    version: 1,
    taskRef: 'content/tech/ai/dsh/tasks.md#demo',
    scope: SCOPE,
    state,
    history: [],
    ...extra,
  }
}

const at = '2026-12-12T04:00:00.000Z'
const holder = (id: string): NonNullable<TaskRecord['session']> => ({ id, mode: 'active', reason: '' })

describe('N1 · E21 claim-holder（跟进者入口持有者断言）', () => {
  it('持有者 + 裁定回执 → E21 放行（ruling-receipt 判据零改）', () => {
    const blocked = record('blocked', { cause: 'chain-dead', session: holder(SESSION_A) })
    const ok = applyTransition(blocked, 'E21', deps(), { at, rulingReceipt: true, to: 'active', sessionId: SESSION_A })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.record.state).toBe('active')
  })

  it('非持有者 → token-refused guard=claim-holder，报文带 takeover 指路', () => {
    const blocked = record('blocked', { cause: 'chain-dead', session: holder(SESSION_A) })
    const no = applyTransition(blocked, 'E21', deps(), { at, rulingReceipt: true, to: 'active', sessionId: SESSION_B })
    expect(no.ok).toBe(false)
    if (no.ok) return
    expect(no.kind).toBe('token-refused')
    expect(no.guard).toBe('claim-holder')
    expect(no.detail).toContain('takeover')
  })

  it('缺 sessionId → token-refused claim-holder（调用方必须自报身份）', () => {
    const blocked = record('blocked', { cause: 'chain-dead', session: holder(SESSION_A) })
    const no = applyTransition(blocked, 'E21', deps(), { at, rulingReceipt: true, to: 'active' })
    expect(no.ok).toBe(false)
    if (no.ok) return
    expect(no.kind).toBe('token-refused')
    expect(no.guard).toBe('claim-holder')
  })

  it('空 claim → token-refused 且指路 attach（空窗不代认领）', () => {
    const blocked = record('blocked', { cause: 'chain-dead', session: holder('') })
    const no = applyTransition(blocked, 'E21', deps(), { at, rulingReceipt: true, to: 'active', sessionId: SESSION_A })
    expect(no.ok).toBe(false)
    if (no.ok) return
    expect(no.guard).toBe('claim-holder')
    expect(no.detail).toContain('attach')
  })

  it('ruling-receipt 先于 claim-holder 拒（原判据语义零改）', () => {
    const blocked = record('blocked', { cause: 'chain-dead', session: holder(SESSION_A) })
    const no = applyTransition(blocked, 'E21', deps(), { at, sessionId: SESSION_B })
    expect(no.ok).toBe(false)
    if (no.ok) return
    expect(no.guard).toBe('ruling-receipt')
  })
})

// ---------- N2/N5：takeover 路由（真实 handler + 真实 FsmStore） ----------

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

async function post(route: Route, payload: unknown, host = '127.0.0.1:3080'): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
    method: 'POST',
    url: route.path,
    headers: { host, 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  const res = fakeRes()
  await route.handler(req, res as unknown as ServerResponse)
  return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as Record<string, unknown> }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-claim-gate-'))
  let seal: SealCheckVerdict = { verdict: 'DONE', detail: '' }
  const store = new FsmStore(join(dir, 'task-fsm-state.json'))
  const routes = makeTaskFsmRoutes({
    store,
    dshHome: dir,
    maxRedisp: 3,
    freezeEnabled: true,
    sealCheck: async () => seal,
  })
  const byPath = (p: string): Route => {
    const route = routes.find((r) => r.path === p)
    if (route === undefined) throw new Error(`route missing: ${p}`)
    return route
  }
  return {
    store,
    scope: byPath('/api/task-fsm/scope'),
    create: byPath('/api/task-fsm/create'),
    transition: byPath('/api/task-fsm/transition'),
    attach: byPath('/api/task-fsm/session/attach'),
    takeover: byPath('/api/task-fsm/takeover'),
    setSeal: (v: SealCheckVerdict): void => { seal = v },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** scope → create → E1 → attach SESSION_A：非终态 + 有主（接管的合法前置）。 */
async function seedHeld(t: ReturnType<typeof setup>): Promise<void> {
  const sc = await post(t.scope, { key: SCOPE, prio: 'yellow', intent: 'dsh 板（claim-gate 夹具）' })
  expect([200, 409]).toContain(sc.status)
  const cr = await post(t.create, {
    taskRef: REF,
    worktreePlan: '开 worktree .wt/task-share-gate-impl-1212 再动手（worktree 预案）',
    scope: SCOPE,
    title: 'claim-gate 夹具',
  })
  expect(cr.status).toBe(200)
  expect((await post(t.transition, { taskRef: REF, event: 'E1' })).status).toBe(200)
  expect((await post(t.attach, { taskRef: REF, sessionId: SESSION_A })).status).toBe(200)
}

function forceState(t: ReturnType<typeof setup>, state: string): void {
  const file = t.store.load()
  const rec = file.tasks[REF]
  if (rec === undefined) throw new Error('fixture missing')
  rec.state = state as TaskRecord['state']
  t.store.save(file)
}

function historyTail(t: ReturnType<typeof setup>): TaskRecordWithHistory['history'][number] {
  const hist = t.store.load().tasks[REF]?.history ?? []
  return hist[hist.length - 1]
}

describe('N2 · POST /api/task-fsm/takeover（同单 claim 接管，rebind 三段式复用）', () => {
  it('happy：seal 过 → 旧放新占（S3：史痕停写，机械痕落日志面）', async () => {
    const t = setup()
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    try {
      await seedHeld(t)
      const hit = await post(t.takeover, { taskRef: REF, sessionId: SESSION_B, reason: REASON })
      expect(hit.status).toBe(200)
      const rec = t.store.load().tasks[REF]
      expect(rec?.session?.id).toBe(SESSION_B)
      // S3（裁定丙）：claim-takeover 伪事件停写 —— tail 仍是种子 E1，零新增。
      const tail = historyTail(t)
      expect(tail.event).toBe('E1')
      // 人显式动作机械痕（母档「机械痕必留」）改落 host 日志面。
      expect(warns.some((w) => w.includes('takeover OK') && w.includes(`reason=${REASON}`))).toBe(true)
    } finally {
      spy.mockRestore()
      t.cleanup()
    }
  })

  it('seal 查不清即拦 → 409 seal-required 且零写', async () => {
    const t = setup()
    try {
      await seedHeld(t)
      t.setSeal({ verdict: 'UNKNOWN', detail: 'session 未存档，查不清即拦' })
      const before = JSON.stringify(t.store.load())
      const hit = await post(t.takeover, { taskRef: REF, sessionId: SESSION_B, reason: REASON })
      expect(hit.status).toBe(409)
      expect(hit.body.kind).toBe('seal-required')
      expect(JSON.stringify(t.store.load())).toBe(before)
    } finally {
      t.cleanup()
    }
  })

  it('force+reason 绕过 seal → 200；史痕停写，forced 机械痕落日志面（S3）', async () => {
    const t = setup()
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    try {
      await seedHeld(t)
      t.setSeal({ verdict: 'UNKNOWN', detail: '' })
      const hit = await post(t.takeover, { taskRef: REF, sessionId: SESSION_B, reason: REASON, force: true })
      expect(hit.status).toBe(200)
      expect(t.store.load().tasks[REF]?.session?.id).toBe(SESSION_B)
      const tail = historyTail(t)
      expect(tail.event).toBe('E1') // S3 停写：无 claim-takeover 条目
      expect(warns.some((w) => w.includes('takeover OK') && w.includes('forced=true') && w.includes(`reason=${REASON}`))).toBe(true)
    } finally {
      spy.mockRestore()
      t.cleanup()
    }
  })

  it('终态拒 409 terminal（终态完整性，同 attach）', async () => {
    const t = setup()
    try {
      await seedHeld(t)
      forceState(t, 'done')
      const hit = await post(t.takeover, { taskRef: REF, sessionId: SESSION_B, reason: REASON })
      expect(hit.status).toBe(409)
      expect(hit.body.kind).toBe('terminal')
    } finally {
      t.cleanup()
    }
  })

  it('无主拒 409 no-claim 且指路 attach（takeover 只做有主移动）', async () => {
    const t = setup()
    try {
      await seedHeld(t)
      const file = t.store.load()
      delete file.tasks[REF]?.session
      t.store.save(file)
      const hit = await post(t.takeover, { taskRef: REF, sessionId: SESSION_B, reason: REASON })
      expect(hit.status).toBe(409)
      expect(hit.body.kind).toBe('no-claim')
      expect(String(hit.body.detail)).toContain('attach')
    } finally {
      t.cleanup()
    }
  })

  it('同 id 幂等 → 200 idempotent 零写', async () => {
    const t = setup()
    try {
      await seedHeld(t)
      const before = JSON.stringify(t.store.load())
      const hit = await post(t.takeover, { taskRef: REF, sessionId: SESSION_A, reason: REASON })
      expect(hit.status).toBe(200)
      expect(hit.body.idempotent).toBe(true)
      expect(JSON.stringify(t.store.load())).toBe(before)
    } finally {
      t.cleanup()
    }
  })

  it('缺 reason → 400（机械痕必填）；未知 taskRef → 404', async () => {
    const t = setup()
    try {
      await seedHeld(t)
      expect((await post(t.takeover, { taskRef: REF, sessionId: SESSION_B })).status).toBe(400)
      expect((await post(t.takeover, { taskRef: UNKNOWN_REF, sessionId: SESSION_B, reason: REASON })).status).toBe(404)
    } finally {
      t.cleanup()
    }
  })
})

// ---------- N5：三场景不变式回归 ----------

describe('N5 · 场景不变式', () => {
  it('场景1 交接：E13 清 claim → E14 G2 可过（自己的闸不卡死交接）', () => {
    const bound = record('active', { session: holder(SESSION_A) })
    const dead = applyTransition(bound, 'E13', deps({ heartbeat: () => ({ stalled: true, redisp: 0, maxRedisp: 3 }) }), { at })
    expect(dead.ok).toBe(true)
    if (!dead.ok) return
    expect(dead.record.session?.id).toBe('')
    expect(dead.record.state).toBe('blocked')
    // E14 的 G2 断言 = 活会话 0：claim 已由 E13 同一原子写清空 → 放行。
    const redispatch = applyTransition(dead.record, 'E14', deps({ heartbeat: () => ({ stalled: true, redisp: 0, maxRedisp: 3 }) }), { at })
    expect(redispatch.ok).toBe(true)
    if (redispatch.ok) expect(redispatch.record.state).toBe('active')
  })

  it('场景2 单活：接管后旧持有者 E21 被拒、新持有者 E21 过', async () => {
    const t = setup()
    try {
      await seedHeld(t)
      expect((await post(t.takeover, { taskRef: REF, sessionId: SESSION_B, reason: REASON })).status).toBe(200)
      // 先把记录推到 blocked（E21 只在 blocked 转移），claim = SESSION_B。
      const file = t.store.load()
      const rec = file.tasks[REF]
      if (rec === undefined) throw new Error('fixture missing')
      rec.state = 'blocked'
      rec.cause = 'chain-dead'
      t.store.save(file)
      const current = t.store.load().tasks[REF] as TaskRecord
      const old = applyTransition(current, 'E21', deps(), { at, rulingReceipt: true, to: 'active', sessionId: SESSION_A })
      expect(old.ok).toBe(false)
      if (!old.ok) expect(old.guard).toBe('claim-holder')
      const fresh = applyTransition(current, 'E21', deps(), { at, rulingReceipt: true, to: 'active', sessionId: SESSION_B })
      expect(fresh.ok).toBe(true)
    } finally {
      t.cleanup()
    }
  })
})
