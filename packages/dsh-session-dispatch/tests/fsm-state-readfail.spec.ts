/**
 * fsm-state-readfail-1201 fixtures — 派发闸 FSM state 间歇读失败.
 *
 * 定因面（machine check ②）：生产失败 = loopback `GET /state` 撞上 seam 的
 * `AbortSignal.timeout(5_000)` —— 响应头到了、body 没传完 → `200` + 没有
 * `file`（`body carries no file`）；一个字节都没到 → `status 0`。两种都由
 * 响应双替身离线复现，判的就是闸上跑的那一个判定函数。
 *
 * 修复面（seat C + seat A，machine check ③）：state 读改读本地机器权威文件
 * （`FsmStore.load()` 每次也是重读这个文件，字节同源、只去掉了那一跳），
 * 因此 origin 死活不再影响闸的判读；读失败仍按 seat A 退避重试 N 次、
 * 穷尽后 `status 0` → 闸照旧 fail-closed 拒派（machine check ④）。
 *
 * 两个消费方（`[dispatch-gate]` 与 `[turn-end-fsm]`）共用同一个
 * `DispatchFsmSeam.get(origin, 'state')`，本文件对两者各给一条腿。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  FSM_STATE_READ_ATTEMPTS,
  fsmLiveGateOf,
  makeLoopbackFsmSeam,
  readFsmStateLocal,
  recordBriefOf,
} from '../src/host/fsm-seam.ts'
import { createTurnEndFsmSync } from '../src/host/turn-end-fsm.ts'

const TASK_REF = 'content/tech/ai/dsh/tasks.md#fsm-state-readfail-1201'
const SESSION = 'session-128a88de-fa37-43a2-85d0-b4ae0bf53de1'
/** A dead loopback origin: over HTTP this read can never succeed. */
const DEAD_ORIGIN = 'http://127.0.0.1:1'

let dir = ''
let previousDshHome: string | undefined

function writeState(doc: unknown): void {
  writeFileSync(join(dir, 'task-fsm-state.json'), JSON.stringify(doc), 'utf8')
}

function stateDoc(state: string, sessionId = ''): Record<string, unknown> {
  return {
    version: 1,
    scopes: { 'content/tech/ai/dsh': { prio: 'red' } },
    tasks: {
      [TASK_REF]: {
        taskRef: TASK_REF,
        state,
        history: [{ event: 'E1', from: 'backlog', to: 'active', at: '2026-12-01T13:52:21.015Z' }],
        ...(sessionId === '' ? {} : { session: { id: sessionId, mode: 'active', reason: '' } }),
      },
    },
  }
}

/** Minimal `ctx.on` table the C leg subscribes through (spec 同族). */
function fakeCtx(): { ctx: Context; emit: (event: string, ...args: unknown[]) => void } {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => void): () => void {
      let set = listeners.get(event)
      if (set === undefined) listeners.set(event, set = new Set())
      set.add(listener)
      return () => { set.delete(listener) }
    },
  } as unknown as Context
  return {
    ctx,
    emit: (event, ...args) => {
      // Snapshot the listener set: a listener may unsubscribe mid-emit (C leg stop()).
      for (const listener of Array.from(listeners.get(event) ?? [])) listener(...args)
    },
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 0) })
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-readfail-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
})

afterAll(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  rmSync(dir, { recursive: true, force: true })
})

describe('定因：`body carries no file` 的两种响应面（离线最小复现）', () => {
  it('200 + body 里没有 file → unreadable，detail 逐字命中生产错误串', () => {
    // 生产触发 = 响应头已到、body 被 5s 超时截断 → json 解析不到内容。
    const verdict = fsmLiveGateOf({ status: 200, json: {} }, TASK_REF)
    expect(verdict).toEqual({ kind: 'unreadable', detail: 'GET state body carries no file' })
  })

  it('首字节都没到（status 0）→ unreadable，且把读方自己的病因带出来', () => {
    const verdict = fsmLiveGateOf({ status: 0, json: { error: 'fetch failed' } }, TASK_REF)
    expect(verdict.kind).toBe('unreadable')
    expect((verdict as { detail: string }).detail).toBe('state read status=0: fetch failed')
  })

  it('file 为 null 不再穿透判定（无除错、仍 fail-closed）', () => {
    const verdict = fsmLiveGateOf({ status: 200, json: { ok: true, file: null } }, TASK_REF)
    expect(verdict).toEqual({ kind: 'unreadable', detail: 'GET state body carries no file' })
  })
})

describe('修复（seat C）：state 读改读本地文件，origin 死活不再影响判读', () => {
  it('活记录 → live，尽管 origin 指向一个连不上的端口（旧实现此处必 unreadable）', async () => {
    writeState(stateDoc('active', SESSION))
    const response = await makeLoopbackFsmSeam().get(DEAD_ORIGIN, 'state')
    expect(response.status).toBe(200)
    expect(fsmLiveGateOf(response, TASK_REF)).toEqual({ kind: 'live', sessionId: SESSION })
  })

  it('终态记录 → clear（闸放行，语义与旧 HTTP 读逐字一致）', async () => {
    writeState(stateDoc('done', SESSION))
    const response = await makeLoopbackFsmSeam().get(DEAD_ORIGIN, 'state')
    expect(fsmLiveGateOf(response, TASK_REF)).toEqual({ kind: 'clear' })
  })

  it('分流读（recordBriefOf）同源同形', async () => {
    writeState(stateDoc('active', SESSION))
    const response = await makeLoopbackFsmSeam().get(DEAD_ORIGIN, 'state')
    expect(recordBriefOf(response, TASK_REF)).toEqual({ state: 'active', sessionId: SESSION })
  })

  it('文件不存在 = 首跑空文档 → clear（与 FsmStore.load() 同语义，不 fail-closed）', async () => {
    rmSync(join(dir, 'task-fsm-state.json'), { force: true })
    const response = await makeLoopbackFsmSeam().get(DEAD_ORIGIN, 'state')
    expect(response.status).toBe(200)
    expect((response.json as { file: { tasks: Record<string, unknown> } }).file.tasks).toEqual({})
    expect(fsmLiveGateOf(response, TASK_REF)).toEqual({ kind: 'clear' })
  })
})

describe('修复（seat A）：短退避重试 N 次，穷尽后仍 fail-closed', () => {
  it('读失败两次、第三次成功 → 200 + file，尝试次数恰为预算', async () => {
    let calls = 0
    const response = await readFsmStateLocal({
      path: join(dir, 'task-fsm-state.json'),
      attempts: FSM_STATE_READ_ATTEMPTS,
      backoffMs: 0,
      read: () => {
        calls += 1
        if (calls < FSM_STATE_READ_ATTEMPTS) throw new Error('EBUSY: resource busy, name \'EBUSY\'')
        return JSON.stringify(stateDoc('active', SESSION))
      },
    })
    expect(calls).toBe(FSM_STATE_READ_ATTEMPTS)
    expect(response.status).toBe(200)
    expect(fsmLiveGateOf(response, TASK_REF)).toEqual({ kind: 'live', sessionId: SESSION })
  })

  it('每次读都失败 → 穷尽重试后 status 0，闸判 unreadable（兜底拒绝仍在）', async () => {
    let calls = 0
    const response = await readFsmStateLocal({
      path: join(dir, 'task-fsm-state.json'),
      attempts: FSM_STATE_READ_ATTEMPTS,
      backoffMs: 0,
      read: () => { calls += 1; throw new Error('EPERM: operation not permitted') },
    })
    expect(calls).toBe(FSM_STATE_READ_ATTEMPTS)
    expect(response.status).toBe(0)
    const verdict = fsmLiveGateOf(response, TASK_REF)
    expect(verdict.kind).toBe('unreadable')
    expect((verdict as { detail: string }).detail).toContain(
      `local state read failed after ${FSM_STATE_READ_ATTEMPTS} attempt(s): EPERM`,
    )
  })

  it('文档不是对象 / tasks 不是对象 → 判 unreadable（不臆造、不放行）', async () => {
    const notObject = await readFsmStateLocal({ path: join(dir, 'x.json'), backoffMs: 0, read: () => '[]' })
    expect(fsmLiveGateOf(notObject, TASK_REF).kind).toBe('unreadable')
    const badTasks = await readFsmStateLocal({ path: join(dir, 'y.json'), backoffMs: 0, read: () => '{"tasks":[]}' })
    expect(fsmLiveGateOf(badTasks, TASK_REF).kind).toBe('unreadable')
  })
})

describe('第二个消费方 [turn-end-fsm] 同读路径同修', () => {
  it('记录已过 backlog → settled，且不产生 unreadable 告警（origin 仍是死的）', async () => {
    writeState(stateDoc('active', SESSION))
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    try {
      const { ctx, emit } = fakeCtx()
      const sync = createTurnEndFsmSync(ctx, {
        resolveTaskRef: async (id) => (id === SESSION ? TASK_REF : undefined),
        fsm: makeLoopbackFsmSeam(),
        origin: () => DEAD_ORIGIN,
      })
      sync.start()
      emit('session/event', { id: SESSION }, { type: 'turn/end' })
      await flush()
      sync.stop()
    } finally {
      spy.mockRestore()
    }
    expect(warns.filter((line) => line.includes('[turn-end-fsm] entry unreadable'))).toEqual([])
  })
})
