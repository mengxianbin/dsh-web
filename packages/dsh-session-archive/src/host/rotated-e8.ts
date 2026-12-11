/**
 * The e8 dimension's reading for a record that has been **rotated out** of the
 * live FSM ledger (fsm-retention-1202, plan §2.2 case A).
 *
 * Why this exists: the e8 dimension keys on `tasks[taskRef]` from
 * `GET /api/task-fsm/state`, so a record the retention executor moved into the
 * archive ledger reads as `task-missing` -> `fail` -> the session is refused
 * for a task that was in fact accepted. The contract dimension already treats
 * "the FSM rotates" as a known fact (see the third-source comment in
 * `archive-verdict.ts`); this module supplies the symmetric e8 answer.
 *
 * Wiring status: the reading is **not wired**. `computeFourTuple` still runs
 * the original branch, which keeps the four-tuple criteria byte-identical
 * until the T2 ruling on `fsm-retention-1202` says otherwise; the fixtures in
 * `tests/rotated-e8.spec.ts` pin both faces (the proposed reading and the
 * current `task-missing` behaviour). Call `e8ReadingOfRotated` from the
 * `record === undefined` branch only after that ruling.
 *
 * Semantics preserved: E8 stays irreversible evidence. A rotated record that
 * never reached `done`, or reached `done` without an `E8` event, still reads
 * `fail`; an unreadable ledger reads `unreadable` (fail-closed, 查不清即拦),
 * never a silent pass. Only "the ledger carries this taskRef and it proves
 * acceptance" turns into `pass`.
 *
 * @module host/rotated-e8
 */

import type { DimReading, FsmTaskLike } from './archive-verdict.ts'

/** Structured source anchor for every reading this module produces. */
export const SRC_ROTATED = '$DSH_HOME/task-fsm-archive.json'

/** taskRef -> the archived record, exactly as the archive ledger stores it. */
export type RotatedIndex = Readonly<Record<string, FsmTaskLike>>

const KIND = 'task-fsm-archive'

function reading(state: DimReading['state'], note: string): DimReading {
  return { state, source: SRC_ROTATED, note }
}

/**
 * Parse the archive ledger's bytes into a taskRef index.
 *
 * @param raw - the ledger file contents; `null`/`undefined` = not readable.
 * @returns the index; `null` = unreadable (missing, not JSON, wrong `kind`,
 *   or any entry without a `taskRef` + `record` pair — one bad entry makes the
 *   whole ledger unreadable rather than silently dropping a rotated record,
 *   which would turn an accepted task back into `task-missing`).
 */
export function parseRotatedIndex(raw: string | null | undefined): RotatedIndex | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof doc !== 'object' || doc === null) return null
  const typed = doc as { kind?: unknown; entries?: unknown }
  if (typed.kind !== KIND || !Array.isArray(typed.entries)) return null
  const out: Record<string, FsmTaskLike> = {}
  for (const entry of typed.entries) {
    if (typeof entry !== 'object' || entry === null) return null
    const { taskRef, record } = entry as { taskRef?: unknown; record?: unknown }
    if (typeof taskRef !== 'string' || taskRef === '') return null
    if (typeof record !== 'object' || record === null) return null
    out[taskRef] = record as FsmTaskLike
  }
  return out
}

/**
 * The e8 reading for a taskRef the live ledger no longer carries.
 *
 * @param taskRef - the task the four-tuple is judging.
 * @param rotated - the parsed archive index, or `null` when unreadable.
 * @returns a reading when this module can answer, or `undefined` when the
 *   ledger is readable but does not carry the taskRef — the caller keeps the
 *   existing `fail` / `task-missing` branch in that case, so an unknown task
 *   is refused exactly as before.
 */
export function e8ReadingOfRotated(taskRef: string, rotated: RotatedIndex | null | undefined): DimReading | undefined {
  if (rotated === null || rotated === undefined) return reading('unreadable', 'archive-unreadable')
  const record = rotated[taskRef]
  if (record === undefined) return undefined
  if (record.state !== 'done') return reading('fail', 'task-not-done')
  const history = record.history ?? []
  if (!history.some((entry) => entry.event === 'E8')) return reading('fail', 'no-e8-event')
  return reading('pass', 'e8-rotated')
}
