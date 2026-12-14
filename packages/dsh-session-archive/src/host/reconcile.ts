/**
 * Half-state reconciliation (archive-leg-auth401-1129, 收窄版分期 3): the
 * read-only answer to "FSM = `done` AND the record's session is not
 * archived", plus the classification the heal route selects from.
 *
 * The FSM side is read from `$DSH_HOME/task-fsm-state.json` — dsh-task-fsm's
 * machine authority, consumed READ-ONLY here (this plugin never writes it).
 * The archive side reuses the exact per-id state `/archive` decides from
 * (`ArchiveService.targetStates`), so this report can never disagree with
 * what an archive would do: same existence rule, same archive-set membership.
 *
 * Classification per done row that names a session:
 *   - `archived`      → counted only (no gap, never listed, never healable);
 *   - `half-state`    → found but not archived: the actionable gap (补归档);
 *   - `session-gone`  → neither archived nor found: reported so the account
 *                       balances (补记账 = loud classification, NEVER a
 *                       fabricated ledger entry — 归档时间绝不虚构).
 * @module @linxin666/dsh-session-archive/host/reconcile
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalSessionId } from './session-files.ts'

/** One FSM record that landed `done` and names a session to archive. */
export interface FsmDoneRow {
  readonly taskRef: string
  /** Canonical session id (already `session-` prefixed). */
  readonly sessionId: string
  readonly title: string
  /** ISO timestamp of the record's last `E8` history entry (empty when absent). */
  readonly doneAt: string
}

/** The two exception classes a done row can land in (archived rows are counted, not listed). */
export type HalfStateClass = 'half-state' | 'session-gone'

export interface HalfStateRow extends FsmDoneRow {
  readonly classification: HalfStateClass
}

export interface HalfStateTotals {
  /** FSM records in state `done`. */
  readonly done: number
  /** Done records without a session id — nothing to archive, never a half-state. */
  readonly noSession: number
  /** Done records that name a session (= done − noSession). */
  readonly withSession: number
  readonly archived: number
  readonly halfStates: number
  readonly sessionGone: number
}

export interface HalfStateReport {
  /** Absolute path of the FSM state file this report read. */
  readonly fsmPath: string
  readonly generatedAt: string
  readonly totals: HalfStateTotals
  /** Exception rows only, sorted by taskRef (stable output for machine checks). */
  readonly rows: readonly HalfStateRow[]
}

/** What the classification consumes per id — structurally the `targetStates` answer. */
export interface ReconcileTargetState {
  readonly found: boolean
  readonly archived: boolean
}

/** Parse result: the `done` scan of one FSM state document. */
export interface FsmScan {
  readonly done: number
  readonly noSession: number
  readonly rows: readonly FsmDoneRow[]
}

/** One persisted ARCHIVE-HELD intent (archive-held-race-1214) — any record state. */
export interface FsmHeldRow {
  readonly taskRef: string
  /** Canonical session id (already `session-` prefixed). */
  readonly sessionId: string
  /** ISO timestamp of the hold (empty when absent or malformed). */
  readonly at: string
}

/** Parse result: the done scan plus the persisted ARCHIVE-HELD intents. */
export interface FsmArchiveIntentScan {
  readonly done: FsmScan
  /**
   * Held-intent rows from records in ANY state (archive-held-race-1214): the
   * E8→E17 window race rebound the record before the turn-end net-bottom
   * ran, so the done row is gone and the persisted intent is the only
   * remaining signal that this session still owes an archive.
   */
  readonly heldRows: readonly FsmHeldRow[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function lastE8At(history: unknown): string {
  if (!Array.isArray(history)) return ''
  let at = ''
  for (const entry of history) {
    if (isRecord(entry) && entry.event === 'E8' && typeof entry.at === 'string') at = entry.at
  }
  return at
}

/**
 * The persisted ARCHIVE-HELD entries of one record (archive-held-race-1214).
 * Malformed entries are skipped — the read face tolerates per-entry residue
 * (`history` precedent) and only whole-document damage throws loudly.
 * @param taskRef - the record's key (echoed into each row).
 * @param raw - the raw record value.
 * @returns one row per held entry, canonical ids only.
 */
function heldRowsOf(taskRef: string, raw: Record<string, unknown>): FsmHeldRow[] {
  const held = raw.heldArchive
  if (!Array.isArray(held)) return []
  const rows: FsmHeldRow[] = []
  for (const entry of held) {
    if (!isRecord(entry)) continue
    const rawId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
    if (rawId === '' || rawId === 'session-') continue
    rows.push({ taskRef, sessionId: canonicalSessionId(rawId), at: typeof entry.at === 'string' ? entry.at : '' })
  }
  return rows
}

/**
 * Pure parse of one task-fsm-state document: every record in state `done`,
 * split into rows that name a session and the `noSession` count, plus every
 * persisted ARCHIVE-HELD intent regardless of record state
 * (archive-held-race-1214). Malformed documents throw loudly (可用性门 ④:
 * 档缺失/损坏响亮报错，不静默降级).
 * @param doc - parsed content of `$DSH_HOME/task-fsm-state.json`.
 * @returns the done scan with rows sorted by taskRef, and the held rows.
 */
export function parseFsmArchiveIntents(doc: unknown): FsmArchiveIntentScan {
  if (!isRecord(doc)) throw new Error('malformed task-fsm state: expected a JSON object')
  const tasks = doc.tasks
  if (!isRecord(tasks)) throw new Error('malformed task-fsm state: missing the `tasks` map')
  let done = 0
  let noSession = 0
  const rows: FsmDoneRow[] = []
  const heldRows: FsmHeldRow[] = []
  for (const [taskRef, raw] of Object.entries(tasks)) {
    if (!isRecord(raw)) continue
    heldRows.push(...heldRowsOf(taskRef, raw))
    if (raw.state !== 'done') continue
    done += 1
    const session = isRecord(raw.session) ? raw.session : undefined
    const rawId = typeof session?.id === 'string' ? session.id.trim() : ''
    // A blank id (or the bare `session-` prefix a canonicalizer would keep
    // verbatim) names no session: nothing to archive, not a half-state.
    if (rawId === '' || rawId === 'session-') {
      noSession += 1
      continue
    }
    rows.push({
      taskRef,
      sessionId: canonicalSessionId(rawId),
      title: typeof raw.title === 'string' ? raw.title : '',
      doneAt: lastE8At(raw.history),
    })
  }
  rows.sort((left, right) => (left.taskRef < right.taskRef ? -1 : left.taskRef > right.taskRef ? 1 : 0))
  heldRows.sort((left, right) => (left.taskRef < right.taskRef ? -1 : left.taskRef > right.taskRef ? 1 : 0))
  return { done: { done, noSession, rows }, heldRows }
}

/**
 * Done-scan-only view of {@link parseFsmArchiveIntents}
 * (archive-held-race-1214 split the reader; identical behavior and errors).
 * @param doc - parsed content of `$DSH_HOME/task-fsm-state.json`.
 * @returns the done scan with rows sorted by taskRef.
 */
export function parseFsmDoneRows(doc: unknown): FsmScan {
  return parseFsmArchiveIntents(doc).done
}

/**
 * Read and parse `$DSH_HOME/task-fsm-state.json` once, answering both the
 * done scan and the persisted ARCHIVE-HELD intents
 * (archive-held-race-1214). An absent or unparseable file throws with the
 * path in the message — the read-only对账 must never answer "zero half-states"
 * because its input went missing.
 * @param fsmPath - absolute path of the FSM state file.
 */
export async function readFsmArchiveIntents(fsmPath: string): Promise<FsmArchiveIntentScan> {
  let raw: string
  try {
    raw = await readFile(fsmPath, 'utf8')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`unreadable task-fsm state at ${fsmPath}: ${detail}`)
  }
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`unparseable task-fsm state at ${fsmPath}: ${detail}`)
  }
  return parseFsmArchiveIntents(doc)
}

/**
 * Done-scan-only read of the FSM state file (archive-held-race-1214 split
 * the reader; identical behavior and error messages).
 * @param fsmPath - absolute path of the FSM state file.
 */
export async function readFsmDoneRows(fsmPath: string): Promise<FsmScan> {
  return (await readFsmArchiveIntents(fsmPath)).done
}

/**
 * Classify a done scan against per-id archive state (the `/archive`
 * `targetStates` answer). Pure: no IO, no clock of its own — `generatedAt`
 * is injected so fixtures stay deterministic.
 * @param scan - the FSM done scan.
 * @param states - canonical session id → `{found, archived}`.
 * @param fsmPath - path echoed into the report.
 * @param generatedAt - ISO timestamp echoed into the report.
 */
export function classifyHalfStates(
  scan: FsmScan,
  states: ReadonlyMap<string, ReconcileTargetState>,
  fsmPath: string,
  generatedAt: string,
): HalfStateReport {
  const rows: HalfStateRow[] = []
  let archived = 0
  let halfStates = 0
  let sessionGone = 0
  for (const row of scan.rows) {
    const state = states.get(row.sessionId) ?? { found: false, archived: false }
    if (state.archived) {
      archived += 1
      continue
    }
    if (state.found) {
      halfStates += 1
      rows.push({ ...row, classification: 'half-state' })
    } else {
      sessionGone += 1
      rows.push({ ...row, classification: 'session-gone' })
    }
  }
  return {
    fsmPath,
    generatedAt,
    totals: {
      done: scan.done,
      noSession: scan.noSession,
      withSession: scan.rows.length,
      archived,
      halfStates,
      sessionGone,
    },
    rows,
  }
}

/** Absolute path of the FSM state file inside one DSH home. */
export function fsmStatePath(dshHome: string): string {
  return join(dshHome, 'task-fsm-state.json')
}
