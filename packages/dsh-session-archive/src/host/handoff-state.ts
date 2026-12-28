/**
 * The materialized handoff state (handoff-archive-unify-1223 G2): the §四
 * JSON (v3, archive-verdict-hotspot-1226) stored under the session
 * header extension `handoffState`
 * (键序 = `v/at/fp/e8/push/debt/bind/fly/arch/ref/tm`, 值 ≤500 chars — the S0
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
 * v2（两清一留，判据源 = 用户 2026-12-24「【不可物化】两清 一留，也带在施工计划里」）:
 * an unreadable dim / third-source contract hit no longer vanishes silently —
 * the write leg records `u` codes (`debt.n = -1`) so the attempt stays
 * auditable in-state, while readers refuse any `u` state → recompute
 * (fail-closed, identical verdicts to the old skip). When NOTHING can be
 * written (no readings / row unreadable) the previous state is RETAINED and
 * the skip is counted loudly ({@link recordMaterializeSkip} — 响亮计数,
 * ⛔ never a silent return).
 *
 * v3（命中率腿, archive-verdict-hotspot-1226, 判据源 = ask 回执选 B「u 码 state
 * 可服务、schema v2→v3/跨仓契约/金标向量同批改」）: the two refusals that cost a
 * full recompute on EVERY request become servable codes —
 * `bind:'t'`（transcript 第三源命中）、`push:'ax'` / `debt.n:-2`（该单提交轴读不
 * 到）— each carrying the byte-identical source+note the 现算 leg stamps, plus
 * the `tm` transcript stamp that gates them (a transcript that changed since the
 * write → mismatch → 现算, ⛔ never a stale serve). `commit-taskref` and the
 * generic `u`/`-1` refusals are unchanged (no freshness stamp exists for them).
 * v2 values answer `null` → one-time recompute wave (documented version-bump
 * behaviour); m-note `task-status.py _HANDOFF_STATE_V` 同批 = 3.
 * @module @linxin666/dsh-session-archive/host/handoff-state
 */

import {
  SRC_BOARD,
  SRC_DEBT,
  SRC_SAVE,
  SRC_SESSION_QUERY,
  SRC_THIRD,
  foldFourTuple,
  type ArchiveVerdict,
  type DimReading,
  type FourTuple,
} from './archive-verdict.ts'

/** The extension key this state lives under (业务键单源在业务层; harness 不见语义). */
export const HANDOFF_STATE_KEY = 'handoffState'

/** Schema version (§四 `v`): parse refuses anything else → readers recompute. v3 = 可服务枚举 + `tm` transcript stamp (archive-verdict-hotspot-1226 命中率腿: `bind:'t'` / `push:'ax'` / `debt.n:-2` 从「写 u 拒服」升为可服务, 判据源 = ask 回执选 B「u 码 state 可服务、schema v2→v3/跨仓契约/金标向量同批改」); a v2 value answers null → one-time recompute wave (same documented behaviour as the v1→v2 bump). Cross-repo contract = m-note `scripts/dsh/task-status.py _HANDOFF_STATE_V` 同批改. */
export const HANDOFF_STATE_VERSION = 3

/** The S0 extension-value budget (≤500 chars, harness-enforced shape). */
export const HANDOFF_STATE_VALUE_MAX = 500

/** §四 debt block: `n` = mechanical per-turn count (`-1` = unreadable, `-2` = 轴读不到 task-commits-unreadable, v3 可服务), `adj` = sticky receipts (收口写, never refreshed). */
export interface HandoffStateDebt {
  readonly n: number
  readonly adj: readonly string[]
}

/** §四 state schema — the eleven keys (v3), verbatim. `u` = unreadable (两清①, 仍拒服), `t`/`ax`/`-2` = 可服务的读不到码 (v3), `ref` = taskRef anchor (两清②: 绑定漂移清零可见), `tm` = transcript content stamp (v3, 可服务三码的服务前提). */
export interface HandoffState {
  readonly v: number
  readonly at: string
  readonly fp: string
  readonly e8: 'x' | 'o' | 'm' | 'u'
  readonly push: string
  readonly debt: HandoffStateDebt
  readonly bind: 'alive' | 'dead' | 'none' | 'u' | 't'
  readonly fly: number
  readonly arch: 0 | 1
  readonly ref: string
  /** `mtimeMs:size` of the session's latest transcript at write time; absent on a value that predates v3, `''` when unreadable — either way the 可服务三码 refuse to serve. */
  readonly tm?: string
}

/** The keys in §四 order (the acceptance① 键齐 check reads this list; 11 keys since v3). */
export const HANDOFF_STATE_KEYS = ['v', 'at', 'fp', 'e8', 'push', 'debt', 'bind', 'fly', 'arch', 'ref', 'tm'] as const

/** `push` value vocabulary: the repos cell when the reading carries it, `ok` for a reached n/n (the exact n lives in no DimReading note). */
const PUSH_OK = 'ok'
const PUSH_CELL_RE = /^\d+\/\d+$/

/**
 * v3 可服务码 (archive-verdict-hotspot-1226 命中率腿): the three readings that
 * used to fold to `u`/`-1` (→ reader refuses → 现算 every request) and are now
 * SERVED, each mapped to the byte-identical note the 现算 leg stamps:
 * - `bind: 't'` = `contract` note `transcript-taskref` (transcript third-source hit)
 * - `push: 'ax'` / `debt.n: -2` = note `task-commits-unreadable` (该单提交轴读不到)
 *
 * `bind: 'c'` (commit-taskref) deliberately STAYS `u`: that evidence comes from
 * a full-history `git log` scan with no cheap freshness stamp — serving it
 * could never prove the history is unchanged (⛔ fail-closed kept).
 */
const BIND_TRANSCRIPT = 't'
const PUSH_AXIS = 'ax'
/** `debt.n` for the servable axis-unreadable reading; `-1` stays the generic unreadable. */
const DEBT_AXIS = -2
const DEBT_UNREADABLE = -1

/**
 * Parse one handoffState value (string JSON or already-decoded object) with
 * the full key + shape check. ANY deviation — not JSON, wrong `v`,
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
  if (record.e8 !== 'x' && record.e8 !== 'o' && record.e8 !== 'm' && record.e8 !== 'u') return null
  if (typeof record.push !== 'string' || !(record.push === PUSH_OK || PUSH_CELL_RE.test(record.push) || record.push === 'u' || record.push === PUSH_AXIS)) return null
  if (record.bind !== 'alive' && record.bind !== 'dead' && record.bind !== 'none' && record.bind !== 'u' && record.bind !== BIND_TRANSCRIPT) return null
  if (typeof record.fly !== 'number' || !Number.isInteger(record.fly) || record.fly < 0) return null
  if (record.arch !== 0 && record.arch !== 1) return null
  if (typeof record.ref !== 'string') return null
  // `tm` (v3): tolerated when absent (a value written before the stamp landed
  // still parses — the SERVE gate below is what refuses it), rejected outright
  // when present with a non-string shape (⛔ never a half-parsed state).
  const tm = record.tm
  if (tm !== undefined && typeof tm !== 'string') return null
  const debt = record.debt
  if (typeof debt !== 'object' || debt === null || Array.isArray(debt)) return null
  const n = (debt as Record<string, unknown>).n
  const adj = (debt as Record<string, unknown>).adj
  if (typeof n !== 'number' || !Number.isInteger(n) || n < DEBT_AXIS) return null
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
    ref: record.ref,
    ...(tm === undefined ? {} : { tm }),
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
  readonly e8: 'x' | 'o' | 'm' | 'u'
  readonly push: string
  readonly debtN: number
  readonly adj: readonly string[]
  readonly bind: 'alive' | 'dead' | 'none' | 'u' | 't'
  readonly fly: number
  readonly arch: 0 | 1
  readonly ref: string
  /** Transcript content stamp `mtimeMs:size` (v3, always written; `''` = transcript unreadable → the 可服务三码 will not serve). */
  readonly tm: string
  readonly at?: string
}

/**
 * Build one §四 state (key order fixed = §四 order, so the stored JSON is
 * diff-stable). `debt.adj` is copied — the caller owns stickiness (only the
 * closeout writes receipts; the turn-end refresh carries the old list over).
 * @param input - the materialized readings' codes plus fingerprint/clock/ref.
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
    ref: input.ref,
    tm: input.tm,
  }
}

/** The §四 codes folded out of one four-tuple (write side); `u` / `-1` = unreadable dim that still refuses to serve (v2 两清①), `t` / `ax` / `-2` = v3 可服务码 (same reading, byte-identical note on the read side). */
export interface HandoffStateCodes {
  readonly e8: 'x' | 'o' | 'm' | 'u'
  readonly push: string
  readonly debtN: number
  readonly bind: 'alive' | 'dead' | 'none' | 'u' | 't'
}

/**
 * Convert four-tuple readings into §四 codes — v2 NEVER answers `null`: an
 * unreadable dim folds to `u` (`debt.n = -1`) and a third-source contract hit
 * (`commit-taskref`) folds to `bind: 'u'`, so the write leg records the
 * attempt in-state (两清①, auditable) while readers refuse those states and
 * recompute — the SAME fail-closed verdict the old blanket skip produced,
 * minus the silent blind spot.
 *
 * v3 (archive-verdict-hotspot-1226 命中率腿, ask 回执选 B): TWO of those
 * refusals become SERVED codes — `transcript-taskref` → `bind: 't'` and
 * `task-commits-unreadable` → `push: 'ax'` / `debt.n: -2` — each mapped to
 * the SAME note the live leg stamps, so a state-served row and a 现算 row are
 * byte-identical ({@link stateFourTuple} is the exact inverse).
 * `commit-taskref` stays `u`: its `git log` evidence has no freshness stamp.
 * Only a missing four-tuple (the caller's `readings === undefined` check)
 * prevents a write.
 * @param readings - the freshly computed four-tuple.
 * @returns the codes, always representable as a v3 state.
 */
export function codesOfReadings(readings: FourTuple): HandoffStateCodes {
  const contract = readings.contract
  let bind: HandoffStateCodes['bind']
  if (contract.state === 'pass' && contract.note === 'alive-binding') bind = 'alive'
  else if (contract.state === 'fail' && contract.note === 'binding-not-alive') bind = 'dead'
  else if (contract.state === 'pass' && contract.note === 'non-task-session') bind = 'none'
  else if (contract.state === 'pass' && contract.note === 'transcript-taskref') bind = BIND_TRANSCRIPT
  else bind = 'u'

  const e8Reading = readings.e8
  let e8: HandoffStateCodes['e8']
  if (e8Reading.state === 'pass') e8 = 'x'
  else if (e8Reading.note === 'task-not-done') e8 = 'o'
  else if (e8Reading.note === 'task-missing') e8 = 'm'
  else e8 = 'u'

  const pushed = readings.pushed
  let push: string
  if (pushed.state === 'pass') push = pushed.note === 'no-changed-repos' ? '0/0' : PUSH_OK
  else if (pushed.state === 'fail') {
    const cell = /^not-reached-(\d+)of(\d+)$/.exec(pushed.note)
    push = cell === null ? 'u' : `${cell[1]}/${cell[2]}`
  } else if (pushed.state === 'unreadable' && pushed.note === 'task-commits-unreadable') push = PUSH_AXIS
  else push = 'u'

  const debt = readings.debt
  let debtN: number
  if (debt.state === 'pass') debtN = 0
  else if (debt.state === 'fail') {
    const count = /^debt-markers-(\d+)$/.exec(debt.note)
    debtN = count === null ? DEBT_UNREADABLE : Number(count[1])
  } else if (debt.state === 'unreadable' && debt.note === 'task-commits-unreadable') debtN = DEBT_AXIS
  else debtN = DEBT_UNREADABLE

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
    : state.bind === 'dead'
      ? { state: 'fail', source: SRC_SESSION_QUERY, note: 'binding-not-alive' }
      : state.bind === BIND_TRANSCRIPT
        // v3 可服务: the transcript third-source hit, stamped with the SAME
        // source+note the 现算 leg stamps (byte-identical row).
        ? { state: 'pass', source: SRC_THIRD, note: 'transcript-taskref' }
        : { state: 'unreadable', source: SRC_SESSION_QUERY, note: 'state-unreadable' }
  const e8: DimReading = state.e8 === 'x'
    ? { state: 'pass', source: SRC_BOARD, note: 'e8-done' }
    : state.e8 === 'o'
      ? { state: 'fail', source: SRC_BOARD, note: 'task-not-done' }
      : state.e8 === 'm'
        ? { state: 'fail', source: SRC_BOARD, note: 'task-missing' }
        : { state: 'unreadable', source: SRC_BOARD, note: 'state-unreadable' }
  let pushed: DimReading
  if (state.push === '0/0') pushed = { state: 'pass', source: SRC_SAVE, note: 'no-changed-repos' }
  else if (state.push === PUSH_OK) pushed = { state: 'pass', source: SRC_SAVE, note: 'reached-push-lines' }
  else if (state.push === PUSH_AXIS) pushed = { state: 'unreadable', source: SRC_SAVE, note: 'task-commits-unreadable' }
  else if (state.push === 'u') pushed = { state: 'unreadable', source: SRC_SAVE, note: 'state-unreadable' }
  else {
    const [reached, changed] = state.push.split('/').map(Number)
    pushed = { state: 'fail', source: SRC_SAVE, note: `not-reached-${String(reached)}of${String(changed)}` }
  }
  const debt: DimReading = state.debt.n === 0
    ? { state: 'pass', source: SRC_DEBT, note: 'no-debt-markers' }
    : state.debt.n === DEBT_AXIS
      ? { state: 'unreadable', source: SRC_DEBT, note: 'task-commits-unreadable' }
      : state.debt.n === DEBT_UNREADABLE
        ? { state: 'unreadable', source: SRC_DEBT, note: 'state-unreadable' }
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

// ── 两清一留·留 + 响亮计数（archive-seal-fastpath-1224，判据源 = 用户「两清 一留」裁定）──
// 不可物化不再静默：`retain:*` = 无物可写（保留旧 state）、`dim-u:*` = 写了但带 u 码。
// 聚合 WARN 最多 60s 一条（⛔ 不刷屏，但必须响亮可 grep = materialize-skip）。

/** Flush cadence for the aggregate warn line (one per minute while skips occur). */
const MATERIALIZE_SKIP_FLUSH_MS = 60_000
let materializeSkipAccum = new Map<string, number>()
let materializeSkipTotal = 0
let materializeSkipLastFlush = Date.now()

/**
 * Record one not-fully-servable materialization (响亮计数, replaces the old
 * silent `return`). Reasons: `retain:no-readings` / `retain:row-unreadable`
 * (previous state kept) / `dim-u:<contract|e8|push|debt>` (state written
 * with `u` codes). Emits at most one aggregate warn per flush window.
 * @param reason - the stable reason key.
 * @param now - clock seam for tests.
 */
export function recordMaterializeSkip(reason: string, now: number = Date.now()): void {
  materializeSkipAccum.set(reason, (materializeSkipAccum.get(reason) ?? 0) + 1)
  materializeSkipTotal += 1
  if (now - materializeSkipLastFlush >= MATERIALIZE_SKIP_FLUSH_MS) flushMaterializeSkips(now)
}

/**
 * Flush the accumulated counters as ONE warn line and reset the window
 * (test seam: injectable sink + clock).
 * @param now - clock seam for tests.
 * @param sink - where the line goes (default `console.warn`).
 */
export function flushMaterializeSkips(
  now: number = Date.now(),
  sink: (line: string) => void = (line) => console.warn(line),
): void {
  materializeSkipLastFlush = now
  if (materializeSkipTotal === 0) return
  const reasons = [...materializeSkipAccum.entries()].map(([key, count]) => `${key}=${String(count)}`).sort().join(' ')
  sink(`[handoff-state] materialize-skip total=${String(materializeSkipTotal)} reasons=${reasons}`)
  materializeSkipAccum = new Map()
  materializeSkipTotal = 0
}

/** Test seam: zero the counters between cases (production never calls this). */
export function resetMaterializeSkips(): void {
  materializeSkipAccum = new Map()
  materializeSkipTotal = 0
  materializeSkipLastFlush = Date.now()
}
