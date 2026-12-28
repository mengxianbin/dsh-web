import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { LogRecord, PolicyRecord } from '../src/policy.ts'
import { classifySweepRow, makeListRows, openBgJobsOpen, runBootSweep, scanOpenTurn, type BootSweepDeps, type SweepListApi, type SweepRow, type SweepScan } from '../src/sweep.ts'

function row(sessionId: string, extra: Partial<SweepRow> = {}): SweepRow {
  return { sessionId, running: false, agentAvailable: false, ...extra }
}

function ev(type: string, data: Record<string, unknown> = {}): SessionEvent {
  return { seq: 1, time: 0, type, data } as unknown as SessionEvent
}

const TB_OPEN = { values: { turnBoundary: { openTurnStartSeq: 7 } } }
const TB_CLOSED = { values: { turnBoundary: { openTurnStartSeq: null } } }
/** Rule two's screen: a checkpoint-proven closed row whose outcome projection reads `error`. */
const TB_CLOSED_ERROR = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'error', at: 5 } } }
/** Restart-killed leg's screen: checkpoint-proven closed with the crash `interrupted` outcome projection. */
const TB_CLOSED_INTERRUPTED = {
  values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'interrupted', at: 5 } },
}
/** bgjob-receipt-wake-1216's screen: checkpoint-proven closed + completed outcome + a pending receipt (`openBgJobs.open` non-empty). */
const TB_CLOSED_BGJOB = {
  values: {
    turnBoundary: { openTurnStartSeq: null },
    lastTurnOutcome: { kind: 'completed', at: 5 },
    openBgJobs: { open: ['job-1'] },
  },
}
/** Same closed shape with the key PRESENT but `open: []` — no signal, must not widen anything. */
const TB_CLOSED_BGJOB_EMPTY = {
  values: {
    turnBoundary: { openTurnStartSeq: null },
    lastTurnOutcome: { kind: 'completed', at: 5 },
    openBgJobs: { open: [] },
  },
}

interface Sinks {
  decided: Array<{ sessionId: string; at: number; contextTokens: number | undefined }>
  applied: PolicyRecord[][]
  logged: LogRecord[]
  reads: string[]
}

function makeDeps(
  listRows: BootSweepDeps['listRows'],
  extra: Partial<BootSweepDeps> = {},
): { deps: BootSweepDeps; sinks: Sinks } {
  const sinks: Sinks = { decided: [], applied: [], logged: [], reads: [] }
  const deps: BootSweepDeps = {
    listRows,
    readEvents: async () => [],
    isAttached: () => false,
    decide: (sessionId, at, contextTokens) => {
      sinks.decided.push({ sessionId, at, contextTokens })
      return [{ kind: 'decision', at, sessionId, chainId: sessionId, action: 'revive', reason: 'ok' }]
    },
    apply: (records) => {
      sinks.applied.push([...records])
    },
    log: (record) => {
      sinks.logged.push(record)
    },
    now: () => 1000,
    signal: new AbortController().signal,
    retryMs: 1,
    ...extra,
  }
  return { deps, sinks }
}

function summary(sinks: Sinks): LogRecord | undefined {
  return sinks.logged.find((record) => record.event === 'boot-sweep')
}

function failures(sinks: Sinks): LogRecord[] {
  return sinks.logged.filter((record) => record.event === 'boot-sweep-failed')
}

describe('list-row screen (turnBoundary projection)', () => {
  it('classifies live, closed, candidate, and checkpoint-less rows', () => {
    expect(classifySweepRow(row('L', { running: true }))).toBe('live')
    expect(classifySweepRow(row('A', { agentAvailable: true }))).toBe('live')
    expect(classifySweepRow(row('C', { projections: TB_CLOSED }))).toBe('closed')
    expect(classifySweepRow(row('O', { projections: TB_OPEN }))).toBe('candidate')
    expect(classifySweepRow(row('N'))).toBe('unknown')
    expect(classifySweepRow(row('X', { projections: { values: {} } }))).toBe('unknown')
  })
})

describe('controller list binding (makeListRows)', () => {
  // Regression: the binding once promised a bare array while the controller
  // returns the SessionListValue envelope ({ items }), so the first real boot
  // died at `for...of` with "rows is not iterable" and screened nothing.
  it('unwraps the { items } envelope the controller actually returns', async () => {
    const rows = [row('a'), row('b')]
    const controller: SweepListApi = { list: async () => ({ items: rows }) }
    const listRows = makeListRows(controller)
    await expect(listRows(new AbortController().signal)).resolves.toEqual(rows)
  })

  it('passes the ruled row-scope request (archived excluded, subagent rows restored, heavy projections trimmed)', async () => {
    const seen: unknown[] = []
    const controller: SweepListApi = {
      list: async (request) => {
        seen.push(request)
        return { items: [] }
      },
    }
    await makeListRows(controller)(new AbortController().signal)
    expect(seen).toEqual([{ includeArchived: false, includeSubagents: true, trimHeavyProjections: true }])
  })

  it('carries a subagent child row through the same confirm chain (design 件2)', async () => {
    const controller: SweepListApi = {
      list: async () => ({
        items: [row('sub-child', { projections: TB_OPEN }), row('top', { projections: TB_OPEN })],
      }),
    }
    const { deps, sinks } = makeDeps(makeListRows(controller))
    deps.readEvents = async () => [ev('turn/start')]
    await runBootSweep(deps)
    expect(failures(sinks)).toHaveLength(0)
    expect(sinks.decided.map((d) => d.sessionId).sort()).toEqual(['sub-child', 'top'])
    expect(summary(sinks)?.detail).toMatchObject({ rows: 2, candidates: 2, revived: 2 })
  })

  it('gates a subagent child row on the same chain — parked, never bypassed', async () => {
    const controller: SweepListApi = {
      list: async () => ({ items: [row('sub-child', { projections: TB_OPEN })] }),
    }
    const { deps, sinks } = makeDeps(makeListRows(controller))
    deps.readEvents = async () => [ev('turn/start')]
    deps.decide = (sessionId, at, contextTokens) => {
      sinks.decided.push({ sessionId, at, contextTokens })
      return [{ kind: 'decision', at, sessionId, chainId: sessionId, action: 'skip', reason: 'breaker-trip' }]
    }
    await runBootSweep(deps)
    expect(failures(sinks)).toHaveLength(0)
    expect(sinks.decided).toEqual([{ sessionId: 'sub-child', at: 1000, contextTokens: undefined }])
    expect(summary(sinks)?.detail).toMatchObject({ rows: 1, candidates: 1, revived: 0, parked: 1 })
  })

  it('notices every listed row with subagent header facts (件1 child index feed)', async () => {
    const rows = [row('child-1', { origin: 'subagent', parentSessionId: 'top-9' }), row('top-9')]
    const noted: SweepRow[] = []
    const controller: SweepListApi = { list: async () => ({ items: rows }) }
    const listRows = makeListRows(controller, (r) => noted.push(r))
    await expect(listRows(new AbortController().signal)).resolves.toEqual(rows)
    expect(noted.map((r) => r.sessionId)).toEqual(['child-1', 'top-9'])
    expect(noted[0]).toMatchObject({ origin: 'subagent', parentSessionId: 'top-9' })
  })

  it('drives the sweep end to end through the envelope without failing', async () => {
    const controller: SweepListApi = {
      list: async () => ({ items: [row('cand', { projections: TB_OPEN })] }),
    }
    const { deps, sinks } = makeDeps(makeListRows(controller))
    deps.readEvents = async () => [ev('turn/start')]
    await runBootSweep(deps)
    expect(failures(sinks)).toHaveLength(0)
    expect(sinks.decided).toEqual([{ sessionId: 'cand', at: 1000, contextTokens: undefined }])
    expect(summary(sinks)?.detail).toMatchObject({ rows: 1, candidates: 1, revived: 1 })
  })
})

describe('raw tail balance (scanOpenTurn)', () => {
  it('reports an open tail turn and folds the latest usage', () => {
    expect(scanOpenTurn([])).toEqual({ open: false })
    expect(scanOpenTurn([ev('turn/start')])).toEqual({ open: true })
    expect(scanOpenTurn([ev('turn/start'), ev('turn/end')])).toEqual({ open: false })
    const scan = scanOpenTurn([
      ev('turn/start'),
      ev('assistant/message', { usage: { inputTokens: 100, cacheReadTokens: 50 } }),
      ev('assistant/message', { usage: { inputTokens: 120 } }),
      ev('turn/end'),
      ev('turn/start'),
    ])
    expect(scan).toEqual({ open: true, contextTokens: 120 })
    // A committed `interrupted` closer is still a `turn/end`: closed — and
    // flagged as the restart-killed tail the confirm admits (1130 leg).
    expect(scanOpenTurn([ev('turn/start'), ev('turn/end', { reason: { kind: 'interrupted' } })])).toEqual({
      open: false,
      interruptedTail: true,
    })
    // The LAST turn/end wins: a later completed closer clears the flag.
    expect(
      scanOpenTurn([
        ev('turn/end', { reason: { kind: 'interrupted' } }),
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'completed' } }),
      ]),
    ).toEqual({ open: false })
  })

  it('folds the route the stored log proves, selection pending over request header', () => {
    // A selection nobody used yet is what the next request would take.
    expect(scanOpenTurn([ev('turn/start'), ev('model/selection', { provider: 'pi', model: 'm1' })]).route).toEqual({
      provider: 'pi',
      model: 'm1',
    })
    // The header alone still proves the route when no selection was ever logged.
    expect(
      scanOpenTurn([ev('request/header', { header: { config: { provider: 'ds', model: 'old' } } })]).route,
    ).toEqual({ provider: 'ds', model: 'old' })
    // A selection applies from the next request: it wins over an older header.
    expect(
      scanOpenTurn([
        ev('request/header', { header: { config: { provider: 'ds', model: 'old' } } }),
        ev('model/selection', { provider: 'pi', model: 'new' }),
      ]).route,
    ).toEqual({ provider: 'pi', model: 'new' })
    // A different header does not retire the pending selection (same fold as
    // the harness's modelSelection projection).
    expect(
      scanOpenTurn([
        ev('model/selection', { provider: 'pi', model: 'new' }),
        ev('request/header', { header: { config: { provider: 'ds', model: 'old' } } }),
      ]).route,
    ).toEqual({ provider: 'pi', model: 'new' })
    // No route evidence at all: no route key (the gate stays fail-closed).
    expect(scanOpenTurn([ev('turn/start')]).route).toBeUndefined()
  })
})

describe('boot sweep orchestration', () => {
  it('screens rows, confirms candidates by raw read, and decides only confirmed orphans', async () => {
    const { deps, sinks } = makeDeps(async () => [
      row('cand', { projections: TB_OPEN }),
      row('unk'),
      row('closedRow', { projections: TB_CLOSED }),
      row('liveRow', { running: true }),
    ])
    deps.readEvents = async (sessionId) => {
      sinks.reads.push(sessionId)
      return sessionId === 'cand'
        ? [ev('turn/start'), ev('assistant/message', { usage: { inputTokens: 100, cacheReadTokens: 50 } })]
        : [ev('turn/start'), ev('turn/end')]
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual(['cand', 'unk'])
    expect(sinks.decided).toEqual([{ sessionId: 'cand', at: 1000, contextTokens: 150 }])
    expect(sinks.applied).toHaveLength(1)
    expect(summary(sinks)?.detail).toEqual({
      rows: 4,
      live: 1,
      closed: 1,
      candidates: 2,
      unknown: 1,
      reads: 2,
      cacheHits: 0,
      revived: 1,
      parked: 0,
      confirmedClosed: 1,
      attached: 0,
    })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('seeds the machine route from the stored log before deciding the confirmed orphan', async () => {
    const order: string[] = []
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], {
      seedRoute: (sessionId, route) => order.push(`seed:${sessionId}:${route.provider}`),
    })
    const decide = deps.decide
    deps.decide = (sessionId, at, contextTokens) => {
      order.push(`decide:${sessionId}`)
      return decide(sessionId, at, contextTokens)
    }
    deps.readEvents = async () => [
      ev('turn/start'),
      ev('request/header', { header: { config: { provider: 'pi', model: 'm1' } } }),
    ]
    await runBootSweep(deps)
    // Route evidence lands before the decision, so the v2 gate never sees a
    // boot decision without a route.
    expect(order).toEqual(['seed:cand:pi', 'decide:cand'])
    expect(failures(sinks)).toHaveLength(0)
  })

  it('retries a listing that rejects during boot readiness', async () => {
    let calls = 0
    const { deps, sinks } = makeDeps(async () => {
      calls += 1
      if (calls === 1) throw new Error('listState not ready')
      return [row('cand', { projections: TB_OPEN })]
    })
    deps.readEvents = async () => [ev('turn/start')]
    await runBootSweep(deps)
    expect(calls).toBe(2)
    expect(sinks.decided).toHaveLength(1)
    expect(failures(sinks)).toHaveLength(0)
  })

  it('falls through to raw reads when no row carries a turnBoundary (projection-less deployment)', async () => {
    let calls = 0
    const { deps, sinks } = makeDeps(async () => {
      calls += 1
      return [row('plain')]
    })
    deps.readEvents = async () => [ev('turn/end')]
    await runBootSweep(deps)
    expect(calls).toBeGreaterThan(1)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ candidates: 1, confirmedClosed: 1 })
  })

  it('gives up with a loud line when the listing never answers', async () => {
    const { deps, sinks } = makeDeps(async () => {
      throw new Error('boom')
    })
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(failures(sinks)).toHaveLength(1)
    expect(failures(sinks)[0]?.detail).toMatchObject({ stage: 'list' })
    expect(summary(sinks)).toBeUndefined()
  })

  it('fails closed when the persistence seam is missing and candidates exist', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], { readEvents: undefined })
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(failures(sinks)[0]?.detail).toMatchObject({ stage: 'read' })
    expect(summary(sinks)).toBeUndefined()
  })

  it('never decides a session that attached between list and read', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], {
      isAttached: () => true,
    })
    deps.readEvents = async () => [ev('turn/start')]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ revived: 0, attached: 1 })
  })

  // revive-attach-sweep-1206: an attach alone only resumes the Agent — it
  // does not open a turn (browser auto re-attach at boot). The skip therefore
  // needs a live Owner AND an open turn; the attached-idle shape must keep
  // riding the decide chain or its red light hangs until a human types.
  it('decides an attached session whose raw tail is closed — attach alone is not a driver (attach-sweep 正例)', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_CLOSED_INTERRUPTED })], {
      isAttached: () => true,
    })
    deps.readEvents = async () => [ev('turn/start'), ev('turn/end', { reason: { kind: 'interrupted' } })]
    await runBootSweep(deps)
    expect(sinks.decided.map((d) => d.sessionId)).toEqual(['cand'])
    expect(summary(sinks)?.detail).toMatchObject({ revived: 1, attached: 0, confirmedClosed: 0 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('still skips an attached session whose raw tail sits inside an open turn — never double-drive (attach-sweep 反例)', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], {
      isAttached: () => true,
    })
    deps.readEvents = async () => [ev('turn/start'), ev('assistant/message', { usage: { inputTokens: 10, cacheReadTokens: 5 } })]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ revived: 0, attached: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('stops quietly when the sweep was aborted before it started', async () => {
    const controller = new AbortController()
    controller.abort()
    let called = false
    const { deps, sinks } = makeDeps(async () => {
      called = true
      return []
    })
    deps.signal = controller.signal
    await runBootSweep(deps)
    expect(called).toBe(false)
    expect(sinks.logged).toHaveLength(0)
  })

  it('contains a per-session read failure without abandoning the sweep', async () => {
    const { deps, sinks } = makeDeps(async () => [
      row('bad', { projections: TB_OPEN }),
      row('good', { projections: TB_OPEN }),
    ])
    deps.readEvents = async (sessionId) => {
      if (sessionId === 'bad') throw new Error('gone')
      return [ev('turn/start')]
    }
    await runBootSweep(deps)
    expect(sinks.decided.map((entry) => entry.sessionId)).toEqual(['good'])
    expect(failures(sinks)).toHaveLength(1)
    expect(failures(sinks)[0]).toMatchObject({ sessionId: 'bad' })
    expect(summary(sinks)?.detail).toMatchObject({ revived: 1 })
  })
})

describe('rule two screen + raw confirm (design §4.2, revive-restart-gap-1126)', () => {
  it('re-opens a closed row only for an error outcome or the restart-killed interrupted closer', () => {
    expect(classifySweepRow(row('E', { projections: TB_CLOSED_ERROR }))).toBe('candidate')
    const completed = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'completed', at: 5 } } }
    const blocked = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'blocked', at: 5 } } }
    const aborted = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'aborted', at: 5 } } }
    const interrupted = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'interrupted', at: 5 } } }
    const noOutcome = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: null } }
    expect(classifySweepRow(row('D', { projections: completed }))).toBe('closed')
    expect(classifySweepRow(row('B', { projections: blocked }))).toBe('closed')
    // A human stop lands as `aborted`: never re-opened (人为打断不唤醒).
    expect(classifySweepRow(row('A', { projections: aborted }))).toBe('closed')
    // The crash closer re-opens so the raw confirm can admit it (1130 leg).
    expect(classifySweepRow(row('I', { projections: interrupted }))).toBe('candidate')
    expect(classifySweepRow(row('N', { projections: noOutcome }))).toBe('closed')
    // A live owner always wins over the outcome projection.
    expect(classifySweepRow(row('L', { running: true, projections: TB_CLOSED_ERROR }))).toBe('live')
  })

  it('stamps the tail identity only for an error closer — the LAST turn/end wins', () => {
    expect(
      scanOpenTurn([ev('turn/end', { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } } })])
        .lastError,
    ).toEqual({ code: 'TRANSPORT', message: 'fetch failed' })
    // A later non-error closer clears the identity: the tail is not an error.
    expect(
      scanOpenTurn([
        ev('turn/end', { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'x' } } }),
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'interrupted' } }),
      ]).lastError,
    ).toBeUndefined()
    // An error closer after a non-error one stamps it.
    expect(
      scanOpenTurn([
        ev('turn/end', { reason: { kind: 'completed' } }),
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'slow' } } }),
      ]).lastError,
    ).toEqual({ code: 'TIMEOUT', message: 'slow' })
    // No reason at all (fixtures / odd writers): never stamped.
    expect(scanOpenTurn([ev('turn/start'), ev('turn/end')]).lastError).toBeUndefined()
  })

  it('decides an error-closed row when the classifier admits it (rule two positive)', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cerr', { projections: TB_CLOSED_ERROR })], {
      reviveClass: (code, message) => code === 'TRANSPORT' && message === 'fetch failed',
    })
    deps.readEvents = async () => [
      ev('turn/start'),
      ev('turn/end', { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } } }),
      ev('request/header', { header: { config: { provider: 'p', model: 'm' } } }),
    ]
    await runBootSweep(deps)
    expect(sinks.decided).toEqual([{ sessionId: 'cerr', at: 1000, contextTokens: undefined }])
    expect(sinks.applied).toHaveLength(1)
    expect(summary(sinks)?.detail).toMatchObject({
      rows: 1,
      candidates: 1,
      reads: 1,
      revived: 1,
      confirmedClosed: 0,
    })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('keeps the tail confirmed-closed when the classifier says no (wall/evicted class)', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cerr', { projections: TB_CLOSED_ERROR })], {
      reviveClass: () => false,
    })
    deps.readEvents = async () => [
      ev('turn/end', { reason: { kind: 'error', error: { code: 'BAD-REQUEST', message: 'wall class' } } }),
    ]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
  })

  it('fails closed when no classifier is bound at all (older binding)', async () => {
    const { deps, sinks } = makeDeps(async () => [row('cerr', { projections: TB_CLOSED_ERROR })])
    deps.readEvents = async () => [
      ev('turn/end', { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'x' } } }),
    ]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, confirmedClosed: 1 })
  })

  it('the raw log beats the projection screen: a non-error tail never decides', async () => {
    // The projection over-calls `error` (write-behind can lag either way);
    // the raw tail is a completed closer, so nothing may be decided.
    const { deps, sinks } = makeDeps(async () => [row('cerr', { projections: TB_CLOSED_ERROR })], {
      reviveClass: () => true,
    })
    deps.readEvents = async () => [ev('turn/start'), ev('turn/end', { reason: { kind: 'completed' } })]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, confirmedClosed: 1 })
  })

  it('宁漏: a screen-closed row is never read, whatever its raw tail says', async () => {
    // The projection says the turn completed, so the row never enters the
    // candidate face — no IO, no decide (the documented write-behind residual).
    const { deps, sinks } = makeDeps(async () => [row('done', { projections: TB_CLOSED })], {
      reviveClass: () => true,
    })
    deps.readEvents = async (sessionId) => {
      sinks.reads.push(sessionId)
      return []
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual([])
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ rows: 1, closed: 1, candidates: 0, reads: 0, revived: 0 })
  })
})

describe('restart-killed leg screen + raw confirm (restart-killed-no-revive-1130)', () => {
  it('正态: decides an interrupted-closed row through the same zero-quota chain', async () => {
    const { deps, sinks } = makeDeps(async () => [row('rk', { projections: TB_CLOSED_INTERRUPTED })])
    deps.readEvents = async (sessionId) => {
      sinks.reads.push(sessionId)
      return [
        ev('turn/start'),
        ev('turn/end', { reason: { kind: 'interrupted' } }),
        ev('request/header', { header: { config: { provider: 'p', model: 'm' } } }),
      ]
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual(['rk'])
    expect(sinks.decided).toEqual([{ sessionId: 'rk', at: 1000, contextTokens: undefined }])
    expect(sinks.applied).toHaveLength(1)
    expect(sinks.applied[0]?.some((record) => record.kind === 'decision' && record.action === 'revive')).toBe(true)
    expect(summary(sinks)?.detail).toMatchObject({
      rows: 1,
      candidates: 1,
      reads: 1,
      revived: 1,
      confirmedClosed: 0,
      parked: 0,
    })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('反态: a human stop (`aborted` tail) stays confirmed-closed even when the screen over-calls', async () => {
    // The projection lags and reads `interrupted`, but the raw tail is the
    // human-stop closer: the raw log owns the verdict — never decided.
    const { deps, sinks } = makeDeps(async () => [row('esc', { projections: TB_CLOSED_INTERRUPTED })], {
      reviveClass: () => true,
    })
    deps.readEvents = async () => [
      ev('turn/start'),
      ev('turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(sinks.applied).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('反态: a screen row for an aborted outcome is never even read (人为打断不唤醒)', async () => {
    const aborted = { values: { turnBoundary: { openTurnStartSeq: null }, lastTurnOutcome: { kind: 'aborted', at: 5 } } }
    const { deps, sinks } = makeDeps(async () => [row('esc2', { projections: aborted })], { reviveClass: () => true })
    deps.readEvents = async (sessionId) => {
      sinks.reads.push(sessionId)
      return [ev('turn/start')]
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual([])
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ closed: 1, candidates: 0, reads: 0, revived: 0 })
  })

  it('闸不豁免: a gate skip on an interrupted row still parks, never force-revives', async () => {
    const { deps, sinks } = makeDeps(async () => [row('rk2', { projections: TB_CLOSED_INTERRUPTED })])
    deps.readEvents = async () => [ev('turn/start'), ev('turn/end', { reason: { kind: 'interrupted' } })]
    deps.decide = (sessionId, at, contextTokens) => {
      sinks.decided.push({ sessionId, at, contextTokens })
      // Whatever the ruled chain decides (breaker/wall/quota here; frozen and
      // ask-card defer one layer later as v2-gate records) — the sweep parks
      // on a non-revive decision and never force-revives.
      return [{ kind: 'decision', at, sessionId, chainId: sessionId, action: 'skip', reason: 'breaker-trip' }]
    }
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(1)
    expect(summary(sinks)?.detail).toMatchObject({ revived: 0, parked: 1, confirmedClosed: 0 })
    expect(failures(sinks)).toHaveLength(0)
  })
})

describe('unsettled bg jobs = candidate cause (bgjob-receipt-wake-1216, 回执待投)', () => {
  it('正例: a checkpoint-closed + completed tail with `openBgJobs.open` non-empty rides the decide chain', async () => {
    // Screen: checkpoint proves the turn closed and the outcome reads
    // `completed`, but the pending-receipt signal re-opens the row — the raw
    // confirm then admits the completed tail past the closed-tail gate (the
    // third admission beside error / interrupted).
    expect(classifySweepRow(row('bg', { projections: TB_CLOSED_BGJOB }))).toBe('candidate')
    expect(openBgJobsOpen(row('bg', { projections: TB_CLOSED_BGJOB }))).toEqual(['job-1'])
    const { deps, sinks } = makeDeps(async () => [row('bg', { projections: TB_CLOSED_BGJOB })])
    deps.readEvents = async (sessionId) => {
      sinks.reads.push(sessionId)
      return [ev('turn/start'), ev('turn/end', { reason: { kind: 'completed' } })]
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual(['bg'])
    expect(sinks.decided).toEqual([{ sessionId: 'bg', at: 1000, contextTokens: undefined }])
    expect(sinks.applied).toHaveLength(1)
    expect(summary(sinks)?.detail).toMatchObject({
      rows: 1,
      candidates: 1,
      reads: 1,
      revived: 1,
      confirmedClosed: 0,
    })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('负例1: `open: []` is no signal — screen stays closed and a confirmed tail stays confirmed-closed', async () => {
    // Screen face: the key present but empty never widens the screen.
    expect(classifySweepRow(row('bg0s', { projections: TB_CLOSED_BGJOB_EMPTY }))).toBe('closed')
    expect(openBgJobsOpen(row('bg0s', { projections: TB_CLOSED_BGJOB_EMPTY }))).toEqual([])
    // Confirm face: a screen over-call (`error` projection) with `open: []`
    // and a raw completed tail lands confirmed-closed, exactly as before.
    const overcall = {
      values: {
        turnBoundary: { openTurnStartSeq: null },
        lastTurnOutcome: { kind: 'error', at: 5 },
        openBgJobs: { open: [] },
      },
    }
    const { deps, sinks } = makeDeps(async () => [row('bg0', { projections: overcall })], { reviveClass: () => true })
    deps.readEvents = async () => [ev('turn/start'), ev('turn/end', { reason: { kind: 'completed' } })]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('负例2: the `openBgJobs` key absent (无信号) changes nothing — confirmed-closed as before', async () => {
    // Screen over-calls `interrupted`, the raw tail is a plain completed
    // closer, and no openBgJobs key exists anywhere: confirmed-closed.
    expect(classifySweepRow(row('bgabs', { projections: TB_CLOSED }))).toBe('closed')
    expect(openBgJobsOpen(row('bgabs', { projections: TB_CLOSED }))).toEqual([])
    expect(openBgJobsOpen(row('bgabs2'))).toEqual([])
    const { deps, sinks } = makeDeps(async () => [row('bgabs', { projections: TB_CLOSED_INTERRUPTED })], {
      reviveClass: () => true,
    })
    deps.readEvents = async () => [ev('turn/start'), ev('turn/end', { reason: { kind: 'completed' } })]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('形状不对 = 无信号: a malformed `openBgJobs` reads as `[]` (fail-closed, 不劣化)', () => {
    const stringOpen = { values: { turnBoundary: { openTurnStartSeq: null }, openBgJobs: { open: 'job-1' } } }
    const nonStringIds = { values: { turnBoundary: { openTurnStartSeq: null }, openBgJobs: { open: [1, 2] } } }
    const noOpenField = { values: { turnBoundary: { openTurnStartSeq: null }, openBgJobs: {} } }
    expect(openBgJobsOpen(row('s1', { projections: stringOpen }))).toEqual([])
    expect(openBgJobsOpen(row('s2', { projections: nonStringIds }))).toEqual([])
    expect(openBgJobsOpen(row('s3', { projections: noOpenField }))).toEqual([])
    // A malformed signal alone never makes the row a candidate.
    expect(classifySweepRow(row('s1', { projections: stringOpen }))).toBe('closed')
    expect(classifySweepRow(row('s2', { projections: nonStringIds }))).toBe('closed')
  })

  it('反态: an aborted tail with no open job stays confirmed-closed (人为打断不唤醒，回执因不救它)', async () => {
    // The receipt cause admits `completed` tails — never the human-stop
    // closer: aborted raw tail + `open: []` + an interrupted screen over-call
    // → confirmed-closed, decide never runs.
    const screen = {
      values: {
        turnBoundary: { openTurnStartSeq: null },
        lastTurnOutcome: { kind: 'interrupted', at: 5 },
        openBgJobs: { open: [] },
      },
    }
    const { deps, sinks } = makeDeps(async () => [row('esc3', { projections: screen })], { reviveClass: () => true })
    deps.readEvents = async () => [
      ev('turn/start'),
      ev('turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(sinks.applied).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })
})

describe('QUOTA tail confirm admission — only while no wall holds (quota-strand-restart-1222)', () => {
  /** The incident tail: a QUOTA error closed the turn (wall class, not revivable). */
  const QUOTA_TAIL = [
    ev('turn/start'),
    ev('turn/end', { reason: { kind: 'error', error: { code: 'QUOTA', message: 'quota exceeded' } } }),
    ev('request/header', { header: { config: { provider: 'p', model: 'm' } } }),
  ]

  it('夹具绿: QUOTA 尾 ∧ 内存无墙 → 重启后进候选并 revive', async () => {
    const { deps, sinks } = makeDeps(async () => [row('q1', { projections: TB_CLOSED_ERROR })], {
      reviveClass: () => false, // QUOTA ∈ WALL_CODES: the classifier still says no
      wallActive: () => false, // a restart cleared the in-memory wall map
    })
    deps.readEvents = async () => QUOTA_TAIL
    await runBootSweep(deps)
    // The admitted tail rides the SAME zero-quota decide chain (no gate
    // exempted): decided, and the default harness decision revives.
    expect(sinks.decided).toEqual([{ sessionId: 'q1', at: 1000, contextTokens: undefined }])
    expect(sinks.applied).toHaveLength(1)
    expect(sinks.applied[0]?.some((record) => record.kind === 'decision' && record.action === 'revive')).toBe(true)
    expect(summary(sinks)?.detail).toMatchObject({
      rows: 1,
      candidates: 1,
      reads: 1,
      revived: 1,
      confirmedClosed: 0,
    })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('零干烧反例: QUOTA 尾 ∧ 有墙 → 维持 confirmedClosed 不复活', async () => {
    const { deps, sinks } = makeDeps(async () => [row('q2', { projections: TB_CLOSED_ERROR })], {
      reviveClass: () => false,
      wallActive: () => true, // the policy still holds the wall — no burn
    })
    deps.readEvents = async () => QUOTA_TAIL
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(sinks.applied).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('窄口径: 非 QUOTA 墙尾即便无墙也维持 confirmedClosed（准入只开 QUOTA 一面）', async () => {
    const { deps, sinks } = makeDeps(async () => [row('q3', { projections: TB_CLOSED_ERROR })], {
      reviveClass: () => false,
      wallActive: () => false,
    })
    deps.readEvents = async () => [
      ev('turn/start'),
      ev('turn/end', { reason: { kind: 'error', error: { code: 'AUTH', message: 'credential wall' } } }),
    ]
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(0)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 0, confirmedClosed: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('旧绑定缺 wallActive：QUOTA 尾仍可入（缺省=无墙），其他类不放宽', async () => {
    const { deps, sinks } = makeDeps(async () => [row('q4', { projections: TB_CLOSED_ERROR })], {
      reviveClass: () => false,
      // no wallActive bound — the optional dep reads as "no wall held"
    })
    deps.readEvents = async () => QUOTA_TAIL
    await runBootSweep(deps)
    expect(sinks.decided).toHaveLength(1)
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, revived: 1, confirmedClosed: 0 })
  })
})

describe('lean read + confirm cache legs (boot-sweep-starve-1228 甲/乙)', () => {
  it('operator binds only the lean seam and the candidate still confirms and decides', async () => {
    // Given a sweep whose deps carry readScan but no readEvents, When the sweep runs over one open-tail candidate, Then the lean read supplies the scan, the candidate decides with its contextTokens, and no failure line lands.
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], { readEvents: undefined })
    deps.readScan = async (sessionId) => {
      sinks.reads.push(`scan:${sessionId}`)
      return { open: true, contextTokens: 150 }
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual(['scan:cand'])
    expect(sinks.decided).toEqual([{ sessionId: 'cand', at: 1000, contextTokens: 150 }])
    expect(summary(sinks)?.detail).toMatchObject({ reads: 1, cacheHits: 0 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('operator binds both seams and only the lean read is driven', async () => {
    // Given a sweep whose deps carry readScan and readEvents together, When the sweep runs over one candidate, Then only the lean read is called and no failure line lands.
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })])
    deps.readEvents = async () => {
      sinks.reads.push('array')
      return []
    }
    deps.readScan = async () => {
      sinks.reads.push('lean')
      return { open: true }
    }
    await runBootSweep(deps)
    expect(sinks.reads).toEqual(['lean'])
    expect(failures(sinks)).toHaveLength(0)
  })

  it('operator restarts on an untouched transcript and the second sweep serves from cache', async () => {
    // Given a first sweep that remembered one confirm under revision r1, When a second sweep runs while the revision still matches, Then no second read happens, the decide chain still runs, and the summary reports cacheHits 1.
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], { readEvents: undefined })
    let reads = 0
    deps.readScan = async () => {
      reads += 1
      return { open: true, contextTokens: 42 }
    }
    const cache = new Map<string, { rev: string; scan: SweepScan }>()
    deps.confirmStore = {
      revision: () => 'r1',
      lookup: (id) => (cache.get(id)?.rev === 'r1' ? cache.get(id)?.scan : undefined),
      remember: (id, rev, scan) => {
        cache.set(id, { rev, scan })
      },
    }
    await runBootSweep(deps)
    expect(reads).toBe(1)
    expect(sinks.decided).toHaveLength(1)
    const first = sinks.logged.filter((record) => record.event === 'boot-sweep').at(-1)
    expect(first?.detail).toMatchObject({ reads: 1, cacheHits: 0 })
    // Second boot: the transcript is untouched, so the confirm is served
    // from the cache — but the DECIDE still runs (the cache replaces only
    // the read, never the decision chain).
    await runBootSweep(deps)
    expect(reads).toBe(1)
    expect(sinks.decided).toHaveLength(2)
    const second = sinks.logged.filter((record) => record.event === 'boot-sweep').at(-1)
    expect(second?.detail).toMatchObject({ reads: 1, cacheHits: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('operator grows the transcript between boots and the sweep falls back to a fresh read', async () => {
    // Given a cache whose revision moves from r1 to r2 between boots, When the second sweep runs, Then the stale record misses, a second read happens, and the summary still reports cacheHits 0.
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], { readEvents: undefined })
    let reads = 0
    let rev = 'r1'
    deps.readScan = async () => {
      reads += 1
      return { open: true }
    }
    const cache = new Map<string, { rev: string; scan: SweepScan }>()
    deps.confirmStore = {
      revision: () => rev,
      lookup: (id) => (cache.get(id)?.rev === rev ? cache.get(id)?.scan : undefined),
      remember: (id, key, scan) => {
        cache.set(id, { rev: key, scan })
      },
    }
    await runBootSweep(deps)
    expect(reads).toBe(1)
    rev = 'r2' // the transcript grew between boots
    await runBootSweep(deps)
    expect(reads).toBe(2)
    const second = sinks.logged.filter((record) => record.event === 'boot-sweep').at(-1)
    expect(second?.detail).toMatchObject({ reads: 1, cacheHits: 0 })
    expect(failures(sinks)).toHaveLength(0)
  })

  it('operator aborts mid-loop and the sweep logs the interrupted processed/remaining counts', async () => {
    // Given two candidates and a signal that aborts during the first confirm, When the sweep runs, Then one candidate decides, the summary still lands, and boot-sweep-interrupted reports processed 1 of 2.
    const controller = new AbortController()
    const { deps, sinks } = makeDeps(
      async () => [row('a', { projections: TB_OPEN }), row('b', { projections: TB_OPEN })],
      { readEvents: undefined },
    )
    deps.signal = controller.signal
    deps.readScan = async () => {
      controller.abort()
      return { open: true }
    }
    await runBootSweep(deps)
    const interrupted = sinks.logged.find((record) => record.event === 'boot-sweep-interrupted')
    expect(interrupted?.detail).toMatchObject({ processed: 1, remaining: 1, candidates: 2 })
    expect(summary(sinks)?.detail).toMatchObject({ candidates: 2, reads: 1 })
    expect(sinks.decided.map((entry) => entry.sessionId)).toEqual(['a'])
  })

  it('operator serves the second sweep entirely from cache and candidates still equal reads', async () => {
    // Given a closed-tail candidate confirmed and remembered on the first boot, When the second boot serves it from cache, Then the summary reports candidates 1, reads 1 and cacheHits 1 with no failure line.
    const { deps, sinks } = makeDeps(async () => [row('cand', { projections: TB_OPEN })], { readEvents: undefined })
    deps.readScan = async () => ({ open: false })
    const cache = new Map<string, { rev: string; scan: SweepScan }>()
    deps.confirmStore = {
      revision: () => 'r1',
      lookup: (id) => (cache.get(id)?.rev === 'r1' ? cache.get(id)?.scan : undefined),
      remember: (id, rev, scan) => {
        cache.set(id, { rev, scan })
      },
    }
    await runBootSweep(deps)
    await runBootSweep(deps)
    const second = sinks.logged.filter((record) => record.event === 'boot-sweep').at(-1)
    expect(second?.detail).toMatchObject({ candidates: 1, reads: 1, cacheHits: 1 })
    expect(failures(sinks)).toHaveLength(0)
  })
})
