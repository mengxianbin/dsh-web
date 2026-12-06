// @vitest-environment jsdom
/**
 * Frozen-open acceptance (frozen-open-1123, design §3.5 点开形态): opening a
 * frozen/locked session elects a true read-only snapshot — the takeover
 * card takes no text input (no input/textarea/select/contenteditable) and,
 * since the 2026-11-29 行尾三态返工 (判据源 = session-fd4344b5 L3468 + 用户
 * 四点令), carries ZERO action buttons: every human state action lives in the
 * row-end three-state gear button (tri-state-button.spec.tsx), and the card
 * keeps only the info + pointer lines. It carries the freeze notice + state
 * snapshot + wake triggers, and the publish bridge drives it through the
 * pending-interaction channel ahead of the ask card.
 * The non-frozen half of the acceptance is selector null + retirement
 * silence: a plain session elects nothing and renders exactly as before.
 *
 * freeze-exit-fsm-1203 分期 3 (§6.7.3 ⑩d): the publish bridge reads the
 * session-list summary rows (a push, no fetch) and the 5 s FsmFrozenWatcher
 * poll + its overlay seat are RETIRED — this file's retirement block pins
 * both halves (module gone, apply starts zero timers, no overlay seat).
 */
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.ts'
import { FsmFrozenComposer, type FsmFrozenMatch } from '../src/client/FsmFrozenComposer.tsx'
import {
  FROZEN_KIND,
  FROZEN_PRECEDENCE,
  FROZEN_PRIORITY,
  selectFrozenReadonly,
  type FrozenReadonlyInteraction,
} from '../src/client/frozenOpen.ts'
import { lookupFsmView, refreshFsmView, resetFsmLookup } from '../src/client/api.ts'
import { resetSummaryStore } from '../src/client/freezeSummary.ts'
import { installSummary } from './summary-fixture.ts'

const fetchMock = vi.fn()

function jsonOk(body: unknown): Response {
  return { ok: true, json: async () => body } as Response
}

function sessionView(mode: 'active' | 'frozen' | 'locked', reason = '等前置：#hibernate-wake-1122 未终态') {
  return {
    ok: true,
    found: true,
    view: {
      taskRef: 'content/tech/ai/dsh/tasks.md#demo',
      state: mode === 'active' ? 'active' : 'deferred',
      queue:
        mode === 'active'
          ? { tier: 'none', reason: 'idle', label: '不入', example: '进行中' }
          : { tier: 'yellow', reason: 'prereq-unruled', label: '黄', example: '缺前置未裁' },
      ...(mode === 'active' ? {} : { session: { id: 'session-1', mode, reason } }),
      subreasons: {
        what: '等前置：前置任务未终态/未裁定',
        why: mode === 'active' ? '进行中' : '黄档：缺前置未裁',
        who: '人',
        next: '前置终态到达即解冻续跑',
      },
      pendingAck: false,
    },
  }
}

/** Structural stand-in for the uiSession pending-interaction service. */
function makeUiSession() {
  const state = {
    precedence: undefined as ((interaction: FrozenReadonlyInteraction) => number) | undefined,
    live: new Map<string, FrozenReadonlyInteraction>(),
    publishCount: 0,
    released: [] as string[],
  }
  const face = {
    registerPendingInteraction(precedence: (interaction: FrozenReadonlyInteraction) => number) {
      state.precedence = precedence
      return (interaction: FrozenReadonlyInteraction, _delegate: () => Promise<void>) => {
        state.publishCount += 1
        state.live.set(interaction.key, interaction)
        return () => {
          state.released.push(interaction.key)
          state.live.delete(interaction.key)
        }
      }
    },
  }
  return { face, state }
}

interface CapturedRegistration {
  name: string
  id?: string
  priority?: number
  order?: number
  select?: (owner: unknown) => unknown
  inject?: (arg: string) => unknown
}

function applyWith(uiSession?: ReturnType<typeof makeUiSession>): CapturedRegistration[] {
  const registrations: CapturedRegistration[] = []
  const ctx = {
    effect: (fn: () => unknown) => {
      fn()
      return () => {}
    },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
    },
    slots: {
      inject: (_name: string, factory: () => unknown) => {
        factory()
        return () => {}
      },
      register: (options: Record<string, unknown>) => {
        registrations.push({ ...options, name: String(options.name) } as CapturedRegistration)
        return () => {}
      },
    },
    get: (name: string) => (name === 'uiSession' ? uiSession?.face : undefined),
  }
  apply(ctx as never)
  return registrations
}

function frozenInteraction(overrides: Partial<FrozenReadonlyInteraction> = {}): FrozenReadonlyInteraction {
  return {
    key: 'frozen:session-1#0',
    kind: FROZEN_KIND,
    sessionId: 'session-1',
    mode: 'frozen',
    reason: '等前置：#hibernate-wake-1122 未终态',
    ...overrides,
  }
}

/** Warm the page cache for session-1 with one fetched view. */
async function warmView(mode: 'frozen' | 'locked'): Promise<void> {
  fetchMock.mockResolvedValue(jsonOk(sessionView(mode)))
  await lookupFsmView('session-1')
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetFsmLookup()
  // Unbound summary = the view-fallback path (and no leaked face between cases).
  resetSummaryStore()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('seat registration (apply)', () => {
  it('seats the composer takeover at -20 and NO overlay watcher (watcher 退役, §6.7.3 ⑩d)', () => {
    const registrations = applyWith()
    const composer = registrations.find((r) => r.name === 'conversation.composer')
    expect(composer).toBeDefined()
    expect(composer?.priority).toBe(FROZEN_PRIORITY)
    expect(composer?.priority).toBe(-20) // precedes subagent -10 / question 0 / approval 1
    expect(typeof composer?.select).toBe('function')
    // The freshness watcher's seat is gone: no overlay registration, no
    // WATCHER_ID occupant — the summary push carries every later transition.
    expect(registrations.some((r) => r.name === 'conversation.input.overlay')).toBe(false)
    expect(registrations.some((r) => r.id === 'task-fsm-frozen-watcher')).toBe(false)
  })

  it('registers without the uiSession service (quiet degradation, no throw)', () => {
    expect(() => applyWith(undefined)).not.toThrow()
  })
})

describe('chain selector (pure function of the owner currency)', () => {
  it('elects the readonly card for a published frozen interaction', () => {
    expect(selectFrozenReadonly({ sessionId: 'session-1', pendingInteraction: frozenInteraction() })).toEqual({
      sessionId: 'session-1',
      mode: 'frozen',
      reason: '等前置：#hibernate-wake-1122 未终态',
    })
    expect(
      selectFrozenReadonly({ sessionId: 'session-1', pendingInteraction: frozenInteraction({ mode: 'locked', reason: '长等待锁定' }) }),
    ).toEqual({ sessionId: 'session-1', mode: 'locked', reason: '长等待锁定' })
  })

  it('declines everything else — non-frozen sessions elect nothing (regression green)', () => {
    expect(selectFrozenReadonly({ sessionId: 'session-1', pendingInteraction: undefined })).toBeNull()
    expect(selectFrozenReadonly({ sessionId: 'session-1' })).toBeNull()
    // Other domains' interactions (ask card / approval) never elect this entry.
    expect(selectFrozenReadonly({ sessionId: 'session-1', pendingInteraction: { kind: 'question' } })).toBeNull()
    expect(selectFrozenReadonly({ sessionId: 'session-1', pendingInteraction: { kind: 'approval' } })).toBeNull()
    // A frozen state without a bound session cannot take over a composer.
    expect(selectFrozenReadonly({ pendingInteraction: frozenInteraction() })).toBeNull()
  })

  it('uses only the owner currency (same input, same output — contract purity)', () => {
    const owner = { sessionId: 'session-1', session: { anything: true }, pendingInteraction: frozenInteraction() }
    expect(selectFrozenReadonly(owner)).toEqual(selectFrozenReadonly(owner))
  })
})

describe('publish bridge (react path: view fetch → pending interaction)', () => {
  it('publishes on a frozen view, releases on wake, and re-keys a re-freeze', async () => {
    const ui = makeUiSession()
    applyWith(ui)
    expect(ui.state.publishCount).toBe(0)

    fetchMock.mockResolvedValue(jsonOk(sessionView('frozen')))
    await refreshFsmView('session-1')
    expect(ui.state.publishCount).toBe(1)
    const first = [...ui.state.live.values()][0]
    expect(first?.kind).toBe(FROZEN_KIND)
    expect(first?.sessionId).toBe('session-1')
    expect(first?.mode).toBe('frozen')

    // Precedence beats the ask card's plan-review (2) / question (1) / approval (0),
    // so the session-status winner is this face while frozen — their selectors decline.
    expect(ui.state.precedence?.(first as FrozenReadonlyInteraction)).toBe(FROZEN_PRECEDENCE)
    expect(FROZEN_PRECEDENCE).toBeGreaterThan(2)

    // Wake: the active view releases the interaction (composer comes back).
    fetchMock.mockResolvedValue(jsonOk(sessionView('active')))
    await refreshFsmView('session-1')
    expect(ui.state.live.size).toBe(0)
    expect(ui.state.released).toHaveLength(1)

    // Re-freeze publishes under a NEW key (the pending-slot replacement contract).
    fetchMock.mockResolvedValue(jsonOk(sessionView('frozen')))
    await refreshFsmView('session-1')
    expect(ui.state.publishCount).toBe(2)
    const second = [...ui.state.live.values()][0]
    expect(second?.key).not.toBe(first?.key)
  })

  it('ignores a failed fetch (last known state stays — fail-safe, no thaw)', async () => {
    const ui = makeUiSession()
    applyWith(ui)
    fetchMock.mockResolvedValue(jsonOk(sessionView('frozen')))
    await refreshFsmView('session-1')
    expect(ui.state.live.size).toBe(1)

    fetchMock.mockRejectedValue(new Error('transient'))
    await refreshFsmView('session-1')
    expect(ui.state.live.size).toBe(1) // still frozen: a 5xx/network blip never clears
  })

  it('catches up on a view that resolved before wiring (warm cache)', async () => {
    fetchMock.mockResolvedValue(jsonOk(sessionView('frozen')))
    await lookupFsmView('session-1') // warms the cache with no subscriber yet
    const ui = makeUiSession()
    applyWith(ui)
    expect(ui.state.publishCount).toBe(1)
    expect([...ui.state.live.values()][0]?.mode).toBe('frozen')
  })
})

// freeze-exit-fsm-1203 分期 3 · §6.7.3 ⑩d: the bridge's primary source is
// the session-list summary row — a catalog push, ZERO fetches — with the
// view path above kept as the fail-open fallback for a deployment without
// the summary store.
describe('publish bridge (summary push: session-list projection → pending interaction)', () => {
  const FROZEN_ROW = { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '等前置：#hibernate-wake-1122 未终态' }, freezeEnabled: true }

  it('publishes from a summary row without any fetch, releases when the row clears, re-keys a re-freeze', () => {
    const ui = makeUiSession()
    applyWith(ui)
    expect(ui.state.publishCount).toBe(0)
    const store = installSummary()

    // A push lands the frozen row: publish WITHOUT a single request.
    store.set('session-1', FROZEN_ROW)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(ui.state.publishCount).toBe(1)
    const first = [...ui.state.live.values()][0]
    expect(first?.kind).toBe(FROZEN_KIND)
    expect(first?.sessionId).toBe('session-1')
    expect(first?.mode).toBe('frozen')
    expect(first?.reason).toBe('等前置：#hibernate-wake-1122 未终态')
    expect(ui.state.precedence?.(first as FrozenReadonlyInteraction)).toBe(FROZEN_PRECEDENCE)

    // A `frozen: null` push (thawed session-side) releases the takeover.
    store.set('session-1', { ...FROZEN_ROW, frozen: null })
    expect(ui.state.live.size).toBe(0)
    expect(ui.state.released).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()

    // Re-freeze publishes under a NEW key (the pending-slot replacement contract).
    store.set('session-1', FROZEN_ROW)
    expect(ui.state.publishCount).toBe(2)
    const second = [...ui.state.live.values()][0]
    expect(second?.key).not.toBe(first?.key)
  })

  it('re-keys a frozen↔locked mode change and ignores a same-mode reason refresh', () => {
    const ui = makeUiSession()
    applyWith(ui)
    const store = installSummary({ 'session-1': FROZEN_ROW })
    expect(ui.state.publishCount).toBe(1)

    store.set('session-1', { ...FROZEN_ROW, frozen: { mode: 'locked', reason: '长等待锁定' } })
    expect(ui.state.publishCount).toBe(2)
    expect([...ui.state.live.values()][0]?.mode).toBe('locked')

    // Same mode, new reason: the reason rides the read (the panel reads it
    // live) — no republish flicker, no new key.
    store.set('session-1', { ...FROZEN_ROW, frozen: { mode: 'locked', reason: '长等待锁定 · 更新' } })
    expect(ui.state.publishCount).toBe(2)
    expect(ui.state.live.size).toBe(1)
  })

  it('catches up on summary rows that landed before wiring (warm store, zero fetch)', () => {
    installSummary({ 'session-1': FROZEN_ROW }) // rows exist before apply runs
    const ui = makeUiSession()
    applyWith(ui)
    expect(ui.state.publishCount).toBe(1)
    expect([...ui.state.live.values()][0]?.mode).toBe('frozen')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('drops a vanished row through the release leg (no stranded takeover)', () => {
    const ui = makeUiSession()
    applyWith(ui)
    const store = installSummary({ 'session-1': FROZEN_ROW })
    expect(ui.state.live.size).toBe(1)

    store.drop('session-1')
    expect(ui.state.live.size).toBe(0)
    expect(ui.state.released).toHaveLength(1)
  })
})

describe('FsmFrozenComposer (打不进字: the readonly snapshot card)', () => {
  it('renders the freeze notice, reason, state snapshot and wake triggers', async () => {
    await warmView('frozen')
    const match: FsmFrozenMatch = { sessionId: 'session-1', mode: 'frozen', reason: '等前置：#hibernate-wake-1122 未终态' }
    render(<FsmFrozenComposer matched={match} />)
    const card = screen.getByRole('status')
    expect(card.textContent).toContain('只读快照')
    expect(card.textContent).toContain('等前置：#hibernate-wake-1122 未终态')
    expect(card.textContent).toContain('任务状态')
    expect(card.textContent).toContain('两触发')
    for (const label of ['等什么', '为什么', '谁', '下一步']) {
      expect(card.textContent, label).toContain(label)
    }
  })

  it('takes no text input and carries zero action buttons (2026-11-29 行尾三态返工)', async () => {
    await warmView('frozen')
    const match: FsmFrozenMatch = { sessionId: 'session-1', mode: 'frozen', reason: '等前置' }
    const { container } = render(<FsmFrozenComposer matched={match} />)
    // Read-only half: no typing surface anywhere on the card.
    expect(container.querySelector('input, textarea, select, [contenteditable="true"]')).toBeNull()
    // 返工 (判据源 = session-fd4344b5 L3468 行尾下拉 + 2026-11-29 四点令):
    // every human state action moved to the row-end three-state dropdown —
    // the card carries ZERO buttons (one question, one control surface).
    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /解冻/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /人冻/ })).toBeNull()
    // Pointer line to the row-end control (动作即置态 lives there).
    expect(screen.getByText(/三态下拉/)).toBeDefined()
  })

  it('shows the locked variant mark for a locked session', async () => {
    await warmView('locked')
    const match: FsmFrozenMatch = { sessionId: 'session-1', mode: 'locked', reason: '长等待锁定' }
    render(<FsmFrozenComposer matched={match} />)
    expect(screen.getByRole('status').textContent).toContain('🔒')
    expect(screen.getByRole('status').getAttribute('data-fsm-frozen-mode')).toBe('locked')
  })

  it('still renders the notice when the view cache is cold (interaction alone suffices)', () => {
    const match: FsmFrozenMatch = { sessionId: 'session-cold', mode: 'frozen', reason: '排队位：等待开工核验' }
    render(<FsmFrozenComposer matched={match} />)
    const card = screen.getByRole('status')
    expect(card.textContent).toContain('只读快照')
    expect(card.textContent).toContain('排队位：等待开工核验')
    // No view → no taskRef → no pointer line (the lines ride with the view).
    expect(screen.queryByRole('button')).toBeNull()
  })
})

// freeze-master-switch-1128 分期3: one key, three faces 同开同关. The host
// projects `freezeEnabled` on the session view (the client has no config
// channel); false = the info + pointer lines do not render — 0 动作 0 指引
// on the card — while the readonly snapshot itself stays (it is not gated).
describe('freeze master switch on the card (分期3: 总闸)', () => {
  const match: FsmFrozenMatch = { sessionId: 'session-1', mode: 'frozen', reason: '等前置：#hibernate-wake-1122 未终态' }

  it('关态 freezeEnabled:false hides the pointer lines (0动作 0 指引)', async () => {
    const base = sessionView('frozen')
    fetchMock.mockResolvedValue(jsonOk({ ...base, view: { ...base.view, freezeEnabled: false } }))
    await lookupFsmView('session-1')
    render(<FsmFrozenComposer matched={match} />)
    // No buttons ever (返工), and the gated info + pointer lines stay out too.
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText('唤醒：前置终态到达 / 配额空（两触发自动解冻）')).toBeNull()
    expect(screen.queryByText(/三态下拉/)).toBeNull()
    // The readonly card is not gated — the snapshot still renders.
    expect(screen.getByRole('status').textContent).toContain('会话已冻结')
  })

  it('开态 freezeEnabled:true keeps both lines (same key, opposite face)', async () => {
    const base = sessionView('frozen')
    fetchMock.mockResolvedValue(jsonOk({ ...base, view: { ...base.view, freezeEnabled: true } }))
    await lookupFsmView('session-1')
    render(<FsmFrozenComposer matched={match} />)
    expect(screen.queryByRole('button')).toBeNull() // 返工: actions live row-end
    expect(screen.getByText('唤醒：前置终态到达 / 配额空（两触发自动解冻）')).toBeDefined()
    expect(screen.getByText(/三态下拉/)).toBeDefined()
  })

  // freeze-exit-fsm-1203 分期 3 · §6.7.3 ⑩c: the same two answers read off
  // the summary row instead — 语义不变, 数据源换 (the view keeps the fallback).
  it('关态/原因 ride the summary row too (总闸换源: summary freezeEnabled + frozen reason)', async () => {
    const base = sessionView('frozen')
    // The view says the switch is OPEN and carries its own mirror reason —
    // the summary row answers differently and must win.
    fetchMock.mockResolvedValue(jsonOk({ ...base, view: { ...base.view, freezeEnabled: true } }))
    await lookupFsmView('session-1')
    installSummary({
      'session-1': { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路：FreeMB 500 < 进场线 800M' }, freezeEnabled: false },
    })
    render(<FsmFrozenComposer matched={match} />)
    // 关态 from the summary: 0 指引 on the card, even though the view said open.
    expect(screen.queryByText('唤醒：前置终态到达 / 配额空（两触发自动解冻）')).toBeNull()
    expect(screen.queryByText(/三态下拉/)).toBeNull()
    // The reason line reads the summary row's frozen reason, not the view mirror.
    expect(screen.getByText(/内存让路：FreeMB 500 < 进场线 800M/)).toBeDefined()
    // The readonly card itself is not gated — the snapshot still renders.
    expect(screen.getByRole('status').textContent).toContain('会话已冻结')
  })
})

// freeze-exit-fsm-1203 分期 3 · §6.7.3 ⑩d: the 5 s FsmFrozenWatcher poll and
// its `conversation.input.overlay` seat retire with the summary swap — the
// catalog push carries every later transition. This block pins the whole
// retirement: module gone, apply starts zero timers, no overlay occupant.
describe('FsmFrozenWatcher 退役 (5s 轮询同批退役)', () => {
  it('the watcher module is gone from the package source (file deleted)', () => {
    // jsdom's import.meta.url is not a file:// URL, so the path resolves off
    // the package cwd (pnpm runs the script inside the package); the dir
    // sanity check keeps a wrong cwd from passing vacuously.
    const clientDir = resolve(process.cwd(), 'src/client')
    expect(existsSync(clientDir)).toBe(true)
    expect(readdirSync(clientDir).some((name) => name.startsWith('FsmFrozenWatcher'))).toBe(false)
  })

  it('apply() starts no timer and registers no overlay seat (zero-poll)', () => {
    vi.useFakeTimers()
    const registrations = applyWith()
    expect(vi.getTimerCount()).toBe(0)
    expect(registrations.some((r) => r.name === 'conversation.input.overlay')).toBe(false)
    // The composer takeover still registers — only the freshness leg left.
    expect(registrations.some((r) => r.name === 'conversation.composer')).toBe(true)
    // Advancing past three former cadence windows costs zero requests.
    return act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('a frozen summary row publishes through the bridge with zero fetches (poll replaced by push)', () => {
    vi.useFakeTimers()
    const ui = makeUiSession()
    applyWith(ui)
    const store = installSummary({
      'session-1': { freezeControl: 'human-freeze', frozen: { mode: 'frozen', reason: '内存让路' }, freezeEnabled: true },
    })
    expect(ui.state.live.size).toBe(1)
    // Two former cadence windows: no interval exists to fire, no request lands.
    return act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      store.set('session-1', { freezeControl: 'auto', frozen: null, freezeEnabled: true })
      expect(ui.state.live.size).toBe(0) // the push alone released it
    })
  })
})
