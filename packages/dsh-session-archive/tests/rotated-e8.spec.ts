// @vitest-environment node
/**
 * The e8 reading for a rotated-out FSM record (fsm-retention-1202, plan §2.2
 * case A): the archive ledger carries the record, so an accepted task must not
 * be refused as `task-missing`, while an unreadable ledger stays fail-closed.
 *
 * Two faces are pinned on purpose, because the reading is delivered as a
 *方案 + fixture and the wiring itself is a T2 ruling:
 *   1. the proposed reading (`e8ReadingOfRotated`) over a real archive ledger;
 *   2. the CURRENT production behaviour (`computeFourTuple` still returns
 *      `task-missing`) so the gap the T2 ruling has to close stays visible.
 *
 * @module tests/rotated-e8.spec
 */

import { describe, expect, it } from 'vitest'
import { computeFourTuple, foldFourTuple, type FourTuple } from '../src/host/archive-verdict.ts'
import { e8ReadingOfRotated, parseRotatedIndex, SRC_ROTATED } from '../src/host/rotated-e8.ts'
import { fixtureSources } from './fixtures.ts'

const SID = 'session-rotated'
const REF = 'content/tech/ai/dsh/tasks.md#rotated-task'

function ledgerOf(record: unknown): string {
  return JSON.stringify({
    version: 1,
    kind: 'task-fsm-archive',
    entries: [{ taskRef: REF, rotatedAt: '2026-11-01T00:00:00.000Z', days: 30, evidence: {}, record }],
  })
}

const doneWithE8 = { state: 'done', history: [{ event: 'E1' }, { event: 'E8' }] }

describe('e8ReadingOfRotated — the proposed archive reading', () => {
  it('operator reads a rotated record that proves acceptance as passed', () => {
    // Given a ledger entry whose record is done and carries an E8 event.
    const rotated = parseRotatedIndex(ledgerOf(doneWithE8))
    // When the e8 reading is taken for that taskRef.
    const reading = e8ReadingOfRotated(REF, rotated)
    // Then the dimension passes with the rotated note, sourced at the ledger.
    expect(reading).toEqual({ state: 'pass', source: SRC_ROTATED, note: 'e8-rotated' })
  })

  it('operator refuses a rotated record that never reached done', () => {
    // Given a ledger entry whose record is still active (not terminal).
    const rotated = parseRotatedIndex(ledgerOf({ state: 'active', history: [{ event: 'E1' }] }))
    // When the e8 reading is taken for that taskRef.
    const reading = e8ReadingOfRotated(REF, rotated)
    // Then the dimension fails with the same note the live ledger would give.
    expect(reading).toEqual({ state: 'fail', source: SRC_ROTATED, note: 'task-not-done' })
  })

  it('operator refuses a rotated done record that has no E8 event', () => {
    // Given a ledger entry whose record is done but its history has no E8.
    const rotated = parseRotatedIndex(ledgerOf({ state: 'done', history: [{ event: 'E1' }] }))
    // When the e8 reading is taken for that taskRef.
    const reading = e8ReadingOfRotated(REF, rotated)
    // Then the dimension fails: E8 evidence is not optional after rotation.
    expect(reading).toEqual({ state: 'fail', source: SRC_ROTATED, note: 'no-e8-event' })
  })

  it('operator reports an unreadable ledger instead of guessing', () => {
    // Given ledger bytes that are not the archive document at all.
    const rotated = parseRotatedIndex('{ not json')
    // When the e8 reading is taken for a taskRef.
    const reading = e8ReadingOfRotated(REF, rotated)
    // Then the dimension is unreadable, so the fold blocks rather than passes.
    expect(reading).toEqual({ state: 'unreadable', source: SRC_ROTATED, note: 'archive-unreadable' })
    expect(parseRotatedIndex(null)).toBeNull()
  })

  it('operator leaves a taskRef the ledger does not carry to the caller', () => {
    // Given a readable ledger that holds no entry for this taskRef.
    const rotated = parseRotatedIndex(JSON.stringify({ version: 1, kind: 'task-fsm-archive', entries: [] }))
    // When the e8 reading is taken for that taskRef.
    const reading = e8ReadingOfRotated(REF, rotated)
    // Then no answer is produced, so the caller keeps `task-missing`.
    expect(reading).toBeUndefined()
  })

  it('operator rejects a ledger whose shape is not the archive document', () => {
    // Given bytes of some other JSON file (a state-shaped document).
    const rotated = parseRotatedIndex(JSON.stringify({ version: 1, scopes: {}, tasks: {} }))
    // When the index is parsed.
    const reading = e8ReadingOfRotated(REF, rotated)
    // Then the parse fails closed rather than exposing a second state file.
    expect(rotated).toBeNull()
    expect(reading).toEqual({ state: 'unreadable', source: SRC_ROTATED, note: 'archive-unreadable' })
  })
})

describe('computeFourTuple — the face the reading has to change', () => {
  it('operator still reads a rotated-out record as task-missing today', async () => {
    // Given an alive binding whose FSM record has been rotated out of the ledger.
    const sources = fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-fixture' } }, fsm: {} })
    // When the four-tuple is computed before the reading is wired.
    const result = await computeFourTuple(SID, sources)
    // Then the session is refused: this is the mis-block the T2 wiring closes.
    expect(result.verdict).toBe('UNSEALED')
    expect(result.detail).toBe('4t-red-e8')
    expect(result.readings.e8).toEqual({ state: 'fail', source: 'GET /api/task-fsm/state', note: 'task-missing' })
  })

  it('operator folds the same session to DONE once the rotated reading applies', async () => {
    // Given the identical sources plus a ledger that carries the taskRef.
    const sources = fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-fixture' } }, fsm: {} })
    const rotated = parseRotatedIndex(ledgerOf(doneWithE8))
    // When the e8 branch of the computed four-tuple is answered from the ledger.
    const result = await computeFourTuple(SID, sources)
    const e8 = e8ReadingOfRotated(REF, rotated)
    const readings: FourTuple = { ...result.readings, e8: e8 ?? result.readings.e8 }
    // Then the fold releases the session instead of mis-blocking it.
    expect(e8?.state).toBe('pass')
    expect(foldFourTuple(readings)).toEqual({ verdict: 'DONE', detail: '4t-pass' })
  })

  it('operator keeps the red when the ledger record itself proves nothing', async () => {
    // Given the same session but a ledger entry without E8 evidence.
    const sources = fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-fixture' } }, fsm: {} })
    const rotated = parseRotatedIndex(ledgerOf({ state: 'done', history: [{ event: 'E1' }] }))
    // When the e8 branch is answered from that ledger entry.
    const result = await computeFourTuple(SID, sources)
    const readings: FourTuple = { ...result.readings, e8: e8ReadingOfRotated(REF, rotated) ?? result.readings.e8 }
    // Then the fold still refuses: rotation never weakens the E8 evidence bar.
    expect(foldFourTuple(readings)).toEqual({ verdict: 'UNSEALED', detail: '4t-red-e8' })
  })
})
