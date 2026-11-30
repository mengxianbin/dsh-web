// @vitest-environment jsdom
/**
 * 行尾三态下拉 acceptance (freeze-master-switch-1128 返工, 判据源 =
 * session-fd4344b5 L3468「在会话行的【接力按钮】旁加一个【三态下拉按钮】」+
 * 用户 2026-11-29 三态定义四点令): the action-strip dropdown shows only the
 * current-state indicator, its body-portal menu carries icon + name + one
 * line per state, and a pick IS the state switch (动作即置态) — 人解 =
 * freeze-control human-thaw FIRST then wake (no 30s re-freeze window), 人冻 =
 * freeze-control human-freeze FIRST then E7 (active state only), 托管 =
 * freeze-control auto. Failures render loud inside the menu; the master
 * switch off hides both occupants (关态三面同关); the lamp answers 「我改过
 * who」 (托管不放图标 — absence is the third state).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsmTriStateControl } from '../src/client/FsmTriStateControl.tsx'
import { FsmTriStateLamp } from '../src/client/FsmTriStateLamp.tsx'
import { resetFsmLookup } from '../src/client/api.ts'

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

function urls(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url))
}

function bodyOf(url: string): Record<string, unknown> {
  const idx = fetchMock.mock.calls.findIndex(([u]) => String(u) === url)
  expect(idx, `call ${url}`).toBeGreaterThanOrEqual(0)
  const call = fetchMock.mock.calls[idx] as [string, RequestInit]
  return JSON.parse(String(call[1].body)) as Record<string, unknown>
}

/** Open the dropdown and return its menu items (STATES order: 人解/人冻/托管). */
async function openMenu(): Promise<HTMLElement[]> {
  fireEvent.click(screen.getByRole('button', { name: /冻结三态控制/ }))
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

describe('current-state rendering (按钮只显当前态)', () => {
  it('auto: 托管 button shows the ⚙️ icon (三态皆图标, 用户 2026-11-30), lamp stays absent (托管不放图标)', async () => {
    routeFetch({ control: 'auto' })
    const { container } = render(<FsmTriStateControl sessionId="session-1" />)
    await flush()
    const button = screen.getByRole('button', { name: /冻结三态控制: 自动托管/ })
    expect(button.textContent).toContain('⚙️')
    expect(button.textContent).not.toContain('自动托管') // aria-label carries the word, the face is an icon
    expect(button.textContent).not.toContain('☀️')
    expect(button.textContent).not.toContain('🔒')

    const lamp = render(<FsmTriStateLamp sessionId="session-1" />)
    await flush()
    expect(lamp.container.innerHTML).toBe('')
    expect(container.innerHTML).not.toBe('')
  })

  it('human-freeze: button + lamp both show 🔒 with the 人冻 title', async () => {
    routeFetch({ control: 'human-freeze', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateControl sessionId="session-1" />)
    render(<FsmTriStateLamp sessionId="session-1" />)
    await flush()
    expect(screen.getByRole('button', { name: /人冻/ }).textContent).toContain('🔒')
    const img = screen.getByRole('img')
    expect(img.textContent).toBe('🔒')
    expect(img.getAttribute('title')).toContain('永久冻结')
    expect(img.getAttribute('data-fsm-tri-lamp')).toBe('human-freeze')
  })

  it('human-thaw: button + lamp both show ☀️ (人解)', async () => {
    routeFetch({ control: 'human-thaw', mode: 'active' })
    render(<FsmTriStateControl sessionId="session-1" />)
    render(<FsmTriStateLamp sessionId="session-1" />)
    await flush()
    expect(screen.getByRole('button', { name: /人解/ }).textContent).toContain('☀️')
    expect(screen.getByRole('img').textContent).toBe('☀️')
  })

  it('quiet absence: no record → both occupants render nothing', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: false, found: false }) } as Response)
    const a = render(<FsmTriStateControl sessionId="session-x" />)
    const b = render(<FsmTriStateLamp sessionId="session-x" />)
    await flush()
    expect(a.container.innerHTML).toBe('')
    expect(b.container.innerHTML).toBe('')
  })

  it('blank row opts out of the dropdown (the strip serves the archive verb)', async () => {
    routeFetch({ control: 'human-thaw' })
    const { container } = render(<FsmTriStateControl sessionId="session-blank" blank={true} />)
    await flush()
    expect(container.innerHTML).toBe('')
  })

  it('关态 freezeEnabled:false hides BOTH occupants (关态三面同关, 机检③)', async () => {
    routeFetch({ control: 'human-freeze', gate: false, mode: 'frozen', state: 'deferred' })
    const a = render(<FsmTriStateControl sessionId="session-1" />)
    const b = render(<FsmTriStateLamp sessionId="session-1" />)
    await flush()
    expect(a.container.innerHTML).toBe('')
    expect(b.container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
  })
})

describe('menu (清晰度放菜单、不放按钮)', () => {
  it('opens with three states, each with icon + name + one line; current is checked', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    expect(bodyOf('/api/task-fsm/wake')).toMatchObject({ trigger: 'quota-free' })
  })

  it('人解 on an awake row: writes the bit only, never wakes (active行只写位)', async () => {
    routeFetch({ control: 'auto', mode: 'active', state: 'active' })
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
    render(<FsmTriStateControl sessionId="session-1" />)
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
  it('a pick refreshes BOTH occupants in place: button flips to the new state, lamp drops on 托管', async () => {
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
    render(<FsmTriStateControl sessionId="session-1" />)
    render(<FsmTriStateLamp sessionId="session-1" />)
    await flush()
    expect(screen.getByRole('img', { name: /人解/ })).not.toBeNull()

    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[2] as HTMLElement) // 托管
    })
    await flush()

    expect(screen.queryByRole('menu')).toBeNull()
    // Button shows the fresh state (自动托管), not the stale 人解.
    await screen.findByRole('button', { name: /自动托管/ })
    // 托管不放图标: the lamp is gone the same instant.
    expect(screen.queryByRole('img', { name: /人解/ })).toBeNull()
  })

  it('scroll close is anchor-scoped: an unrelated pane scrolling keeps the menu, the row list scrolling closes it', async () => {
    routeFetch({ control: 'auto', mode: 'active' })
    const { container } = render(<FsmTriStateControl sessionId="session-1" />)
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
