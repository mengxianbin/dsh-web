/**
 * S2 archive execution leg (fsm-seam-archive-build-1125 判据, revised by
 * archive-reliable-managed-1128 B-⑧⑨): real transition/ack handlers over a
 * real FsmStore, with the leg's fetch injected so every archive POST is
 * observable —
 *   触发① 根落 done → E18 自动补发（pendingAck + 黄档，通知面断头接通）
 *   触发② 记录落 done → 归该记录自己的会话（ids 非空、managedOnly=true、
 *         actor=fsm-host、无 force；`[/]` 非终态永不触发）
 *   触发③ 已退役：ack E19 不再打归档 POST（人回执只管通知面）
 * 失败面 = 留痕不回滚 + 连续 3 败降级只留痕 + seal 红逐 id 跳过不计败。
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'
import { ArchiveLeg, ARCHIVE_ACTOR, type ArchiveFetch } from '../src/host/archive-leg.ts'
import { deriveQueue } from '../src/core/queue.ts'

const SCOPE = 'content/tech/ai/dsh'
const ROOT_REF = 'content/tech/ai/dsh/tasks.md#archive-leg-root'
const PARENT_REF = 'content/tech/ai/dsh/tasks.md#archive-leg-parent'
const CHILD_REFS = [
  'content/tech/ai/dsh/tasks.md#archive-leg-child-1',
  'content/tech/ai/dsh/tasks.md#archive-leg-child-2',
] as const
const PLAN = 'worktree 预案 = 开 .wt/archive-leg 夹具后动手'

interface RouteBody {
  ok?: boolean
  error?: string
  kind?: string
  guard?: string
  record?: {
    state?: string
    queue?: string
    pendingAck?: boolean
    session?: { id?: string; mode?: string }
    history?: { event: string }[]
  }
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

function req(url: string, payload: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

type Route = ReturnType<typeof makeTaskFsmRoutes>[number]

async function call(route: Route, payload: unknown): Promise<{ status: number; body: RouteBody }> {
  const res = fakeRes()
  await route.handler(req(route.path, payload), res as unknown as ServerResponse)
  return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as RouteBody }
}

interface ArchiveCall {
  url: string
  body: { ids: string[]; actor: string; force?: unknown; managedOnly?: unknown }
}

/** A leg whose POSTs are captured; every id answers `ok` unless overridden. */
function capturingLeg(override?: { status: number; json: unknown }): { leg: ArchiveLeg; calls: ArchiveCall[] } {
  const calls: ArchiveCall[] = []
  const fetchImpl: ArchiveFetch = async (url, init) => {
    const body = JSON.parse(init.body) as ArchiveCall['body']
    calls.push({ url, body })
    const payload = override ?? {
      status: 200,
      json: { results: body.ids.map((id) => ({ id, status: 'ok' })) },
    }
    return { status: payload.status, json: async () => payload.json }
  }
  return { leg: new ArchiveLeg({ fetchImpl }), calls }
}

function setup(leg?: ArchiveLeg) {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-archive-leg-'))
  const store = new FsmStore(join(dir, 'task-fsm-state.json'))
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true, ...(leg === undefined ? {} : { leg }) })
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
    ack: byPath('/api/task-fsm/ack'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function seedScope(t: ReturnType<typeof setup>): Promise<void> {
  const sc = await call(t.scope, { key: SCOPE, prio: 'red', intent: '归档腿夹具' })
  expect(sc.status).toBe(200)
}

/** create + E1(with sessionId): land one record in `active` carrying its session id. */
async function seedActive(
  t: ReturnType<typeof setup>,
  taskRef: string,
  sessionId: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const cr = await call(t.create, { taskRef, worktreePlan: PLAN, scope: SCOPE, title: taskRef.split('#')[1], ...extra })
  expect(cr.status).toBe(200)
  const e1 = await call(t.transition, { taskRef, event: 'E1', payload: { sessionId } })
  expect(e1.status).toBe(200)
  expect(e1.body.record?.session?.id).toBe(sessionId)
}

const GREEN_E8 = { evidence: { readings: [{ name: 'vitest', ok: true }, { name: 'typecheck', ok: true }], writer: 'acceptance-gate' } }

describe('S2 archive execution leg (event-driven triggers → POST /archive)', () => {
  it('判据②(B-⑧⑨): 根落 done → E18 补发 + 立即归自己会话（managedOnly=true）；ack E19 不再打 POST', async () => {
    const { leg, calls } = capturingLeg()
    const t = setup(leg)
    try {
      await seedScope(t)
      await seedActive(t, ROOT_REF, 'session-root-1')

      const e8 = await call(t.transition, { taskRef: ROOT_REF, event: 'E8', ...GREEN_E8 })
      expect(e8.status).toBe(200)
      // 触发①: 根落 done 自动补 E18（同笔原子写；生产零调用方的断头根因接通）。
      expect(e8.body.record?.state).toBe('done')
      expect(e8.body.record?.pendingAck).toBe(true)
      // E18 转移效果面照走（pendingAck 在上）；history 停写（S3 裁定丙：非三灯）。
      expect(e8.body.record?.history?.some((h) => h.event === 'E18')).toBe(false)
      const rootAfter = t.store.load().tasks[ROOT_REF]
      expect(rootAfter !== undefined && deriveQueue(rootAfter).tier).toBe('yellow')
      await leg.idle()

      // ③ 解耦（archive-abort-save-1202）: save 未背书（history 无 E17）→ 零 POST，
      // 只留 ARCHIVE-HELD 痕 —— 落 done 就 POST 正是四起实证的病灶
      // （E8→E18→ArchiveLeg <10s 打断 push/merge，代码困死 worktree）。
      expect(calls).toHaveLength(0)

      // E17（收口 save 背书，save-status.py 背书步产出）落库 → 这一笔才交归档腿。
      const e17 = await call(t.transition, { taskRef: ROOT_REF, event: 'E17', evidence: { writer: 'acceptance-gate' } })
      expect(e17.status).toBe(200)
      await leg.idle()

      // 触发②: 终态即归自己的会话（旧「回执前不归 + E19 后归」二阶腿退役）。
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toContain('/api/dsh-session-archive/archive')
      expect(calls[0].body.ids).toEqual(['session-root-1'])
      expect(calls[0].body.actor).toBe(ARCHIVE_ACTOR)
      expect(calls[0].body.actor).not.toMatch(/^session-/) // 反例：actor 不得是会话 id（identity-denied 必现）
      expect(calls[0].body.force).toBeUndefined() // seal 红不 force
      expect(calls[0].body.managedOnly).toBe(true) // 托管档闸 (B-⑧)

      const ack = await call(t.ack, { taskRef: ROOT_REF })
      expect(ack.status).toBe(200)
      expect(ack.body.record?.pendingAck).toBe(false)
      await leg.idle()
      expect(calls).toHaveLength(1) // 触发③退役：E19 回执不再归档
    } finally {
      t.cleanup()
    }
  })

  it('判据②(B-⑨): 父落 done → POST ids = 父自己的会话（父归子腿退役，子会话由子记录终态自归）', async () => {
    const { leg, calls } = capturingLeg()
    const t = setup(leg)
    try {
      await seedScope(t)
      await seedActive(t, PARENT_REF, 'session-parent-1')
      await seedActive(t, CHILD_REFS[0], 'session-child-1', { parent: PARENT_REF })
      await seedActive(t, CHILD_REFS[1], 'session-child-2', { parent: PARENT_REF })

      const e8 = await call(t.transition, { taskRef: PARENT_REF, event: 'E8', ...GREEN_E8 })
      expect(e8.status).toBe(200)
      await leg.idle()

      // ③ 解耦: 落 done 不 POST（save 未背书），E17 才放行。
      expect(calls).toHaveLength(0)
      expect((await call(t.transition, { taskRef: PARENT_REF, event: 'E17', evidence: { writer: 'acceptance-gate' } })).status).toBe(200)
      await leg.idle()

      expect(calls).toHaveLength(1)
      expect(calls[0].body.ids).toEqual(['session-parent-1']) // 自归，不再代归子
      expect(calls[0].body.ids).not.toContain('session-child-1')
      expect(calls[0].body.ids).not.toContain('session-child-2')
      expect(calls[0].body.actor).toBe(ARCHIVE_ACTOR)
      expect(calls[0].body.force).toBeUndefined()
      expect(calls[0].body.managedOnly).toBe(true)

      // 子记录自己落 done → 各归各的会话（同样押后到子自己的 E17）。
      const childDone = await call(t.transition, { taskRef: CHILD_REFS[0], event: 'E8', ...GREEN_E8 })
      expect(childDone.status).toBe(200)
      await leg.idle()
      expect(calls).toHaveLength(1)
      expect((await call(t.transition, { taskRef: CHILD_REFS[0], event: 'E17', evidence: { writer: 'acceptance-gate' } })).status).toBe(200)
      await leg.idle()
      expect(calls).toHaveLength(2)
      expect(calls[1].body.ids).toEqual(['session-child-1'])
    } finally {
      t.cleanup()
    }
  })

  it('判据②(B-⑧): 非终态（active）转移不触发归档 POST（`[/]` 永不自动归档）', async () => {
    const { leg, calls } = capturingLeg()
    const t = setup(leg)
    try {
      await seedScope(t)
      await seedActive(t, ROOT_REF, 'session-root-1')

      // E3 拦回 backlog（非终态）→ 零 POST。
      const e3 = await call(t.transition, { taskRef: ROOT_REF, event: 'E3' })
      expect(e3.status).toBe(200)
      expect(e3.body.record?.state).toBe('backlog')
      await leg.idle()
      expect(calls).toHaveLength(0)
    } finally {
      t.cleanup()
    }
  })

  it('③解耦（archive-abort-save-1202）: fsm-accept(E8) 后 save 未背书 → 零 POST + ARCHIVE-HELD 留痕；E17 到齐才放行', async () => {
    // 机检夹具③: 「E8 已落、commit/save 未背书」这一段窗口里，归档腿必须一个 POST
    // 都不打 —— 四起实证（session-6561d9ef / 99dbf94e / bb754759 / 8751b036）的
    // 病灶就是这段窗口里 ArchiveLeg 打断了 save 收尾的轮，代码困死 worktree。
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const { leg, calls } = capturingLeg()
    const t = setup(leg)
    try {
      await seedScope(t)
      await seedActive(t, ROOT_REF, 'session-root-1')

      const e8 = await call(t.transition, { taskRef: ROOT_REF, event: 'E8', ...GREEN_E8 })
      expect(e8.status).toBe(200)
      expect(e8.body.record?.state).toBe('done') // 面① 落库照旧
      await leg.idle()

      // 窗口内: 零 POST + 响亮留痕（⛔ 不静默）。
      expect(calls).toHaveLength(0)
      expect(warns.some((w) => w.includes('ARCHIVE-HELD') && w.includes('no-E17-yet') && w.includes(ROOT_REF))).toBe(true)

      // save 背书（E17）到齐 → 放行，归档 POST 才发出。
      const e17 = await call(t.transition, { taskRef: ROOT_REF, event: 'E17', evidence: { writer: 'acceptance-gate' } })
      expect(e17.status).toBe(200)
      await leg.idle()
      expect(calls).toHaveLength(1)
      expect(calls[0].body.ids).toEqual(['session-root-1'])
      expect(calls[0].body.managedOnly).toBe(true)
      expect(calls[0].body.force).toBeUndefined()
    } finally {
      spy.mockRestore()
      t.cleanup()
    }
  })

  it('operator transition route persists the E8 hold intent across rebinding while E17 still releases the POST (archive-held-race-1214)', async () => {
    // Given an active record taken to done by E8 with no E17 endorsement yet,
    // When the route records the hold, E17 releases the POST and E22 rebinding follows,
    // Then the persisted intent survives the schema round-trip and the rebinding transition.
    // 竞态实证（2026-12-14 session-fe64a5c0 孤儿）：E8 押后时意图只活在 warn 日志里，
    // 记录被新 fire 重绑（done → E22 → active）后归档侧网底再也找不到它。
    // 修法 = 意图随记录持久化（heldArchive）：写盘 → schema 往返 → 跨事件保全。
    const { leg, calls } = capturingLeg()
    const t = setup(leg)
    try {
      await seedScope(t)
      await seedActive(t, ROOT_REF, 'session-root-1')

      const e8 = await call(t.transition, { taskRef: ROOT_REF, event: 'E8', ...GREEN_E8 })
      expect(e8.status).toBe(200)
      await leg.idle()
      expect(calls).toHaveLength(0) // 押后窗口零 POST 照旧

      // 持久化意图在场：store.load() 命中写后冷校验（cachedFile === parseFsmFile(bytes)），
      // 读到即证明「写盘 → RecordSchema 往返」两步都保住了该字段。
      const held = t.store.load().tasks[ROOT_REF]?.heldArchive
      expect(held).toHaveLength(1)
      expect(held?.[0]?.sessionId).toBe('session-root-1')
      expect(held?.[0]?.at).toEqual(expect.any(String))

      // E17 放行照旧（POST 发出）；sticky 意图不清（台账幂等兜重复放行）。
      const e17 = await call(t.transition, { taskRef: ROOT_REF, event: 'E17', evidence: { writer: 'acceptance-gate' } })
      expect(e17.status).toBe(200)
      await leg.idle()
      expect(calls).toHaveLength(1)
      expect(calls[0].body.ids).toEqual(['session-root-1'])
      expect(t.store.load().tasks[ROOT_REF]?.heldArchive).toHaveLength(1)

      // 竞态重绑：新 fire 的 E22 抢跑 → 记录离开 done，意图跨事件仍在（...record 展开保全）。
      const e22 = await call(t.transition, { taskRef: ROOT_REF, event: 'E22' })
      expect(e22.status).toBe(200)
      expect(e22.body.record?.state).not.toBe('done')
      expect(t.store.load().tasks[ROOT_REF]?.heldArchive?.[0]?.sessionId).toBe('session-root-1')
    } finally {
      t.cleanup()
    }
  })

  it('归档失败 = 留痕 warn + 不回滚 FSM（fail-open：done/pendingAck 照写）', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const leg = new ArchiveLeg({ fetchImpl: async () => { throw new Error('archive endpoint down') } })
    const t = setup(leg)
    try {
      await seedScope(t)
      await seedActive(t, ROOT_REF, 'session-root-1')
      expect((await call(t.transition, { taskRef: ROOT_REF, event: 'E8', ...GREEN_E8 })).status).toBe(200)
      await leg.idle()
      expect(leg.consecutiveFailures(ROOT_REF)).toBe(0) // ③: E8 不再立刻 POST（无败可计）
      expect((await call(t.transition, { taskRef: ROOT_REF, event: 'E17', evidence: { writer: 'acceptance-gate' } })).status).toBe(200)
      expect((await call(t.ack, { taskRef: ROOT_REF })).status).toBe(200)
      await leg.idle()

      expect(leg.consecutiveFailures(ROOT_REF)).toBe(1)
      expect(warns.some((w) => w.includes('FAILED') && w.includes(ROOT_REF) && w.includes('不回滚'))).toBe(true)
      const record = t.store.load().tasks[ROOT_REF]
      expect(record?.state).toBe('done') // FSM 转移不回滚
      expect(record?.pendingAck).toBe(false) // E19 回执不因归档失败撤销
      // E18 history 停写（S3 裁定丙：非三灯）——效果面 pendingAck/state 已在上断言。
      expect(record?.history?.some((h) => h.event === 'E18')).toBe(false)
    } finally {
      spy.mockRestore()
      t.cleanup()
    }
  })

  it('连续 3 败该 taskRef → 降级只留痕（第 4 次不再打 POST）', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    let fetchCount = 0
    try {
      const leg = new ArchiveLeg({ fetchImpl: async () => { fetchCount += 1; throw new Error('down') } })
      await leg.archive('content/tech/ai/dsh/tasks.md#degrade-fixture', ['session-a'], 'http://127.0.0.1:3080')
      await leg.archive('content/tech/ai/dsh/tasks.md#degrade-fixture', ['session-b'], 'http://127.0.0.1:3080')
      await leg.archive('content/tech/ai/dsh/tasks.md#degrade-fixture', ['session-c'], 'http://127.0.0.1:3080')
      expect(fetchCount).toBe(3)
      expect(leg.consecutiveFailures('content/tech/ai/dsh/tasks.md#degrade-fixture')).toBe(3)
      await leg.archive('content/tech/ai/dsh/tasks.md#degrade-fixture', ['session-d'], 'http://127.0.0.1:3080')
      expect(fetchCount).toBe(3) // 降级：不再打 POST
      expect(warns.some((w) => w.includes('DEGRADED') && w.includes('只留痕'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('seal 红/UNKNOWN 逐 id 跳过（200 内 seal-required）→ SKIP 留痕、不计败、不 force', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const calls: ArchiveCall[] = []
    try {
      const leg = new ArchiveLeg({
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body) as ArchiveCall['body']
          calls.push({ url: 'x', body })
          return {
            status: 200,
            json: async () => ({
              results: [
                { id: 'session-green', status: 'ok' },
                { id: 'session-red', status: 'skipped', reason: 'seal-required', seal: { verdict: 'red' } },
                { id: 'session-unknown', status: 'skipped', reason: 'seal-required', seal: { verdict: 'unknown' } },
              ],
            }),
          }
        },
      })
      await leg.archive('content/tech/ai/dsh/tasks.md#seal-fixture', ['session-green', 'session-red', 'session-unknown'], 'http://127.0.0.1:3080')
      expect(calls[0].body.force).toBeUndefined() // 从不带 force（seal 红不 force）
      expect(leg.consecutiveFailures('content/tech/ai/dsh/tasks.md#seal-fixture')).toBe(0) // 跳过不是失败
      expect(warns.some((w) => w.includes('SKIP') && w.includes('seal-required'))).toBe(true)
      expect(warns.some((w) => w.includes('FAILED'))).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})
