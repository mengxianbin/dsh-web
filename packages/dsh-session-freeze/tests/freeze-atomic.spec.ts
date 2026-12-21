// @vitest-environment jsdom
/**
 * 人冻半开态修复 acceptance (freeze-halfopen-1207 ①原子化 + ②失败可见): the REAL
 * `/api/session-freeze/*` route handlers over a fake native row face plus the
 * recording freeze-side fixture, driven through the row's own 行尾三态下拉.
 * Every case pins the invariant the old two-call chain broke —— `freezeControl`
 * and `frozen` land TOGETHER or NOT AT ALL (宁不同落不半开), a refusal leaves
 * ZERO residue, and the failure face survives closing the dropdown (可截图取证).
 *
 * Red→green: on the pre-fix client each leg below is red — the gear was
 * written by a client-first `POST /freeze-control` BEFORE the 409 arrived, the
 * message died with the menu, and a half-open row's 人冻 pick was a silent
 * no-op (`next === current` returned with zero network).
 *
 * The file stays `.ts` and JSX-free (`createElement`, not `<…>`) because 机检 C1
 * pins the exact path `tests/freeze-atomic.spec.ts` — a `.tsx` rename would
 * break the acceptance command itself (L8b 批3d 迁包: 路径原样, 迁的是座位).
 *
 * freeze-gate-retire-1209 (格判退役) then L8b 批3d (FSM 整包下线) re-judged the
 * cases below: the route consults NOTHING but the session-side 409 door — the
 * record face (done/active cells, E7 table, FSM ledger) died with the FSM file,
 * so the fixtures bind through the native row's `extensions.taskRef` instead
 * (判据源 = ask `retire-e7-gate`「全退」+ ask-l8b-1 甲).
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user
 * role exists for a loopback route contract (bdd-title would be fiction).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FsmTriStateButton } from '../src/client/FsmTriStateButton.tsx'
import { resetFsmLookup } from '../src/client/api.ts'
import { resetSummaryStore } from '../src/client/freezeSummary.ts'
import { makeFreezeApiRoutes, type FreezeNativeRow, type FreezeNativeSource } from 'dsh-session-freeze'
import { makeFakeFreezeSide, type FakeFreezeSide } from '../../dsh-task-fsm/tests/freeze-side-fixture.ts'
import { installSummary } from './summary-fixture.ts'

const fetchMock = vi.fn()

const REF = 'content/tech/ai/dsh/tasks.md#freeze-atomic-fixture'
const SID = 'session-11111111-2222-3333-4444-555555555555'
const FREEZE_REASON = '人工冻结（人冻 · 行尾三态下拉）'

interface Harness {
  /** 会话侧写面（分期 3 单源）：断言 control / frozen 落没落都落这里。 */
  readonly side: FakeFreezeSide
  readonly cleanup: () => void
}

/** Native row face behind the freeze routes (L8b 批3d: 绑定行 = `extensions.taskRef`). */
let nativeRows = new Map<string, FreezeNativeRow>()

/**
 * Wire the global fetch to the REAL `/api/session-freeze/*` handlers over a
 * fake native row face (L8b 批3d: the FSM store/routes left this harness —
 * every endpoint here lives in freeze-api). An unexpected endpoint throws
 * loudly.
 * @returns the harness (side + teardown).
 */
function serve(): Harness {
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
 * Land the bound native row the way dispatch does (L8b 批3d: the old scope →
 * create → E1 seed died with the FSM file — the binding lives on the row's
 * `extensions.taskRef`, which is also what the record-form key resolves
 * through).
 * @returns nothing.
 */
function seedNative(): void {
  nativeRows.set(SID, {
    id: SID,
    running: false,
    archived: false,
    extensions: { taskRef: REF },
  })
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
  it('绑定行点人冻 → 200 同落 control + frozen（判据① 格判退役 freeze-gate-retire-1209: 判定只问会话侧）', async () => {
    const h = serve()
    try {
      // Given a native row bound to `SID` (记录面随 FSM 死: 无 done/active 态
      // 可问, 格判退役后路由只剩会话侧 409 已冻门)。
      seedNative()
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
      // L8b 批3d: 键 = sessionId 会话形直传（body 键面 taskRef 保留, 旧调用方同形）。
      expect(bodyOf('/api/session-freeze/freeze')).toEqual({
        taskRef: SID,
        reason: FREEZE_REASON,
        actor: 'row-menu', // 分期④ 审计留痕的调用面随本体走
      })
      expect(urls()).not.toContain('/api/session-freeze/freeze-control') // ① 客户端先行档位写已撤除
      expect(h.side.setControlCalls).toEqual([])
      expect(h.side.freezeCalls).toHaveLength(1)
      expect(h.side.freezeCalls[0]).toMatchObject({ sessionId: SID, control: 'human-freeze', actor: 'row-menu' })
      expect(h.side.state.get(SID)?.control).toBe('human-freeze')
      expect(h.side.state.get(SID)?.frozen).toEqual({ mode: 'frozen', reason: FREEZE_REASON, by: 'row-menu' })
      expect(screen.queryByRole('alert')).toBeNull() // 成功 = 无失败提示
      expect(screen.queryByRole('menu')).toBeNull() // 成功关菜单
      // 读面零写自证 (L8b 批3d): 写面只落会话侧 —— native 绑定行原样, FSM
      // 文件/记录面无物可断（closeout grep 的 legacy 键字面仍恒 0）。
      expect(nativeRows.get(SID)).toEqual({ id: SID, running: false, archived: false, extensions: { taskRef: REF } })
    } finally {
      h.cleanup()
    }
  })

  it('半开态（档位 human-freeze 已落、没冻着）点人冻不再静默 no-op — 照样打 POST /freeze 并成功同落', async () => {
    const h = serve()
    try {
      // Given the reported incident's shape: gear says 人冻, session is NOT
      // frozen (the shape that used to 409 on the retired gate).
      seedNative()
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

      // Then the pick RETRIES the freeze and LANDS it (格判退役: 已冻之外不再有第二道门).
      expect(urls().filter((u) => u === '/api/session-freeze/freeze')).toHaveLength(1)
      expect(h.side.freezeCalls).toHaveLength(1)
      expect(h.side.freezeCalls[0]).toMatchObject({ sessionId: SID, control: 'human-freeze', actor: 'row-menu' })
      expect(h.side.state.get(SID)?.control).toBe('human-freeze')
      expect(h.side.state.get(SID)?.frozen).toEqual({ mode: 'frozen', reason: FREEZE_REASON, by: 'row-menu' })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('409 失败提示关掉菜单后仍在行上 (② 行上持久位); 重开菜单即清, 不粘死', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = serve()
    try {
      seedNative()
      // 格判退役 + 批3d 后这条链上剩下的响亮拒绝 = 会话侧已冻再冻（409 already
      // frozen）: 服务端真冻着、读面却说没冻 —— 取样口换源, 失败可见判据②不变。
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

  it('/wake（记录形 taskRef 经 native 解析）: 冻着 → 200 会话侧单源清冻（判据② 格判退役 freeze-gate-retire-1209）', async () => {
    const h = serve()
    try {
      seedNative() // REF 记录形 key → native 绑定行 → SID（双形键解析的记录形分支）
      const before = nativeRows.get(SID)
      expect(before?.extensions.taskRef).toBe(REF)
      // 会话侧已冻（冻腿落的单源形态）。
      h.side.state.set(SID, { control: 'human-freeze', frozen: { mode: 'frozen', reason: FREEZE_REASON } })

      const response = await fetchMock('/api/session-freeze/wake', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, trigger: 'quota-free' }),
      }) as unknown as Response

      // Then the wake answers on the session-side question alone (冻着才许醒),
      // and the record-form key resolved to the bound session id (裁定 B 双形键).
      expect(response.status).toBe(200)
      const payload = await response.json() as { ok: boolean; woke: boolean; sessionId: string }
      expect(payload).toMatchObject({ ok: true, woke: true, sessionId: SID })
      expect(h.side.setFrozenCalls).toEqual([{ sessionId: SID, frozen: null }])
      expect(h.side.frozenOf(SID)).toBeNull()
      // 记录面断言随 FSM 死: 读面只读 —— native 绑定行逐字不动（醒腿零写行）。
      expect(nativeRows.get(SID)).toEqual(before)
    } finally {
      h.cleanup()
    }
  })

  it('/wake + control human-thaw: ONE write lands frozen→null + 档位 + 审计（单写 session-write-serialize-1209）', async () => {
    const h = serve()
    try {
      seedNative()
      h.side.state.set(SID, { control: 'human-freeze', frozen: { mode: 'frozen', reason: FREEZE_REASON } })

      const response = await fetchMock('/api/session-freeze/wake', {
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
      // 写面单源 (L8b 批3d): 只有会话侧一记, native 行零碰。
      expect(nativeRows.get(SID)?.extensions.taskRef).toBe(REF)
    } finally {
      h.cleanup()
    }
  })

  it('/wake busy (写柄占用原样抛错) → 500 一句中文 + 路由响亮留痕（错误面 session-write-serialize-1209）', async () => {
    const h = serve()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      seedNative()
      h.side.state.set(SID, { control: 'human-freeze', frozen: { mode: 'frozen', reason: FREEZE_REASON } })
      // 存储层原样抛错的形态（attach 期写柄占用窗 = 报障原话的裸英文 error 面）。
      h.side.wake = () => Promise.reject(new Error(`session "${SID}" is already owned by an active write handle`))

      const response = await fetchMock('/api/session-freeze/wake', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, trigger: 'quota-free', control: 'human-thaw', actor: 'row-menu' }),
      }) as unknown as Response

      expect(response.status).toBe(500)
      const payload = await response.json() as { ok: boolean; error?: string }
      expect(payload.ok).toBe(false)
      // UI 一句中文（writeErrorText）, 不再是裸英文 storage 句。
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
      seedNative()
      h.side.state.set(SID, { control: 'auto', frozen: null })
      // 存储层原样抛错的形态（attach 期写柄占用窗）。
      h.side.freeze = () => Promise.reject(new Error(`session "${SID}" is already owned by an active write handle`))

      const response = await fetchMock('/api/session-freeze/freeze', {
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
