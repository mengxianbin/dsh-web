// @vitest-environment jsdom
/**
 * 行尾权限钮取数超时自愈 acceptance (fsm-tri-fetch-retry-1130 + 轴2 归档权限
 * 骑座 row-perm-triaxis-1221, 判据源 = 任务书机检①② + P1 实测: 13 行 × 各自
 * GET、13–31s ≫ 5s 预算、全数 abort, 且失败被 `cache.set(null)` 毒化 → 按钮
 * 缺席到重载; 2026-12-21 二灯化后每次挂载多一发 managed 批量查询). These
 * fixtures pin the four rewires and their bounds:
 *
 * ① 自愈夹具 — first VIEW read fails (the measured timeout shape) → the
 *    endpoint recovers → the button appears on the 1s backoff leg WITHOUT a
 *    reload, and the failed read cached NOTHING (poison-cache fix). The
 *    managed (归档轴) read rides along separately: ONE batched POST,
 *    fail-silent on its own (读失败 = 中性灯, 永不冒充默认), never part of
 *    the view's retry cycle.
 * ② 批量读数 — 13 cold rows mount in one wave → ONE `?ids=` view request +
 *    ONE batched `api/dsh-session-archive/managed` POST answer all 13
 *    (双计数: view 1 发 + managed 1 发; managedMode 按 id 合批、macrotask
 *    内合流、单飞行去重 — 判据 ≤2 每轴各自成立).
 * ③ 重试封顶 — a dead endpoint's VIEW leg stops after 1 attempt + 3 legs
 *    (1s/2s/4s) and never hammers (bounded, the 反例判据钉子); the managed
 *    leg asks exactly ONCE (fail-silent, no retry owner).
 * ④ TTL — a fresh view entry answers without a fetch; an aged one
 *    revalidates (stale-while-revalidate: the known value paints at once).
 *    managedMode has NO TTL: once an id answered, later mounts never re-ask
 *    (两轴缓存语义互不相干, 别混).
 * ⑤ 订阅刷新带重试 — a failed one-shot refresh heals on the same backoff
 *    and notifies subscribers (fail-safe: nothing on the failure itself);
 *    the gear menu's toggle chain posts ONLY `POST /freeze-control` (纯权限写,
 *    Q1 裁定) — 零 /freeze、零 /wake, and the menu STAYS OPEN after a toggle.
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user
 * role exists for a row-end control contract (bdd-title would be fiction).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsmTriStateButton } from '../src/client/FsmTriStateButton.tsx'
import {
  lookupFsmView, peekFsmView, refreshFsmViewOutcome, resetFsmLookup, subscribeFsmViews,
  type FsmSessionView,
} from '../src/client/api.ts'
import { resetManagedMode } from '../src/client/managedMode.ts'

const fetchMock = vi.fn()

function ok(body: unknown): Response {
  return { ok: true, json: async () => body } as Response
}

function viewFor(sessionId: string): Record<string, unknown> {
  return {
    taskRef: `content/tech/ai/dsh/tasks.md#row-${sessionId}`,
    session: { id: sessionId },
    freezeEnabled: true,
  }
}

function query(url: string): URLSearchParams {
  return new URLSearchParams(url.split('?')[1] ?? '')
}

function parseBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== 'string') return {}
  try {
    return JSON.parse(init.body) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * One managed-route answer (row-perm-triaxis-1221 轴2): query `{ids}` and
 * write `{ids, mode}` both echo one row per asked id.
 * @param body - the parsed POST body.
 * @returns the `results` rows.
 */
function managedResults(body: Record<string, unknown>): unknown[] {
  const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
  const written = body.mode === 'managed' || body.mode === 'non-managed'
  const mode = body.mode === 'non-managed' ? 'non-managed' : 'managed'
  return ids.map((id) => ({ id, mode, source: written ? 'override' : 'default', sessionType: 'human' }))
}

/**
 * The healthy endpoint behind {@link routeHealthy}: managed query/write,
 * the freeze-control permission write, view reads (`?ids=` batch / `?id=`
 * single) — anything else throws loudly (an unexpected /freeze or /wake
 * from the button would surface here).
 * @param url - the requested URL.
 * @param init - the fetch init (carries the POST body).
 * @returns the response.
 */
async function healthyFetch(url: unknown, init?: RequestInit): Promise<Response> {
  const u = String(url)
  if (u.startsWith('api/dsh-session-archive/managed')) {
    return ok({ ok: true, results: managedResults(parseBody(init)) })
  }
  if (u === '/api/session-freeze/freeze-control') {
    return ok({ ok: true, record: null })
  }
  if (u.startsWith('/api/session-freeze/session')) {
    const params = query(u)
    const idsParam = params.get('ids')
    if (idsParam !== null) {
      const ids = idsParam.split(',').filter((id) => id !== '')
      return ok({ ok: true, results: ids.map((id) => ({ id, found: true, view: viewFor(id) })) })
    }
    const id = params.get('id') ?? ''
    return ok({ ok: true, found: true, view: viewFor(id) })
  }
  throw new Error(`unexpected fetch ${u}`)
}

/** A healthy endpoint answering both view shapes plus the managed route. */
function routeHealthy(): void {
  fetchMock.mockImplementation(healthyFetch)
}

/** Advance fake time inside act (batch window + backoff legs are timers). */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

/** The freeze-view read legs (`/api/session-freeze/session…`). */
function sessionUrls(): string[] {
  return fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((u) => u.startsWith('/api/session-freeze/session'))
}

/** The managed (归档轴) query/write legs — document-relative, no leading slash. */
function managedUrls(): string[] {
  return fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((u) => u.startsWith('api/dsh-session-archive/managed'))
}

/** Every URL the button asked for (reverse assertions: zero /freeze, zero /wake). */
function allUrls(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
  // 轴2 缓存是模块级的: 旧用例答过的 id 会让新挂载不再发 managed 查询 (计数漂移).
  resetManagedMode()
})

afterEach(() => {
  cleanup()
  resetFsmLookup() // drop any scheduled backoff legs before globals unstub
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('① 自愈夹具 (首取超时 → 端点恢复 → 按钮出现, 无需重载)', () => {
  it('first VIEW read times out, the 1s leg heals it — same DOM, no reload, nothing cached from the failure', async () => {
    // The measured shape: the first view attempt dies (timeout abort / network
    // down); the managed leg answers independently (fail-silent by design).
    let viewAttempts = 0
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) {
        viewAttempts += 1
        if (viewAttempts === 1) {
          throw new DOMException('The operation was aborted because the signal timed out', 'TimeoutError')
        }
      }
      return healthyFetch(url, init)
    })
    const { container } = render(<FsmTriStateButton sessionId="session-heal" />)
    await advance(1) // the coalescing flush window (0ms) drains both legs
    // First view attempt failed → quiet absence, and the failure cached NOTHING
    // (poison-cache fix: peek stays undefined, so a later mount refetches).
    // 双计数 (row-perm-triaxis-1221): view 1 发 + managed 1 发.
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /行尾权限/ })).toBeNull()
    expect(peekFsmView('session-heal')).toBeUndefined()
    // Endpoint recovered: the 1s backoff leg fetches again and the same
    // mounted tree gains the button — no remount, no reload. The managed
    // leg already answered: it is never re-asked (no TTL, no retry).
    await advance(1_000)
    expect(sessionUrls()).toHaveLength(2)
    expect(managedUrls()).toHaveLength(1)
    expect(screen.getByRole('button', { name: /行尾权限/ })).toBeTruthy()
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

describe('② 批量读数 (同屏 N 行 → 每轴一发拉全行, 判据 ≤2)', () => {
  it('13 cold rows in one mount wave → ONE ?ids= view request + ONE managed batch answer all 13 buttons', async () => {
    routeHealthy()
    render(
      <>
        {Array.from({ length: 13 }, (_, i) => (
          <FsmTriStateButton key={i} sessionId={`session-row-${String(i)}`} />
        ))}
      </>,
    )
    await advance(1) // the coalescing windows drain the whole wave (both axes)
    // 双计数 (row-perm-triaxis-1221): view 批量 1 发 + managed 批量 1 发.
    const calls = sessionUrls()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatch(/^\/api\/session-freeze\/session\?ids=/)
    expect(query(calls[0] ?? '').get('ids')?.split(',')).toHaveLength(13)
    expect(managedUrls()).toHaveLength(1)
    const managedCall = fetchMock.mock.calls.find(([u]) => String(u).startsWith('api/dsh-session-archive/managed'))
    const managedBody = JSON.parse(String((managedCall as [string, RequestInit])[1]?.body)) as { ids?: string[] }
    expect(managedBody.ids).toHaveLength(13)
    expect(screen.getAllByRole('button', { name: /行尾权限/ })).toHaveLength(13)
    // No follow-up wave: every row was answered by those two requests.
    await advance(1_000)
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1)
  })

  it('concurrent lookups of the same id share ONE read per axis (single-flight dedup)', async () => {
    routeHealthy()
    render(<FsmTriStateButton sessionId="session-dupe" />)
    render(<FsmTriStateButton sessionId="session-dupe" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1) // pending Set + inFlight 去重, 同 id 只问一次
    expect(screen.getAllByRole('button', { name: /行尾权限/ })).toHaveLength(2)
  })
})

describe('③ 重试封顶 (1s→2s→4s, 3 次封顶 — 反例: 无上限打爆端点)', () => {
  it('a dead endpoint gets 1 attempt + exactly 3 retry legs on the VIEW leg, then stops with a loud line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async () => { throw new Error('down') })
    render(<FsmTriStateButton sessionId="session-dead" />)
    await advance(1)
    // 双计数: managed 只问一发 (fail-silent, 无重试属主), view 走退避.
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1)
    // Each leg lands its fetch through a 0ms coalescing flush one step AFTER
    // the backoff timer itself; under fake clocks that flush sits exactly on
    // the advance target unless the window carries +1ms of headroom (real
    // timers verified the 1s/2s/4s chain intact — this is a test-clock edge,
    // not a retry-logic change).
    await advance(1_001) // leg 1
    expect(sessionUrls()).toHaveLength(2)
    await advance(2_001) // leg 2
    expect(sessionUrls()).toHaveLength(3)
    await advance(4_001) // leg 3 (cap)
    expect(sessionUrls()).toHaveLength(4)
    // Exhausted: a long quiet window never fires a 5th request — nor a 2nd managed one.
    await advance(600_000)
    expect(sessionUrls()).toHaveLength(4)
    expect(managedUrls()).toHaveLength(1)
    expect(screen.queryByRole('button')).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('read retry exhausted'))
  })

  it('an answered read ends the retry cycle (success stops asking)', async () => {
    // The FIRST view attempt fails (the managed leg, which may land first,
    // answers through healthyFetch — it has no retry cycle of its own).
    let viewAttempts = 0
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) {
        viewAttempts += 1
        if (viewAttempts === 1) throw new Error('down')
      }
      return healthyFetch(url, init)
    })
    render(<FsmTriStateButton sessionId="session-recover" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1)
    await advance(1_000) // the leg succeeds
    expect(sessionUrls()).toHaveLength(2)
    await advance(600_000) // no further legs — the answer closed the cycle
    expect(sessionUrls()).toHaveLength(2)
    expect(managedUrls()).toHaveLength(1)
    expect(screen.getByRole('button', { name: /行尾权限/ })).toBeTruthy()
  })
})

describe('④ 缓存 TTL (60s, 挂载吃缓存 + 过期后台重验; managed 轴无 TTL 互不相干)', () => {
  it('a fresh entry answers without a fetch; an aged one revalidates (stale-while-revalidate)', async () => {
    routeHealthy()
    const first = render(<FsmTriStateButton sessionId="session-ttl" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1)
    first.unmount()
    // Within the TTL: remount paints from cache, zero view requests — and the
    // managed cache (no TTL) never re-asks either.
    render(<FsmTriStateButton sessionId="session-ttl" />)
    await advance(1)
    expect(sessionUrls()).toHaveLength(1)
    expect(managedUrls()).toHaveLength(1)
    cleanup()
    // Past the TTL: the known value still paints at once (stale beats blank)
    // while a background revalidates it. managedMode: still one ask — its
    // cache has no TTL and shares nothing with the view's 60s window.
    await advance(60_001)
    render(<FsmTriStateButton sessionId="session-ttl" />)
    await advance(1)
    expect(screen.getByRole('button', { name: /行尾权限/ })).toBeTruthy()
    expect(sessionUrls()).toHaveLength(2)
    expect(sessionUrls()[1]).toMatch(/\?ids=session-ttl$|id=session-ttl$/)
    expect(managedUrls()).toHaveLength(1)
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

  it('a fresh TTL entry still serves the toggle chain (Managed-freeze → ONE freeze-control POST; menu stays open)', async () => {
    routeHealthy()
    render(<FsmTriStateButton sessionId="session-menu" />)
    await advance(1)
    // 整钮下拉 (2026-12-03 第二轮收窄, 去倒三角): the box itself opens the menu.
    const box = screen.getByRole('button', { name: /行尾权限/ })
    fireEvent.click(box)
    await advance(1)
    expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(2)
    // toggle 链 (row-perm-triaxis-1221 Q1): 点「冻结托管」→ ONE pure-permission
    // POST — the button never reaches /freeze or /wake (动作迁路由层 + 他仓行尾
    // 「…」菜单).
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /冻结托管/ }))
    await advance(1)
    const controlCalls = fetchMock.mock.calls.filter(([u]) => String(u) === '/api/session-freeze/freeze-control')
    expect(controlCalls).toHaveLength(1)
    expect(JSON.parse(String((controlCalls[0] as [string, RequestInit])[1]?.body))).toEqual({
      taskRef: 'session-menu',
      control: 'human',
      actor: 'row-menu',
    })
    expect(allUrls()).not.toContain('/api/session-freeze/freeze')
    expect(allUrls()).not.toContain('/api/session-freeze/wake')
    // 提案偏离 (2026-12-21): the menu STAYS OPEN after a toggle.
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
