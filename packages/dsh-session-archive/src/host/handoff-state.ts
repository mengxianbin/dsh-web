/**
 * The materialized handoff state (handoff-archive-unify-1223 G2): the §四
 * nine-key JSON stored under the session header extension `handoffState`
 * (键序 = `v/at/fp/e8/push/debt/bind/fly/arch`, 值 ≤500 chars — the S0
 * extension area shape, `session-ext-area-design-1217`, is harness-managed
 * and untouched here).
 *
 * Architecture (design §三 单源三渲染 + 双源漂移防线):
 * - **写面** = the turn/end leg materializes the freshly computed four-tuple
 *   into this state through ONE thin adapter ({@link writeHandoffState}) —
 *   the only harness-boundary call of this feature. 判据点③已拍（id=
 *   `q1-write-surface`「A ok」, 2026-12-23）= 选项 A · 事件载体: G1 lands
 *   `sessionController.updateExtensions({sessionId, extensions})` (merge
 *   write, async append) on harness `wt/handoff-archive-unify-1223`; until
 *   that branch lands the write leg fails LOUDLY here (⛔ no seam in harness
 *   main today — header deep-frozen, persistence exposes no rewrite).
 * - **读面** = both lamp faces parse `row.extensions.handoffState` O(1)
 *   ({@link handoffStateOfExtensions}); missing key / bad JSON / fingerprint
 *   drift / archive-bit drift all fold to `null` = fall back to the live
 *   four-tuple recompute — fail-closed, ⛔ never a stale green.
 * - The state is a MATERIALIZED VIEW, never a second authority: 现算 (git +
 *   board row + transcript) stays the source, this module only converts
 *   between the view and the readings in BOTH directions with one vocabulary
 *   each way (the source anchors are the SAME exported strings the 现算 leg
 *   stamps, so a state-served row cannot drift from a computed one).
 *
 * Non-materializable readings (any dim `unreadable`, or a third-source
 * contract hit whose row carries no taskRef anchor) simply produce no write —
 * readers then read an absent/stale-fingerprint state and recompute.
 * @module @linxin666/dsh-session-archive/host/handoff-state
 */

import {
  SRC_BOARD,
  SRC_DEBT,
  SRC_SAVE,
  SRC_SESSION_QUERY,
  foldFourTuple,
  type ArchiveVerdict,
  type DimReading,
  type FourTuple,
} from './archive-verdict.ts'

/** The extension key this state lives under (业务键单源在业务层; harness 不见语义). */
export const HANDOFF_STATE_KEY = 'handoffState'

/** Schema version (§四 `v`): parse refuses anything else → readers recompute. */
export const HANDOFF_STATE_VERSION = 1

/** The S0 extension-value budget (≤500 chars, harness-enforced shape). */
export const HANDOFF_STATE_VALUE_MAX = 500

/** §四 debt block: `n` = mechanical per-turn count, `adj` = sticky receipts (收口写, never refreshed). */
export interface HandoffStateDebt {
  readonly n: number
  readonly adj: readonly string[]
}

/** §四 state schema — the nine keys, verbatim. */
export interface HandoffState {
  readonly v: number
  readonly at: string
  readonly fp: string
  readonly e8: 'x' | 'o' | 'm'
  readonly push: string
  readonly debt: HandoffStateDebt
  readonly bind: 'alive' | 'dead' | 'none'
  readonly fly: number
  readonly arch: 0 | 1
}

/** The nine keys in §四 order (the acceptance① 键齐 check reads this list). */
export const HANDOFF_STATE_KEYS = ['v', 'at', 'fp', 'e8', 'push', 'debt', 'bind', 'fly', 'arch'] as const

/** `push` value vocabulary: the repos cell when the reading carries it, `ok` for a reached n/n (the exact n lives in no DimReading note). */
const PUSH_OK = 'ok'
const PUSH_CELL_RE = /^\d+\/\d+$/

/**
 * Parse one handoffState value (string JSON or already-decoded object) with
 * the full nine-key + shape check. ANY deviation — not JSON, wrong `v`,
 * missing key, bad enum, bad debt block — answers `null`, and the caller
 * falls back to the live recompute (fail-closed, ⛔ never a partial state).
 * Extra keys are tolerated (forward noise within `v` never breaks a reader).
 * @param raw - the extension value as stored, or a decoded candidate.
 * @returns the state, or `null` when the value is absent/unusable.
 */
export function parseHandoffState(raw: unknown): HandoffState | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    if (raw === '') return null
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.v !== HANDOFF_STATE_VERSION) return null
  if (typeof record.at !== 'string' || record.at === '') return null
  if (typeof record.fp !== 'string' || record.fp === '') return null
  if (record.e8 !== 'x' && record.e8 !== 'o' && record.e8 !== 'm') return null
  if (typeof record.push !== 'string' || !(record.push === PUSH_OK || PUSH_CELL_RE.test(record.push))) return null
  if (record.bind !== 'alive' && record.bind !== 'dead' && record.bind !== 'none') return null
  if (typeof record.fly !== 'number' || !Number.isInteger(record.fly) || record.fly < 0) return null
  if (record.arch !== 0 && record.arch !== 1) return null
  const debt = record.debt
  if (typeof debt !== 'object' || debt === null || Array.isArray(debt)) return null
  const n = (debt as Record<string, unknown>).n
  const adj = (debt as Record<string, unknown>).adj
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return null
  if (!Array.isArray(adj) || adj.some((item) => typeof item !== 'string')) return null
  return {
    v: HANDOFF_STATE_VERSION,
    at: record.at,
    fp: record.fp,
    e8: record.e8,
    push: record.push,
    debt: { n, adj: [...(adj as string[])] },
    bind: record.bind,
    fly: record.fly,
    arch: record.arch,
  }
}

/**
 * Read the state out of an S0 extensions record (the ONE read shape every
 * face uses — list lamp, seal-check, the writer's sticky-adj read alike).
 * @param extensions - `row.extensions` / header extensions, or absent.
 * @returns the parsed state, or `null` (missing key / bad value → recompute).
 */
export function handoffStateOfExtensions(
  extensions: Readonly<Record<string, string>> | undefined | null,
): HandoffState | null {
  if (extensions === undefined || extensions === null) return null
  return parseHandoffState(extensions[HANDOFF_STATE_KEY])
}

/**
 * Serialize to the stored value, enforcing the ≤500-char S0 budget. Over
 * budget, the §四 瘦身顺序 applies its effective step — `adj` trims to its
 * latest entry (收口裁决的历史条目 are the design-sanctioned loss here); a
 * value still over budget THROWS so the turn-end leg warns loudly instead of
 * silently writing an unshippable value.
 * @param state - the state to store.
 * @returns the JSON value.
 * @throws when even the trimmed form exceeds {@link HANDOFF_STATE_VALUE_MAX}.
 */
export function serializeHandoffState(state: HandoffState): string {
  const value = JSON.stringify(state)
  if (value.length <= HANDOFF_STATE_VALUE_MAX) return value
  if (state.debt.adj.length > 1) {
    const slim = JSON.stringify({ ...state, debt: { ...state.debt, adj: state.debt.adj.slice(-1) } })
    if (slim.length <= HANDOFF_STATE_VALUE_MAX) return slim
  }
  throw new Error(`handoff-state: serialized value ${String(value.length)} chars exceeds the ${String(HANDOFF_STATE_VALUE_MAX)}-char extension budget`)
}

/** Inputs of one state write; `at` defaults to the refresh clock (§四 停轮时钟). */
export interface HandoffStateInput {
  readonly fp: string
  readonly e8: 'x' | 'o' | 'm'
  readonly push: string
  readonly debtN: number
  readonly adj: readonly string[]
  readonly bind: 'alive' | 'dead' | 'none'
  readonly fly: number
  readonly arch: 0 | 1
  readonly at?: string
}

/**
 * Build one §四 state (key order fixed = §四 order, so the stored JSON is
 * diff-stable). `debt.adj` is copied — the caller owns stickiness (only the
 * closeout writes receipts; the turn-end refresh carries the old list over).
 * @param input - the materialized readings' codes plus fingerprint/clock.
 * @returns the state ready to serialize.
 */
export function buildHandoffState(input: HandoffStateInput): HandoffState {
  return {
    v: HANDOFF_STATE_VERSION,
    at: input.at ?? new Date().toISOString(),
    fp: input.fp,
    e8: input.e8,
    push: input.push,
    debt: { n: input.debtN, adj: [...input.adj] },
    bind: input.bind,
    fly: input.fly,
    arch: input.arch,
  }
}

/** The §四 codes folded out of one four-tuple (write side). */
export interface HandoffStateCodes {
  readonly e8: 'x' | 'o' | 'm'
  readonly push: string
  readonly debtN: number
  readonly bind: 'alive' | 'dead' | 'none'
}

/**
 * Convert four-tuple readings into §四 codes — `null` when the readings are
 * NOT materializable and the write leg must skip:
 * - any dim `unreadable` (无定论不物化; readers then recompute fail-closed);
 * - a third-source contract hit (`transcript-taskref` / `commit-taskref`):
 *   its taskRef lives in no session.query row, so a state-served seal-check
 *   row could not re-anchor the handoff merge — those sessions keep the
 *   full recompute (round-trip completeness over coverage).
 * @param readings - the freshly computed four-tuple.
 * @returns the codes, or `null` = do not write.
 */
export function codesOfReadings(readings: FourTuple): HandoffStateCodes | null {
  const contract = readings.contract
  let bind: HandoffStateCodes['bind']
  if (contract.state === 'pass' && contract.note === 'alive-binding') bind = 'alive'
  else if (contract.state === 'fail' && contract.note === 'binding-not-alive') bind = 'dead'
  else if (contract.state === 'pass' && contract.note === 'non-task-session') bind = 'none'
  else return null

  const e8Reading = readings.e8
  let e8: HandoffStateCodes['e8']
  if (e8Reading.state === 'pass') e8 = 'x'
  else if (e8Reading.note === 'task-not-done') e8 = 'o'
  else if (e8Reading.note === 'task-missing') e8 = 'm'
  else return null

  const pushed = readings.pushed
  let push: string
  if (pushed.state === 'pass') push = pushed.note === 'no-changed-repos' ? '0/0' : PUSH_OK
  else if (pushed.state === 'fail') {
    const cell = /^not-reached-(\d+)of(\d+)$/.exec(pushed.note)
    if (cell === null) return null
    push = `${cell[1]}/${cell[2]}`
  } else return null

  const debt = readings.debt
  let debtN: number
  if (debt.state === 'pass') debtN = 0
  else if (debt.state === 'fail') {
    const count = /^debt-markers-(\d+)$/.exec(debt.note)
    if (count === null) return null
    debtN = Number(count[1])
  } else return null

  return { e8, push, debtN, bind }
}

/**
 * Reconstruct the four-tuple readings from a state (read side) — the exact
 * inverse of {@link codesOfReadings}, stamped with the SAME exported source
 * anchors the 现算 leg uses so both faces serve identical rows.
 * `bind: 'none'` is the vacuous non-task four-tuple (`4t-non-task`), which
 * is why the write side never materializes a third-source hit under it.
 * @param state - a parsed (therefore shape-valid) state.
 * @returns the readings a state-served row carries.
 */
export function stateFourTuple(state: HandoffState): FourTuple {
  if (state.bind === 'none') {
    return {
      contract: { state: 'pass', source: SRC_SESSION_QUERY, note: 'non-task-session' },
      e8: { state: 'pass', source: SRC_BOARD, note: 'not-applicable' },
      pushed: { state: 'pass', source: SRC_SAVE, note: 'not-applicable' },
      debt: { state: 'pass', source: SRC_DEBT, note: 'not-applicable' },
    }
  }
  const contract: DimReading = state.bind === 'alive'
    ? { state: 'pass', source: SRC_SESSION_QUERY, note: 'alive-binding' }
    : { state: 'fail', source: SRC_SESSION_QUERY, note: 'binding-not-alive' }
  const e8: DimReading = state.e8 === 'x'
    ? { state: 'pass', source: SRC_BOARD, note: 'e8-done' }
    : state.e8 === 'o'
      ? { state: 'fail', source: SRC_BOARD, note: 'task-not-done' }
      : { state: 'fail', source: SRC_BOARD, note: 'task-missing' }
  let pushed: DimReading
  if (state.push === '0/0') pushed = { state: 'pass', source: SRC_SAVE, note: 'no-changed-repos' }
  else if (state.push === PUSH_OK) pushed = { state: 'pass', source: SRC_SAVE, note: 'reached-push-lines' }
  else {
    const [reached, changed] = state.push.split('/').map(Number)
    pushed = { state: 'fail', source: SRC_SAVE, note: `not-reached-${String(reached)}of${String(changed)}` }
  }
  const debt: DimReading = state.debt.n === 0
    ? { state: 'pass', source: SRC_DEBT, note: 'no-debt-markers' }
    : { state: 'fail', source: SRC_DEBT, note: `debt-markers-${String(state.debt.n)}` }
  return { contract, e8, pushed, debt }
}

/**
 * The seal-check / lamp row a state serves — the same fold the recompute
 * runs ({@link foldFourTuple}), so a fresh state and a live recompute answer
 * byte-identical `verdict`/`detail`; the non-task tier keeps its dedicated
 * `4t-non-task` detail. `taskRef` rides only when the caller's row carried
 * one (the S0 dual-read anchor).
 * @param id - canonical session id.
 * @param state - the fresh parsed state.
 * @param taskRef - the row's taskRef anchor, when present.
 * @returns the ArchiveVerdict row.
 */
export function verdictRowOfState(id: string, state: HandoffState, taskRef?: string): ArchiveVerdict {
  const readings = stateFourTuple(state)
  if (state.bind === 'none') return { id, verdict: 'DONE', detail: '4t-non-task', readings }
  return {
    id,
    ...foldFourTuple(readings),
    readings,
    ...(taskRef === undefined || taskRef === '' ? {} : { taskRef }),
  }
}

/** The host face the write leg calls — G1 will pin the final name/shape. */
interface HandoffStateWriteFace {
  updateExtensions?(request: {
    readonly sessionId: string
    readonly extensions: Record<string, string>
  }): unknown | Promise<unknown>
}

/**
 * THE single harness-boundary call of this feature (G2 → G1 seam): persist
 * the state into the session's header extensions through the in-process
 * `sessionController` face — `controller.updateExtensions({ sessionId,
 * extensions })`, a MERGE write (only the passed keys overwrite; other keys
 * and deletions are untouched).
 *
 * 判据点③已拍（ask 回执 id=`q1-write-surface` custom「A ok」, date 2026-12-23）
 * = 选项 A · 事件载体: G1 lands `updateExtensions` on harness
 * `wt/handoff-archive-unify-1223` (event carrier + append persistence; the
 * `session.query` row's `extensions` stays folded by harness `routes.ts
 * toRow()`). The method does NOT exist in harness main yet — until G1's
 * branch lands, every turn-end write fails LOUDLY here (⛔ never a silent
 * skip, never a bypass around header persistence: a write the read face
 * cannot see would be worthless).
 *
 * Under option A the harness write is an ASYNC append: this adapter awaits
 * it, and a rejection propagates so the turn-end leg warns with the session
 * id (响亮, ⛔ 不吞). Readers are carrier-agnostic either way — every face
 * consumes `row.extensions.handoffState`.
 * @param ctx - the plugin context (in-process service faces).
 * @param sessionId - the session whose extensions update.
 * @param state - the state to persist (serialized + budget-checked here).
 * @throws when the face is absent/unreadable, the append rejects, or the
 *   value exceeds budget.
 */
export async function writeHandoffState(ctx: unknown, sessionId: string, state: HandoffState): Promise<void> {
  const value = serializeHandoffState(state)
  const getter = (ctx as { get?(name: string): unknown } | undefined)?.get
  if (typeof getter !== 'function') {
    throw new Error('handoff-state: context exposes no service face getter (TODO(handoff-archive-unify-1223/G1))')
  }
  let face: HandoffStateWriteFace | undefined
  try {
    face = getter.call(ctx, 'sessionController') as HandoffStateWriteFace | undefined
  } catch (error) {
    throw new Error(`handoff-state: sessionController face unreadable (${error instanceof Error ? error.message : String(error)})`)
  }
  if (typeof face?.updateExtensions !== 'function') {
    throw new Error('handoff-state: host exposes no sessionController.updateExtensions (TODO(handoff-archive-unify-1223/G1): awaiting G1 landing on harness wt/handoff-archive-unify-1223, 判据点③=选项A 事件载体)')
  }
  await face.updateExtensions({ sessionId, extensions: { [HANDOFF_STATE_KEY]: value } })
}
