// @vitest-environment jsdom
/**
 * 行尾权限钮 = 纯权限写 + 动作路由级原子性 acceptance (row-perm-triaxis-1221,
 * 判据源 = 2026-12-21 用户「采纳 壳灯 A 案」+ Q1「面板权限写纯」裁定): the REAL
 * `/api/session-freeze/*` route handlers over a fake native row face plus the
 * recording freeze-side fixture, driven through the row-end two-light button's
 * gear menu. Two invariants pin here:
 *
 *  ① 动作路由级原子性 (freeze-halfopen-1207 ①, kept at the ROUTE layer):
 *     `/freeze` lands `frozen` + `freezeControl` in ONE freeze-side write and
 *     `/wake` lands `frozen→null` + `control='human'` in ONE write — a refusal
 *     answers BEFORE any write (失败零残留, 宁不同落不半开). The actions left
 *     the button (row-perm-triaxis-1221: they live on the route layer + the
 *     harness row 「…」 menu), so their atomicity is asserted through direct
 *     POSTs below, never through a click.
 *  ② 按钮 = 纯权限写 (Q1 裁定「面板权限写纯」): the gear menu's Managed-freeze
 *     toggle posts ONLY `POST /api/session-freeze/freeze-control`
 *     (`auto` ↔ `human`, actor `row-menu`) — the button NEVER touches
 *     `/freeze` or `/wake` (反向断言在案). Failures stay loud inside the open
 *     menu and pin the self-dismissing 行上持久位 after it closes (② 失败可见
 *     / ③ 到点自消 ROW_ERROR_DISMISS_MS). The menu STAYS OPEN after a toggle
 *     (提案偏离 2026-12-21: two toggles invite consecutive flips; 0.5s
 *     stay-open acceptance pending).
 *
 * 二值化 (row-perm-triaxis-1221): `FreezeControl = auto | human`; legacy
 * `human-freeze` / `human-thaw` still parse on write (read-compat — 外部调用面
 * 不因收窄而 400) and normalize to `human`; every assertion below carries 二值
 * only.
 *
 * The file stays `.ts` and JSX-free (`createElement`, not `<…>`) because 机检 C1
 * pins the exact path `tests/freeze-atomic.spec.ts` — a `.tsx` rename would
 * break the acceptance command itself (L8b 批3d 迁包: 路径原样, 迁的是座位).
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
import { resetManagedMode } from '../src/client/managedMode.ts'
import { resetSummaryStore } from '../src/client/freezeSummary.ts'
import { makeFreezeApiRoutes, type FreezeNativeRow, type FreezeNativeSource } from 'dsh-session-freeze'
import { makeFakeFreezeSide, type FakeFreezeSide } from './freeze-side-fixture.ts'
import { installSummary } from './summary-fixture.ts'

const fetchMock = vi.fn()

const REF = 'content/tech/ai/dsh/tasks.md#freeze-atomic-fixture'
const SID = 'session-11111111-2222-3333-4444-555555555555'
const FREEZE_REASON = '人工冻结'

interface Harness {
  /** 会话侧写面（分期 3 单源）：断言 control / frozen 落没落都落这里。 */
  readonly side: FakeFreezeSide
  readonly cleanup: () => void
}

/** Native row face behind the freeze routes (L8b 批3d: 绑定行 = `extensions.taskRef`). */
let nativeRows = new Map<string, FreezeNativeRow>()

/**
 * One managed-route answer (row-perm-triaxis-1221 轴2): query `{ids}` and
 * write `{ids, mode}` both echo one row per asked id — the button's right
 * light reads the write's echo straight into its cache (no follow-up read).
 * @param body - the parsed POST body.
 * @returns the `results` rows (fixture answers the human type default).
 */
function managedResults(body: Record<string, unknown>): unknown[] {
  const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
  const written = body.mode === 'managed' || body.mode === 'non-managed'
  const mode = body.mode === 'non-managed' ? 'non-managed' : 'managed'
  return ids.map((id) => ({ id, mode, source: written ? 'override' : 'default', sessionType: 'human' }))
}

/**
 * Wire the global fetch to the REAL `/api/session-freeze/*` handlers over a
 * fake native row face (L8b 批3d: the FSM store/routes left this harness —
 * every endpoint here lives in freeze-api), plus the managed route the right
 * light queries (document-relative, no leading slash). An unexpected
 * endpoint throws loudly.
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
    // 轴2 归档权限 (row-perm-triaxis-1221): the button's right light batches
    // its query/write here — answered independently of the freeze routes.
    if (u.startsWith('api/dsh-session-archive/managed')) {
      let body: Record<string, unknown> = {}
      try {
        if (typeof init?.body === 'string') body = JSON.parse(init.body) as Record<string, unknown>
      } catch { /* a malformed body answers an empty id list — never a crash */ }
      return { ok: true, status: 200, json: async () => ({ ok: true, results: managedResults(body) }) } as Response
    }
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

/** The one two-light shell button (整钮热区; aria-label 以 `行尾权限` 开头). */
function glyph(): HTMLElement {
  return screen.getByRole('button', { name: /^行尾权限/ })
}

/** Open the gear menu by clicking the BUTTON itself. */
async function openMenu(): Promise<void> {
  fireEvent.click(glyph())
  await flush()
}

/** The Managed-freeze toggle inside the open menu (zh fallback copy). */
function freezeToggle(): HTMLElement {
  return screen.getByRole('menuitemcheckbox', { name: /冻结托管/ })
}

/** The single mounted failure face (menu line OR 行上持久位 — never both). */
function onlyAlert(): HTMLElement {
  const found = screen.getAllByRole('alert')
  expect(found).toHaveLength(1)
  return found[0] as HTMLElement
}

/** The root span both lights paint on (data-freeze-perm / data-archive-perm). */
function rootFace(): HTMLElement | null {
  return glyph().closest('[data-fsm-tri]')
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
  resetSummaryStore()
  // 轴2 缓存是模块级的: 旧用例答过的 id 会让新挂载不再发 managed 查询 (计数漂移).
  resetManagedMode()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('动作路由级原子性 (freeze-halfopen-1207 ①: 同落 / 同不落 — 动作面 = 路由层)', () => {
  it('/freeze 单写: 200 同落 control=\'human\' + frozen（判据① 格判退役 freeze-gate-retire-1209: 判定只问会话侧; 按钮已不触发此面）', async () => {
    const h = serve()
    try {
      // Given a native row bound to `SID` (记录面随 FSM 死: 无 done/active 态
      // 可问, 格判退役后路由只剩会话侧 409 已冻门)。
      seedNative()
      h.side.state.set(SID, { control: 'auto', frozen: null })

      // When the route is POSTed directly (动作迁路由层 + 他仓行尾「…」菜单).
      const response = await fetchMock('/api/session-freeze/freeze', {
        method: 'POST',
        body: JSON.stringify({ taskRef: SID, reason: FREEZE_REASON, actor: 'row-menu' }),
      }) as unknown as Response

      // Then ONE freeze-side write carries both dims — control lands二值 'human'
      // (row-perm-triaxis-1221; route passes the binary gear into freezeSide.freeze).
      expect(response.status).toBe(200)
      expect(h.side.setControlCalls).toEqual([]) // ① 无第二写: 单写, 没有先行档位腿
      expect(h.side.freezeCalls).toHaveLength(1)
      expect(h.side.freezeCalls[0]).toMatchObject({ sessionId: SID, control: 'human', actor: 'row-menu' })
      expect(h.side.state.get(SID)).toEqual({ control: 'human', frozen: { mode: 'frozen', reason: FREEZE_REASON, by: 'row-menu' } })
      // 读面零写自证 (L8b 批3d): 写面只落会话侧 —— native 绑定行原样。
      expect(nativeRows.get(SID)).toEqual({ id: SID, running: false, archived: false, extensions: { taskRef: REF } })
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
      // 会话侧已冻（冻腿落的单源形态; 二值档位 human）。
      h.side.state.set(SID, { control: 'human', frozen: { mode: 'frozen', reason: FREEZE_REASON } })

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

  it('/wake + control: ONE write lands frozen→null + control=\'human\' + 审计（单写 session-write-serialize-1209; body 仍收 legacy human-thaw 拼写）', async () => {
    const h = serve()
    try {
      seedNative()
      // 托管档 (auto) 被人解 → 二值化落 human (row-perm-triaxis-1221); 用 auto
      // 起点才让「档位真变了」——已是 human 的行 wake 不再动档位、也不记审计。
      h.side.state.set(SID, { control: 'auto', frozen: { mode: 'frozen', reason: FREEZE_REASON } })

      const response = await fetchMock('/api/session-freeze/wake', {
        method: 'POST',
        body: JSON.stringify({ taskRef: REF, trigger: 'quota-free', control: 'human-thaw', actor: 'row-menu' }),
      }) as unknown as Response

      // Then: 一记同落两个维度 —— 没有拆开的 setFrozen 腿（旧 bit-first 链的
      // 半程失败缝就此关死: 档位与冻结态要么同落、要么同不落）。legacy 拼写
      // human-thaw 被路由归一为 human (读兼容, 不 400), 落面二值。
      expect(response.status).toBe(200)
      expect(h.side.setFrozenCalls).toHaveLength(0)
      expect(h.side.wakeCalls).toEqual([{ sessionId: SID, actor: 'row-menu' }])
      expect(h.side.frozenOf(SID)).toBeNull()
      expect(h.side.controlOf(SID)).toBe('human')
      expect(h.side.auditOf(SID).at(-1)).toMatchObject({ who: 'row-menu', from: 'auto', to: 'human' })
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
      h.side.state.set(SID, { control: 'human', frozen: { mode: 'frozen', reason: FREEZE_REASON } })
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
      expect(h.side.controlOf(SID)).toBe('human')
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

describe('行尾权限钮 = 纯权限写 (row-perm-triaxis-1221 Q1: 按钮零 /freeze 零 /wake)', () => {
  it('点冻结托管 (auto→human): 只打 ONE POST /freeze-control, 目录推送后灯与勾翻转, 菜单保持打开, 零 /freeze 零 /wake', async () => {
    const h = serve()
    try {
      // Given a bound row whose summary answers 托管 (auto) + the managed
      // (归档轴) query answered at mount — both lights painted, no neutral.
      seedNative()
      h.side.state.set(SID, { control: 'auto', frozen: null })
      const store = installSummary({ [SID]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()
      expect(rootFace()?.getAttribute('data-freeze-perm')).toBe('auto')
      expect(rootFace()?.getAttribute('data-archive-perm')).toBe('managed')

      // When the Managed-freeze toggle fires (checked → unchecked)
      await openMenu()
      expect(freezeToggle().getAttribute('aria-checked')).toBe('true')
      await act(async () => {
        fireEvent.click(freezeToggle())
      })
      await flush()

      // Then ONE pure-permission write — no /freeze, no /wake, frozen untouched.
      expect(bodyOf('/api/session-freeze/freeze-control')).toEqual({
        taskRef: SID,
        control: 'human',
        actor: 'row-menu', // 分期④ 审计留痕的调用面随本体走
      })
      expect(urls()).not.toContain('/api/session-freeze/freeze') // 动作迁路由层
      expect(urls()).not.toContain('/api/session-freeze/wake')
      expect(h.side.setControlCalls).toEqual([{ key: SID, control: 'human', actor: 'row-menu' }])
      expect(h.side.freezeCalls).toHaveLength(0)
      expect(h.side.wakeCalls).toHaveLength(0)
      expect(h.side.state.get(SID)).toEqual({ control: 'human', frozen: null }) // frozen 维零碰
      expect(screen.queryByRole('alert')).toBeNull() // 成功 = 无失败提示
      expect(screen.getAllByRole('menu')).toHaveLength(1) // 提案偏离: 菜单保持打开
      // 读面零写自证 (L8b 批3d): native 绑定行逐字不动。
      expect(nativeRows.get(SID)).toEqual({ id: SID, running: false, archived: false, extensions: { taskRef: REF } })

      // And the catalog push (B2 读面换源) flips the left light + the check in place.
      await act(async () => {
        store.set(SID, { freezeControl: 'human', frozen: null, freezeEnabled: true })
      })
      expect(rootFace()?.getAttribute('data-freeze-perm')).toBe('human')
      expect(freezeToggle().getAttribute('aria-checked')).toBe('false')
    } finally {
      h.cleanup()
    }
  })

  it('点冻结托管 (human→auto 反向): 只打 freeze-control, 灯与勾翻转, 零 /freeze 零 /wake', async () => {
    const h = serve()
    try {
      // Given a 非托管 (human) row — the other direction of the same toggle.
      seedNative()
      h.side.state.set(SID, { control: 'human', frozen: null })
      const store = installSummary({ [SID]: { freezeControl: 'human', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()
      expect(rootFace()?.getAttribute('data-freeze-perm')).toBe('human')

      await openMenu()
      expect(freezeToggle().getAttribute('aria-checked')).toBe('false') // human = 非托管 = 关
      await act(async () => {
        fireEvent.click(freezeToggle())
      })
      await flush()

      // Then the reverse flip lands as ONE permission write, again zero actions.
      expect(bodyOf('/api/session-freeze/freeze-control')).toEqual({
        taskRef: SID,
        control: 'auto',
        actor: 'row-menu',
      })
      expect(urls()).not.toContain('/api/session-freeze/freeze')
      expect(urls()).not.toContain('/api/session-freeze/wake')
      expect(h.side.setControlCalls).toEqual([{ key: SID, control: 'auto', actor: 'row-menu' }])
      expect(h.side.freezeCalls).toHaveLength(0)
      expect(h.side.wakeCalls).toHaveLength(0)
      expect(h.side.state.get(SID)).toEqual({ control: 'auto', frozen: null })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getAllByRole('menu')).toHaveLength(1) // 菜单保持打开

      await act(async () => {
        store.set(SID, { freezeControl: 'auto', frozen: null, freezeEnabled: true })
      })
      expect(rootFace()?.getAttribute('data-freeze-perm')).toBe('auto')
      expect(freezeToggle().getAttribute('aria-checked')).toBe('true')
    } finally {
      h.cleanup()
    }
  })

  it('freeze-control 被拒 → 菜单内响亮 + 关菜单后行上持久 + 重开即清 (② 失败可见骨架, 触发源 = 纯权限写被拒)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = serve()
    try {
      seedNative()
      // Given a loud freeze-side refusal on the permission write itself (the
      // route answers 500 before touching any state — 失败零残留).
      h.side.state.set(SID, { control: 'auto', frozen: null })
      h.side.failNext = `session "${SID}" is already owned by an active write handle`
      installSummary({ [SID]: { freezeControl: 'auto', frozen: null, freezeEnabled: true } })
      render(createElement(FsmTriStateButton, { sessionId: SID }))
      await flush()

      // When the Managed-freeze toggle fires and the write is refused
      await openMenu()
      await act(async () => {
        fireEvent.click(freezeToggle())
      })
      await flush()

      // Then the failure sits LOUD inside the still-open menu.
      expect(urls()).toContain('/api/session-freeze/freeze-control') // 尝试过, 被拒
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      expect(onlyAlert().textContent).toContain('操作失败')
      expect(onlyAlert().textContent).toContain('already owned by an active write handle')
      // 反向断言: 拒绝发生在权限写, 动作面零调用; 失败零残留 (state 未动)。
      expect(urls()).not.toContain('/api/session-freeze/freeze')
      expect(urls()).not.toContain('/api/session-freeze/wake')
      expect(h.side.state.get(SID)).toEqual({ control: 'auto', frozen: null })

      // When the dropdown closes (outside press), Then the SAME line persists on the row.
      fireEvent.mouseDown(document.body)
      await flush()
      expect(screen.queryByRole('menu')).toBeNull()
      const kept = onlyAlert()
      expect(kept.textContent).toContain('操作失败')
      expect(kept.textContent).toContain('already owned by an active write handle')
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
