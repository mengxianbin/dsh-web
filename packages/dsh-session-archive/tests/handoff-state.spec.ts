// @vitest-environment node
/**
 * handoff-archive-unify-1223 G2 — 停轮写腿 + 读面换源：
 *
 *  ① 写腿正例：停轮四元组算完 → `extensions.handoffState` 值在场、§四十一键齐
 *     (`v/at/fp/e8/push/debt/bind/fly/arch/ref/tm`)、≤500 预算；`debt.n` 每轮机械
 *     刷新而 `debt.adj`（收口裁决）原样保留；
 *  ② 反例：缺字段 / JSON 坏 / 指纹失配 / ref 锚漂移 / u 半物化 / 转录戳失配 /
 *     归档位漂移 → 读面回落现算兜底（fail-closed，⛔ 不翻绿）；写失败响亮 warn（session id + 原因）；
 *  ③ 验收判据②：同一会话「归档灯列表读数」与「seal-check 读数」逐键相等，
 *     两份读数直接打印；
 *  ④ 两清一留（archive-seal-fastpath-1224，判据源 = 用户「【不可物化】两清 一留」裁定；
 *     v3 收窄 = archive-verdict-hotspot-1226 命中率腿，判据源 = ask 回执选 B）：
 *     维度 unreadable / third-source 命中 → 写码 + `dim-u:*` 响亮计数
 *     （`transcript-taskref`→`bind:'t'`、`task-commits-unreadable`→`push:'ax'`/`debt.n:-2`
 *     为 v3 可服务码，读者以 `tm` 转录戳把门；其余 `u`/`-1` 读者拒 → 回落现算）；
 *     无四元组 / 旧账行读不到（粘性优先）→ 保留旧账 + `retain:*` 响亮计数 —— ⛔ 不再静默跳过。
 *
 * 载体（判据点③ = ask 回执 id=`q1-write-surface`「A ok」, 2026-12-23）= 选项 A
 * 事件载体：`sessionController.updateExtensions({sessionId, extensions})` 由
 * G1 落在 harness `wt/handoff-archive-unify-1223`；本包只经 handoff-state 的
 * 单一 adapter 调它，夹具按该签名打桩（合并写语义）。
 * @module tests/handoff-state.spec
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ArchiveService } from '../src/host/janitor.ts'
import { createSealStateSync } from '../src/host/seal-state.ts'
import { computeFourTuple, foldFourTuple, handoffFingerprint, type ArchiveVerdict, type FourTuple } from '../src/host/archive-verdict.ts'
import {
  HANDOFF_STATE_KEY,
  HANDOFF_STATE_KEYS,
  HANDOFF_STATE_VALUE_MAX,
  buildHandoffState,
  codesOfReadings,
  flushMaterializeSkips,
  handoffStateOfExtensions,
  parseHandoffState,
  resetMaterializeSkips,
  serializeHandoffState,
  verdictRowOfState,
  writeHandoffState,
} from '../src/host/handoff-state.ts'
import type { SealCheckResult } from '../src/core/types.ts'
import { createFakeHost, fakeContext, fixtureSources, modelHostAppend, type FakeHost } from './fixtures.ts'

const ID = 'session-g2-state'
const G2_REF = 'content/tech/ai/dsh/tasks.md#g2-state'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ── §四 schema：键齐 / 预算 / 坏值回落 ────────────────────────────────

/** One well-formed §四 state for the pure schema legs. */
function sampleState(over: Partial<Parameters<typeof buildHandoffState>[0]> = {}) {
  return buildHandoffState({
    fp: 'b0123456789ab',
    e8: 'x',
    push: 'ok',
    debtN: 0,
    adj: [],
    bind: 'alive',
    fly: 0,
    arch: 0,
    ref: G2_REF,
    tm: '1700000000000:4096',
    ...over,
  })
}

describe('§四 handoffState schema', () => {
  it('operator round-trips the eleven keys in §四 order and stays inside the 500-char budget', () => {
    // Given a built state, When it serializes and parses back, Then the eleven
    // keys come back in §四 order (acceptance① 键齐) and the value ships.
    const state = sampleState({ debtN: 2, adj: ['q-receipt'] })
    const value = serializeHandoffState(state)
    expect(value.length).toBeLessThanOrEqual(HANDOFF_STATE_VALUE_MAX)
    const parsed = parseHandoffState(value)
    expect(parsed).not.toBeNull()
    expect(Object.keys(parsed as object)).toEqual([...HANDOFF_STATE_KEYS])
    expect(parsed).toEqual(state)
  })

  it('operator folds every unusable value to null so readers recompute instead of guessing', () => {
    // Given bad JSON, a missing key, a foreign version and a junk push cell,
    // Then each answers null (缺字段/JSON 坏 → 回落现算, fail-closed).
    expect(parseHandoffState('{oops')).toBeNull()
    expect(parseHandoffState('')).toBeNull()
    expect(parseHandoffState(42)).toBeNull()
    const noDebt = { ...sampleState() } as Record<string, unknown>
    delete noDebt.debt
    expect(parseHandoffState(JSON.stringify(noDebt))).toBeNull()
    expect(parseHandoffState(JSON.stringify({ ...sampleState(), v: 1 }))).toBeNull()
    expect(parseHandoffState(JSON.stringify(sampleState({ push: 'zzz' })))).toBeNull()
    expect(handoffStateOfExtensions(undefined)).toBeNull()
    expect(handoffStateOfExtensions({ other: 'x' })).toBeNull()
    expect(handoffStateOfExtensions({ [HANDOFF_STATE_KEY]: '[]' })).toBeNull()
  })

  it('operator trims a bloated adj to its latest entry under the budget and throws only when still over', () => {
    // Given an adj list far past the S0 budget, When it serializes, Then the
    // §四 瘦身顺序 keeps the LATEST receipt (裁决粘性 = 最近一条优先) and the
    // value ships; a single receipt that still overflows throws loudly.
    const bloated = sampleState({ adj: Array.from({ length: 80 }, (_, i) => `receipt-${String(i)}-padding-padding`) })
    const slim = parseHandoffState(serializeHandoffState(bloated))
    expect(slim?.debt.adj).toHaveLength(1)
    expect(slim?.debt.adj[0]).toBe('receipt-79-padding-padding')
    const stillOver = sampleState({ adj: ['x'.repeat(HANDOFF_STATE_VALUE_MAX)] })
    expect(() => serializeHandoffState(stillOver)).toThrow(/exceeds the 500-char/)
  })
})

// ── 状态 ↔ 四元组双向转换（同词表，读写两面不漂移）────────────────────

describe('state ↔ four-tuple round-trip', () => {
  it('operator maps a green four-tuple to codes and serves a byte-identical row back', () => {
    // Given the all-green fixture readings, When they materialize and then
    // reconstruct, Then verdict/detail and every dim reading match the 现算
    // stamps (same exported source anchors, same notes).
    const readings = {
      contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
      e8: { state: 'pass', source: 'board row (taskRef)', note: 'e8-done' },
      pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'reached-push-lines' },
      debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' },
    } as const
    const codes = codesOfReadings(readings)
    expect(codes).toEqual({ e8: 'x', push: 'ok', debtN: 0, bind: 'alive' })
    const row = verdictRowOfState(ID, buildHandoffState({ fp: 'bdeadbeef0000', ...codes!, adj: [], fly: 0, arch: 0, ref: G2_REF, tm: '' }), G2_REF)
    expect(row.verdict).toBe('DONE')
    expect(row.detail).toBe('4t-pass')
    expect(row.taskRef).toBe(G2_REF)
    expect(row.readings).toEqual(readings)
  })

  it('operator round-trips every red tier and the vacuous non-task detail', () => {
    // Given red E8, red debt, a pushed cell 2/3 and a non-task contract, Then
    // codes carry each faithfully and the served rows keep their exact
    // verdict/detail (4t-red-e8 / 4t-red-debt / 4t-red-pushed / 4t-non-task).
    const e8Red = codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'alive-binding' },
      e8: { state: 'fail', source: 's', note: 'task-not-done' },
      pushed: { state: 'pass', source: 's', note: 'no-changed-repos' },
      debt: { state: 'pass', source: 's', note: 'no-debt-markers' },
    })
    expect(e8Red?.e8).toBe('o')
    const e8Row = verdictRowOfState(ID, buildHandoffState({ fp: 'bdeadbeef0000', ...e8Red!, adj: [], fly: 0, arch: 0, ref: G2_REF, tm: '' }))
    expect([e8Row.verdict, e8Row.detail]).toEqual(['UNSEALED', '4t-red-e8'])

    const pushedRed = codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'alive-binding' },
      e8: { state: 'pass', source: 's', note: 'e8-done' },
      pushed: { state: 'fail', source: 's', note: 'not-reached-2of3' },
      debt: { state: 'pass', source: 's', note: 'no-debt-markers' },
    })
    expect(pushedRed?.push).toBe('2/3')
    const pushedRow = verdictRowOfState(ID, buildHandoffState({ fp: 'bdeadbeef0000', ...pushedRed!, adj: [], fly: 0, arch: 0, ref: G2_REF, tm: '' }))
    expect(pushedRow.readings.pushed).toEqual({ state: 'fail', source: 'scripts/git/save-status.py (repos= cell)', note: 'not-reached-2of3' })
    expect(pushedRow.detail).toBe('4t-red-pushed')

    const debtRed = codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'alive-binding' },
      e8: { state: 'pass', source: 's', note: 'e8-done' },
      pushed: { state: 'pass', source: 's', note: 'reached-push-lines' },
      debt: { state: 'fail', source: 's', note: 'debt-markers-3' },
    })
    expect(debtRed?.debtN).toBe(3)
    const debtRow = verdictRowOfState(ID, buildHandoffState({ fp: 'bdeadbeef0000', ...debtRed!, adj: [], fly: 0, arch: 0, ref: G2_REF, tm: '' }))
    expect([debtRow.verdict, debtRow.detail]).toEqual(['UNSEALED', '4t-red-debt'])

    const nonTask = codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'non-task-session' },
      e8: { state: 'pass', source: 's', note: 'not-applicable' },
      pushed: { state: 'pass', source: 's', note: 'not-applicable' },
      debt: { state: 'pass', source: 's', note: 'not-applicable' },
    })
    expect(nonTask?.bind).toBe('none')
    const nonTaskRow = verdictRowOfState(ID, buildHandoffState({ fp: 'bdeadbeef0000', ...nonTask!, adj: [], fly: 0, arch: 0, ref: G2_REF, tm: '' }))
    expect([nonTaskRow.verdict, nonTaskRow.detail]).toEqual(['DONE', '4t-non-task'])
  })

  it('operator folds unreadable dims to servable v3 codes and keeps the unstamped third-source hit on u', () => {
    // Given an unreadable debt dim (axis), an unreadable debt dim (git) and a
    // transcript third-source hit, Then v3 codes carry `ax`/`-2`/`t` — the
    // SERVED face of the same reading (两清① 收窄, archive-verdict-hotspot-1226)
    // — while a git-log third-source hit (no freshness stamp) and any other
    // unreadable note stay `u`/`-1` and are refused by readers.
    expect(codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'alive-binding' },
      e8: { state: 'pass', source: 's', note: 'e8-done' },
      pushed: { state: 'unreadable', source: 's', note: 'task-commits-unreadable' },
      debt: { state: 'unreadable', source: 's', note: 'task-commits-unreadable' },
    })).toEqual({ e8: 'x', push: 'ax', debtN: -2, bind: 'alive' })
    expect(codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'transcript-taskref' },
      e8: { state: 'pass', source: 's', note: 'e8-done' },
      pushed: { state: 'pass', source: 's', note: 'reached-push-lines' },
      debt: { state: 'pass', source: 's', note: 'no-debt-markers' },
    })).toEqual({ e8: 'x', push: 'ok', debtN: 0, bind: 't' })
    expect(codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'commit-taskref' },
      e8: { state: 'pass', source: 's', note: 'e8-done' },
      pushed: { state: 'pass', source: 's', note: 'reached-push-lines' },
      debt: { state: 'pass', source: 's', note: 'no-debt-markers' },
    })).toEqual({ e8: 'x', push: 'ok', debtN: 0, bind: 'u' })
    expect(codesOfReadings({
      contract: { state: 'pass', source: 's', note: 'alive-binding' },
      e8: { state: 'pass', source: 's', note: 'e8-done' },
      pushed: { state: 'pass', source: 's', note: 'reached-push-lines' },
      debt: { state: 'unreadable', source: 's', note: 'git-error' },
    })).toEqual({ e8: 'x', push: 'ok', debtN: -1, bind: 'alive' })
  })

  it('operator serves the v3 codes back with the byte-identical source+note the 现算 leg stamps (判定等价夹具)', () => {
    // 判定等价夹具（本单机检③）：同一份四元组读数，新路（codes → state →
    // verdictRowOfState）与旧路（现算行 = foldFourTuple(readings)）的
    // verdict / detail / readings 逐键 deep-equal —— 覆盖绿、红三档、非任务
    // 与 v3 可服务三码（u 码读者拒服、永不服务，不进本表）。
    const table: ReadonlyArray<{ readonly label: string; readonly readings: FourTuple }> = [
      {
        label: '绿',
        readings: {
          contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
          e8: { state: 'pass', source: 'board row (taskRef)', note: 'e8-done' },
          pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'reached-push-lines' },
          debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' },
        },
      },
      {
        label: '红-e8',
        readings: {
          contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
          e8: { state: 'fail', source: 'board row (taskRef)', note: 'task-not-done' },
          pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'no-changed-repos' },
          debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' },
        },
      },
      {
        label: '红-pushed',
        readings: {
          contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
          e8: { state: 'pass', source: 'board row (taskRef)', note: 'e8-done' },
          pushed: { state: 'fail', source: 'scripts/git/save-status.py (repos= cell)', note: 'not-reached-2of3' },
          debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' },
        },
      },
      {
        label: '红-debt',
        readings: {
          contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
          e8: { state: 'pass', source: 'board row (taskRef)', note: 'e8-done' },
          pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'reached-push-lines' },
          debt: { state: 'fail', source: 'scripts/dsh/debt-scan.py --json', note: 'debt-markers-3' },
        },
      },
      {
        label: '非任务',
        readings: {
          contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'non-task-session' },
          e8: { state: 'pass', source: 'board row (taskRef)', note: 'not-applicable' },
          pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'not-applicable' },
          debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'not-applicable' },
        },
      },
      {
        label: 'v3可服务-轴读不到',
        readings: {
          contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
          e8: { state: 'pass', source: 'board row (taskRef)', note: 'e8-done' },
          pushed: { state: 'unreadable', source: 'scripts/git/save-status.py (repos= cell)', note: 'task-commits-unreadable' },
          debt: { state: 'unreadable', source: 'scripts/dsh/debt-scan.py --json', note: 'task-commits-unreadable' },
        },
      },
      {
        label: 'v3可服务-转录命中',
        readings: {
          contract: { state: 'pass', source: 'transcript+git-log taskRef grep', note: 'transcript-taskref' },
          e8: { state: 'fail', source: 'board row (taskRef)', note: 'task-missing' },
          pushed: { state: 'unreadable', source: 'scripts/git/save-status.py (repos= cell)', note: 'task-commits-unreadable' },
          debt: { state: 'unreadable', source: 'scripts/dsh/debt-scan.py --json', note: 'task-commits-unreadable' },
        },
      },
      // ⛔ 仍拒服的 `u` 码行 deliberately NOT here: a `u` state carries only
      // 「unreadable」, never the specific note — and readers REFUSE it
      // (readHandoffState → 现算), so it is never served and cannot drift.
      // Its refusal is pinned by the `tm 把门` / `u半物化` cases above.
    ]
    for (const { label, readings } of table) {
      // 旧路（现算行）：与 computeFourTuple 出口同一折叠。
      const live = readings.contract.note === 'non-task-session'
        ? { id: ID, verdict: 'DONE', detail: '4t-non-task', readings }
        : { id: ID, ...foldFourTuple(readings), readings, taskRef: G2_REF }
      // 新路（state-served 行）：同一 readings 物化 → 解析 → 折叠。
      const codes = codesOfReadings(readings)
      const state = parseHandoffState(serializeHandoffState(buildHandoffState({
        fp: 'b0123456789ab', ...codes, adj: [], fly: 0, arch: 0, ref: G2_REF, tm: '1700000000000:4096',
      })))
      expect(state, label).not.toBeNull()
      const served = verdictRowOfState(ID, state as never, G2_REF)
      expect(served.verdict, label).toBe(live.verdict)
      expect(served.detail, label).toBe(live.detail)
      expect(served.readings, label).toEqual(live.readings)
      expect(served, label).toEqual(live)
    }
  })
})

// ── 写腿 adapter（harness 边界单点）────────────────────────────────────

describe('writeHandoffState adapter (G1 seam)', () => {
  it('operator calls sessionController.updateExtensions with the merge-write shape', () => {
    // Given a host face exposing updateExtensions, When the adapter writes,
    // Then the call is exactly {sessionId, extensions:{handoffState: value}}
    // — the 判据点③ A-方案 signature G1 lands.
    const calls: unknown[] = []
    const ctx = { get: () => ({ updateExtensions: (request: unknown) => { calls.push(request) } }) }
    return writeHandoffState(ctx, ID, sampleState()).then(() => {
      expect(calls).toHaveLength(1)
      const request = calls[0] as { sessionId: string; extensions: Record<string, string> }
      expect(request.sessionId).toBe(ID)
      expect(parseHandoffState(request.extensions[HANDOFF_STATE_KEY])).not.toBeNull()
    })
  })

  it('operator rejects loudly when the harness seam is absent (TODO G1)', () => {
    // Given a host whose sessionController has no updateExtensions yet (G1
    // branch not landed), Then the write rejects — ⛔ never a silent skip.
    const ctx = { get: () => ({}) }
    return expect(writeHandoffState(ctx, ID, sampleState())).rejects.toThrow(/no sessionController\.updateExtensions/)
  })
})

// ── 停轮写腿接线（seal-state 既有 turn/end 腿）────────────────────────

/** Minimal sync harness: real detached Session + fold-through projection registry. */
function makeSyncHarness() {
  const ctx = new Context()
  const session = Session.create(SessionId('session-g2-sync'))
  modelHostAppend(session)
  let registered: { init(h: unknown, s: unknown): unknown; apply(state: unknown, event: SessionEvent): unknown } | undefined
  const stateOf = (): unknown => {
    if (registered === undefined) return undefined
    let state = registered.init(session.header, session.seq)
    for (const event of session.snapshotEvents()) state = registered.apply(state, event)
    return state
  }
  ctx.provide('sessionProjections', {
    register: (definition: typeof registered) => {
      registered = definition
      return () => { registered = undefined }
    },
    stateOf: (target: Session, key: string) => (key === 'seal' ? stateOf() : undefined),
    onChanged: () => () => undefined,
  } as never)
  ctx.provide('sessions', { get: (id: string) => (id === String(session.id) ? session : undefined) } as never)
  const records = (): number => session.snapshotEvents()
    .filter((event) => (event as { type?: string }).type === 'plugin:session-archive/seal').length
  return { ctx, session, records, registered: () => registered }
}

function turnEnd(ctx: Context, session: Session, turn: number): void {
  const event = session.append('turn/end', { turn, reason: { kind: 'completed' } as never })
  ctx.emit('session/event', session, event as SessionEvent)
}

describe('turn-end refresh wiring (seal-state)', () => {
  it('operator refreshes the state every turn end even when the seal record is unchanged', async () => {
    // Given a mounted sync with a refresh seam, When two turn ends compute
    // the identical verdict, Then the record lands once (skip-if-unchanged)
    // while the state refresh runs TWICE (debt.n 每停轮机械刷新).
    const { ctx, session, records, registered } = makeSyncHarness()
    const refreshState = vi.fn(async () => {})
    const sync = createSealStateSync(ctx, {
      resolveDir: () => undefined,
      compute: (): SealCheckResult => ({ id: String(session.id), verdict: 'DONE', detail: '4t-pass' }),
      refreshState,
    })
    sync.start()
    await vi.waitFor(() => { expect(registered()).toBeTruthy() })
    turnEnd(ctx, session, 1)
    turnEnd(ctx, session, 2)
    await vi.waitFor(() => { expect(refreshState).toHaveBeenCalledTimes(2) })
    expect(records()).toBe(1)
    sync.stop()
    await ctx.fiber.dispose()
  })

  it('operator warns loudly with the session id and reason when the state write fails', async () => {
    // Given a refresh seam that rejects like the missing G1 harness seam,
    // Then the failure is a loud console.warn naming session + reason —
    // ⛔ never swallowed, never fatal to the seal record leg.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, session, records, registered } = makeSyncHarness()
    const sync = createSealStateSync(ctx, {
      resolveDir: () => undefined,
      compute: (): SealCheckResult => ({ id: String(session.id), verdict: 'DONE', detail: '4t-pass' }),
      refreshState: async () => {
        throw new Error('handoff-state: host exposes no sessionController.updateExtensions (TODO(handoff-archive-unify-1223/G1))')
      },
    })
    sync.start()
    await vi.waitFor(() => { expect(registered()).toBeTruthy() })
    turnEnd(ctx, session, 1)
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledTimes(1) })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[handoff-state] write failed session=session-g2-sync reason='))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no sessionController.updateExtensions'))
    expect(records()).toBe(1)
    sync.stop()
    await ctx.fiber.dispose()
  })
})

// ── ArchiveService 写腿 + 读面（session.query 行夹具）──────────────────

interface G2Fixture {
  host: FakeHost
  service: ArchiveService
  /** The row the fetch stub answers session.query with (mutable per test). */
  row: Record<string, unknown>
  /** Values `updateExtensions` was called with, in order. */
  writes: Array<{ sessionId: string; extensions: Record<string, string> }>
}

/**
 * One ArchiveService over a fetch-stubbed `session.query` face: the row is
 * the single physical source every G2 read/write touches (选项 A 下 harness
 * `routes.ts toRow()` 折出同一字段), and `updateExtensions` captures what the
 * turn-end leg would persist (合并写语义 = merge into row.extensions).
 */
function g2Fixture(options: {
  sources?: ReturnType<typeof fixtureSources>
  withUpdate?: boolean
  withOrigin?: boolean
  rowExtensions?: Record<string, string>
  archived?: boolean
} = {}): G2Fixture {
  const host = createFakeHost({
    dirs: [ID],
    feedItems: [{ sessionId: ID, updatedAt: 1 }],
    persistedIds: [ID],
  })
  const row: Record<string, unknown> = {
    id: ID,
    taskRef: G2_REF,
    ...(options.rowExtensions === undefined ? {} : { extensions: options.rowExtensions }),
    ...(options.archived === true ? { archived: true } : {}),
  }
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const ids = new URL(String(input)).searchParams.get('ids') ?? ''
    const matched = ids === ID ? row : undefined
    return { ok: true, json: async () => ({ ok: true, rows: matched === undefined ? [] : [matched] }) }
  }))
  const base = fakeContext(host) as { get(name: string): unknown }
  const writes: G2Fixture['writes'] = []
  const controller = {
    ...(base.get('sessionController') as Record<string, unknown>),
    ...(options.withUpdate === false ? {} : {
      updateExtensions: async (request: { sessionId: string; extensions: Record<string, string> }) => {
        writes.push(request)
        const extensions = (row.extensions ?? {}) as Record<string, string>
        row.extensions = { ...extensions, ...request.extensions }
      },
    }),
  }
  const ctx = {
    get(name: string): unknown {
      if (name === 'sessionController') return controller
      if (name === 'webServer') return options.withOrigin === false ? undefined : { getOrigin: () => 'http://127.0.0.1:39999' }
      return base.get(name)
    },
    // 四族 waterfall 夹具：turn + job 两条在飞 → state.fly === 2（归档准入同源）。
    waterfall: async (_name: string, _request: unknown, next: () => Promise<unknown[]>) => [
      ...(await next()),
      { kind: 'turn' },
      { kind: 'job' },
    ],
  }
  const service = new ArchiveService(ctx as never, {
    dshHome: host.home,
    verdictSources: options.sources ?? fixtureSources(),
  })
  return { host, service, row, writes }
}

/** The four-tuple a fixture session computes to (现算腿, in-process sources). */
async function greenVerdict(sources?: ReturnType<typeof fixtureSources>): Promise<ArchiveVerdict> {
  return computeFourTuple(ID, sources ?? fixtureSources())
}

/** Run the private stop-turn write leg against one fixture. */
function refresh(fx: G2Fixture, verdict: SealCheckResult): Promise<void> {
  return (fx.service as unknown as { refreshHandoffState(id: string, result: SealCheckResult): Promise<void> })
    .refreshHandoffState(ID, verdict)
}

describe('stop-turn write leg (refreshHandoffState)', () => {
  it('operator materializes the eleven keys with fly from the activity waterfall and arch from the registry', async () => {
    // Given a green four-tuple and a host seam, When the stop-turn leg runs,
    // Then updateExtensions receives a §四 state: eleven keys present (v3,
    // 含 `tm` 转录戳), fp degrades its missing board to 'b-', fly counts the
    // waterfall's turn+job entries, arch reads the registry (0 here), ≤500.
    const fx = g2Fixture()
    await refresh(fx, await greenVerdict())
    expect(fx.writes).toHaveLength(1)
    expect(fx.writes[0]?.sessionId).toBe(ID)
    const value = fx.writes[0]?.extensions[HANDOFF_STATE_KEY] ?? ''
    expect(value.length).toBeLessThanOrEqual(HANDOFF_STATE_VALUE_MAX)
    const state = parseHandoffState(value)
    expect(state).not.toBeNull()
    expect(Object.keys(state as object)).toEqual([...HANDOFF_STATE_KEYS])
    expect(state).toMatchObject({ v: 3, e8: 'x', push: 'ok', bind: 'alive', fly: 2, arch: 0, ref: G2_REF })
    expect(state?.tm).toBe('')
    expect(state?.debt.n).toBe(0)
    expect(state?.debt.adj).toEqual([])
    expect(state?.fp).toMatch(/^b(-|[0-9a-f]{12})$/)
    expect(Number.isNaN(Date.parse(state?.at ?? ''))).toBe(false)
  })

  it('operator keeps debt.adj sticky across a refresh while debt.n follows the fresh count', async () => {
    // Given a row already carrying a closeout receipt (adj) and n=0, When the
    // next stop-turn computes debt-markers-3, Then the written state has the
    // NEW n and the OLD adj verbatim — 裁决粘性, ⛔ never refreshed away.
    const sticky = serializeHandoffState(buildHandoffState({
      fp: 'b0123456789ab', e8: 'x', push: 'ok', debtN: 0, adj: ['q-debt-rule'], bind: 'alive', fly: 0, arch: 0, ref: G2_REF, tm: '',
    }))
    const fx = g2Fixture({ rowExtensions: { [HANDOFF_STATE_KEY]: sticky } })
    await refresh(fx, await greenVerdict(fixtureSources({ debt: { count: 3 } })))
    const state = parseHandoffState(fx.writes[0]?.extensions[HANDOFF_STATE_KEY] ?? '')
    expect(state?.debt).toEqual({ n: 3, adj: ['q-debt-rule'] })
  })

  it('operator writes u codes for unreadable dims/git third-source hits and the servable t code for a transcript hit', async () => {
    // Given (a) an unreadable debt dim, (b) a git-log third-source hit,
    // (c) a transcript third-source hit and (d) a host with no session.query
    // origin, When the leg runs, Then (a)(b) WRITE a u-state + `dim-u:*`
    // counter (两清①, readers refuse → recompute), (c) writes the v3 SERVABLE
    // `bind:'t'` (stamp gated) and (d) RETAINS the old state + `retain:*`
    // counter (两清②留) — ⛔ nothing is skipped silently any more.
    const lines: string[] = []
    resetMaterializeSkips()
    try {
      const unreadable = g2Fixture()
      await refresh(unreadable, await greenVerdict(fixtureSources({ debt: null })))
      expect(unreadable.writes).toHaveLength(1)
      const uState = parseHandoffState(unreadable.writes[0]?.extensions[HANDOFF_STATE_KEY] ?? '')
      expect(uState?.debt).toEqual({ n: -1, adj: [] })

      const gitThirdSources = fixtureSources({ bindings: { [ID]: undefined }, taskRefEvidence: { commits: 'content/x.md#found' } })
      const gitThirdSource = g2Fixture({ sources: gitThirdSources })
      await refresh(gitThirdSource, await greenVerdict(gitThirdSources))
      expect(gitThirdSource.writes).toHaveLength(1)
      const uBind = parseHandoffState(gitThirdSource.writes[0]?.extensions[HANDOFF_STATE_KEY] ?? '')
      expect(uBind?.bind).toBe('u')

      // v3: a TRANSCRIPT hit materializes as the servable `t` code, stamped
      // with the fixture's transcript stamp (read side gates on it).
      const transcriptSources = fixtureSources({
        bindings: { [ID]: undefined },
        taskRefEvidence: { transcript: 'content/x.md#found' },
        transcriptStamp: '1700000000000:4096',
      })
      const transcriptSource = g2Fixture({ sources: transcriptSources })
      await refresh(transcriptSource, await greenVerdict(transcriptSources))
      expect(transcriptSource.writes).toHaveLength(1)
      const tBind = parseHandoffState(transcriptSource.writes[0]?.extensions[HANDOFF_STATE_KEY] ?? '')
      expect(tBind?.bind).toBe('t')
      expect(tBind?.tm).toBe('1700000000000:4096')

      const noOrigin = g2Fixture({ withOrigin: false })
      await refresh(noOrigin, await greenVerdict())
      expect(noOrigin.writes).toHaveLength(0)

      flushMaterializeSkips(Date.now(), (line) => lines.push(line))
      const aggregate = lines.find((line) => line.includes('materialize-skip'))
      expect(aggregate).toBeTruthy()
      expect(aggregate).toContain('dim-u:debt=1')
      expect(aggregate).toContain('dim-u:contract=1')
      expect(aggregate).toContain('retain:row-unreadable=1')
    } finally {
      resetMaterializeSkips()
    }
  })

  it('operator lets a missing harness seam surface as a rejection for the loud warn upstream', () => {
    // Given a host whose sessionController has no updateExtensions (G1 not
    // landed on this install), Then the refresh REJECTS with the TODO name —
    // seal-state turns that into the loud [handoff-state] warn.
    const fx = g2Fixture({ withUpdate: false })
    return greenVerdict().then((verdict) => expect(refresh(fx, verdict))
      .rejects.toThrow(/no sessionController\.updateExtensions.*handoff-archive-unify-1223\/G1/))
  })
})

describe('seal-check read face (读面换源)', () => {
  /** Write a fresh state through the leg, then serve it back from the row. */
  async function seedFreshState(fx: G2Fixture, sources?: ReturnType<typeof fixtureSources>): Promise<void> {
    await refresh(fx, await greenVerdict(sources))
  }

  it('operator serves a fresh state O(1) without touching a single four-tuple source', async () => {
    // Given a row carrying a fresh state, When seal-check runs, Then the row
    // is served from the state (binding/e8/save/debt sources never called —
    // 纯读 O(1)) with verdict/detail byte-identical to the recompute.
    const sources = fixtureSources()
    const binding = vi.spyOn(sources, 'binding')
    const e8 = vi.spyOn(sources, 'e8State')
    const save = vi.spyOn(sources, 'saveStatus')
    const debt = vi.spyOn(sources, 'debtScan')
    const fx = g2Fixture({ sources })
    await seedFreshState(fx, sources)
    // Seeding itself 现算s once (to build the state) — clear that bookkeeping
    // so the assertions below measure ONLY what seal-check touches.
    binding.mockClear()
    e8.mockClear()
    save.mockClear()
    debt.mockClear()
    const rows = await fx.service.sealCheck([ID])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.verdict).toBe('DONE')
    expect(rows[0]?.detail).toBe('4t-pass')
    expect(rows[0]?.taskRef).toBe(G2_REF)
    expect(binding).not.toHaveBeenCalled()
    expect(e8).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(debt).not.toHaveBeenCalled()
  })

  it('operator falls back to the live recompute for a missing key, bad JSON, fp/ref drift, u states and archive drift', async () => {
    // Given six broken rows in turn — no key / corrupt value / tampered fp /
    // ref-anchor drift / u half-materialization / archived-bit drift — When
    // seal-check runs, Then EACH one recomputes live (binding called,
    // fail-closed: ⛔ 读不到不翻绿).
    const cases: Array<{ label: string; extensions?: Record<string, string>; archived?: boolean }> = [
      { label: '缺字段', extensions: undefined },
      { label: 'JSON 坏', extensions: { [HANDOFF_STATE_KEY]: '{oops' } },
      { label: '指纹失配', extensions: { [HANDOFF_STATE_KEY]: serializeHandoffState(sampleState({ fp: 'bdeadbeef0000' })) } },
      { label: 'ref锚漂移', extensions: { [HANDOFF_STATE_KEY]: serializeHandoffState(sampleState({ ref: 'content/tech/ai/dsh/tasks.md#other' })) } },
      { label: 'u半物化', extensions: { [HANDOFF_STATE_KEY]: serializeHandoffState(sampleState({ e8: 'u' })) } },
      { label: '归档位漂移', extensions: { [HANDOFF_STATE_KEY]: serializeHandoffState(sampleState()) }, archived: true },
    ]
    for (const testCase of cases) {
      const sources = fixtureSources()
      const binding = vi.spyOn(sources, 'binding')
      const fx = g2Fixture({ sources, rowExtensions: testCase.extensions, archived: testCase.archived })
      const rows = await fx.service.sealCheck([ID])
      expect(binding, testCase.label).toHaveBeenCalledTimes(1)
      // 现算兜底给出同档绿（夹具全绿），证明回落的是真四元组现算而不是空读。
      expect(rows[0]?.verdict, testCase.label).toBe('DONE')
      expect(rows[0]?.detail, testCase.label).toBe('4t-pass')
      vi.restoreAllMocks()
    }
  })

  it('operator serves the v3 t code only while the transcript stamp still matches (tm 把门)', async () => {
    // Given a state materialized from a transcript third-source hit with a
    // matching `tm` stamp (fp/ref/arch all fresh), When seal-check runs, Then
    // the row is SERVED without touching the four-tuple sources; when only the
    // stamp is tampered, Then it falls back to the live recompute — the v3
    // serve gate, ⛔ never a transcript answer from an older transcript.
    const sources = fixtureSources({
      bindings: { [ID]: undefined },
      taskRefEvidence: { transcript: G2_REF },
      transcriptStamp: '1700000000000:4096',
    })
    const binding = vi.spyOn(sources, 'binding')
    const fx = g2Fixture({ sources })
    await refresh(fx, await greenVerdict(sources))
    const seeded = parseHandoffState(fx.writes[0]?.extensions[HANDOFF_STATE_KEY] ?? '')
    expect(seeded?.bind).toBe('t')
    expect(seeded?.tm).toBe('1700000000000:4096')
    binding.mockClear()

    const served = await fx.service.sealCheck([ID])
    expect(binding).not.toHaveBeenCalled()
    expect(served).toHaveLength(1)

    const drifted = g2Fixture({
      sources,
      rowExtensions: { [HANDOFF_STATE_KEY]: serializeHandoffState({ ...seeded!, tm: '1:1' }) },
    })
    const driftedBinding = vi.spyOn(sources, 'binding')
    const recomputed = await drifted.service.sealCheck([ID])
    expect(driftedBinding).toHaveBeenCalledTimes(1)
    expect(recomputed).toHaveLength(1)
    vi.restoreAllMocks()
  })
})

// ── 验收判据②：两份读数逐键相等（直接打印）────────────────────────────

describe('acceptance ② — 列表读数 vs seal-check 读数逐键相等', () => {
  it('operator prints both readings of one session and proves them key-for-key equal', async () => {
    // Given one session with a fresh materialized state, When the list-face
    // reader and the seal-check flow each read it, Then both readings carry
    // the SAME keys with EQUAL values — 两灯同读一账 (打印两份读数).
    const fx = g2Fixture()
    await refresh(fx, await greenVerdict())

    // 列表读数：列表灯/写面同源的 O(1) 读（readHandoffState = 两面共用读数）。
    const listReading = (await fx.service.readHandoffState(ID))?.state
    expect(listReading).not.toBeNull()

    // seal-check 读数：走真 sealCheck 流程，截获它实际消费的状态。
    const readSpy = vi.spyOn(fx.service, 'readHandoffState')
    const rows = await fx.service.sealCheck([ID])
    expect(readSpy.mock.results.length).toBeGreaterThan(0)
    const sealReading = (await readSpy.mock.results[0]?.value)?.state

    console.log(`[归档灯列表读数] ${JSON.stringify(listReading)}`)
    console.log(`[seal-check读数] ${JSON.stringify(sealReading)}`)

    expect(Object.keys(listReading as object).sort()).toEqual([...HANDOFF_STATE_KEYS].sort())
    expect(Object.keys(sealReading as object).sort()).toEqual([...HANDOFF_STATE_KEYS].sort())
    for (const key of HANDOFF_STATE_KEYS) {
      expect(sealReading?.[key], `键 ${key}`).toEqual(listReading?.[key])
    }
    expect(sealReading).toEqual(listReading)
    // 服务出的行与列表读数同源：行 = 该状态的折叠。
    expect(rows[0]).toEqual(verdictRowOfState(ID, listReading as never, G2_REF))
  })
})

// ── fp 跨仓契约：b = 板行 block sha1 前 12 位（读侧 task-status.py v2 钉死） ──

describe('handoffFingerprint 跨仓契约（行级 b 分量 + 金标向量）', () => {
  /**
   * 金标向量：与 m-note `scripts/dsh/task-status.py` 测试同文同序（逐字符
   * 一致），两侧各自 sha1(join('\n'))[:12] 都必须得 GOLDEN_FP — 任一侧定位
   * 或拼接漂移即红。哨兵行收尾使 block 恰为 4 行（空行/EOF 不进块）。
   */
  const GOLDEN_BLOCK = [
    '- [ ] **golden 行——跨仓 fp 契约金标（golden-fp-vec，2026-12-24 立，taskRef 锚 = `content/tech/ai/dsh/tasks.md#golden-fp-vec`）** — 人话 = 金标向量。',
    '  【索引】golden-fp-vec',
    '  【版本】v1',
    '  【分期】1 立行落账:[x] | 2 门绿:[ ] | 3 落点头:[ ]',
  ]
  const GOLDEN_FP = 'baf9508a99701'

  it('golden vector: the shared 4-line row block hashes to the pinned value on both repos', async () => {
    // Given the golden board (block terminated by a sentinel row), When the
    // write side fingerprints it, Then `b` = the pinned sha1[:12] — the same
    // value m-note's reader computes over the same block (cross-repo pin).
    const dir = mkdtempSync(join(tmpdir(), 'g2-fp-'))
    try {
      const board = join(dir, 'tasks.md')
      writeFileSync(board, `${GOLDEN_BLOCK.join('\n')}\n- [ ] **哨兵行** — 块边界停在此。\n`, 'utf8')
      const fp = await handoffFingerprint({ root: dir, taskRef: 'tasks.md#golden-fp-vec' })
      expect(fp).toBe(GOLDEN_FP)
      expect(GOLDEN_FP).toMatch(/^b[0-9a-f]{12}$/)
      // 读不到 → b-（读侧比不中 → 回落现算，fail-closed），降级不抛。
      const missing = await handoffFingerprint({ root: dir, taskRef: 'absent.md#gone' })
      expect(missing).toBe('b-')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('appending elsewhere in the board keeps fp (命中率修复); editing the row flips it', async () => {
    // Given a located row, When an UNRELATED row is appended to the board,
    // Then fp stays byte-identical — v1's whole-file `b` died here (命中率≈0);
    // when the ROW itself changes, fp flips (freshness still enforced).
    const dir = mkdtempSync(join(tmpdir(), 'g2-fp-'))
    try {
      const board = join(dir, 'tasks.md')
      const sentinel = '- [ ] **哨兵行** — 块边界停在此。'
      const file = () => `${GOLDEN_BLOCK.join('\n')}\n${sentinel}\n`
      writeFileSync(board, file(), 'utf8')
      const before = await handoffFingerprint({ root: dir, taskRef: 'tasks.md#golden-fp-vec' })
      expect(before).toBe(GOLDEN_FP)
      writeFileSync(board, `${file()}- [ ] **无关追加行** — 与金标行无关。\n`, 'utf8')
      const afterAppend = await handoffFingerprint({ root: dir, taskRef: 'tasks.md#golden-fp-vec' })
      expect(afterAppend).toBe(before)
      const edited = [...GOLDEN_BLOCK]
      edited[2] = '  【版本】v2'
      writeFileSync(board, `${edited.join('\n')}\n${sentinel}\n`, 'utf8')
      const afterEdit = await handoffFingerprint({ root: dir, taskRef: 'tasks.md#golden-fp-vec' })
      expect(afterEdit).not.toBe(before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

