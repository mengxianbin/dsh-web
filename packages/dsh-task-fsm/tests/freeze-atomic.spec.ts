// @vitest-environment jsdom
/**
 * 人冻半开态修复 acceptance (freeze-halfopen-1207 ①原子化 + ②失败可见): the REAL
 * route handlers over a REAL FsmStore plus the recording freeze-side fixture,
 * driven through the row's own 行尾三态下拉. Every case pins the invariant the
 * old two-call chain broke —— `freezeControl` and `frozen` land TOGETHER or
 * NOT AT ALL (宁不同落不半开), a refusal leaves ZERO residue, and the failure
 * face survives closing the dropdown (可截图取证).
 *
 * Red→green: on the pre-fix client each leg below is red — the gear was
 * written by a client-first `POST /freeze-control` BEFORE the 409 arrived, the
 * message died with the menu, and a half-open row's 人冻 pick was a silent
 * no-op (`next === current` returned with zero network).
 *
 * The file stays `.ts` and JSX-free (`createElement`, not `<…>`) because 机检 C1
 * pins the exact path `tests/freeze-atomic.spec.ts` — a `.tsx` rename would
 * break the acceptance command itself.
 *
 * freeze-gate-retire-1209 (格判退役) re-judged three cases below: the `done`
 * record's 人冻 now SUCCEEDS (the route no longer consults the retired E7
 * cell — 判据源 = ask `retire-e7-gate`「全退」), the half-open retry lands, and
 * the persistent-failure face is sampled through the remaining loud refusal
 * (409 already-frozen on the session-side single source).
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — no user role
 * exists for a loopback route contract (bdd-title would be fiction).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FsmTriStateButton } from '../src/client/FsmTriStateButton.tsx'
import { resetFsmLookup } from '../src/client/api.ts'
import { resetSummaryStore } from '../src/client/freezeSummary.ts'
import { freezeRouteDeps, makeTaskFsmRoutes } from '../src/host/routes.ts'
import { makeSessionFreezeRoutes } from 'dsh-session-freeze'
import { FsmStore } from '../src/host/store.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'
import { installSummary } from './summary-fixture.ts'

const fetchMock = vi.fn()

const SCOPE = 'content/tech/ai/dsh'
const REF = 'content/tech/ai/dsh/tasks.md#freeze-atomic-fixture'
const SID = 'session-11111111-2222-3333-4444-555555555555'
const FREEZE_REASON = '人工冻结（人冻 · 行尾三态下拉）'

interface Harness {
  /** 会话侧写面（分期 3 单源）：断言 control / frozen 落没落都落这里。 */
  readonly side: FakeFreezeSide
  readonly store: FsmStore
  readonly statePath: string
  readonly cleanup: () => void
}

/**
 * Wire the global fetch to the REAL route handlers over a REAL FsmStore on a
 * scratch file. An unexpected endpoint throws loudly.
 * @returns the harness (side + ledger path + teardown).
 */
function serve(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-freeze-atomic-'))
  const statePath = join(dir, 'task-fsm-state.json')
  const store = new FsmStore(statePath)
  const side = makeFakeFreezeSide()
  // freeze-out-fsm-1216 Phase B: /freeze + /wake mount from dsh-session-freeze.
  const services = { store, dshHome: dir, maxRedisp: 3, freezeEnabled: true, freezeSide: side }
  const routes = [...makeTaskFsmRoutes(services), ...makeSessionFreezeRoutes(freezeRouteDeps(services))]
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    const path = u.split('?')[0] ?? u
    const route = routes.find((r) => r.path === path)
    if (route === undefined) throw new Error(`unexpected fetch ${u}`)
    const body = typeof init?.body === 'string' ? Buffer.from(init.body, 'utf8') : undefined
    const req = Object.assign(body === undefined ? Readable.from([]) : Readable.from([body]), {
      method: init?.method ?? 'GET',
      url: u,
      headers: {
        host: '127.0.0.1:3080',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as IncomingMessage
    let status = 0
    let payload = ''
    const res = {
      status: 0,
      body: '',
      writeHead(code: number) {
        status = code
        this.status = code
      },
      end(text?: string | Buffer) {
        if (text !== undefined) payload = text.toString()
      },
    }
    await route.handler(req, res as unknown as ServerResponse)
    const parsed = payload === '' ? {} : JSON.parse(payload)
    return { ok: status >= 200 && status < 300, status, json: async () => parsed } as Response
  })
  return {
    side,
    store,
    statePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** POST one seed call through the wired routes. */
async function post(path: string, payload: Record<string, unknown>): Promise<void> {
  const response = await fetchMock(path, { method: 'POST', body: JSON.stringify(payload) }) as unknown as Response
  expect(response.ok, `seed ${path}`).toBe(true)
}

/** scope → create → E1 (binds `SID`): the record lands `active` (E7 = transfer). */
async function seedActive(): Promise<void> {
  await post('/api/task-fsm/scope', { key: SCOPE, prio: 'yellow', intent: '人冻半开态夹具' })
  await post('/api/task-fsm/create', {
    taskRef: REF,
    worktreePlan: '开 worktree .wt/freeze-atomic 再动手（worktree 预案）',
    scope: SCOPE,
    title: '人冻半开态夹具',
  })
  await post('/api/task-fsm/transition', { taskRef: REF, event: 'E1', payload: { sessionId: SID } })
}

/**
 * seedActive → E8 with all-green readings through the acceptance-gate writer:
 * the record lands `done` — the reported incident's state. Its E7 cell in the
 * table is still `na『非排队态』`, but freeze-gate-retire-1209 retired that gate
 * in the routes: this fixture now exercises the PASS face (判据①).
 */
async function seedDone(store: FsmStore): Promise<void> {
  await seedActive()
  await post('/api/task-fsm/transition', {
    taskRef: REF,
    event: 'E8',
    evidence: { readings: [{ name: 'vitest', ok: true }, { name: 'typecheck', ok: true }], writer: 'acceptance-gate' },
  })
  expect(store.load().tasks[REF]?.state).toBe('done')
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  })
}

function urls(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url))
}

function bodyOf(url: string): Record<string, unknown> {
  const idx = fetchMock.mock.calls.findIndex(([u]) => String(u) === url)
  expect(idx, `call ${url}`).toBeGreaterThanOrEqual(0)
  const call = fetchMock.mock.calls[idx] as [string, RequestInit]
  return JSON.parse(String(call[1].body)) as Record<string, unknown>
}

/** The one icon-slot dropdown button (整钮热区). */
function glyph(): HTMLElement {
  return screen.getByRole('button', { name: /^冻结三态控制/ })
}

/** Open the dropdown by clicking the BUTTON itself and return its menu items. */
async function openMenu(): Promise<HTMLElement[]> {
  fireEvent.click(glyph())
  await flush()
  return screen.getAllByRole('menuitemradio')
}

/** The single mounted failure face (menu line OR 行上持久位 — never both). */
function onlyAlert(): HTMLElement {
  const found = screen.getAllByRole('alert')
  expect(found).toHaveLength(1)
  return found[0] as HTMLElement
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
  resetSummaryStore()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('人冻半开态 (freeze-halfopen-1207): control 与 frozen 同落 / 同不落', () => {
  it('done 记录点人冻 → 200 同落 control + frozen, 镜像不改 state（判据① 格判退役 freeze-gate-retire-1209）', async () => {
    const h = serve()
    try {
      // Given a `done` record bound to `SID` — table cell still `na『非排队态』`,
      // but the route no longer consults it (格判退役).
      await seedDone(h.store)
      installSummary({ [SID]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()

      // When the row's 人冻 pick fires
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()

      // Then ONE freeze-side write carries both dims — no failure face at all.
      expect(bodyOf('/api/task-fsm/freeze')).toEqual({
        taskRef: REF,
        reason: FREEZE_REASON,
        actor: 'row-menu', // 分期④ 审计留痕的调用面随本体走
      })
      expect(urls()).not.toContain('/api/task-fsm/freeze-control') // ① 客户端先行档位写已撤除
      expect(h.side.setControlCalls).toEqual([])
      expect(h.side.freezeCalls).toHaveLength(1)
      expect(h.side.freezeCalls[0]).toMatchObject({ sessionId: SID, control: 'human-freeze', actor: 'row-menu' })
      expect(h.side.state.get(SID)?.control).toBe('human-freeze')
      expect(h.side.state.get(SID)?.frozen).toEqual({ mode: 'frozen', reason: FREEZE_REASON, by: 'row-menu' })
      expect(screen.queryByRole('alert')).toBeNull() // 成功 = 无失败提示
      expect(screen.queryByRole('menu')).toBeNull() // 成功关菜单
      // Raw-ledger proof (Phase A 摘镜像写, freeze-out-fsm-1216): session-side
      // write landed (above), record face untouched — ⛔ 不再写 session.mode/
      // cause 镜像，state 也不被 cell.to 改写（生命周期与冻结解耦）。
      const ledger = JSON.parse(readFileSync(h.statePath, 'utf8')) as {
        tasks: Record<string, { state: string; session?: { mode?: string }; cause?: string }>
      }
      expect(ledger.tasks[REF]?.state).toBe('done')
      expect(ledger.tasks[REF]?.session?.mode).toBe('active')
      expect(ledger.tasks[REF]?.cause).toBeUndefined()
    } finally {
      h.cleanup()
    }
  })

  it('active 记录点人冻 → 一记写同落 control + frozen (setControlCalls 零调用)', async () => {
    const h = serve()
    try {
      // Given an `active` record — same pass face as `done` since 格判退役.
      await seedActive()
      installSummary({ [SID]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()

      // When the row's 人冻 pick fires
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()

      // Then ONE freeze-side write carries both dims (同落自证).
      expect(bodyOf('/api/task-fsm/freeze')).toEqual({
        taskRef: REF,
        reason: FREEZE_REASON,
        actor: 'row-menu', // 分期④ 审计留痕的调用面随本体走
      })
      expect(urls()).not.toContain('/api/task-fsm/freeze-control')
      expect(h.side.setControlCalls).toEqual([])
      expect(h.side.freezeCalls).toHaveLength(1)
      expect(h.side.freezeCalls[0]).toMatchObject({ sessionId: SID, control: 'human-freeze', actor: 'row-menu' })
      expect(h.side.state.get(SID)?.control).toBe('human-freeze')
      expect(h.side.state.get(SID)?.frozen).toEqual({ mode: 'frozen', reason: FREEZE_REASON, by: 'row-menu' })
      expect(screen.queryByRole('alert')).toBeNull() // 成功 = 无失败提示
      expect(screen.queryByRole('menu')).toBeNull() // 成功关菜单
    } finally {
      h.cleanup()
    }
  })

  it('半开态（档位 human-freeze 已落、没冻着）点人冻不再静默 no-op — 照样打 POST /freeze 并成功同落', async () => {
    const h = serve()
    try {
      // Given the reported incident's shape: gear says 人冻, session is NOT
      // frozen, record is `done` (the shape that used to 409 on the retired gate).
      await seedDone(h.store)
      installSummary({ [SID]: { freezeControl: 'human-freeze', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()
      expect(glyph().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human-freeze')

      // When the row's 人冻 pick fires (pre-fix: `next === current` → silent no-op)
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()

      // Then the pick RETRIES the freeze and LANDS it (格判退役: done 不再 409).
      expect(urls().filter((u) => u === '/api/task-fsm/freeze')).toHaveLength(1)
      expect(h.side.freezeCalls).toHaveLength(1)
      expect(h.side.freezeCalls[0]).toMatchObject({ sessionId: SID, control: 'human-freeze', actor: 'row-menu' })
      expect(h.side.state.get(SID)?.control).toBe('human-freeze')
      expect(h.side.state.get(SID)?.frozen).toEqual({ mode: 'frozen', reason: FREEZE_REASON, by: 'row-menu' })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(h.store.load().tasks[REF]?.state).toBe('done') // 生命周期 state 不动
    } finally {
      h.cleanup()
    }
  })

  it('409 失败提示关掉菜单后仍在行上 (② 行上持久位); 重开菜单即清, 不粘死', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = serve()
    try {
      await seedDone(h.store)
      // 格判退役后这条链上剩下的响亮拒绝 = 会话侧已冻再冻（409 already frozen）:
      // 服务端真冻着、读面却说没冻 —— 取样口换源, 失败可见判据②不变。
      h.side.state.set(SID, { control: null, frozen: { mode: 'frozen', reason: '夹具预冻' } })
      installSummary({ [SID]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()

      // Given a loud failure sitting inside the open menu
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      expect(onlyAlert().textContent).toContain('操作失败')
      expect(onlyAlert().textContent).toContain('already frozen')

      // When the dropdown closes (outside press), Then the SAME line persists on the row.
      fireEvent.mouseDown(document.body)
      await flush()
      expect(screen.queryByRole('menu')).toBeNull()
      const kept = onlyAlert()
      expect(kept.textContent).toContain('操作失败')
      expect(kept.textContent).toContain('already frozen')
      expect(kept.closest('[role="menu"]')).toBeNull() // 不在菜单里 = 菜单外持久文案

      // And when the user reopens the menu to retry, the stale line clears.
      fireEvent.click(glyph())
      await flush()
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('/wake: done 记录冻着 → 200 且 record.state 逐字不变（判据② 格判退役 freeze-gate-retire-1209）', async () => {
    const h = serve()
    try {
      await seedDone(h.store)
      const before = h.store.load().tasks[REF]
      expect(before?.state).toBe('done')
      const historyBefore = before?.history.length ?? -1
      // 会话侧已冻（冻腿落的单源形态）。
      h.side.state.set(SID, { control: 'human-freeze', frozen: { mode: 'frozen', reason: FREEZE_REASON } })

      const response = await fetchMock('/api/task-fsm/wake', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, trigger: 'quota-free' }),
      }) as unknown as Response

      // Then the wake answers on the session-side question alone (冻着才许醒).
      expect(response.status).toBe(200)
      expect(h.side.setFrozenCalls).toEqual([{ sessionId: SID, frozen: null }])
      expect(h.side.frozenOf(SID)).toBeNull()
      const after = h.store.load().tasks[REF]
      expect(after?.state).toBe('done') // ⛔ 逐字不变（cell.to 回写随格判退役撤除）
      expect(after?.session?.mode).toBe('active') // Phase A: 记录面零碰（种子原值，醒腿不改写）
      expect(after?.history).toHaveLength(historyBefore) // 零 history 追加（零 E 发射）
    } finally {
      h.cleanup()
    }
  })

  it('/wake + control human-thaw: ONE write lands frozen→null + 档位 + 审计（单写 session-write-serialize-1209）', async () => {
    const h = serve()
    try {
      await seedDone(h.store)
      h.side.state.set(SID, { control: 'human-freeze', frozen: { mode: 'frozen', reason: FREEZE_REASON } })

      const response = await fetchMock('/api/task-fsm/wake', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, trigger: 'quota-free', control: 'human-thaw', actor: 'row-menu' }),
      }) as unknown as Response

      // Then: 一记同落两个维度 —— 没有拆开的 setFrozen 腿（旧 bit-first 链的
      // 半程失败缝就此关死: 档位与冻结态要么同落、要么同不落）。
      expect(response.status).toBe(200)
      expect(h.side.setFrozenCalls).toHaveLength(0)
      expect(h.side.wakeCalls).toEqual([{ sessionId: SID, actor: 'row-menu' }])
      expect(h.side.frozenOf(SID)).toBeNull()
      expect(h.side.controlOf(SID)).toBe('human-thaw')
      expect(h.side.auditOf(SID).at(-1)).toMatchObject({ who: 'row-menu', from: 'human-freeze', to: 'human-thaw' })
      // 记录面零写 (Phase A 摘镜像写 + 格判退役): state / session.mode / history 逐字不动。
      const after = h.store.load().tasks[REF]
      expect(after?.state).toBe('done')
      expect(after?.session?.mode).toBe('active')
    } finally {
      h.cleanup()
    }
  })

  it('/wake busy (写柄占用原样抛错) → 500 一句中文 + 路由响亮留痕（错误面 session-write-serialize-1209）', async () => {
    const h = serve()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await seedDone(h.store)
      h.side.state.set(SID, { control: 'human-freeze', frozen: { mode: 'frozen', reason: FREEZE_REASON } })
      // 存储层原样抛错的形态（attach 期写柄占用窗 = 报障原话的裸英文 error 面）。
      h.side.wake = () => Promise.reject(new Error(`session "${SID}" is already owned by an active write handle`))

      const response = await fetchMock('/api/task-fsm/wake', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, trigger: 'quota-free', control: 'human-thaw', actor: 'row-menu' }),
      }) as unknown as Response

      expect(response.status).toBe(500)
      const payload = await response.json() as { ok: boolean; error?: string }
      expect(payload.ok).toBe(false)
      // UI 一句中文（wakeErrorText）, 不再是裸英文 storage 句。
      expect(payload.error).toBe('会话正被其他写入方占用，请稍后重试')
      // 日志恒留痕（原始英文句, 诊断零丢失）——旧路由 catch 是零日志。
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already owned by an active write handle'))
      // 抛错发生在写之前: 冻结态零残留（失败零残留, 宁不同落不半开）。
      expect(h.side.frozenOf(SID)).not.toBeNull()
      expect(h.side.controlOf(SID)).toBe('human-freeze')
    } finally {
      h.cleanup()
    }
  })

  it('/freeze busy (写柄占用原样抛错) → 500 一句中文 + 路由响亮留痕（错误面批3 session-write-serialize-1209）', async () => {
    const h = serve()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await seedDone(h.store)
      h.side.state.set(SID, { control: 'auto', frozen: null })
      // 存储层原样抛错的形态（attach 期写柄占用窗）。
      h.side.freeze = () => Promise.reject(new Error(`session "${SID}" is already owned by an active write handle`))

      const response = await fetchMock('/api/task-fsm/freeze', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, reason: FREEZE_REASON, actor: 'row-menu' }),
      }) as unknown as Response

      expect(response.status).toBe(500)
      const payload = await response.json() as { ok: boolean; error?: string }
      expect(payload.ok).toBe(false)
      // UI 一句中文（writeErrorText）, 不再是裸英文 storage 句。
      expect(payload.error).toBe('会话正被其他写入方占用，请稍后重试')
      // 日志恒留痕（原始英文句, 诊断零丢失）——旧路由 catch 是零日志。
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze FAILED taskRef='))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already owned by an active write handle'))
      // 抛错发生在写之前: 冻结态零残留。
      expect(h.side.frozenOf(SID)).toBeNull()
    } finally {
      h.cleanup()
    }
  })
})
