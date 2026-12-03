// @vitest-environment jsdom
/**
 * 行尾常驻三态按钮 acceptance (session-row-build-1202 §四/§七 + §九④ 拍板 ⚙
 * + freeze-gear-placement-1203 分期 3 判据 2): the 2026-11-29 split (trailing
 * lamp + hover-strip dropdown) merged into ONE 常驻 button in
 * `sidebar.session.row.trailing` — 3 处冻结展示 → 2 处 (行首 ❄/🔒 现态角标 +
 * 行尾档位按钮 — ONE icon-slot box since 2026-12-03 (用户返工「只占一个图标位」)
 * — and the interaction keeps its two hot zones:
 *
 *  · 点字形 = 唤醒 (wake, 解冻永可用 §6.2): the SAME human-thaw chain the
 *    menu's 人解 item runs — freeze-control `human-thaw` FIRST (exemption live
 *    before the thaw), then wake with the record's own trigger; call order
 *    and semantics untouched (⛔ 冻结语义零改). An awake row: zero network.
 *  · 点角落箭头 (同盒 data-tri-caret 热区) = 打开档位菜单 (portaled 三态 menu;
 *    动作即置态 unchanged).
 *
 * Glyphs per §九④: ☀ 人解 / ⚙ 托管 / 🔒 人冻 — 托管 now wears ⚙ (the
 * 「托管不放图标」 quiet-absence rule is overturned on this seat). Failures
 * render loud inside the menu; the master switch off hides the whole button
 * (关态三面同关).
 *
 * A案 (freeze-gear-placement-1203) 判据 2: a session with NO FSM record gets
 * the SERVER-synthesized full-shape view over the REAL routes — the button
 * renders non-null, and a menu pick lands in `sessionControls[sessionId]`
 * (真服务端端到端, 非 mock 视图).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FsmTriStateButton } from '../src/client/FsmTriStateButton.tsx'
import { FsmFreezeMark } from '../src/client/FsmFreezeMark.tsx'
import { resetFsmLookup } from '../src/client/api.ts'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'

const fetchMock = vi.fn()

function jsonOk(body: unknown): Response {
  return { ok: true, json: async () => body } as Response
}

interface ViewSpec {
  control?: 'auto' | 'human-freeze' | 'human-thaw'
  gate?: boolean
  mode?: 'active' | 'frozen' | 'locked'
  state?: string
}

function viewBody(spec: ViewSpec = {}) {
  const { control, gate, mode = 'active', state = 'active' } = spec
  return {
    ok: true,
    found: true,
    view: {
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      state,
      queue: { tier: 'none', reason: 'idle', label: '不入', example: '进行中' },
      ...(mode === 'active' ? {} : { session: { id: 'session-1', mode, reason: '内存让路：FreeMB 500 < 进场线 800M' } }),
      ...(control === undefined ? {} : { freezeControl: control }),
      ...(gate === undefined ? {} : { freezeEnabled: gate }),
      subreasons: { what: '等什么', why: '为什么', who: '人', next: '下一步' },
      pendingAck: false,
    },
  }
}

/** Route fetch by endpoint so chains can assert per-call order and bodies. */
function routeFetch(spec: ViewSpec = {}): void {
  fetchMock.mockImplementation(async (url: unknown) => {
    const u = String(url)
    if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody(spec))
    if (u === '/api/task-fsm/freeze-control') return jsonOk({ ok: true, record: {} })
    if (u === '/api/task-fsm/wake') return jsonOk({ ok: true, woke: true })
    if (u === '/api/task-fsm/transition') return jsonOk({ ok: true })
    return jsonOk({ ok: false, error: `unexpected ${u}` })
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

interface RealServer {
  statePath: string
  cleanup: () => void
}

/**
 * Wire the global fetch to the REAL route handlers over a REAL FsmStore on a
 * scratch file (判据 2 端到端: 合成视图不是 mock 出来的，是服务端答出来的).
 * An unexpected endpoint throws loudly.
 */
function serveReal(): RealServer {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-tri-e2e-'))
  const statePath = join(dir, 'task-fsm-state.json')
  const store = new FsmStore(statePath)
  const routes = makeTaskFsmRoutes({ store, dshHome: dir, maxRedisp: 3, freezeEnabled: true })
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
    statePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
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

/** The one icon-slot button (点字形区 = 唤醒). */
function glyph(): HTMLElement {
  return screen.getByRole('button', { name: /^冻结三态控制/ })
}

/** The corner caret hot-zone inside the same button (点箭头 = 档位菜单). */
function caret(): HTMLElement {
  const span = document.querySelector('[data-tri-caret]')
  expect(span).not.toBeNull()
  return span as HTMLElement
}

/** Open the dropdown through the CARET half and return its menu items. */
async function openMenu(): Promise<HTMLElement[]> {
  fireEvent.click(caret())
  await flush()
  return screen.getAllByRole('menuitemradio')
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('字形三态齐全 (§九④ 拍板: ☀人解 / ⚙托管 / 🔒人冻)', () => {
  it('auto: the glyph wears ⚙️ — 托管 no longer quiet-absent on this seat', async () => {
    routeFetch({ control: 'auto' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const button = glyph()
    expect(button.textContent).toContain('⚙️')
    expect(button.textContent).not.toContain('☀️')
    expect(button.textContent).not.toContain('🔒')
    expect(button.getAttribute('aria-label')).toContain('自动托管')
    expect(button.textContent).not.toContain('自动托管') // aria-label carries the word, the face is an icon
    // Glyph and corner caret share ONE icon-slot box (2026-12-03 收窄).
    expect(caret().textContent).toContain('▾')
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
  })

  it('human-freeze: glyph 🔒 with the 人冻 title', async () => {
    routeFetch({ control: 'human-freeze', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().textContent).toContain('🔒')
    expect(glyph().getAttribute('title')).toContain('永久冻结')
    expect(glyph().getAttribute('title')).toContain('点此唤醒') // wake hint rides the frozen state only
    expect(glyph().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human-freeze')
  })

  it('human-thaw: glyph ☀️ (人解)', async () => {
    routeFetch({ control: 'human-thaw', mode: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().textContent).toContain('☀️')
    expect(glyph().getAttribute('title')).not.toContain('点此唤醒') // awake row: nothing to wake
  })

  it('server found:false (record 腿/防御分支) → the button renders nothing', async () => {
    // 行腿在 A案后恒 200 合成；found:false 只剩 record=1 腿与防御分支——组件对
    // 显式 found:false 仍安静退场（不猜、不造视图）。
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: false, found: false }) } as Response)
    const { container } = render(<FsmTriStateButton sessionId="session-x" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('判据 2: 无 FSM 记录的会话行 → FsmTriStateButton 非 null（真服务端合成视图端到端）', async () => {
    const server = serveReal() // 空账: 零记录 → 服务端合成 full-shape 视图
    try {
      const NORECORD = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const { container } = render(<FsmTriStateButton sessionId={NORECORD} />)
      await flush()
      // 通道③「静息行尾恒有且仅有一个常驻三态档位按钮」: 按钮在场。
      const button = screen.getByRole('button', { name: /^冻结三态控制/ })
      expect(button).not.toBeNull()
      expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
      expect(button.textContent).toContain('⚙️') // 未置档 = 自动托管缺省
      expect(button.getAttribute('aria-label')).toContain('自动托管')

      // 写面端到端: 人解（active 行只写位）→ 真 POST → 会话键单源落盘。
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[0] as HTMLElement) // 人解
      })
      await flush()
      const onDisk = JSON.parse(readFileSync(server.statePath, 'utf8')) as {
        sessionControls?: Record<string, { freezeControl?: string }>
        tasks?: Record<string, unknown>
      }
      expect(onDisk.sessionControls?.[NORECORD]?.freezeControl).toBe('human-thaw')
      // ⛔ 反伪记录: 合成回路只写会话册，绝不造 FSM 记录。
      expect(onDisk.tasks?.[NORECORD]).toBeUndefined()
      expect(screen.queryByRole('menu')).toBeNull() // 成功关菜单
    } finally {
      server.cleanup()
    }
  })

  it('关态 freezeEnabled:false hides the whole button (关态三面同关, 机检③)', async () => {
    routeFetch({ control: 'human-freeze', gate: false, mode: 'frozen', state: 'deferred' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('双热区单盒交互 (§七: 点字形=唤醒, 点角落箭头=菜单 · 一个图标位)', () => {
  it('the caret opens the 三态菜单; the glyph never opens it', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(glyph())
    await flush()
    expect(screen.queryByRole('menu')).toBeNull()
    const items = await openMenu()
    expect(items).toHaveLength(3)
  })

  it('glyph on a deferred frozen auto row: freeze-control human-thaw FIRST (actor=row-glyph), then wake prereq-terminal; menu stays closed', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(glyph())
    await flush()
    const seen = urls()
    const bit = seen.indexOf('/api/task-fsm/freeze-control')
    const wake = seen.indexOf('/api/task-fsm/wake')
    expect(bit).toBeGreaterThan(-1)
    expect(wake).toBeGreaterThan(bit) // exemption live BEFORE the thaw
    expect(bodyOf('/api/task-fsm/freeze-control')).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      control: 'human-thaw',
      actor: 'row-glyph', // 分期④ 审计留痕: who = the calling face
    })
    expect(bodyOf('/api/task-fsm/wake')).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      trigger: 'prereq-terminal',
    })
    expect(screen.queryByRole('menu')).toBeNull()
    // Success refreshes the row view in place (mount read + action refresh).
    expect(seen.filter((u) => u.startsWith('/api/task-fsm/session?id='))).toHaveLength(2)
  })

  it('glyph on a frozen human-thaw row: wake only (exemption already live — no redundant bit write)', async () => {
    routeFetch({ control: 'human-thaw', mode: 'frozen', state: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(glyph())
    await flush()
    expect(bodyOf('/api/task-fsm/wake')).toMatchObject({ trigger: 'quota-free' })
    expect(urls()).not.toContain('/api/task-fsm/freeze-control')
    expect(urls()).not.toContain('/api/task-fsm/transition')
  })

  it('glyph on a frozen human-freeze row: bit human-thaw first, then wake (解冻永可用 covers 人冻 too)', async () => {
    routeFetch({ control: 'human-freeze', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(glyph())
    await flush()
    const seen = urls()
    const bit = seen.indexOf('/api/task-fsm/freeze-control')
    const wake = seen.indexOf('/api/task-fsm/wake')
    expect(bit).toBeGreaterThan(-1)
    expect(wake).toBeGreaterThan(bit)
    expect(bodyOf('/api/task-fsm/freeze-control')).toMatchObject({ control: 'human-thaw', actor: 'row-glyph' })
    expect(urls()).not.toContain('/api/task-fsm/transition') // wake never chains E7
  })

  it('glyph on an awake row: zero network — nothing to wake, no silent gear flip', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const before = urls().length
    fireEvent.click(glyph())
    await flush()
    expect(urls()).toHaveLength(before)
    expect(urls()).not.toContain('/api/task-fsm/freeze-control')
    expect(urls()).not.toContain('/api/task-fsm/wake')
  })

  it('a refused glyph wake surfaces LOUD in the opened menu (失败必须响亮)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'frozen', state: 'deferred' }))
      if (u === '/api/task-fsm/freeze-control') return jsonOk({ ok: true, record: {} })
      if (u === '/api/task-fsm/wake') {
        return { ok: false, status: 409, json: async () => ({ ok: false, detail: 'not frozen (nothing to wake)' }) } as Response
      }
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(glyph())
    await flush()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('not frozen')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wake REFUSED status=409'))
    // The closed button has no error face — the menu opens to carry it (loud, retryable).
    expect(screen.queryByRole('menu')).not.toBeNull()
  })
})
describe('menu (清晰度放菜单、不放按钮)', () => {
  it('opens with three states, each with icon + name + one line; current is checked', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    expect(items).toHaveLength(3)
    // STATES order mirrors the preview mockup: 人解 / 人冻 / 托管.
    expect(items[0]?.textContent).toContain('人解')
    expect(items[0]?.textContent).toContain('解冻并永久豁免')
    expect(items[1]?.textContent).toContain('人冻')
    expect(items[1]?.textContent).toContain('永久冻结')
    expect(items[2]?.textContent).toContain('自动托管')
    expect(items[2]?.getAttribute('aria-checked')).toBe('true')
    expect(items[0]?.getAttribute('aria-checked')).toBe('false')
    // Hint line lives in the menu footer.
    expect(screen.getByRole('menu').textContent).toContain('三态下拉')
  })

  it('clicking the current state just closes the menu (no network)', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[2] as HTMLElement)
    })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(urls().filter((u) => u !== '/api/task-fsm/session?id=session-1')).toHaveLength(0)
  })
})

describe('动作即置态 (a pick IS the state switch)', () => {
  it('人解 on a deferred frozen row: freeze-control human-thaw FIRST, then wake prereq-terminal', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 人解
    })
    const seen = urls()
    const bit = seen.indexOf('/api/task-fsm/freeze-control')
    const wake = seen.indexOf('/api/task-fsm/wake')
    expect(bit).toBeGreaterThan(-1)
    expect(wake).toBeGreaterThan(bit) // exemption live BEFORE the thaw
    expect(bodyOf('/api/task-fsm/freeze-control')).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      control: 'human-thaw',
      actor: 'row-menu', // 分期④ 审计留痕: who = 调用面
    })
    expect(bodyOf('/api/task-fsm/wake')).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      trigger: 'prereq-terminal',
    })
    // Success closes the menu and refreshes the row view.
    expect(screen.queryByRole('menu')).toBeNull()
    expect(seen.filter((u) => u.startsWith('/api/task-fsm/session?id='))).toHaveLength(2)
  })

  it('人解 on an E7-frozen active-state row: wake quota-free (E4)', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    expect(bodyOf('/api/task-fsm/wake')).toMatchObject({ trigger: 'quota-free' })
  })

  it('人解 on an awake row: writes the bit only, never wakes (active行只写位)', async () => {
    routeFetch({ control: 'auto', mode: 'active', state: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    expect(bodyOf('/api/task-fsm/freeze-control')).toMatchObject({ control: 'human-thaw' })
    expect(urls()).not.toContain('/api/task-fsm/wake')
    expect(urls()).not.toContain('/api/task-fsm/transition')
  })

  it('人冻 on an awake row: freeze-control human-freeze FIRST, then transition E7', async () => {
    routeFetch({ control: 'auto', mode: 'active', state: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 人冻
    })
    const seen = urls()
    const bit = seen.indexOf('/api/task-fsm/freeze-control')
    const freeze = seen.indexOf('/api/task-fsm/transition')
    expect(bit).toBeGreaterThan(-1)
    expect(freeze).toBeGreaterThan(bit) // the machine never auto-wakes mid-chain
    expect(bodyOf('/api/task-fsm/freeze-control')).toMatchObject({ control: 'human-freeze' })
    expect(bodyOf('/api/task-fsm/transition')).toMatchObject({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      event: 'E7',
      payload: { reason: '人工冻结（人冻 · 行尾三态下拉）' },
    })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('人冻 on an already-frozen row: writes the bit only (table E7 = active only)', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement)
    })
    expect(bodyOf('/api/task-fsm/freeze-control')).toMatchObject({ control: 'human-freeze' })
    expect(urls()).not.toContain('/api/task-fsm/transition')
  })

  it('托管 from a human state: freeze-control auto only (a frozen row stays frozen)', async () => {
    routeFetch({ control: 'human-thaw', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[2] as HTMLElement) // 托管
    })
    expect(bodyOf('/api/task-fsm/freeze-control')).toMatchObject({ control: 'auto' })
    expect(urls()).not.toContain('/api/task-fsm/wake')
    expect(urls()).not.toContain('/api/task-fsm/transition')
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('失败必须响亮 (loud inside the menu)', () => {
  it('a refused freeze-control shows 操作失败 + server detail and keeps the menu open', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'active' }))
      if (u === '/api/task-fsm/freeze-control') {
        return { ok: false, status: 409, json: async () => ({ ok: false, detail: 'unknown taskRef' }) } as Response
      }
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 人冻
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('unknown taskRef')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze-control REFUSED status=409'))
    // Menu stays open for a retry (no silent close on failure).
    expect(screen.queryByRole('menu')).not.toBeNull()
    // The chain stopped: no E7 after the refused bit write.
    expect(urls()).not.toContain('/api/task-fsm/transition')
    expect(urls().filter((u) => u.startsWith('/api/task-fsm/session?id='))).toHaveLength(1)
  })

  it('a network failure on wake surfaces loudly too (never quiet)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'frozen', state: 'deferred' }))
      if (u === '/api/task-fsm/freeze-control') return jsonOk({ ok: true, record: {} })
      if (u === '/api/task-fsm/wake') throw new Error('network down')
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 人解
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('network down')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wake FAILED'))
    expect(screen.queryByRole('menu')).not.toBeNull()
  })
})

describe('新鲜度与关闭范围 (2026-11-30 实测返修)', () => {
  it('a pick refreshes the button in place: the glyph flips to the new state (no remount)', async () => {
    // The server truth flips with the bit write; the refresh GET serves it,
    // and the subscription must land it without a row remount (实测 bug:
    // the button kept its mount-time state after a successful switch).
    let spec: ViewSpec = { control: 'human-thaw', mode: 'active' }
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody(spec))
      if (u === '/api/task-fsm/freeze-control') {
        spec = { control: 'auto', mode: 'active' }
        return jsonOk({ ok: true, record: {} })
      }
      return jsonOk({ ok: false, error: `unexpected ${u}` })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().textContent).toContain('☀️')

    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[2] as HTMLElement) // 托管
    })
    await flush()

    expect(screen.queryByRole('menu')).toBeNull()
    // Button shows the fresh state (自动托管 / ⚙️), not the stale 人解.
    await screen.findByRole('button', { name: /^冻结三态控制/ })
    expect(glyph().textContent).toContain('⚙️')
    expect(glyph().getAttribute('aria-label')).toContain('自动托管')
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
  it('a frozen row shows BOTH remaining displays: leading ❄️ mark + the trailing tri button', async () => {
    routeFetch({ control: 'human-freeze', mode: 'frozen', state: 'deferred' })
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
    // 行尾常驻三态按钮 — the merged, single tri-state display.
    expect(glyph().textContent).toContain('🔒')
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
    // 双份注入退役: the retired lamp seat renders no second display.
    expect(container.querySelector('[data-fsm-tri-lamp]')).toBeNull()
    expect(container.querySelector('[data-fsm-tri-state]')).toBeNull()
  })
})

