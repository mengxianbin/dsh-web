// @vitest-environment jsdom
/**
 * 三态取数超时自愈 acceptance (fsm-tri-fetch-retry-1130, 判据源 = 任务书
 * 机检①② + P1 实测: 13 行 × 各自 GET、13–31s ≫ 5s 预算、全数 abort,
 * 且失败被 `cache.set(null)` 毒化 → 按钮缺席到重载). These fixtures pin
 * the four rewires and their bounds:
 *
 * ① 自愈夹具 — first read fails (measured timeout shape) → the endpoint
 *    recovers → the button appears on the 1s backoff leg WITHOUT a reload,
 *    and the failed read cached NOTHING (poison-cache fix).
 * ② 批量读数 — 13 cold rows mount in one wave → ONE `?ids=` request
 *    answers them all (fan-out 13→1; judged ≤2).
 * ③ 重试封顶 — a dead endpoint stops after 1 attempt + 3 legs
 *    (1s/2s/4s) and never hammers (bounded, the 反例判据钉子).
 * ④ TTL — a fresh entry answers without a fetch; an aged one revalidates
 *    (stale-while-revalidate: the known value paints at once).
 * ⑤ 订阅刷新带重试 — a failed one-shot refresh heals on the same backoff
 *    and notifies subscribers (fail-safe: nothing on the failure itself).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsmTriStateButton } from '../src/client/FsmTriStateButton.tsx'
import {
  lookupFsmView, peekFsmView, refreshFsmViewOutcome, resetFsmLookup, subscribeFsmViews,
  type FsmSessionView,
} from '../src/client/api.ts'

const fetchMock = vi.fn()

function ok(body: unknown): Response {
  return { ok: true, json: async () => body } as Response
}

function viewFor(sessionId: string): Record<string, unknown> {
  return {
    taskRef: `content/tech/ai/dsh/tasks.md#row-${sessionId}`,
    state: 'active',
    queue: { tier: 'none', reason: 'idle', label: '不入', example: '进行中' },
    subreasons: { what: '等什么', why: '为什么', who: '人', next: '下一步' },
    pendingAck: false,
    freezeEnabled: true,
  }
}

function query(url: string): URLSearchParams {
  return new URLSearchParams(url.split('?')[1] ?? '')
}

/** A healthy endpoint answering both shapes: `?ids=` batch and `?id=` single. */
function routeHealthy(): void {
  fetchMock.mockImplementation(async (url: unknown) => {
    const u = String(url)
    const params = query(u)
    const idsParam = params.get('ids')
    if (idsParam !== null) {
      const ids = idsParam.split(',').filter((id) => id !== '')
      return ok({ ok: true, results: ids.map((id) => ({ id, found: true, view: viewFor(id) })) })
    }
    const id = params.get('id') ?? ''
    return ok({ ok: true, found: true, view: viewFor(id) })
  })
}

/** Advance fake time inside act (batch window + backoff legs are timers). */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function sessionUrls(): string[] {
  return fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((u) => u.startsWith('/api/task-fsm/session'))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
})

afterEach(() => {
  cleanup()
  resetFsmLookup() // drop any scheduled backoff legs before globals unstub
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('① 自愈夹具 (首取超时 → 端点恢复 → 按钮出现, 无需重载)', () => {
  it('first read times out, the 1s leg heals it — same DOM, no reload, nothing cached from the failure', async () => {
    routeHealthy()
    // The measured shape: the first attempt dies (timeout abort / network down).
    fetchMock.mockImplementationOnce(async () => {
      throw new DOMException('The operation was aborted because the signal timed out', 'TimeoutError')
    })
    const { container } = render(<FsmTriStateButton sessionId="session-heal" />)
    await advance(1) // the coalescing flush window (0ms)
    // First attempt failed → quiet absence, and the failure cached NOTHING
    // (poison-cache fix: peek stays undefined, so a later mount refetches).
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: /冻结三态控制/ })).toBeNull()
    expect(peekFsmView('session-heal')).toBeUndefined()
    // Endpoint recovered: the 1s backoff leg fetches again and the same
    // mounted tree gains the button — no remount, no reload.
    await advance(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: /冻结三态控制/ })).toBeTruthy()
    expect(container.querySelector('[data-fsm-tri]')).not.toBeNull()
    expect(peekFsmView('session-heal')).not.toBeNull()
  })

  it('a failed read caches NOTHING while found:false caches quiet absence (failure ≠ value)', async () => {
    fetchMock.mockImplementation(async () => { throw new Error('down') })
    const poison = lookupFsmView('session-poison')
    await advance(1)
    expect(await poison).toBeNull()
    expect(peekFsmView('session-poison')).toBeUndefined() // poisoned null would be `null` here
    // Design absence (200 found:false) is a settled ANSWER and does cache.
    fetchMock.mockImplementation(async () => ok({ ok: true, found: false }))
    const absent = lookupFsmView('session-absent')
    await advance(1)
    expect(await absent).toBeNull()
    expect(peekFsmView('session-absent')).toBeNull()
  })
})

describe('② 批量读数 (同屏 N 行 → 一发拉全行, 判据 ≤2)', () => {
  it('13 cold rows in one mount wave → exactly ONE ?ids= request answers all 13 buttons', async () => {
    routeHealthy()
    render(
      <>
        {Array.from({ length: 13 }, (_, i) => (
          <FsmTriStateButton key={i} sessionId={`session-row-${String(i)}`} />
        ))}
      </>,
    )
    await advance(1) // the coalescing window drains the whole wave
    const calls = sessionUrls()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatch(/^\/api\/task-fsm\/session\?ids=/)
    expect(query(calls[0] ?? '').get('ids')?.split(',')).toHaveLength(13)
    expect(screen.getAllByRole('button', { name: /冻结三态控制/ })).toHaveLength(13)
    // No follow-up wave: every row was answered by that single request.
    await advance(1_000)
    expect(sessionUrls()).toHaveLength(1)
  })

  it('concurrent lookups of the same id share ONE read (single-flight dedup)', async () => {
    routeHealthy()
    render(<FsmTriStateButton sessionId="session-dupe" />)
    render(<FsmTriStateButton sessionId="session-dupe" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /冻结三态控制/ })).toHaveLength(2)
  })
})

describe('③ 重试封顶 (1s→2s→4s, 3 次封顶 — 反例: 无上限打爆端点)', () => {
  it('a dead endpoint gets 1 attempt + exactly 3 retry legs, then stops with a loud line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async () => { throw new Error('down') })
    render(<FsmTriStateButton sessionId="session-dead" />)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // Each leg lands its fetch through a 0ms coalescing flush one step AFTER
    // the backoff timer itself; under fake clocks that flush sits exactly on
    // the advance target unless the window carries +1ms of headroom (real
    // timers verified the 1s/2s/4s chain intact — this is a test-clock edge,
    // not a retry-logic change).
    await advance(1_001) // leg 1
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await advance(2_001) // leg 2
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await advance(4_001) // leg 3 (cap)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    // Exhausted: a long quiet window never fires a 5th request.
    await advance(600_000)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(screen.queryByRole('button')).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('read retry exhausted'))
  })

  it('an answered read ends the retry cycle (success stops asking)', async () => {
    routeHealthy()
    fetchMock.mockImplementationOnce(async () => { throw new Error('down') })
    render(<FsmTriStateButton sessionId="session-recover" />)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await advance(1_000) // the leg succeeds
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await advance(600_000) // no further legs — the answer closed the cycle
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: /冻结三态控制/ })).toBeTruthy()
  })
})

describe('④ 缓存 TTL (60s, 挂载吃缓存 + 过期后台重验)', () => {
  it('a fresh entry answers without a fetch; an aged one revalidates (stale-while-revalidate)', async () => {
    routeHealthy()
    const first = render(<FsmTriStateButton sessionId="session-ttl" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    first.unmount()
    // Within the TTL: remount paints from cache, zero requests.
    render(<FsmTriStateButton sessionId="session-ttl" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    cleanup()
    // Past the TTL: the known value still paints at once (stale beats blank)
    // while a background revalidation refetches it.
    await advance(60_001)
    render(<FsmTriStateButton sessionId="session-ttl" />)
    await advance(1)
    expect(screen.getByRole('button', { name: /冻结三态控制/ })).toBeTruthy()
    expect(sessionUrls()).toHaveLength(2)
    expect(sessionUrls()[1]).toMatch(/\?ids=session-ttl$|id=session-ttl$/)
  })
})

describe('⑤ 订阅刷新带重试 (动作路径 refresh → 同一退避 → 通知订阅者)', () => {
  it('a failed one-shot refresh heals on the backoff and notifies subscribers (failure itself notifies nobody)', async () => {
    routeHealthy()
    fetchMock.mockImplementationOnce(async () => { throw new Error('down') })
    const seen: (FsmSessionView | null)[] = []
    const unsubscribe = subscribeFsmViews((id, view) => {
      if (id === 'session-refresh') seen.push(view)
    })
    const verdict = refreshFsmViewOutcome('session-refresh')
    await advance(1)
    const outcome = await verdict
    expect(outcome.view).toBeNull() // fail-open answer, immediate
    expect(outcome.notFound).toBe(false) // a timeout never claims "no record"
    expect(seen).toHaveLength(0) // fail-safe: nothing notified on the failure
    await advance(1_000) // the backoff leg succeeds
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.taskRef).toBe('content/tech/ai/dsh/tasks.md#row-session-refresh')
    unsubscribe()
  })

  it('a fresh TTL entry still serves a menu pick chain (existing action semantics untouched)', async () => {
    routeHealthy()
    render(<FsmTriStateButton sessionId="session-menu" />)
    await advance(1)
    // 单盒双热区 (2026-12-03 收窄): the corner caret hot-zone opens the menu —
    // the glyph area of the same button wakes.
    const box = screen.getByRole('button', { name: /冻结三态控制/ })
    fireEvent.click(box.querySelector('[data-tri-caret]') as Element)
    await advance(1)
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(3)
  })
})
