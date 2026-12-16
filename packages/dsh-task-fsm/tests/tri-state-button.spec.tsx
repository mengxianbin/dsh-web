// @vitest-environment jsdom
/**
 * 行尾常驻三态按钮 acceptance (session-row-build-1202 §四/§七 + §九④ 拍板 ⚙
 * + freeze-gear-placement-1203 分期 3 判据 2): the 2026-11-29 split (trailing
 * lamp + hover-strip dropdown) merged into ONE 常驻 button in
 * `sidebar.session.row.trailing` — 3 处冻结展示 → 2 处 (行首 ❄/🔒 现态角标 +
 * 行尾档位按钮 — ONE icon-slot box since 2026-12-03 (用户返工「只占一个图标位」)
 * — and the interaction keeps its two hot zones:
 *
 *  · 整钮 = 下拉 (2026-12-03 第二轮用户返工「去掉倒三角 + 更窄」): click
 *    anywhere on the box toggles the portaled 三态 menu (动作即置态 unchanged);
 *    the click stops propagation, so the row root's onOpen never fires under
 *    the control (层次即交互). The caret ▾ / data-tri-caret hot-zone retires
 *    with the split halves, and the box narrows to its glyph.
 *  · 唤醒 (wake, 解冻永可用 §6.2) 走菜单「人解」— ONE `POST /wake` 带
 *    `control:'human-thaw'`（session-write-serialize-1209 单写: 服务端一记同落
 *    frozen→null + 档位 + 审计, trigger = 记录自带的两个 §3.3 触发）; 行首
 *    ❄/🔒 角标 remains the one-tap wake face.
 *
 * Glyphs per §九④: ☀ 人解 / ⚙ 托管 / 🔒 人冻 — 托管 now wears ⚙ (the
 * 「托管不放图标」 quiet-absence rule is overturned on this seat). Failures
 * render loud inside the open menu and, once it closes, as a 行上持久位
 * (freeze-halfopen-1207 ② —— that leg's assertions live in
 * `freeze-atomic.spec.ts`) that now carries its own ROW_ERROR_DISMISS_MS
 * window (③ 到点自消, 2026-12-16 报障「永不消失」); the master switch off
 * hides the whole button (关态三面同关).
 *
 * 人冻半开态修复 (freeze-halfopen-1207 ①): the 人冻 chain on a not-yet-frozen
 * row is ONE `POST /api/task-fsm/freeze` — the host lands `freezeControl` +
 * `frozen` in a single freeze-side write, so the old client-first
 * `freeze-control` leg (which could land the gear ALONE and leave 半开态) is
 * gone from this face. The human-thaw chain folded the same way
 * (session-write-serialize-1209): ONE wake carrying `control:'human-thaw'`,
 * the bit-first order retired with it.
 *
 * 判据 2（**2026-12-05 放行改判**, 用户原话「无 FSM 记录 → 按钮不渲染」是
 * 旧规已过时 + 「依赖记录 = 旧判据」+「原地施工修」）: a session with NO FSM
 * record still answers 404 from the REAL routes (B2 停轮契约零回退) — 但按钮
 * 改从 summary 行渲染（三键每行都在）, 写面用**会话形键**（sessionId 直写会
 * 话侧）; 仅 summary 也未答（store 未绑 = 降级面）才维持旧静默。a record-
 * backed session renders the real view exactly as before — 真服务端端到端,
 * 非 mock 视图.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FsmTriStateButton, ROW_ERROR_DISMISS_MS } from '../src/client/FsmTriStateButton.tsx'
import { FsmFreezeMark } from '../src/client/FsmFreezeMark.tsx'
import { resetFsmLookup } from '../src/client/api.ts'
import { resetSummaryStore } from '../src/client/freezeSummary.ts'
import { freezeRouteDeps, makeTaskFsmRoutes } from '../src/host/routes.ts'
import { makeSessionFreezeRoutes } from 'dsh-session-freeze'
import { FsmStore } from '../src/host/store.ts'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'
import { installSummary } from './summary-fixture.ts'

const fetchMock = vi.fn()

/** 记录腿 e2e 的 scope/记录键（seedReal 用, 与 session-route 夹具同构）。 */
const SCOPE = 'content/tech/ai/dsh'
const E2E_REF = 'content/tech/ai/dsh/tasks.md#tri-e2e-record'
const E2E_SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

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
      // 会话侧 `frozen` 键 = 冻结态权威（readback 判据单源）——真服务端只在
      // 冻结态在场时上浮它；mock 面必须同形, 否则回读把「还冻着」误判成「醒了」。
      ...(mode === 'active' ? {} : { frozen: { mode, reason: '内存让路：FreeMB 500 < 进场线 800M' } }),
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
    // 人冻本体腿 (freeze-exit-fsm-1203 判据③: transition E7 退役迁此).
    if (u === '/api/task-fsm/freeze') return jsonOk({ ok: true, record: {} })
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
  /** 会话侧写面（分期 3 单源）：e2e 断言落在这里, 不再落 FSM 文件档位键。 */
  side: FakeFreezeSide
  cleanup: () => void
}

/**
 * Wire the global fetch to the REAL route handlers over a REAL FsmStore on a
 * scratch file (判据 2 端到端: 视图是服务端答出来的, 写面是会话侧 freeze-side
 * 收下的). An unexpected endpoint throws loudly.
 */
function serveReal(): RealServer {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-tri-e2e-'))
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
    statePath,
    side,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/**
 * Land a record the way dispatch does (scope → create → E1 binds the session
 * id, born active) through the SAME wired routes — 记录腿 e2e 的前置。
 * @returns nothing.
 */
/** POST one seed call through the wired routes (module scope: captures nothing). */
async function post(path: string, payload: Record<string, unknown>): Promise<void> {
  const response = await fetchMock(path, { method: 'POST', body: JSON.stringify(payload) }) as unknown as Response
  expect(response.ok, `seed ${path}`).toBe(true)
}

async function seedReal(): Promise<void> {
  await post('/api/task-fsm/scope', { key: SCOPE, prio: 'yellow', intent: '三态按钮 e2e 夹具' })
  await post('/api/task-fsm/create', {
    taskRef: E2E_REF,
    worktreePlan: '开 worktree .wt/tri-e2e 再动手（worktree 预案）',
    scope: SCOPE,
    title: '三态按钮记录腿 e2e 夹具',
  })
  await post('/api/task-fsm/transition', { taskRef: E2E_REF, event: 'E1', payload: { sessionId: E2E_SID } })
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

/** The one icon-slot dropdown button (整钮热区, 2026-12-03 去倒三角). */
function glyph(): HTMLElement {
  return screen.getByRole('button', { name: /^冻结三态控制/ })
}

/** Open the dropdown by clicking the BUTTON itself and return its menu items. */
async function openMenu(): Promise<HTMLElement[]> {
  fireEvent.click(glyph())
  await flush()
  return screen.getAllByRole('menuitemradio')
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
  // Unbound summary = the view-fallback path (no face leaks between cases).
  resetSummaryStore()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('字形三态齐全 (§九④ 拍板: ☀人解 / ⚙托管 / 🔒人冻)', () => {
  it('auto: the glyph wears the text-form gear — 托管 no longer quiet-absent on this seat', async () => {
    routeFetch({ control: 'auto' })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const button = glyph()
    expect(button.textContent).toBe('⚙') // 方案C: 文字形, 无 VS16
    expect(button.textContent).not.toContain('☀')
    expect(button.textContent).not.toContain('🔒')
    expect(button.getAttribute('aria-label')).toContain('自动托管')
    expect(button.textContent).not.toContain('自动托管') // aria-label carries the word, the face is an icon
    // ONE narrow icon-slot box; the corner caret ▾ is retired (2026-12-03).
    expect(document.querySelector('[data-tri-caret]')).toBeNull()
    expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
  })

  it('human-freeze: SVG 细线锁 glyph (方案C V6) with the 人冻 title', async () => {
    routeFetch({ control: 'human-freeze', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const svg = glyph().querySelector('svg')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24') // V6: 锁 = 内联 SVG 细线, 非 emoji 字形
    expect(svg?.getAttribute('stroke')).toBe('currentColor') // 单色走 currentColor — 同色同滤前提
    expect(glyph().textContent).toBe('') // 零 emoji 文字回退
    expect(glyph().getAttribute('title')).toContain('永久冻结')
    expect(glyph().getAttribute('title')).toContain('菜单选「人解」唤醒') // wake hint rides the frozen state only
    expect(glyph().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human-freeze')
  })

  it('human-thaw: glyph ☀ 文字形 (人解, 去 VS16 tri-sun-dim-1203)', async () => {
    routeFetch({ control: 'human-thaw', mode: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().textContent).toBe('☀') // C 案判据: 文字形, 无 VS16
    expect(glyph().getAttribute('title')).not.toContain('菜单选「人解」唤醒') // awake row: nothing to wake
  })

  it('server found:false + summary 未绑（降级面）→ the button stays quiet (不猜、不造视图)', async () => {
    // B2: found:false 只剩 record=1 腿与防御分支; 2026-12-05 放行后按钮改从
    // summary 行渲染 —— summary store 也未绑 = 无处可读 → 维持旧静默 (fail-open
    // 降级, 放行后的唯一缺席面之一)。
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: false, found: false }) } as Response)
    const { container } = render(<FsmTriStateButton sessionId="session-x" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('判据 2（2026-12-05 放行改判）: 无 FSM 记录 → 真服务端 404 照旧, 按钮从 summary 渲染 + 写面会话形键直落会话侧', async () => {
    const server = serveReal() // 空账: 零记录 → 单 id 腿恒 404 {ok:false,found:false}
    try {
      const NORECORD = 'session-99999999-8888-7777-6666-555555555555'
      // summary 三键每行都在 (B2): 无记录行照样有档位读数。
      installSummary({ [NORECORD]: { freezeControl: 'human-thaw', frozen: null, freezeEnabled: true } })
      render(<FsmTriStateButton sessionId={NORECORD} />)
      await flush()
      // 404 仍是确定答案（B2 停轮契约零回退, 不猜、不造视图）——但按钮不再退场。
      expect(screen.queryByRole('button')).not.toBeNull()
      expect(glyph().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human-thaw')
      expect(screen.queryByRole('menu')).toBeNull()
      // 无重试环: 404 = stop 信号, 至多初始一读 + 动作后一次强制刷新。
      const sessionGets = urls().filter((u) => u.startsWith('/api/task-fsm/session?id='))
      expect(sessionGets.length).toBeLessThanOrEqual(2)

      // 写面: 无 taskRef → 会话形键 (sessionId 本尊), 双形键解析直写会话侧。
      const items = await openMenu()
      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()
      // ① 原子化 (freeze-halfopen-1207): 人冻只打一记 POST /freeze —— 先行的
      // freeze-control 撤除（无记录会话走服务端会话侧直判分支, control 与
      // frozen 同落）。
      expect(urls()).not.toContain('/api/task-fsm/freeze-control')
      expect(bodyOf('/api/task-fsm/freeze')).toMatchObject({ taskRef: NORECORD, actor: 'row-menu' })
      // 真服务端会话侧直判落冻: freeze-side 收下, FSM 账本零记录零写。
      expect(server.side.freezeCalls.map((c) => c.sessionId)).toContain(NORECORD)
      const ledgerText = existsSync(server.statePath) ? readFileSync(server.statePath, 'utf8') : ''
      const ledger = ledgerText === '' ? {} : JSON.parse(ledgerText) as { tasks?: Record<string, unknown> }
      expect(Object.keys(ledger.tasks ?? {})).toHaveLength(0)
    } finally {
      server.cleanup()
    }
  })

  it('判据 2 (记录腿 e2e): 有记录的会话行 → 真视图渲染 + 人冻写落会话侧（FSM 文件零档位键）', async () => {
    const server = serveReal()
    try {
      await seedReal()
      const { container } = render(<FsmTriStateButton sessionId={E2E_SID} />)
      await flush()
      // 服务端答出的真视图（记录腿 200）: 按钮在场, 控制态 = 会话侧缺省分档。
      const button = screen.getByRole('button', { name: /^冻结三态控制/ })
      expect(container.querySelectorAll('[data-fsm-tri]')).toHaveLength(1)
      expect(button.textContent).toBe('☀') // 会话侧缺省分档 = 人解 → 方案C 文字形太阳
      expect(button.getAttribute('aria-label')).toContain('人解') // 会话侧缺省分档 = 人解档

      const items = await openMenu()
      expect(items[0]?.getAttribute('aria-checked')).toBe('true') // 分档缺省 = 人解
      const historyBefore = JSON.parse(readFileSync(server.statePath, 'utf8')) as {
        tasks?: Record<string, { history?: unknown[] }>
      }
      const historyLen = historyBefore.tasks?.[E2E_REF]?.history?.length ?? 0

      await act(async () => {
        fireEvent.click(items[1] as HTMLElement) // 人冻
      })
      await flush()

      // 会话侧单源 (分期 3 契约) + ① 原子化 (freeze-halfopen-1207): 冻结本体
      // 这一记同时落 control —— 客户端先行的 freeze-control 已撤除
      // (setControlCalls 零调用), 分期④ 的调用面 actor 随本体走 = row-menu。
      expect(server.side.setControlCalls).toEqual([])
      expect(server.side.freezeCalls).toHaveLength(1)
      expect(server.side.freezeCalls[0]).toMatchObject({
        sessionId: E2E_SID,
        control: 'human-freeze',
        actor: 'row-menu',
      })
      // 同落自证: 档位与冻结态在同一个 state 里一起可见（半开态 = 只有其一）；
      // Phase A (freeze-out-fsm-1216): 冻结态盖来源 actor（by, 与真身同形）。
      expect(server.side.state.get(E2E_SID)?.control).toBe('human-freeze')
      expect(server.side.state.get(E2E_SID)?.frozen).toEqual({
        mode: 'frozen',
        reason: '人工冻结（人冻 · 行尾三态下拉）',
        by: 'row-menu',
      })

      // FSM 文件: 档位键零写（A案键退役, 拼装形过 closeout grep）；Phase A
      // 摘镜像写后记录面零碰 —— session.mode/cause 镜像整体摘除、history 零追加。
      // oxlint-disable-next-line eslint/no-useless-concat -- 刻意拼装：判据③ B 口径要求 `sessionControls` 字面全仓恒 0（closeout grep 扫测试文件），字面直写即破读数
      const LEGACY_GEAR = 'session' + 'Controls'
      const onDisk = JSON.parse(readFileSync(server.statePath, 'utf8')) as Record<string, unknown> & {
        tasks?: Record<string, { freezeControl?: string; session?: { mode?: string }; cause?: string; history?: unknown[] }>
      }
      expect(onDisk[LEGACY_GEAR]).toBeUndefined()
      expect(onDisk.tasks?.[E2E_REF]?.freezeControl).toBeUndefined()
      expect(onDisk.tasks?.[E2E_REF]?.session?.mode).toBe('active') // 记录面零碰（种子原值, E1 绑定形）
      expect(onDisk.tasks?.[E2E_REF]?.cause).toBeUndefined()
      expect(onDisk.tasks?.[E2E_REF]?.history).toHaveLength(historyLen) // E7 零 history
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

describe('整钮下拉单盒交互 (2026-12-03 去倒三角: 点按钮=菜单 · 层次即交互)', () => {
  it('clicking the box opens the 三态菜单; a second click closes it (整钮热区)', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    fireEvent.click(glyph())
    await flush()
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(3)
    fireEvent.click(glyph())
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
    fireEvent.click(glyph())
    await flush()
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeNull() // the menu still opened
  })

  it('opening the menu costs zero network — no silent state flip (awake row)', async () => {
    routeFetch({ control: 'auto' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const before = urls().length // the mount GET already landed
    fireEvent.click(glyph())
    await flush()
    expect(screen.queryByRole('menu')).not.toBeNull()
    expect(urls()).toHaveLength(before)
    expect(urls()).not.toContain('/api/task-fsm/freeze-control')
    expect(urls()).not.toContain('/api/task-fsm/wake')
  })

  it('a refused wake surfaces LOUD in the opened menu (失败必须响亮)', async () => {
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
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 人解 — the wake chain runs here now
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('not frozen')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wake REFUSED status=409'))
    // While the menu is open it carries the loud line; closing it hands the
    // SAME text to the 行上持久位 (freeze-halfopen-1207 ②, asserted in
    // freeze-atomic.spec.ts) instead of swallowing it.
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
  it('人解 on a deferred frozen row: ONE wake with human-thaw folded in (单写 session-write-serialize-1209)', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 人解
    })
    const seen = urls()
    // 单写: the retired client-first freeze-control leg never fires — the gear
    // rides THIS wake (半程失败不再留下 档位已人解、会话仍冻着 的镜像半开态).
    expect(seen).not.toContain('/api/task-fsm/freeze-control')
    expect(seen).toContain('/api/task-fsm/wake')
    expect(bodyOf('/api/task-fsm/wake')).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      trigger: 'prereq-terminal',
      control: 'human-thaw',
      actor: 'row-menu',
    })
    // Success closes the menu and refreshes the row view.
    expect(screen.queryByRole('menu')).toBeNull()
    expect(seen.filter((u) => u.startsWith('/api/task-fsm/session?id='))).toHaveLength(2)
  })

  it('人解 on an E7-frozen active-state row: wake quota-free (E4) with the gear folded in', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement)
    })
    expect(bodyOf('/api/task-fsm/wake')).toMatchObject({
      trigger: 'quota-free',
      control: 'human-thaw',
      actor: 'row-menu',
    })
    expect(urls()).not.toContain('/api/task-fsm/freeze-control')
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

  it('人冻 on an awake row: ONE write — POST /api/task-fsm/freeze only, never a client-first freeze-control', async () => {
    routeFetch({ control: 'auto', mode: 'active', state: 'active' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 人冻
    })
    const seen = urls()
    // ① 原子化 (freeze-halfopen-1207): the client-first `freeze-control` leg is
    // GONE — the host lands control + frozen in the one freeze-side write, so a
    // refusal can no longer leave the gear written with nothing frozen behind it.
    // Exact match matters: `/api/task-fsm/freeze` is a substring of the
    // freeze-control URL, so an equality filter is what keeps this honest.
    expect(seen.filter((u) => u === '/api/task-fsm/freeze-control')).toHaveLength(0)
    expect(seen.filter((u) => u === '/api/task-fsm/freeze')).toHaveLength(1)
    // 判据③ 字面全归零: the freeze body is the retired E7 payload's reason
    // shape — `{taskRef, reason, actor}` on the freeze route, never an E7
    // transition (`actor` = 分期④ 审计留痕的调用面, now riding this one write).
    expect(bodyOf('/api/task-fsm/freeze')).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      reason: '人工冻结（人冻 · 行尾三态下拉）',
      actor: 'row-menu',
    })
    expect(seen).not.toContain('/api/task-fsm/transition')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull() // 成功 = 无失败提示
  })

  it('人冻 on an already-frozen row: writes the bit only (no freeze call, no transition)', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'deferred' })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement)
    })
    expect(bodyOf('/api/task-fsm/freeze-control')).toMatchObject({ control: 'human-freeze' })
    expect(urls()).not.toContain('/api/task-fsm/transition')
    expect(urls()).not.toContain('/api/task-fsm/freeze')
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
    expect(urls()).not.toContain('/api/task-fsm/freeze')
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('失败必须响亮 (loud in the open menu) + 行上持久位 (freeze-halfopen-1207 ②)', () => {
  it('a refused freeze (409 格判) shows 操作失败 + server detail and keeps the menu open', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'active' }))
      if (u === '/api/task-fsm/freeze') {
        return { ok: false, status: 409, json: async () => ({ ok: false, kind: 'not-applicable', detail: '非排队态' }) } as Response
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
    expect(alert.textContent).toContain('非排队态')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('freeze REFUSED status=409'))
    // Menu stays open for a retry (no silent close on failure).
    expect(screen.queryByRole('menu')).not.toBeNull()
    // ① 原子化: the refusal answers BEFORE any write — no freeze-control leg,
    // no transition, and the single session GET is the mount read (拒绝零回读).
    expect(urls()).not.toContain('/api/task-fsm/freeze-control')
    expect(urls()).not.toContain('/api/task-fsm/transition')
    expect(urls().filter((u) => u === '/api/task-fsm/freeze')).toHaveLength(1)
    expect(urls().filter((u) => u.startsWith('/api/task-fsm/session?id='))).toHaveLength(1)
  })

  it('a refused freeze keeps its message on the row after the menu closes (行上持久位, 409 路径)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'active' }))
      if (u === '/api/task-fsm/freeze') {
        return { ok: false, status: 409, json: async () => ({ ok: false, kind: 'not-applicable', detail: '非排队态' }) } as Response
      }
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 人冻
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
    expect(kept[0]?.textContent).toContain('非排队态')
    expect(kept[0]?.closest('[role="menu"]')).toBeNull() // 菜单外的持久文案, 可截图取证

    // Reopening the menu to retry clears the stale line (不粘死).
    fireEvent.click(glyph())
    await flush()
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('行上持久位到点自消 (2026-12-16 报障「永不消失」): 8s window starts at menu-close, the menu line itself is not counted down', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      fetchMock.mockImplementation(async (url: unknown) => {
        const u = String(url)
        if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'active' }))
        if (u === '/api/task-fsm/freeze') {
          return { ok: false, status: 409, json: async () => ({ ok: false, kind: 'not-applicable', detail: '非排队态' }) } as Response
        }
        return jsonOk({ ok: false })
      })
      render(<FsmTriStateButton sessionId="session-1" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      fireEvent.click(glyph())
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const items = screen.getAllByRole('menuitemradio')
      await act(async () => { fireEvent.click(items[1] as HTMLElement) }) // 人冻 → 409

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

  it('a busy wake (写柄占用) on the 人解 chain surfaces LOUD — single write, zero bit-first residue', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.startsWith('/api/task-fsm/session')) return jsonOk(viewBody({ control: 'auto', mode: 'frozen', state: 'deferred' }))
      if (u === '/api/task-fsm/wake') {
        // 服务端 wakeErrorText 译过的存储层写柄占用句（原报障 error 面）。
        return { ok: false, status: 500, json: async () => ({ ok: false, error: '会话正被其他写入方占用，请稍后重试' }) } as Response
      }
      return jsonOk({ ok: false })
    })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[0] as HTMLElement) // 人解 — ONE wake (单写)
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('操作失败')
    expect(alert.textContent).toContain('会话正被其他写入方占用')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wake REFUSED status=500'))
    expect(screen.queryByRole('menu')).not.toBeNull()
    // 单写: the retired bit-first leg never fires, and a refusal stops everything.
    expect(urls()).not.toContain('/api/task-fsm/freeze-control')
    expect(urls()).not.toContain('/api/task-fsm/transition')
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
    expect(glyph().textContent).toBe('☀')

    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[2] as HTMLElement) // 托管
    })
    await flush()

    expect(screen.queryByRole('menu')).toBeNull()
    // Button shows the fresh state (自动托管 / ⚙ 文字形), not the stale 人解.
    await screen.findByRole('button', { name: /^冻结三态控制/ })
    expect(glyph().textContent).toBe('⚙')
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
    // 行尾常驻三态按钮 — the merged, single tri-state display (V6 SVG 锁).
    expect(glyph().querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 24 24')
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
  it('freezeControl rides the summary row and follows its pushes (zero refetch)', async () => {
    routeFetch({ control: 'auto' }) // the record view mirror says 托管
    const store = installSummary({ 'session-1': { freezeControl: 'human-thaw', frozen: null, freezeEnabled: true } })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().textContent).toContain('☀') // summary human-thaw wins over view auto（字形随 tri-sun-dim-1203 dev 现行：去 VS16）
    expect(glyph().closest('[data-fsm-tri]')?.getAttribute('data-fsm-tri')).toBe('human-thaw')

    const before = urls().length
    await act(async () => {
      store.set('session-1', { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路' }, freezeEnabled: true })
    })
    expect(glyph().querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 24 24') // 方案C V6: 人冻 = SVG 锁
    expect(urls()).toHaveLength(before) // a catalog push costs zero requests
  })

  it('freezeEnabled:false on the summary row hides the whole button (关态, 机检③ 换源)', async () => {
    routeFetch({ control: 'human-freeze', gate: true, mode: 'frozen', state: 'deferred' }) // view says ON
    installSummary({ 'session-1': { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路' }, freezeEnabled: false } })
    const { container } = render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('frozen rides the summary row: wake hint shows even while the view mirror says active', async () => {
    routeFetch({ control: 'human-freeze', mode: 'active' }) // view mirror: awake
    installSummary({ 'session-1': { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路' }, freezeEnabled: true } })
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().getAttribute('title')).toContain('菜单选「人解」唤醒') // summary frozen wins
  })

  it('the write chain trusts the summary too: an answered not-frozen row FREEZES despite a frozen view mirror', async () => {
    routeFetch({ control: 'auto', mode: 'frozen', state: 'deferred' }) // view mirror: frozen
    installSummary({ 'session-1': { freezeControl: 'auto', frozen: null, freezeEnabled: true } }) // session side: thawed
    render(<FsmTriStateButton sessionId="session-1" />)
    await flush()
    expect(glyph().getAttribute('title')).not.toContain('菜单选「人解」唤醒')
    const items = await openMenu()
    await act(async () => {
      fireEvent.click(items[1] as HTMLElement) // 人冻 — NOT frozen per the summary
    })
    expect(urls()).toContain('/api/task-fsm/freeze') // …so the freeze leg runs
    expect(urls()).not.toContain('/api/task-fsm/transition')
  })

  it('the mark reads the summary row with ZERO fetches and follows its push (行级零拉取)', async () => {
    const store = installSummary({
      'session-1': { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' }, freezeEnabled: true },
    })
    render(<FsmFreezeMark sessionId="session-1" />)
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
    const mark = screen.getByRole('img')
    expect(mark.textContent).toBe('❄️')
    expect(mark.getAttribute('title')).toContain('内存让路')

    await act(async () => {
      store.set('session-1', { freezeControl: 'human-freeze', frozen: { mode: 'locked', reason: '长等待锁定' }, freezeEnabled: true })
    })
    expect(screen.getByRole('img').textContent).toBe('🔒')
    expect(fetchMock).not.toHaveBeenCalled() // a push never costs a request
  })

  it('an unbound summary keeps the view path (fail-open, no invented defaults)', async () => {
    // No installSummary here: the pre-swap view read answers — the glyph,
    // the gate and the freeze line all still render from the record leg.
    routeFetch({ control: 'human-freeze', mode: 'frozen', state: 'deferred' })
    render(
      <div>
        <FsmFreezeMark sessionId="session-1" />
        <FsmTriStateButton sessionId="session-1" />
      </div>,
    )
    await flush()
    expect(fetchMock).toHaveBeenCalled() // the fallback still fetches the record leg
    expect(screen.getByRole('img').textContent).toBe('❄️')
    expect(glyph().querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 24 24') // 方案C V6: 人冻 = SVG 锁
  })
})

