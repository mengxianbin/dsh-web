// @vitest-environment jsdom
/**
 * 行尾权限双灯按钮 acceptance (row-perm-triaxis-1221 §二.4 form A 壳灯 —
 * 判据源 = 用户 2026-12-21「采纳 壳灯 A 案」): the ONE 常驻 occupant of
 * `sidebar.session.row.trailing` now carries TWO independent permission axes
 * on one shell — 左灯 = 冻结权限 (托管 `auto` 青 / 非托管 `human` 玫红),
 * 右灯 = 归档权限 (托管 `managed` 青 / 非托管 `non-managed` 玫红); light
 * color = state, position = identity (左冻右归), the face carries ZERO
 * letters (与行尾档位 chip A/B/C/D 永不撞车 — 2026-12-21 字母撞车返工的
 * 根治面), 词义层 lives in the aria-label/title + the menu's words.
 *
 * Control = portaled gear menu with TWO `menuitemcheckbox` toggles:
 *  · 冻结托管 → pure permission write `POST /api/session-freeze/freeze-control`
 *    body `{taskRef, control: auto|human, actor:'row-menu'}` (Q1 裁定: 面板
 *    权限写纯 — never touches `frozen`);
 *  · 归档托管 → `POST api/dsh-session-archive/managed` (document-relative,
 *    无前导斜杠) `{ids, mode}` override write; the echo row lands in the
 *    light's own cache (no follow-up refresh).
 * 动作退役: this face NEVER calls `POST /api/session-freeze/freeze` nor
 * `POST /api/session-freeze/wake` (冻结/解冻 actions moved to the row 「…」
 * menu, harness side). The menu STAYS OPEN after a toggle (提案偏离 from the
 * retired 动作即置态 close-on-pick; 0.5s 常开验收 = menu 组).
 *
 * Reads: freeze axis rides the summary row (B2) with the view fallback;
 * archive axis = managedMode's batched mount query (one POST {ids} per
 * macrotask window), reads fail SILENT — 未答 = 中性灯 + `data-archive-perm`
 * 缺省, 永不画缺省当事实. Quiet absence kept: view in-flight / no row + no
 * summary / `freezeEnabled:false` hides the whole seat (归档灯同座同灭).
 * Failures stay loud inside the open menu (② 失败可见) and pin the
 * self-dismissing 行上持久位 after it closes (③ 到点自消,
 * ROW_ERROR_DISMISS_MS — 可截图取证).
 *
 * 判据 2（2026-12-05 放行改判 + 本单写面改判）: a session with NO bound
 * native row still answers 404 from the REAL routes (B2 停轮契约零回退) —
 * 按钮改从 summary 行渲染, 写面 = freeze-control 会话形键直写会话侧;
 * 仅 summary 也未答才维持旧静默. A native-row-backed session renders the
 * real view exactly as before — 真服务端端到端, 非 mock 视图.
 *
 * test-standards-allow: dsh-session-freeze machine-behavior acceptance — no
 * user role exists for a row-end permission face (bdd-title would be fiction).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FsmTriStateButton, ROW_ERROR_DISMISS_MS } from '../src/client/FsmTriStateButton.tsx'
import { FsmFreezeMark } from '../src/client/FsmFreezeMark.tsx'
import { resetFsmLookup } from '../src/client/api.ts'
import { resetSummaryStore } from '../src/client/freezeSummary.ts'
import { resetManagedMode } from '../src/client/managedMode.ts'
import { makeFreezeApiRoutes, type FreezeNativeRow, type FreezeNativeSource } from 'dsh-session-freeze'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'
import { installSummary } from './summary-fixture.ts'

const fetchMock = vi.fn()

/** 绑定行 e2e 的键（seedNative 用: native 行 extensions.taskRef = 绑定）。 */
const E2E_REF = 'content/tech/ai/dsh/tasks.md#tri-e2e-record'
const E2E_SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
/**
 * The archive axis route — DOCUMENT-RELATIVE (no leading slash, #1707), the
 * exact string managedMode fetches. Kept as one constant so every assertion
 * on the read/write legs can never drift from the src.
 */
const MANAGED_URL = 'api/dsh-session-archive/managed'

function jsonOk(body: unknown): Response {
  return { ok: true, json: async () => body } as Response
}

interface ViewSpec {
  /** 二值 (row-perm-triaxis-1221): legacy human-freeze/human-thaw normalized upstream. */
  control?: 'auto' | 'human'
  gate?: boolean
  mode?: 'active' | 'frozen' | 'locked'
}

function viewBody(spec: ViewSpec = {}) {
  const { control, gate, mode = 'active' } = spec
  return {
    ok: true,
    found: true,
    view: {
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      session: { id: 'session-1' },
      // 会话侧 `frozen` 键 = 冻结态权威（readback 判据单源）——真服务端只在
      // 冻结态在场时上浮它；mock 面必须同形, 否则回读把「还冻着」误判成「醒了」。
      ...(mode === 'active' ? {} : { frozen: { mode, reason: '内存让路：FreeMB 500 < 进场线 800M' } }),
      ...(control === undefined ? {} : { freezeControl: control }),
      ...(gate === undefined ? {} : { freezeEnabled: gate }),
    },
  }
}

/**
 * The managed route's answer (query `{ids}` or write `{ids, mode}`): one row
 * per asked id — the write ECHOES its mode (the light's cache lands the new
 * value without a follow-up read), the query answers the fixture's mode.
 * `'unanswered'` = loud 500 (the read face then fails SILENT client-side —
 * the neutral light, never a painted default).
 */
function managedResponse(init: RequestInit | undefined, answered: 'managed' | 'non-managed' | 'unanswered'): Response {
  if (answered === 'unanswered') {
    return { ok: false, status: 500, json: async () => ({ ok: false, error: 'managed store unreadable' }) } as Response
  }
  const body = (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as { ids?: unknown; mode?: unknown }
  const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
  const mode = body.mode === 'managed' || body.mode === 'non-managed' ? body.mode : answered
  return jsonOk({
    ok: true,
    results: ids.map((id) => ({ id, mode, source: typeof body.mode === 'string' ? 'override' : 'default', sessionType: 'human' })),
  })
}

/**
 * Route fetch by endpoint. The freeze-control write FLIPS `spec.control`
 * (a truthful little server — the refresh after a toggle then reads the new
 * value, which is what the in-place light flip asserts). `/freeze` and
 * `/wake` are NOT routed: this face must never call them (动作退役); an
 * unexpected URL answers `{ok:false}` loudly and the zero-count assertions
 * fail first.
 * @param spec - the view answer (control/gate/mode).
 * @param archive - the archive axis answer for both the mount query and the
 *   write echo; `'unanswered'` = read failure (neutral light).
 */
function routeFetch(spec: ViewSpec = {}, archive: 'managed' | 'non-managed' | 'unanswered' = 'non-managed'): void {
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody(spec))
    if (u === '/api/session-freeze/freeze-control') {
      const body = (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as { control?: unknown }
      if (body.control === 'auto' || body.control === 'human') spec.control = body.control
      return jsonOk({ ok: true, record: null })
    }
    if (u === MANAGED_URL) return managedResponse(init, archive)
    return jsonOk({ ok: false, error: `unexpected ${u}` })
  })
}

/**
 * Two macrotask rounds inside act: on mount the view lookup and the batched
 * managed query arm SEPARATE `setTimeout(0)` legs (fsm lookup flush +
 * managedMode flush) — one round can race one of them, so drain twice.
 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

interface RealServer {
  /** 会话侧写面（分期 3 单源）：e2e 断言落在这里。 */
  side: FakeFreezeSide
  cleanup: () => void
}

/** Native row face behind the freeze routes (L8b 批3d: the button's "record" answer = the native row's `extensions.taskRef`). */
let nativeRows = new Map<string, FreezeNativeRow>()

/**
 * Wire the global fetch to the REAL `/api/session-freeze/*` handlers over a
 * fake native row face and a recording freeze side (判据 2 端到端: the view is
 * answered by the real route, the write lands on the freeze side), plus the
 * archive managed route (the right light's read/write face). An unexpected
 * endpoint throws loudly.
 * @param archive - the archive axis answer (human 类型缺省 = non-managed).
 * @returns the harness (freeze side + teardown).
 */
function serveReal(archive: 'managed' | 'non-managed' | 'unanswered' = 'non-managed'): RealServer {
  const side = makeFakeFreezeSide()
  nativeRows = new Map()
  const native: FreezeNativeSource = {
    async idForTaskRef(taskRef) {
      for (const row of nativeRows.values()) if (row.extensions.taskRef === taskRef) return row.id
      return undefined
    },
    async rowsByIds(ids) {
      return ids.map((id) => nativeRows.get(id)).filter((row): row is FreezeNativeRow => row !== undefined)
    },
  }
  const routes = makeFreezeApiRoutes({ freezeSide: side, freezeEnabled: true, native })
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u === MANAGED_URL) return managedResponse(init, archive)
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
    cleanup: () => { nativeRows = new Map() },
  }
}

/**
 * Land the bound native row the way dispatch does (L8b 批3d: the FSM
 * scope/create/E1 seed is gone — the binding lives on the native row's
 * `extensions.taskRef`).
 * @returns nothing.
 */
async function seedNative(): Promise<void> {
  nativeRows.set(E2E_SID, {
    id: E2E_SID,
    running: false,
    archived: false,
    extensions: { taskRef: E2E_REF },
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

/** Every JSON body sent to one URL (the managed route carries a mount query + a write). */
function bodiesOf(url: string): Record<string, unknown>[] {
  return fetchMock.mock.calls
    .filter(([u]) => String(u) === url)
    .map(([, init]) => JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}')) as Record<string, unknown>)
}

/** Zero action-face calls — 动作退役 (equality filter: `/freeze` is a substring of `/freeze-control`). */
function expectNoActionCalls(): void {
  expect(urls().filter((u) => u === '/api/session-freeze/freeze')).toHaveLength(0)
  expect(urls().filter((u) => u === '/api/session-freeze/wake')).toHaveLength(0)
}

/** The row-end permission button (aria-label opens with the zh 行尾权限 — tests run without a runtime translator, t() falls back to the zh dictionary). */
function permButton(): HTMLElement {
  return screen.getByRole('button', { name: /^行尾权限/ })
}

/** The two lights' container (the button's FIRST span = `.triLights`). */
function lightsRoot(face: HTMLElement): Element | null {
  return face.querySelector('span')
}

/** Open the dropdown by clicking the BUTTON itself and return its two toggle items. */
async function openMenu(): Promise<HTMLElement[]> {
  fireEvent.click(permButton())
  await flush()
  return screen.getAllByRole('menuitemcheckbox')
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
  // Unbound summary = the view-fallback path (no face leaks between cases).
  resetSummaryStore()
  // 未答归档轴 = 中性灯 (managedMode 的模块级缓存必须逐例清空).
  resetManagedMode()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('壳灯两灯 (form A: 左冻右归 · 面板零字母)', () => {
  it('auto → 左灯 data-perm=auto: 面板零文字, aria-label 开头 行尾权限, 单 root 兼容值 auto', async () => {
    routeFetch({ control: 'auto' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const face = permButton()
    // 零字母 = 与档位 chip 字母永不撞车的根治面 (2026-12-21 字母撞车返工).
    expect(face.textContent).toBe('')
    expect(face.getAttribute('aria-label')).toContain('行尾权限')
    expect(face.getAttribute('aria-label')).toContain('冻结托管: 开')
    // 恰好两灯 (壳 + 2 span): 左 = 冻结轴, 右 = 归档轴.
    const lights = lightsRoot(face)?.querySelectorAll('span')
    expect(lights).toHaveLength(2)
    expect(lights?.[0]?.getAttribute('data-perm')).toBe('auto')
    expect(face.getAttribute('title')).toContain('冻结托管: 开 — 机器按规则冻/解 · 关 = 机器永不触碰')
    // ONE box, the corner caret ▾ stays retired (2026-12-03).
    expect(document.querySelector('[data-tri-caret]')).toBeNull()
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
    const root = container.querySelector('[data-fsm-tri]')
    expect(root?.getAttribute('data-fsm-tri')).toBe('auto')
    expect(root?.getAttribute('data-freeze-perm')).toBe('auto')
    expect(root?.getAttribute('data-archive-perm')).toBe('non-managed')
  })

  it('human → 左灯 data-perm=human (玫红非托管): 二值词义进 title, 零 glyph 零 emoji', async () => {
    routeFetch({ control: 'human', mode: 'frozen' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const face = permButton()
    expect(face.textContent).toBe('')
    expect(face.getAttribute('aria-label')).toContain('冻结托管: 关')
    expect(face.getAttribute('title')).toContain('归档托管: 关')
    const lights = lightsRoot(face)?.querySelectorAll('span')
    expect(lights?.[0]?.getAttribute('data-perm')).toBe('human')
    expect(container.querySelector('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human')
    expect(container.querySelector('[data-fsm-tri]')?.getAttribute('data-freeze-perm')).toBe('human')
    // 旧三态字形面退役: 无 ☀ / 无 SVG 锁 / 无 ⚙ 文字形.
    expect(face.querySelector('svg')).toBeNull()
    expect(face.textContent).not.toContain('☀')
    expect(face.textContent).not.toContain('⚙')
  })

  it('归档轴 managed → 右灯 data-perm=managed + data-archive-perm=managed, 词义归档托管: 开', async () => {
    routeFetch({ control: 'auto' }, 'managed')
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const face = permButton()
    const lights = lightsRoot(face)?.querySelectorAll('span')
    expect(lights).toHaveLength(2)
    expect(lights?.[1]?.getAttribute('data-perm')).toBe('managed')
    expect(face.getAttribute('aria-label')).toContain('归档托管: 开')
    expect(container.querySelector('[data-fsm-tri]')?.getAttribute('data-archive-perm')).toBe('managed')
  })

  it('归档轴读失败 (500) → 静默: 右灯中性无 data-perm, data-archive-perm 缺省, 词义 未知, 零 alert', async () => {
    routeFetch({ control: 'auto' }, 'unanswered')
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const face = permButton()
    // 按钮照常渲染 — 未答轴永不藏座位.
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
    const lights = lightsRoot(face)?.querySelectorAll('span')
    expect(lights).toHaveLength(2) // 右灯本体在, 只是中性
    expect(lights?.[1]?.hasAttribute('data-perm')).toBe(false) // 永不画缺省当事实
    expect(face.getAttribute('title')).toContain('归档托管: 未知')
    expect(container.querySelector('[data-fsm-tri]')?.hasAttribute('data-archive-perm')).toBe(false)
    // 读已尝试 (fail-silent ≠ skip), 且失败永不满脸 (写失败才响亮).
    expect(urls().filter((u) => u === MANAGED_URL)).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('server found:false + summary 未绑（降级面）→ the button stays quiet (不猜、不造视图)', async () => {
    // B2: found:false 只剩 record=1 腿与防御分支; 2026-05 放行后按钮改从
    // summary 行渲染 —— summary store 也未绑 = 无处可读 → 维持旧静默 (fail-open
    // 降级, 放行后的唯一缺席面之一)。managed 读撞上同一 mock (无 results) → 静默.
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: false, found: false }) } as Response)
    const { container } = render(<FsmTriStateButton sessionId="session-x" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('判据 2（2026-12-05 放行改判 + 写面改判）: 无绑定行 → 真服务端 404 照旧, 按钮从 summary 渲染 + 写面 freeze-control control=human 直落会话侧', async () => {
    const server = serveReal() // 空 native 行: 零绑定 → 单 id 腿恒 404 {ok:false,found:false}
    try {
      const NORECORD = 'session-99999999-8888-7777-6666-555555555555'
      // summary 键每行都在 (B2): 无记录行照样有档位读数; auto → 点开关反向写 human.
      installSummary({ [NORECORD]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(<FsmTriStateButton sessionId={NORECORD} />)
      await flush()
      // 404 仍是确定答案（B2 停轮契约零回退, 不猜、不造视图）——但按钮不再退场。
      expect(screen.queryByRole('button')).not.toBeNull()
      expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('auto')
      expect(screen.queryByRole('menu')).toBeNull()
      // 无重试环: 404 = stop 信号, 至多初始一读 + 动作后一次强制刷新。
      const preWriteGets = urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))
      expect(preWriteGets.length).toBeLessThanOrEqual(1)

      // 写面: freeze-control 会话形键 (sessionId 本尊) 直写会话侧 —— 双形键解析的会话形分支。
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[0] as HTMLElement) // 冻结托管 (auto → 反向写 human)
      })
      await flush()
      // 动作退役: 写面恰一发 freeze-control, 零 /freeze 零 /wake.
      expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
      expect(bodyOf('/api/session-freeze/freeze-control')).toEqual({
        taskRef: NORECORD,
        control: 'human',
        actor: 'row-menu',
      })
      expectNoActionCalls()
      // 真服务端会话侧直判落档: freeze-side 收下（native 行零写 —— 读面只读、
      // 写面单落会话侧, FSM 账本随 FSM 死, 文件断言无物可断）。
      expect(server.side.setControlCalls).toContainEqual({ key: NORECORD, control: 'human', actor: 'row-menu' })
      expect(server.side.freezeCalls).toHaveLength(0)
      expect(server.side.wakeCalls).toHaveLength(0)
      // 刷新读回: mount 一读 + 写后强制刷新一读 = 2, 无重试环.
      expect(urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))).toHaveLength(2)
      // 菜单常开 (提案偏离): 成功不关.
      expect(screen.queryByRole('menu')).not.toBeNull()
    } finally {
      server.cleanup()
    }
  })

  it('判据 2 (绑定行 e2e): 有 native 行的会话 → 真视图渲染 + freeze-control 写落会话侧（读面零写、写面单源）', async () => {
    const server = serveReal()
    try {
      await seedNative()
      // 夹具直 seed 会话侧档位 = auto → 视图答 auto → 点开关反向写 human (本单 e2e 写面判据).
      server.side.state.set(E2E_SID, { control: 'auto', frozen: null })
      const { container } = render(<FsmTriStateButton sessionId={E2E_SID} />)
      await flush()
      // 服务端答出的真视图（绑定行 200）: 按钮在场, 档位 = 会话侧 seed 值.
      const face = screen.getByRole('button', { name: /^行尾权限/ })
      expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
      expect(face.textContent).toBe('') // 零字母面
      expect(face.closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('auto')

      const items = await openMenu()
      expect(items).toHaveLength(2)
      expect(items[0]?.getAttribute('aria-checked')).toBe('true') // auto → 冻结托管勾选
      expect(items[1]?.getAttribute('aria-checked')).toBe('false') // human 类型缺省 = 非托管

      await act(async () => {
        fireEvent.click(items[0] as HTMLElement) // 冻结托管 → 反向写 human
      })
      await flush()

      // 会话侧单源 (分期 3 契约): 写面 = ONE freeze-control, 动作面零调用.
      expect(server.side.setControlCalls).toEqual([{ key: E2E_SID, control: 'human', actor: 'row-menu' }])
      expect(server.side.freezeCalls).toHaveLength(0)
      expect(server.side.wakeCalls).toHaveLength(0)
      expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
      expectNoActionCalls()
      // 落地自证: 档位在会话侧 state 里可见.
      expect(server.side.state.get(E2E_SID)?.control).toBe('human')
      // 刷新读回原位翻转: 同一 root 节点上左灯 human (summary 未绑 → view 供数).
      expect(face.closest('[data-fsm-tri]')?.getAttribute('data-freeze-perm')).toBe('human')
      // 菜单常开 (提案偏离).
      expect(screen.queryByRole('menu')).not.toBeNull()
    } finally {
      server.cleanup()
    }
  })

  it('关态 freezeEnabled:false hides the whole button (关态三面同关, 机检③; 归档灯同座同灭)', async () => {
    routeFetch({ control: 'human', gate: false, mode: 'frozen' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })
})
describe('整钮下拉单盒交互 (2026-12-03 去倒三角: 点按钮=菜单 · 层次即交互)', () => {
  it('clicking the box opens the TWO-toggle menu; a second click closes it (整钮热区)', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(permButton())
    await flush()
    expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(2)
    fireEvent.click(permButton())
    await flush()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('the button click never reaches the row root (层次即交互: 档位钮不顺带打开会话行)', async () => {
    routeFetch({ control: 'auto' })
    const onOpen = vi.fn()
    render(
      <div onClick={onOpen}>
        <FsmTriStateButton sessionId="session-1" />
      </div>,
    )
    await flush()
    fireEvent.click(permButton())
    await flush()
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeNull() // the menu still opened
  })

  it('开菜单零新增请求 (挂载时 view GET + managed 查询两发在前): no silent state flip', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    // 挂载两发在前: 冻结轴 view 一读 + 归档轴 managed 合批一读.
    expect(urls()).toHaveLength(2)
    expect(urls()).toContain('/api/session-freeze/session?id=session-1')
    expect(urls()).toContain(MANAGED_URL)
    const before = urls().length
    fireEvent.click(permButton())
    await flush()
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(urls()).toHaveLength(before)
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(0)
    expectNoActionCalls()
  })

  it('a refused freeze-control write surfaces LOUD in the opened menu (失败必须响亮)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === '/api/session-freeze/freeze-control') {
        return { ok: false, status: 409, json: async () => ({ ok: false, detail: '档位被策略锁定' }) } as Response
      }
      if (u === MANAGED_URL) return managedResponse(init, 'non-managed')
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 冻结托管 — 写被拒走这里
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('档位被策略锁定')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control REFUSED status=409'))
    // While the menu is open it carries the loud line; closing it hands the
    // SAME text to the 行上持久位 (freeze-halfopen-1207 ②) instead of swallowing it.
    expect(screen.queryByRole('menu')).not.toBeNull()
  })
})

describe('menu (2 个可勾选开关 · 清晰度放菜单不放按钮)', () => {
  it('opens with TWO menuitemcheckbox: 冻结托管/归档托管 + desc 行 + checked = 托管态', async () => {
    routeFetch({ control: 'auto' }, 'managed')
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    expect(items).toHaveLength(2)
    // 冻结轴: checked = auto (托管).
    expect(items[0]?.textContent).toContain('冻结托管')
    expect(items[0]?.textContent).toContain('机器按规则冻/解 · 关 = 机器永不触碰')
    expect(items[0]?.getAttribute('aria-checked')).toBe('true')
    // 归档轴: checked = managed (托管).
    expect(items[1]?.textContent).toContain('归档托管')
    expect(items[1]?.textContent).toContain('终态自动归档 · 关 = 等人工')
    expect(items[1]?.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('menu').getAttribute('aria-label')).toBe('档位菜单')
    // 动作退役: 菜单零动作项 (无冻结/解冻/唤醒字样), 全程零动作面.
    const menuText = screen.getByRole('menu').textContent ?? ''
    expect(menuText).not.toContain('唤醒')
    expect(menuText).not.toContain('人解')
    expect(menuText).not.toContain('人冻')
    expectNoActionCalls()
  })

  it('点已勾选项 = 反向写 (开关语义, 取代旧「点当前只关菜单」): auto 点一下写 human, 菜单仍开', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    expect(items[0]?.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 已勾选 → 反向写
    })
    await flush()
    expect(bodyOf('/api/session-freeze/freeze-control')).toMatchObject({ control: 'human', actor: 'row-menu' })
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
    // 菜单常开 + 勾选态原位翻转 (routeFetch 如实翻面, 刷新读回 human).
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(screen.getAllByRole('menuitemcheckbox')[0]?.getAttribute('aria-checked')).toBe('false')
  })

  it('菜单 toggle 成功后常开 0.5s (提案偏离验收): 点一下 → 等 500ms → 菜单仍在', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    await flush()
    expect(screen.queryByRole('menu')).not.toBeNull()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
    })
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
  })
})

describe('权限开关（纯写 + 菜单常开）', () => {
  it('轴1 auto→human: 恰一发 freeze-control {taskRef, control, actor} + 刷新读回; 零 /freeze 零 /wake', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    await flush()
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
    expect(bodyOf('/api/session-freeze/freeze-control')).toEqual({
      taskRef: 'session-1',
      control: 'human',
      actor: 'row-menu',
    })
    // 刷新读回 = mount 一读 + 写后一读 (Q1: 纯权限写, 不碰 frozen).
    expect(urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))).toHaveLength(2)
    // 反向断言: 动作面全程零调用.
    expectNoActionCalls()
    // 菜单常开 (提案偏离).
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('轴1 human→auto: 反向同构 — 恰一发 control=auto, 零动作面', async () => {
    routeFetch({ control: 'human' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    expect(items[0]?.getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    await flush()
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
    expect(bodyOf('/api/session-freeze/freeze-control')).toMatchObject({ control: 'auto', actor: 'row-menu' })
    expectNoActionCalls()
    expect(screen.queryByRole('menu')).not.toBeNull()
  })

  it('轴2 non-managed→managed: 恰一发 managed {ids, mode} 写, 右灯原位翻转, 零 freeze-control 零动作面, 不刷新 view', async () => {
    routeFetch({ control: 'auto' }, 'non-managed')
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 归档托管
    })
    await flush()
    // managed 两发在前: 挂载查询 (无 mode) + 恰一发写 (带 mode).
    const managedBodies = bodiesOf(MANAGED_URL)
    expect(managedBodies).toHaveLength(2)
    const writes = managedBodies.filter((body) => body.mode !== undefined)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toEqual({ ids: ['session-1'], mode: 'managed' })
    // 右灯原位翻转 (write echo 落缓存, 无需刷新).
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-archive-perm')).toBe('managed')
    // 轴2 写面不碰轴1: 零 freeze-control, 零动作面, view 零刷新.
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(0)
    expectNoActionCalls()
    expect(urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))).toHaveLength(1)
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('轴2 managed→non-managed: 反向写 + 右灯翻转, 零动作面', async () => {
    routeFetch({ control: 'auto' }, 'managed')
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    expect(items[1]?.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement)
    })
    await flush()
    const writes = bodiesOf(MANAGED_URL).filter((body) => body.mode !== undefined)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toEqual({ ids: ['session-1'], mode: 'non-managed' })
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-archive-perm')).toBe('non-managed')
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(0)
    expectNoActionCalls()
    expect(screen.queryByRole('menu')).not.toBeNull()
  })
})
describe('失败必须响亮 (loud in the open menu) + 行上持久位 (freeze-halfopen-1207 ②)', () => {
  it('a refused freeze-control (409) shows 操作失败 + server detail, keeps the menu open, 拒绝零回读', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === '/api/session-freeze/freeze-control') {
        return { ok: false, status: 409, json: async () => ({ ok: false, detail: '档位被策略锁定' }) } as Response
      }
      if (u === MANAGED_URL) return managedResponse(init, 'non-managed')
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 冻结托管 → 409
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('档位被策略锁定')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control REFUSED status=409'))
    // Menu stays open for a retry (no silent close on failure).
    expect(screen.queryByRole('menu')).not.toBeNull()
    // 观测到的服务端拒绝 = 零回读: session GET 只有挂载那一发.
    expect(urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))).toHaveLength(1)
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
    expectNoActionCalls()
  })

  it('a refused freeze-control keeps its message on the row after the menu closes (行上持久位, 409 路径)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === '/api/session-freeze/freeze-control') {
        return { ok: false, status: 409, json: async () => ({ ok: false, detail: '档位被策略锁定' }) } as Response
      }
      if (u === MANAGED_URL) return managedResponse(init, 'non-managed')
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 冻结托管 → 409
    })
    // The loud line lives in the OPEN menu (exactly one alert face at a time).
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.getAllByRole('alert')).toHaveLength(1)

    // Close the dropdown (outside press): the failure must NOT die with it.
    fireEvent.mouseDown(document.body)
    await flush()
    expect(screen.queryByRole('menu')).toBeNull()
    const kept = screen.getAllByRole('alert')
    expect(kept).toHaveLength(1)
    expect(kept[0]?.textContent).toContain('操作失败')
    expect(kept[0]?.textContent).toContain('档位被策略锁定')
    expect(kept[0]?.closest('[role="menu"]')).toBeNull() // 菜单外的持久文案, 可截图取证

    // Reopening the menu to retry clears the stale line (不粘死).
    fireEvent.click(permButton())
    await flush()
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('行上持久位到点自消 (2026-12-16 报障「永不消失」): 8s window starts at menu-close, the menu line itself is not counted down', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
        const u = String(url)
        if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
        if (u === '/api/session-freeze/freeze-control') {
          return { ok: false, status: 409, json: async () => ({ ok: false, detail: '档位被策略锁定' }) } as Response
        }
        if (u === MANAGED_URL) return managedResponse(init, 'non-managed')
        return jsonOk({ ok: false })
      })
      render(<FsmTriStateButton sessionId="session-1" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      fireEvent.click(permButton())
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const items = screen.getAllByRole('menuitemcheckbox')
      await act(async () => { fireEvent.click(items[0] as HTMLElement) }) // 冻结托管 → 409

      // The menu line is loud and carries NO countdown while the menu is up
      // (the user is inside the menu: retry / reopen / close own the line).
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(ROW_ERROR_DISMISS_MS * 2) })
      expect(screen.getAllByRole('alert')).toHaveLength(1)

      // Menu closes (outside press) → the pinned bubble mounts, ITS window starts.
      fireEvent.mouseDown(document.body)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(screen.getAllByRole('alert')).toHaveLength(1)

      await act(async () => { await vi.advanceTimersByTimeAsync(ROW_ERROR_DISMISS_MS - 1) })
      expect(screen.getAllByRole('alert')).toHaveLength(1) // 7999ms: still there, 可截图取证
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(screen.queryByRole('alert')).toBeNull() // 8000ms: 自消 — no trip back to the button
    } finally {
      vi.useRealTimers()
    }
  })

  it('a busy freeze-control write (写柄占用 500) surfaces LOUD — single write, menu stays open', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === '/api/session-freeze/freeze-control') {
        // 服务端 writeErrorText 译过的存储层写柄占用句（原报障 error 面）。
        return { ok: false, status: 500, json: async () => ({ ok: false, error: '会话正被其他写入方占用，请稍后重试' }) } as Response
      }
      if (u === MANAGED_URL) return managedResponse(init, 'non-managed')
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 冻结托管
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('会话正被其他写入方占用')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control REFUSED status=500'))
    expect(screen.queryByRole('menu')).not.toBeNull()
    // 单写: 一发 freeze-control 即止, 动作面零调用.
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(1)
    expectNoActionCalls()
  })

  it('a network failure on freeze-control surfaces loudly too (never quiet; 回读未见生效)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === '/api/session-freeze/freeze-control') throw new Error('network down')
      if (u === MANAGED_URL) return managedResponse(init, 'non-managed')
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 冻结托管
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('network down')
    expect(alert.textContent).toContain('回读 state 未见生效') // 未观测结局 → 回读判 absent
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control FAILED'))
    expect(screen.queryByRole('menu')).not.toBeNull()
    // 挂载一读 + 回读一读 = 2; 失败零刷新 (refresh 只跟成功走).
    expect(urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))).toHaveLength(2)
    expectNoActionCalls()
  })

  it('a refused archive write (managed 500) surfaces LOUD too — 读失败才静默, 写失败必须响亮', async () => {
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === MANAGED_URL) {
        const body = (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as { mode?: unknown }
        if (body.mode === 'managed' || body.mode === 'non-managed') {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'managed store unreadable' }) } as Response
        }
        return managedResponse(init, 'non-managed') // 挂载读照常答 → 右灯有值
      }
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 归档托管 → 写被拒
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('managed store unreadable')
    expect(screen.queryByRole('menu')).not.toBeNull()
    // 写失败不落值: 右灯仍是挂载读的 non-managed.
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-archive-perm')).toBe('non-managed')
    expectNoActionCalls()
  })
})

describe('新鲜度与关闭范围 (2026-11-30 实测返修)', () => {
  it('轴1 toggle 原位翻转: 同一 root 节点上 data-freeze-perm/data-fsm-tri 翻面 (no remount)', async () => {
    // routeFetch 如实翻面: 写落什么, 刷新读回什么 — 翻转只能来自订阅推送,
    // 不是行重挂 (实测 bug: 按钮曾卡在挂载时旧态).
    routeFetch({ control: 'human' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const root = container.querySelector('[data-fsm-tri]')
    expect(root?.getAttribute('data-freeze-perm')).toBe('human')

    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // human → 反向写 auto
    })
    await flush()

    expect(container.querySelector('[data-fsm-tri]')).toBe(root) // 同一实体, 无 remount
    expect(root?.getAttribute('data-freeze-perm')).toBe('auto')
    expect(root?.getAttribute('data-fsm-tri')).toBe('auto')
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('轴2 toggle 原位翻转: 右灯翻面 + view 零刷新 (write echo 落缓存)', async () => {
    routeFetch({ control: 'auto' }, 'non-managed')
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const root = container.querySelector('[data-fsm-tri]')
    expect(root?.getAttribute('data-archive-perm')).toBe('non-managed')

    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 归档托管
    })
    await flush()

    expect(container.querySelector('[data-fsm-tri]')).toBe(root) // 同一实体, 无 remount
    expect(root?.getAttribute('data-archive-perm')).toBe('managed')
    // 轴2 写面零 view 刷新 (缓存自答), 轴1 零写.
    expect(urls().filter((u) => u.startsWith('/api/session-freeze/session?id='))).toHaveLength(1)
    expect(urls().filter((u) => u === '/api/session-freeze/freeze-control')).toHaveLength(0)
    expect(screen.queryByRole('menu')).not.toBeNull()
  })

  it('scroll close is anchor-scoped: an unrelated pane scrolling keeps the menu, the row list scrolling closes it', async () => {
    routeFetch({ control: 'auto', mode: 'active' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    await openMenu()
    expect(screen.queryByRole('menu')).not.toBeNull()

    // The conversation pane streaming past does not move the anchor.
    const foreign = document.createElement('div')
    document.body.appendChild(foreign)
    fireEvent.scroll(foreign)
    expect(screen.queryByRole('menu')).not.toBeNull()

    // The row's own list scrolling DOES drift the fixed menu off its row.
    fireEvent.scroll(container)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
describe('行级两件套 (3 处冻结展示 → 2 处; 验收⑤-2)', () => {
  it('a frozen row shows BOTH remaining displays: leading ❄️ mark + the trailing two-light button', async () => {
    routeFetch({ control: 'human', mode: 'frozen' })
    const { container } = render(
      <div>
        <FsmFreezeMark sessionId="session-1" />
        <FsmTriStateButton sessionId="session-1" />
      </div>,
    )
    await flush()
    // 行首 ❄ 现态角标 (FsmFreezeMark — 保留原样, 面④ 不动它).
    const mark = screen.getByRole('img')
    expect(mark.textContent).toBe('❄️')
    expect(mark.getAttribute('title')).toContain('内存让路')
    // 行尾常驻权限双灯 — the merged, single two-axis display (零字母面).
    const face = permButton()
    expect(face.textContent).toBe('')
    const lights = lightsRoot(face)?.querySelectorAll('span')
    expect(lights).toHaveLength(2)
    expect(lights?.[0]?.getAttribute('data-perm')).toBe('human')
    expect(lights?.[1]?.getAttribute('data-perm')).toBe('non-managed')
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
    // 双份注入退役: the retired lamp seat renders no second display.
    expect(container.querySelector('[data-fsm-tri-lamp]')).toBeNull()
    expect(container.querySelector('[data-fsm-tri-state]')).toBeNull()
  })
})

// freeze-exit-fsm-1203 分期 3 · B2 读面换源 (design §6.7.1/§6.7.3 ⑩c): the
// three keys ride the session-list summary row. Each case deliberately
// answers the summary DIFFERENTLY from the record view, so the assertion can
// only pass when the summary is the source (换源自证); a push costs zero
// requests (每行零拉取).
describe('读面换源 (freezeControl / frozen / freezeEnabled 读会话侧 summary 投影)', () => {
  it('freezeControl rides the summary row and follows its pushes (zero refetch, 二值)', async () => {
    routeFetch({ control: 'auto' }) // the record view mirror says 托管
    const store = installSummary({ 'session-1': { freezeControl: 'human', frozen: null, freezeEnabled: true } })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    // summary human wins over view auto（二值: legacy human-* 已在上游归一）.
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-freeze-perm')).toBe('human')
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human')
    expect(permButton().getAttribute('aria-label')).toContain('冻结托管: 关')

    const before = urls().length
    await act(async () => {
      store.set('session-1', { freezeControl: 'auto', frozen: null, freezeEnabled: true })
    })
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-freeze-perm')).toBe('auto')
    expect(urls()).toHaveLength(before) // a catalog push costs zero requests
  })

  it('freezeEnabled:false on the summary row hides the whole button (关态, 机检③ 换源)', async () => {
    routeFetch({ control: 'human', gate: true, mode: 'frozen' }) // view says ON
    installSummary({ 'session-1': { freezeControl: 'human', frozen: { mode: 'frozen', reason: '内存让路' }, freezeEnabled: false } })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('frozen rides the summary row → 只上面④ mark: 按钮文案零唤醒词 (动作退役, view 说醒着也照冻)', async () => {
    routeFetch({ control: 'human', mode: 'active' }) // view mirror: awake
    installSummary({ 'session-1': { freezeControl: 'human', frozen: { mode: 'frozen', reason: '内存让路' }, freezeEnabled: true } })
    render(
      <div>
        <FsmFreezeMark sessionId="session-1" />
        <FsmTriStateButton sessionId="session-1" />
      </div>,
    )
    await flush()
    // mark 面答 summary 的冻结态 (view 镜像说醒着也压不过).
    const mark = screen.getByRole('img')
    expect(mark.textContent).toBe('❄️')
    expect(mark.getAttribute('title')).toContain('内存让路')
    // 按钮面 frozen 不再进文案: title/aria 只有两轴词义, 零唤醒/人解字样.
    const face = permButton()
    expect(face.getAttribute('title')).not.toContain('唤醒')
    expect(face.getAttribute('title')).not.toContain('人解')
    expect(face.getAttribute('aria-label')).not.toContain('唤醒')
  })

  it('the write chain trusts the summary too: summary=human 时点开关反向写 auto (读 view 的 auto 会写成 human)', async () => {
    routeFetch({ control: 'auto' }) // view mirror: auto
    installSummary({ 'session-1': { freezeControl: 'human', frozen: null, freezeEnabled: true } }) // summary: human
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    // 写链读的是 summary (human → 反向 auto); 若误读 view (auto) 会写 human — 断言 control=auto 即换源自证.
    expect(permButton().closest('[data-fsm-tri]')?.getAttribute('data-freeze-perm')).toBe('human')
    const items = await openMenu()
    expect(items[0]?.getAttribute('aria-checked')).toBe('false') // human → 不勾
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    await flush()
    expect(bodyOf('/api/session-freeze/freeze-control')).toMatchObject({ control: 'auto', actor: 'row-menu' })
    expectNoActionCalls()
  })

  it('the mark reads the summary row with ZERO fetches and follows its push (行级零拉取)', async () => {
    const store = installSummary({
      'session-1': { freezeControl: 'human', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' }, freezeEnabled: true },
    })
    render(<FsmFreezeMark sessionId="session-1" />)
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
    const mark = screen.getByRole('img')
    expect(mark.textContent).toBe('❄️')
    expect(mark.getAttribute('title')).toContain('内存让路')

    await act(async () => {
      store.set('session-1', { freezeControl: 'human', frozen: { mode: 'locked', reason: '长等待锁定' }, freezeEnabled: true })
    })
    expect(screen.getByRole('img').textContent).toBe('🔒')
    expect(fetchMock).not.toHaveBeenCalled() // a push never costs a request
  })

  it('an unbound summary keeps the view path (fail-open, no invented defaults)', async () => {
    // No installSummary here: the pre-swap view read answers — the lights,
    // the gate and the mark all still render from the record leg.
    routeFetch({ control: 'human', mode: 'frozen' })
    render(
      <div>
        <FsmFreezeMark sessionId="session-1" />
        <FsmTriStateButton sessionId="session-1" />
      </div>,
    )
    await flush()
    expect(fetchMock).toHaveBeenCalled() // the fallback still fetches the record leg
    expect(screen.getByRole('img').textContent).toBe('❄️')
    const face = permButton()
    expect(face.closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human')
    const lights = lightsRoot(face)?.querySelectorAll('span')
    expect(lights).toHaveLength(2)
    expect(lights?.[0]?.getAttribute('data-perm')).toBe('human')
    expect(lights?.[1]?.getAttribute('data-perm')).toBe('non-managed')
  })
})

// 验收判据① (row-perm-triaxis-1221 §三): 三轴 8/8 组合皆可表达 —
// 冻结权限 {auto, human} × 归档权限 {managed, non-managed} × 冻结现态
// {没冻, 冻着} 每格渲染一次, 三个维度都从 DOM 读得出 (灯位 + root 数据位 +
// 行首 mark), 无一格塌缩或串轴.
describe('8 组合可表达（验收判据①）', () => {
  const COMBOS: ReadonlyArray<{
    readonly freeze: 'auto' | 'human'
    readonly archive: 'managed' | 'non-managed'
    readonly frozen: { readonly mode: 'frozen'; readonly reason: string } | null
  }> = [
    { freeze: 'auto', archive: 'managed', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' } },
    { freeze: 'auto', archive: 'managed', frozen: null },
    { freeze: 'auto', archive: 'non-managed', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' } },
    { freeze: 'auto', archive: 'non-managed', frozen: null },
    { freeze: 'human', archive: 'managed', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' } },
    { freeze: 'human', archive: 'managed', frozen: null },
    { freeze: 'human', archive: 'non-managed', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' } },
    { freeze: 'human', archive: 'non-managed', frozen: null },
  ]

  for (const [index, combo] of COMBOS.entries()) {
    it(`#${index + 1} freeze=${combo.freeze} × archive=${combo.archive} × frozen=${combo.frozen === null ? '没冻' : '冻着'} → 三维皆可读`, async () => {
      routeFetch({ control: combo.freeze, mode: combo.frozen === null ? 'active' : 'frozen' }, combo.archive)
      installSummary({
        'session-1': { freezeControl: combo.freeze, frozen: combo.frozen, freezeEnabled: true },
      })
      const { container } = render(
        <div>
          <FsmFreezeMark sessionId="session-1" />
          <FsmTriStateButton sessionId="session-1" />
        </div>,
      )
      await flush()

      // 维度1+2 (权限双灯): root 数据位与两灯灯位逐格可读.
      const root = container.querySelector('[data-fsm-tri]')
      expect(root, 'root 在场').not.toBeNull()
      expect(root?.getAttribute('data-fsm-tri')).toBe(combo.freeze) // 兼容位 = 冻结轴
      expect(root?.getAttribute('data-freeze-perm')).toBe(combo.freeze)
      expect(root?.getAttribute('data-archive-perm')).toBe(combo.archive)
      const face = permButton()
      expect(face.textContent, '面板零字母').toBe('')
      const lights = lightsRoot(face)?.querySelectorAll('span')
      expect(lights, '恰好两灯').toHaveLength(2)
      expect(lights?.[0]?.getAttribute('data-perm')).toBe(combo.freeze) // 左冻
      expect(lights?.[1]?.getAttribute('data-perm')).toBe(combo.archive) // 右归

      // 维度3 (冻结现态): 行首 mark 随 frozen 键, 没冻 = 无 mark.
      const mark = screen.queryByRole('img')
      if (combo.frozen === null) {
        expect(mark, '没冻 → 无 mark').toBeNull()
      } else {
        expect(mark?.textContent).toBe('❄️')
        expect(mark?.getAttribute('data-fsm-mode')).toBe('frozen')
        expect(mark?.getAttribute('title')).toContain(combo.frozen.reason)
      }
    })
  }
})

describe('行元数据原子性 (row-meta-atomic-1226 · 分组章与权限双灯同批到位)', () => {
  it('判据①: summary 已答而 view 仍取数在途 → 座位照常渲染 (反例 = 旧门 return null 整座缺席)', async () => {
    // The view GET never settles inside the assertion window (view stays
    // `undefined` = 取数在途) — the pre-fix gate hid the whole seat here.
    let releaseView: (response: Response) => void = () => {}
    const pendingView = new Promise<Response>((resolve) => { releaseView = resolve })
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session')) return await pendingView
      if (u === MANAGED_URL) return managedResponse(init, 'managed')
      return jsonOk({ ok: false, error: `unexpected ${u}` })
    })
    installSummary({ 'session-1': { freezeControl: 'human', frozen: null, freezeEnabled: true } })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()

    // summary 首答即渲染: 座位在场, 左灯吃 summary, 右灯吃挂载批量 POST 首答.
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
    const root = container.querySelector('[data-fsm-tri]')
    expect(root?.getAttribute('data-freeze-perm')).toBe('human')
    expect(root?.getAttribute('data-archive-perm')).toBe('managed')
    // 判据② 的挂载路径在读面换源后照旧: 1 行 → 恰 1 发 POST managed.
    expect(urls().filter((u) => u === MANAGED_URL)).toHaveLength(1)

    // Settle the view before teardown — a dangling leg must not outlive the case.
    await act(async () => {
      releaseView(jsonOk(viewBody({ control: 'auto' })))
    })
    await flush()
  })

  it('判据②: N 行快照携带 managed → 右灯随行全亮 (读面换源) + 挂载路径恰 1 发批量 POST', async () => {
    // The managed route answers LOUD 500 (fail-silent read): snapshot-answered
    // rows must light anyway — proof the right light reads the row, not the POST.
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/session-freeze/session?ids=')) {
        const ids = decodeURIComponent(u.split('ids=')[1] ?? '').split(',').filter(Boolean)
        return jsonOk({ ok: true, results: ids.map((id) => ({ id, found: true, view: viewBody({ control: 'auto' }).view })) })
      }
      if (u.startsWith('/api/session-freeze/session')) return jsonOk(viewBody({ control: 'auto' }))
      if (u === MANAGED_URL) return managedResponse(init, 'unanswered')
      return jsonOk({ ok: false, error: `unexpected ${u}` })
    })
    installSummary({
      'session-a': { freezeControl: 'auto', frozen: null, freezeEnabled: true, managed: { mode: 'managed', source: 'default', sessionType: 'bot-worker' } },
      'session-b': { freezeControl: 'auto', frozen: null, freezeEnabled: true, managed: { mode: 'non-managed', source: 'override', sessionType: 'human' } },
      'session-c': { freezeControl: 'human', frozen: null, freezeEnabled: true, managed: { mode: 'managed', source: 'default', sessionType: 'bot-boss' } },
    })
    const { container } = render(
      <div>
        <FsmTriStateButton sessionId="session-a" />
        <FsmTriStateButton sessionId="session-b" />
        <FsmTriStateButton sessionId="session-c" />
      </div>,
    )
    await flush()

    // 三行右灯各自随快照行首答 (POST 500 也不掉中性) — 反例 = 右灯再等一批 POST 分步到位.
    const roots = container.querySelectorAll('[data-fsm-tri]')
    expect(roots).toHaveLength(3)
    expect(roots[0]?.getAttribute('data-archive-perm')).toBe('managed')
    expect(roots[1]?.getAttribute('data-archive-perm')).toBe('non-managed')
    expect(roots[2]?.getAttribute('data-archive-perm')).toBe('managed')
    expect(roots[0]?.getAttribute('data-freeze-perm')).toBe('auto')
    expect(roots[2]?.getAttribute('data-freeze-perm')).toBe('human')

    // 判据② 批量夹具贴数: 挂载路径 N=3 行 → 恰 1 发 POST api/dsh-session-archive/managed, ids 全量.
    expect(urls().filter((u) => u === MANAGED_URL)).toHaveLength(1)
    const bodies = bodiesOf(MANAGED_URL)
    expect(bodies).toHaveLength(1)
    expect(bodies[0]?.ids).toEqual(['session-a', 'session-b', 'session-c'])
  })
})
