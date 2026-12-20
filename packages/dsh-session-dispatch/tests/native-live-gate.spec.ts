/**
 * 闸① native 换源单测（fsm-retire L8b 批3a）：行级谓词矩阵 + session.query
 * 读面合同。承接原 fsm-seam.spec / fsm-state-readfail.spec 的判定与读挂语义
 * （两文件随 seam/本地 FSM 读面退役删除）——
 *
 *   · 谓词「活」= archived≠true ∨ running（开着或在跑；对齐 fsm-rebind-1126
 *     「会话在场」旧判据，空闲绑定照样拦，只看 running 会漏拦）；
 *   · 读挂（fetch 失败 / 非 200 / 坏包络）= unreadable → 路由 503 fail-closed
 *     （fsm-state-readfail-1201 合同，源换 session.query，⛔ 永不静默放行）；
 *   · URL = `?meta.taskRef=<encodeURIComponent(taskRef)>`（`#` 必须编码）。
 * 端到端 wire 形另在 release-dispatch.spec。
 */
import { describe, expect, it, vi } from 'vitest'
import { liveGateOfRows, readNativeLiveGate } from '../src/host/native-live-gate.ts'

const REF = 'content/tech/ai/dsh/tasks.md#gate-fixture'
const ORIGIN = 'http://127.0.0.1:3080'

/** Structural Response double — the gate only reads ok/status/json. */
function fakeResponse(opts: { status?: number; body?: unknown; jsonThrows?: boolean } = {}): Response {
  const status = opts.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (opts.jsonThrows === true) throw new Error('invalid json body')
      return opts.body
    },
  } as unknown as Response
}

describe('liveGateOfRows — 活行谓词矩阵', () => {
  it('无行 → clear（放行）', () => {
    expect(liveGateOfRows([])).toEqual({ kind: 'clear' })
  })

  it('开着的行（archived=false）→ live 带 id', () => {
    expect(liveGateOfRows([{ id: 'session-a', archived: false, running: false }]))
      .toEqual({ kind: 'live', sessionId: 'session-a' })
  })

  it('行缺席 archived 字段（undefined）→ 按开着算（live）', () => {
    expect(liveGateOfRows([{ id: 'session-b' }]))
      .toEqual({ kind: 'live', sessionId: 'session-b' })
  })

  it('归档且不在跑 → dead，全 dead → clear', () => {
    expect(liveGateOfRows([{ id: 'session-c', archived: true, running: false }]))
      .toEqual({ kind: 'clear' })
    expect(liveGateOfRows([
      { id: 'session-c1', archived: true, running: false },
      { id: 'session-c2', archived: true, running: false },
    ])).toEqual({ kind: 'clear' })
  })

  it('归档但在跑 → live（执行中的会话不放双跑进来）', () => {
    expect(liveGateOfRows([{ id: 'session-d', archived: true, running: true }]))
      .toEqual({ kind: 'live', sessionId: 'session-d' })
  })

  it('dead 行在前、live 行在后 → 取第一个活行', () => {
    expect(liveGateOfRows([
      { id: 'session-old', archived: true, running: false },
      { id: 'session-new', archived: false, running: false },
    ])).toEqual({ kind: 'live', sessionId: 'session-new' })
  })

  it('活行无 id → unreadable（fail-closed，⛔ 不猜 id）', () => {
    expect(liveGateOfRows([{ archived: false, running: false }]).kind).toBe('unreadable')
    expect(liveGateOfRows([{ id: '', archived: false, running: false }]).kind).toBe('unreadable')
  })

  it('非对象行跳过（不崩、不误判）', () => {
    expect(liveGateOfRows([null, 'x', 7, { id: 'session-e', archived: false }]))
      .toEqual({ kind: 'live', sessionId: 'session-e' })
  })
})

describe('readNativeLiveGate — session.query 读面合同', () => {
  it('URL = ?meta.taskRef= 编码后 taskRef（# 与 / 必须编码）', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> =>
      fakeResponse({ body: { ok: true, rows: [] } }))
    await readNativeLiveGate(ORIGIN, REF, { fetchImpl })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const url = String(fetchImpl.mock.calls[0]?.[0])
    expect(url).toBe(`${ORIGIN}/api/session.query?meta.taskRef=${encodeURIComponent(REF)}`)
    expect(url).not.toContain('#') // 未编码的 # 会截断 fragment —— 判据字面
  })

  it('200 + 好包络 → 行判定透传（live）', async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      body: { ok: true, rows: [{ id: 'session-x', archived: false, running: false }] },
    }))
    expect(await readNativeLiveGate(ORIGIN, REF, { fetchImpl }))
      .toEqual({ kind: 'live', sessionId: 'session-x' })
  })

  it('非 200 → unreadable 带状态码（不抛、不幻 clear）', async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({ status: 500, body: { ok: false, error: 'boom' } }))
    const verdict = await readNativeLiveGate(ORIGIN, REF, { fetchImpl })
    expect(verdict.kind).toBe('unreadable')
    expect((verdict as { detail: string }).detail).toContain('HTTP 500')
  })

  it('fetch 抛（网络断/超时）→ unreadable 带因', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('connect ECONNREFUSED') })
    const verdict = await readNativeLiveGate(ORIGIN, REF, { fetchImpl })
    expect(verdict.kind).toBe('unreadable')
    expect((verdict as { detail: string }).detail).toContain('connect ECONNREFUSED')
  })

  it('坏包络（ok:false / 无 rows / json 读挂）→ unreadable', async () => {
    const notOk = vi.fn(async () => fakeResponse({ body: { ok: false, error: 'nope' } }))
    expect((await readNativeLiveGate(ORIGIN, REF, { fetchImpl: notOk })).kind).toBe('unreadable')
    const noRows = vi.fn(async () => fakeResponse({ body: { ok: true } }))
    expect((await readNativeLiveGate(ORIGIN, REF, { fetchImpl: noRows })).kind).toBe('unreadable')
    const badJson = vi.fn(async () => fakeResponse({ jsonThrows: true }))
    expect((await readNativeLiveGate(ORIGIN, REF, { fetchImpl: badJson })).kind).toBe('unreadable')
  })
})
