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
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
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
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true, freezeSide: side })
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
 * the record lands `done` — the reported half-open incident's state, whose E7
 * cell is `na『非排队态』` (⛔ 格判零改, this fixture only exercises it).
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
  it('done 记录点人冻 → 409 格判落在任何一写之前: control 与 frozen 同不落, 失败零残留', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = serve()
    try {
      // Given a `done` record bound to `SID`, its E7 cell is `na『非排队态』`.
      await seedDone(h.store)
      installSummary({ [SID]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()
      const ledgerBefore = readFileSync(h.statePath, 'utf8')

      // When the row's 人冻 pick fires
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()

      // Then the refusal is loud and NO write of any kind happened.
      const alert = onlyAlert()
      expect(alert.textContent).toContain('操作失败')
      expect(alert.textContent).toContain('非排队态')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze REFUSED status=409'))
      expect(urls()).not.toContain('/api/task-fsm/freeze-control') // ① 客户端先行档位写已撤除
      expect(h.side.setControlCalls).toEqual([]) // 档位不得单独落地
      expect(h.side.freezeCalls).toEqual([]) // 冻结本体也没落（格判在写之前）
      expect(h.side.state.get(SID)?.control ?? null).toBeNull()
      expect(h.side.state.get(SID)?.frozen ?? null).toBeNull()
      expect(readFileSync(h.statePath, 'utf8')).toBe(ledgerBefore) // FSM 账本零写
      expect(screen.getAllByRole('menu')).toHaveLength(1) // 菜单保持开, 可重试
    } finally {
      h.cleanup()
    }
  })

  it('active 记录点人冻 → 一记写同落 control + frozen (setControlCalls 零调用)', async () => {
    const h = serve()
    try {
      // Given an `active` record — the only E7 transfer cell (⛔ 格判零改).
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
      expect(h.side.state.get(SID)?.frozen).toEqual({ mode: 'frozen', reason: FREEZE_REASON })
      expect(screen.queryByRole('alert')).toBeNull() // 成功 = 无失败提示
      expect(screen.queryByRole('menu')).toBeNull() // 成功关菜单
    } finally {
      h.cleanup()
    }
  })

  it('半开态（档位 human-freeze 已落、没冻着）点人冻不再静默 no-op — 照样打 POST /freeze 并响亮', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = serve()
    try {
      // Given the reported incident's shape: gear says 人冻, session is NOT frozen.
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

      // Then the pick RETRIES the freeze and answers loudly instead of doing nothing.
      expect(urls().filter((u) => u === '/api/task-fsm/freeze')).toHaveLength(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze REFUSED status=409'))
      expect(onlyAlert().textContent).toContain('非排队态')
      expect(h.side.freezeCalls).toEqual([]) // 仍然零写（格判在写之前）
      // 半开态是夹具造的**读面**（summary 那一格）；服务端这一侧本次一写未落。
      expect(h.side.state.get(SID)?.control ?? null).toBeNull()
      expect(h.side.state.get(SID)?.frozen ?? null).toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('409 失败提示关掉菜单后仍在行上 (② 行上持久位); 重开菜单即清, 不粘死', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = serve()
    try {
      await seedDone(h.store)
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
      expect(onlyAlert().textContent).toContain('非排队态')

      // When the dropdown closes (outside press), Then the SAME line persists on the row.
      fireEvent.mouseDown(document.body)
      await flush()
      expect(screen.queryByRole('menu')).toBeNull()
      const kept = onlyAlert()
      expect(kept.textContent).toContain('操作失败')
      expect(kept.textContent).toContain('非排队态')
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
})
