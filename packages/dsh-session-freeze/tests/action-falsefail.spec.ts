/**
 * 动作写面假失败复现夹具 (fsm-action-falsefail-1201，判据①② — 派发方写死，生产者不可改)。
 *
 * The incident (2026-12-01 实测): a `POST …/freeze-control` answered **200**
 * but the body was lost mid-read; `response.json().catch(() => void 0)`
 * swallowed the read failure and the fallback blamed the status — the card
 * showed `Action failed: HTTP 200` while the write had actually landed.
 *
 * ① mock「200 + body 读中止」 → 错误分类/文案不再出现裸 `HTTP 200` 形态、
 *    根因可辨（断言具体文案 + `error.cause` 双通道）；
 * ② POST 假失败但 state 已切 → 回读校验对用户报**成功**；
 * 附：回读 absent/unknown 两分支、观测到的服务端拒绝零回读、请求抛出回读、
 *     人冻 freeze 回读、200 无 ok 标记、非 2xx 无文本、成功路径回归。
 *
 * L8b 批3d（回读单步化）: 旧两步走的 step 1（`GET /state` 解析记录→会话键）
 * 随 FSM 文件死 —— action 面直携 sessionId（会话形直传, 服务端裁定 B 双形
 * 兼容），回读只剩 `GET /api/session-freeze/session?id=…` 一步判会话侧两值
 * （wake = `frozen` 键缺席 / freeze-control = `freezeControl` 具体值 /
 * freeze = `frozen.mode`）；查无/5xx/解析失败一律 `unknown` 保守。
 * 判据文案（`回读 state 未见生效` 等三条）零改动。
 * 原 transition 写面（E 事件）随 FSM 死删 —— 原「非冻结转移无缝提示」
 * 测例随之退役（转移面在新前缀下不存在）。
 *
 * 机检③（vitest/typecheck/oxlint 执行）按 ask 回执 id=`gate-passage-clarify-1201`
 * （2026-12-01，custom「三门全跳过」）豁免未跑——本文件 = 判据①②的落地证据，
 * 执行留待解冻后复跑（随注已记判据源）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freezeFsmSession, setFreezeControl, wakeFsmSession } from '../src/client/api.ts'

const fetchMock = vi.fn()
const SID = 'session-11111111-2222-3333-4444-555555555555'
/** The read-back's exact URL (L8b 批3d: single step, keyed by sessionId). */
const SESSION_URL = `/api/session-freeze/session?id=${SID}`

/** Route fetch by exact endpoint; an unrouted URL throws loudly. */
function routeFetch(handlers: Record<string, () => Response>): void {
  fetchMock.mockImplementation(async (url: unknown) => {
    const handler = handlers[String(url)]
    if (handler === undefined) throw new Error(`unexpected fetch ${String(url)}`)
    return handler()
  })
}

/** A response whose body read dies mid-flight (the incident's shape). */
function bodyLost(status: number, cause: Error): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw cause
    },
  } as unknown as Response
}

function timeoutCause(): Error {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError')
}

/** The view face serving the read-back — the two session-side values judge the write. */
function sessionWith(view: Record<string, unknown>): Response {
  return { ok: true, status: 200, json: async () => ({ ok: true, found: true, view }) } as Response
}

/** The read-back refusing (500): the read fails → `unknown`. */
function sessionRefused(): Response {
  return { ok: false, status: 500, json: async () => ({ ok: false, error: 'store down' }) } as Response
}

function urls(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url))
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('fsm-action-falsefail-1201 · 判据① 200 + body 读中止（复现夹具）', () => {
  it('① 分类根因 + 回读未生效：文案非裸 `HTTP 200`，根因双通道可辨', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    routeFetch({
      '/api/session-freeze/freeze-control': () => bodyLost(200, timeoutCause()),
      // Read-back: the session view still holds the OLD value → the write did not land.
      [SESSION_URL]: () => sessionWith({ freezeControl: 'auto' }),
    })
    const result = await setFreezeControl(SID, 'human-thaw')
    expect(result.ok).toBe(false)
    // 不再出现裸 HTTP 200 形态（整串 == 状态码 / 以状态码收尾）。
    expect(result.error).not.toBe('HTTP 200')
    expect(result.error).not.toMatch(/^HTTP \d+$/)
    // 根因（超时）可辨：具体文案 + error.cause 双通道。
    expect(result.error).toContain('响应读取超时中止')
    expect(result.error).toContain('服务端已应答但响应体未读到')
    expect(result.error).toContain('回读 state 未见生效')
    expect(result.cause).toContain('TimeoutError')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control FAILED'))
    // O(1)：一次 POST + 一步回读（判视图），无重试风暴。
    expect(urls()).toEqual(['/api/session-freeze/freeze-control', SESSION_URL])
  })

  it('200 但响应体无 ok 标记（中间盒页）→ 不甩锅状态码，走回读分类', async () => {
    routeFetch({
      '/api/session-freeze/freeze-control': () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) } as Response),
      [SESSION_URL]: () => sessionWith({ freezeControl: 'auto' }),
    })
    const result = await setFreezeControl(SID, 'human-thaw')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('响应体异常：应答未带 ok 标记')
    expect(result.error).not.toMatch(/^HTTP \d+$/)
  })

  it('非 2xx 且响应体无文本：状态码就是真失败原因（保留裸形态的唯一正当面）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    routeFetch({
      '/api/session-freeze/freeze-control': () => ({ ok: false, status: 502, json: async () => ({}) } as Response),
    })
    const result = await setFreezeControl(SID, 'human-thaw')
    expect(result).toEqual({ ok: false, status: 502, error: 'HTTP 502' })
    // 观测到的真失败：零回读。
    expect(fetchMock.mock.calls).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control REFUSED status=502'))
  })
})

describe('fsm-action-falsefail-1201 · 判据② 失败后写结果回读校验', () => {
  it('② freeze-control 假失败但会话侧已切 → 对用户报成功', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    routeFetch({
      '/api/session-freeze/freeze-control': () => bodyLost(200, timeoutCause()),
      // 分期 3 单源：回读见会话侧 freezeControl 已切 → 对用户报成功（判据② 不回退）。
      [SESSION_URL]: () => sessionWith({ freezeControl: 'human-thaw' }),
    })
    const result = await setFreezeControl(SID, 'human-thaw')
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('wake 假失败但回读会话侧已无冻 → 成功', async () => {
    routeFetch({
      '/api/session-freeze/wake': () => bodyLost(200, timeoutCause()),
      [SESSION_URL]: () => sessionWith({ freezeControl: 'auto' }), // frozen 键缺席 = 没冻着
    })
    const result = await wakeFsmSession(SID, 'prereq-terminal')
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()
  })

  it('wake 假失败且回读会话侧仍 frozen → 报分类错误（不谎报成功）', async () => {
    routeFetch({
      '/api/session-freeze/wake': () => bodyLost(200, timeoutCause()),
      [SESSION_URL]: () => sessionWith({ freezeControl: 'auto', frozen: { mode: 'frozen', reason: 'r' } }),
    })
    const result = await wakeFsmSession(SID, 'quota-free')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('响应读取超时中止')
    expect(result.error).toContain('回读 state 未见生效')
    expect(result.error).not.toMatch(/^HTTP \d+$/)
  })

  it('回读本身失败 → 「失败（原因未知，可能已生效）」保守文案带根因', async () => {
    routeFetch({
      '/api/session-freeze/freeze-control': () => bodyLost(200, timeoutCause()),
      [SESSION_URL]: sessionRefused,
    })
    const result = await setFreezeControl(SID, 'human-thaw')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('失败（原因未知，可能已生效）')
    expect(result.error).toContain('响应读取超时中止')
    expect(result.cause).toContain('TimeoutError')
  })

  it('请求抛出（网络断）但回读已生效 → 成功（请求丢 ≠ 写没落）', async () => {
    routeFetch({
      '/api/session-freeze/wake': () => {
        throw new Error('network down')
      },
      [SESSION_URL]: () => sessionWith({ freezeControl: 'auto' }),
    })
    const result = await wakeFsmSession(SID, 'prereq-terminal')
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()
  })

  it('请求抛出 + 回读不可读 → 保守文案带根因（tri-state 既有 network down 面保持）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    routeFetch({
      '/api/session-freeze/wake': () => {
        throw new Error('network down')
      },
      [SESSION_URL]: sessionRefused,
    })
    const result = await wakeFsmSession(SID, 'prereq-terminal')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('失败（原因未知，可能已生效）')
    expect(result.error).toContain('network down')
    expect(result.cause).toContain('network down')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wake FAILED'))
  })

  it('人冻 freeze 假失败但回读会话侧已 frozen → 成功', async () => {
    routeFetch({
      '/api/session-freeze/freeze': () => bodyLost(200, timeoutCause()),
      [SESSION_URL]: () => sessionWith({ freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '人工冻结（人冻 · 行尾三态下拉）' } }),
    })
    const result = await freezeFsmSession(SID, '人工冻结（人冻 · 行尾三态下拉）')
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()
  })
})

describe('fsm-action-falsefail-1201 · 观测面边界（拒绝零回读 / 成功回归）', () => {
  it('观测到的服务端拒绝（409 可读文本）原样报、零回读', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    routeFetch({
      '/api/session-freeze/freeze-control': () => ({ ok: false, status: 409, json: async () => ({ ok: false, detail: 'unknown taskRef' }) } as Response),
    })
    const result = await setFreezeControl(SID, 'human-thaw')
    expect(result).toEqual({ ok: false, status: 409, error: 'unknown taskRef' })
    expect(urls()).toEqual(['/api/session-freeze/freeze-control'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control REFUSED status=409'))
  })

  it('成功路径回归：200 + ok:true 即成功、零回读、单发', async () => {
    routeFetch({
      '/api/session-freeze/freeze-control': () => ({ ok: true, status: 200, json: async () => ({ ok: true, record: {} }) } as Response),
    })
    const result = await setFreezeControl(SID, 'auto')
    expect(result).toEqual({ ok: true, status: 200 })
    expect(fetchMock.mock.calls).toHaveLength(1)
  })
})
