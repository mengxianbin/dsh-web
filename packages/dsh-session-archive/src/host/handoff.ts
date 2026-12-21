/**
 * The session-local handoff readings behind `POST /seal-check` (批2 数据面 +
 * 批3 结构归位, archive-seal-criteria-1205): the gate spawns the m-note reader
 * `scripts/dsh/handoff-check.py <sessionId>` (spec =
 * `content/tech/ai/dsh/handoff-standard-twolevel-1205.md` §五), then **merges
 * the answer with the four-tuple readings by the 归位表** (批3, spec =
 * `content/tech/ai/dsh/archive-handoff-gate-brief-1205.md` §⑦ 结构裁定,
 * 2026-12-06 T2 用户拍定「按两层总纲归位」) and ships the merged face on the
 * row: 会话级 4 问 (s1–s4) + 每线 6 问 (q1–q6) × N, every row carrying
 * `question` + `sources`, zero duplicates.
 *
 * Cross-repo data source, same dependency shape as `save-status.py` /
 * `debt-scan.py`: the reader runs with **cwd = the session's workspace root**
 * (`workspace.path`, the m-note checkout), which is where the script, the
 * board and the worktree roots live.
 *
 * ## 归位 mapping (§⑦) — the four-tuple demoted to data source
 *
 * | 总纲 | 问 | 数据源 (归位后) |
 * |---|---|---|
 * | 会话级 | s1–s4 五清/ctx/交接块/转录 | reader (`handoff-check`) |
 * | 线级 | q1 在哪 | reader.q1 ∧ `contract` |
 * | 线级 | q2 做到哪 | reader.q2 ∧ `e8 ∧ pushed` (二值 AND, **只经 Q2 计一次**) |
 * | 线级 | q3 为什么 | reader.q3 (在场性 grep; 完整性 = 人审残余, 本面不判) |
 * | 线级 | q4 还欠什么 | reader.q4 ∧ `debt` |
 * | 线级 | q5 下一步 | reader.q5 (交接块 next ∧ 板行进度指针) |
 * | 线级 | q6 能不能信 | reader.q6 (§门禁读数在场性; 重跑 = E8 `--check` 命令串, 面外) |
 *
 * - The four-tuple `contract`/`e8`/`pushed`/`debt` rows NEVER appear as their
 *   own criteria (多算自查): they fold into q1/q2/q4 of the row's bound line
 *   (`taskRef`, anchored exactly like the four-tuple itself — one source of
 *   truth). `4t-non-task` 空转绿作废: a non-task session has `taskRef =
 *   undefined` → the vacuous four-tuple has no line home and contributes
 *   nothing; N=0 goes session-level only and CAN answer red.
 * - **非任务会话同判（判据源 = 用户 2026-12-06 原话「Q2 按两层结构判」）**: the
 *   reader is session-anchored, so a session with NO taskRef is asked exactly
 *   the same way. No branch here skips a reader for being a non-task session.
 * - **fail-closed (⛔ 绝不静默绿)**: a spawn failure, a timeout, a non-JSON or
 *   a shape-invalid answer folds to `verdict: 'UNKNOWN'` carrying the 4
 *   session rows all `unreadable`. A reader that answers but omits a question
 *   gets that question synthesized `unreadable`. {@link assembleHandoff} never
 *   throws into the route and never produces GREEN from a broken leg.
 *
 * ## 批3 (A) 定案 (2026-12-06) — 报告面升级, 可归档公式零动
 *
 * This module only upgrades the **readings face** (`handoff.verdict` = 两层
 * AND, per §⑦ 聚合式). The row's four-tuple `verdict`/`detail` + the archive
 * 拒收面 are untouched — wiring the new formula into them = (B), a pending T2
 * (SealVerdict 词表映射 / `4t-*` 码替换 / 门拒收面), not implemented here.
 *
 * Cost shape (可用性四问②③): one python process per row, measured ~1.2s cold
 * on a live session (2026-12-06 实测), bounded, and only when the request
 * asks for it (`handoff: true`) — the row-light's polling pulls never ask, so
 * the lamp's cadence and the 5s seal-check budget are untouched.
 * @module @linxin666/dsh-session-archive/host/handoff
 */

import { execFile } from 'node:child_process'
import type { HandoffCriterion, HandoffMode, HandoffQuestion, HandoffReading } from '../core/types.ts'
import type { FourTuple } from './archive-verdict.ts'

/** The reader script, relative to the workspace root it is spawned in. */
export const HANDOFF_SCRIPT = 'scripts/dsh/handoff-check.py'

/**
 * Per-row budget for one reader run. A live session measures ~1.2s cold
 * (2026-12-06 实测, `handoff-check.py <sid>` on m-note); 4s leaves the
 * response inside the dialog's 5s seal-check budget even when a row has to
 * time out (fail-closed UNKNOWN instead of a stalled lamp).
 */
export const HANDOFF_TIMEOUT_MS = 4_000

/** Default of the `handoff` request switch: OFF — only click-time asks pay the spawn. */
export const HANDOFF_DEFAULT = false

/**
 * Default of the archive gate's `handoffEnforce` switch (执行面,
 * archive-handoff-gate-1206): **OFF** — seal-required keeps deciding on the
 * four-tuple and the handoff readings only report (`handoffVerdict` /
 * `wouldBlock` / `handoffSessionVerdict` / `lineRedCount` ride the
 * seal-check response). Flipping this to `true` is the reserved 翻闸 action
 * (T2 归用户, 本单不执行、不改默认).
 *
 * ON semantics = **formula 乙分层 enforcement** (T2 裁定, callId
 * `call_00dda47be4f24dd1ad78fba1`「3. Q1 乙」, steer = 2026-12-06):
 * 会话级 (S1–S4, {@link sessionVerdictOf}) hard-decides — GREEN admits,
 * RED / UNKNOWN (fail-closed) refuse with `seal-required`; 线级 (q1–q6)
 * **只报不拦** (line red rides `lineRedCount`, never the admission). Cost
 * shape is bounded either way: the reader spawn happens only when the switch
 * resolves ON *and* the row is about to pass the four-tuple gate (the
 * readings face's own seam — ⛔ no new spawn point, and OFF spawns nothing
 * new at all).
 */
export const HANDOFF_ENFORCE_DEFAULT = false

/**
 * The spawn seam: one session id + its workspace root → the reader's raw
 * stdout. Specs inject fakes (a RED answer, a hang, a garbage stream) so the
 * fail-closed paths are covered without python on the test path.
 */
export type HandoffRunner = (sessionId: string, root: string) => Promise<string>

/** The reader's criterion `state` vocabulary — the seal vocabulary plus its fail-closed value. */
const HANDOFF_STATES: ReadonlySet<string> = new Set(['pass', 'fail', 'na', 'unreadable'])

/** The reader's verdict vocabulary. */
const HANDOFF_VERDICTS: ReadonlySet<string> = new Set(['GREEN', 'RED', 'UNKNOWN'])

// ── 原始面 (reader stdout, 批3 起与线上面分离) ────────────────────────

/**
 * One criterion as the reader printed it: the five contract fields + the
 * `layer`/`lineRef` increments — **no** `question`/`sources` yet (those are
 * the gate's 归位 assignment, see {@link assembleHandoff}).
 */
export interface RawHandoffCriterion {
  readonly id: string
  readonly name: string
  readonly expected: string
  readonly actual: string
  readonly state: HandoffCriterion['state']
  readonly layer?: 'session' | 'line'
  readonly lineRef?: string
}

/** The reader's answer after the shape gate, before 归位 merge. */
export interface RawHandoffReading {
  readonly sessionId: string
  readonly verdict: HandoffReading['verdict']
  readonly criteria: readonly RawHandoffCriterion[]
  readonly mode: HandoffMode
  /** Present exactly when a leg broke (fail-closed path); the face then reads UNKNOWN. */
  readonly error?: string
}

// ── id → question 归位表 (§⑦) ────────────────────────────────────────

/** Session-level reader ids → 总纲 slots (§⑦ 会话级常数项). */
const SESSION_QUESTIONS: Readonly<Record<string, HandoffQuestion>> = {
  'five-clean': 's1',
  ctx: 's2',
  'handoff-block': 's3',
  'transcript-readable': 's4',
}

/** The info row the reader emits for line discovery (N 显式化): rides the raw verdict, dropped from the merged face (维数 = 4+6N). */
const INFO_ROW_ID = 'lines'

/** Line-level reader ids → 总纲 slots, in §⑦ order. */
const LINE_QUESTIONS: readonly HandoffQuestion[] = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']

/** Known reader ids (handoff-standard §五): anything else fails the shape gate. */
const KNOWN_IDS: ReadonlySet<string> = new Set([...Object.keys(SESSION_QUESTIONS), INFO_ROW_ID, ...LINE_QUESTIONS])

/** Gate-side label/expected for a question the reader did NOT produce (fail-closed fill, §⑦ 数据源列单源). */
const LINE_LABELS: Readonly<Record<string, { readonly name: string; readonly expected: string }>> = {
  q1: { name: 'Q1 在哪', expected: '落点在场（contract 数据源：bindings → FSM → 第三源，读数 pass）' },
  q2: { name: 'Q2 做到哪', expected: 'e8 ∧ pushed 二值 AND 均 pass（两值只经 Q2 计一次）' },
  q3: { name: 'Q3 为什么', expected: '判据源/理由段在场性 grep（机检只判在场；披露完整性 = 人审残余，本面不判）' },
  q4: { name: 'Q4 还欠什么', expected: 'debt（debt-scan count=0）∧ handoff Q4 披露在场' },
  q5: { name: 'Q5 下一步', expected: '交接块 next 段 ∧ 板行进度指针可定位' },
  q6: { name: 'Q6 能不能信', expected: '门禁读数在场且干净（重跑 = E8 --check 命令串，面外执行）' },
}

/** Gate-side label/expected for a session question the reader did NOT produce (fail-closed fill). */
const SESSION_LABELS: Readonly<Record<string, { readonly name: string; readonly expected: string }>> = {
  s1: { name: 'S1 五清（读取器未产出）', expected: '读取器应给出五清（树/分支/目录/meta/账）判定' },
  s2: { name: 'S2 ctx 清零（读取器未产出）', expected: '读取器应给出 ctx 未提交清零判定' },
  s3: { name: 'S3 交接块在场（读取器未产出）', expected: '读取器应给出交接块在场判定' },
  s4: { name: 'S4 转录可读（读取器未产出）', expected: '读取器应给出转录可读判定' },
}

// ── spawn 与形状闸 ───────────────────────────────────────────────────

/** One spawned python process: resolve with stdout, reject with a classified reason. Exported so the timeout leg itself is testable. */
export function runPython(args: readonly string[], root: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'python',
      [...args],
      { cwd: root, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 20 },
      (error, stdout) => {
        if (error !== null) {
          const killed = (error as { killed?: boolean }).killed === true
          const code = (error as { code?: unknown }).code
          reject(new Error(killed ? 'timeout' : `spawn-failed: ${typeof code === 'string' ? code : error.message}`))
          return
        }
        resolve(stdout)
      },
    )
  })
}

/** Production reader: spawn the script in the workspace root, bounded. */
export const runHandoffReader: HandoffRunner = (sessionId, root) =>
  runPython([HANDOFF_SCRIPT, sessionId], root, HANDOFF_TIMEOUT_MS)

/**
 * The fail-closed **raw** answer a broken reader leg answers with: no
 * criteria (the 归位 face then synthesizes the 4 unreadable session rows),
 * verdict `UNKNOWN`, the leg reason disclosed in `error`.
 * @param sessionId - the row's session id (the gate's spelling).
 * @param reason - what broke, in the same 现状 voice the reader uses.
 * @param mode - the switch that was asked for (echoed).
 * @returns the synthetic raw reading.
 */
export function failClosedHandoff(sessionId: string, reason: string, mode: HandoffMode): RawHandoffReading {
  return { sessionId, verdict: 'UNKNOWN', criteria: [], mode, error: reason }
}

/**
 * Parse and shape-check the reader's stdout into a {@link RawHandoffReading}.
 * The five field names are the contract (`id/name/expected/actual/state`);
 * `layer`/`lineRef` ride when present. Anything that fails the shape —
 * non-JSON, a foreign verdict, a non-string field, an unknown `state`, an
 * unknown `id`, a line row without `lineRef`, a duplicate row — folds to the
 * fail-closed raw answer instead of being half-trusted (⛔ 形状不合规 =
 * 整体 UNKNOWN, 不是局部降级).
 * @param stdout - the raw stdout the reader printed.
 * @param sessionId - the row's session id (the gate's spelling).
 * @param mode - the switch that was asked for (echoed).
 * @returns the parsed raw answer, or the synthetic UNKNOWN when the shape fails.
 */
export function parseHandoff(stdout: string, sessionId: string, mode: HandoffMode): RawHandoffReading {
  let payload: unknown
  try {
    const body = stdout.charCodeAt(0) === 0xfeff ? stdout.slice(1) : stdout
    payload = JSON.parse(body.trim())
  } catch {
    return failClosedHandoff(sessionId, 'reader 输出不是合法 JSON（非 JSON / 截断）', mode)
  }
  if (typeof payload !== 'object' || payload === null) {
    return failClosedHandoff(sessionId, 'reader 输出不是 JSON 对象', mode)
  }
  const record = payload as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId === '') {
    return failClosedHandoff(sessionId, 'reader 输出缺 sessionId 字段', mode)
  }
  if (typeof record.verdict !== 'string' || !HANDOFF_VERDICTS.has(record.verdict)) {
    return failClosedHandoff(sessionId, `reader verdict 越界（${String(record.verdict)}，应为 GREEN|RED|UNKNOWN）`, mode)
  }
  if (!Array.isArray(record.criteria)) {
    return failClosedHandoff(sessionId, 'reader 输出缺 criteria 数组', mode)
  }
  const criteria: RawHandoffCriterion[] = []
  const seen = new Set<string>()
  for (const [index, entry] of record.criteria.entries()) {
    if (typeof entry !== 'object' || entry === null) {
      return failClosedHandoff(sessionId, `criteria[${index}] 不是对象`, mode)
    }
    const row = entry as Record<string, unknown>
    const text = (key: string): string | undefined => (typeof row[key] === 'string' ? (row[key] as string) : undefined)
    const id = text('id')
    const name = text('name')
    const expected = text('expected')
    const actual = text('actual')
    const state = text('state')
    if (id === undefined || name === undefined || expected === undefined || actual === undefined
      || state === undefined || !HANDOFF_STATES.has(state)) {
      return failClosedHandoff(sessionId, `criteria[${index}] 五字段形状不合规（id/name/expected/actual/state 必须为字符串且 state 在 pass|fail|na|unreadable 内）`, mode)
    }
    if (!KNOWN_IDS.has(id)) {
      return failClosedHandoff(sessionId, `criteria[${index}] id 越界（${id}，应为 five-clean|ctx|handoff-block|transcript-readable|lines|q1–q6）`, mode)
    }
    const layer = text('layer')
    const lineRef = text('lineRef')
    if (layer !== undefined && layer !== 'session' && layer !== 'line') {
      return failClosedHandoff(sessionId, `criteria[${index}] layer 越界（${layer}）`, mode)
    }
    const isLine = id in SESSION_QUESTIONS ? false : id !== INFO_ROW_ID
    if (isLine && (layer !== 'line' || lineRef === undefined || lineRef === '')) {
      return failClosedHandoff(sessionId, `criteria[${index}] 线级行缺 layer='line' 或 lineRef`, mode)
    }
    if (!isLine && layer === 'line') {
      return failClosedHandoff(sessionId, `criteria[${index}] ${id} 应为会话级却带 layer='line'`, mode)
    }
    const key = `${isLine ? 'line' : 'session'}|${lineRef ?? ''}|${id}`
    if (seen.has(key)) {
      return failClosedHandoff(sessionId, `criteria[${index}] 重复行（${key}）—— 归位面零重复约束`, mode)
    }
    seen.add(key)
    criteria.push({
      id,
      name,
      expected,
      actual,
      state: state as HandoffCriterion['state'],
      ...(layer === undefined ? {} : { layer: layer as HandoffCriterion['layer'] }),
      ...(isLine ? { lineRef: lineRef as string } : {}),
    })
  }
  const readerError = text0(record.error)
  return {
    sessionId,
    verdict: record.verdict as HandoffReading['verdict'],
    criteria,
    mode,
    ...(readerError === undefined ? {} : { error: readerError }),
  }
}

/** A reader-supplied disclosure string, or `undefined`. */
function text0(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Read one session's handoff judgement (raw face). Never throws, never
 * green-washes: a reader that hangs, dies or lies about its shape answers the
 * fail-closed raw reading naming the leg.
 * @param sessionId - the row's session id.
 * @param root - the workspace root to spawn the reader in (cwd).
 * @param mode - the report/block switch the row was asked under.
 * @param runner - the spawn seam (specs inject fakes; default spawns python).
 * @returns the raw reading to feed into {@link assembleHandoff}.
 */
export async function readHandoff(
  sessionId: string,
  root: string | undefined,
  mode: HandoffMode,
  runner: HandoffRunner = runHandoffReader,
): Promise<RawHandoffReading> {
  if (root === undefined || root === '') {
    return failClosedHandoff(sessionId, 'workspace-root-unresolved（会话无归属工作区根，reader 无 cwd 可跑）', mode)
  }
  let stdout: string
  try {
    stdout = await runner(sessionId, root)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return failClosedHandoff(sessionId, `reader 执行失败（${reason}）`, mode)
  }
  return parseHandoff(stdout, sessionId, mode)
}

// ── 归位装配 (批3 §⑦) ────────────────────────────────────────────────

/** 归位 merge inputs: the row's four-tuple readings + its anchor line (absent for 非任务 / not-found). */
export interface AssembleOptions {
  readonly fourTuple?: FourTuple
  readonly taskRef?: string
}

/**
 * The reader's state aggregation, copied rule-for-rule (⛔ 不重释义): any
 * `fail` → RED; else any `unreadable` → UNKNOWN; else GREEN only with ≥1
 * session `pass` (全 na 不许空转绿).
 * @param criteria - the merged face rows.
 * @returns GREEN | RED | UNKNOWN.
 */
function aggregateFace(criteria: readonly HandoffCriterion[]): HandoffReading['verdict'] {
  const states = new Set(criteria.map((row) => row.state))
  if (states.has('fail')) return 'RED'
  if (states.has('unreadable')) return 'UNKNOWN'
  if (criteria.some((row) => row.layer === 'session' && row.state === 'pass')) return 'GREEN'
  return 'UNKNOWN'
}

/** The two-value AND used by the 归位表 (fail > unreadable > pass > na — reader's `worst` order). */
function worst(...states: readonly HandoffCriterion['state'][]): HandoffCriterion['state'] {
  if (states.includes('fail')) return 'fail'
  if (states.includes('unreadable')) return 'unreadable'
  if (states.includes('pass')) return 'pass'
  return 'na'
}

/** Verdict ordering for the final AND: RED > UNKNOWN > GREEN. */
function worseVerdict(a: HandoffReading['verdict'], b: HandoffReading['verdict']): HandoffReading['verdict'] {
  const rank: Record<HandoffReading['verdict'], number> = { GREEN: 0, UNKNOWN: 1, RED: 2 }
  return rank[a] >= rank[b] ? a : b
}

/** Short machine-checkable anchor for a four-tuple `DimReading.source` (§⑦ 数据源列词表). */
function anchorOf(source: string): string {
  if (source.includes('bindings')) return 'bindings'
  if (source.includes('board row')) return 'board-row'
  if (source.includes('save-status')) return 'save-status'
  if (source.includes('debt-scan')) return 'debt-scan'
  if (source.includes('transcript+git-log')) return 'grep-presence'
  if (source.includes('session lookup')) return 'session-lookup'
  return source
}

/** Readable disclosure of one four-tuple dim in a merged `actual` (现算读数 voice). */
function dimNote(dim: FourTuple['contract']): string {
  return `${dim.note}（${anchorOf(dim.source)}）`
}

/**
 * Build the fail-closed session face (4 rows, N=0): every 总纲 session slot
 * `unreadable` under the reader failure reason — ⛔ never green, never absent.
 */
function failFace(raw: RawHandoffReading): HandoffReading {
  const reason = raw.error ?? '未知读取器故障'
  const criteria: HandoffCriterion[] = (['s1', 's2', 's3', 's4'] as const).map((question) => {
    const id = Object.entries(SESSION_QUESTIONS).find(([, q]) => q === question)?.[0] ?? question
    const label = SESSION_LABELS[question]
    return {
      id,
      name: label.name,
      expected: label.expected,
      actual: `读取器整体不可读：${reason}`,
      state: 'unreadable' as const,
      question,
      sources: ['handoff-check'],
      layer: 'session' as const,
    }
  })
  return { sessionId: raw.sessionId, verdict: 'UNKNOWN', criteria, mode: raw.mode, error: reason }
}

/**
 * Merge the raw reader answer with the row's four-tuple readings into the
 * 归位 face (批3 §⑦): attach `question` + `sources` to every row, fold
 * `contract`→q1 / `e8 ∧ pushed`→q2 / `debt`→q4 of the **bound line** (anchor =
 * the same `taskRef` the four-tuple itself keyed on — counted once, never as
 * their own rows), synthesize `unreadable` fills for anything the reader
 * omitted, and compute the 两层二值-AND verdict.
 *
 * Never throws; fail-closed everywhere: reader error → 4 unreadable session
 * rows; reader missing a question on a discovered line → that question
 * `unreadable`; a bound line the reader never discovered → six rows where the
 * four-tuple fills q1/q2/q4 and q3/q5/q6 read `unreadable` (⛔ 不静默绿).
 *
 * The result never claims GREEN over the reader's own verdict: the final
 * verdict is `worse(face, raw.verdict)` — the raw verdict still guards rows
 * the merged face does not carry (the `lines` info row, and any reader leg it
 * marked unreadable).
 * @param raw - the shape-gated reader answer.
 * @param options - the row's four-tuple readings + anchor taskRef (both absent for 非任务/not-found).
 * @returns the merged reading to attach to the row.
 */
export function assembleHandoff(raw: RawHandoffReading, options: AssembleOptions = {}): HandoffReading {
  if (raw.error !== undefined) return failFace(raw)
  const { fourTuple, taskRef } = options

  // Group the reader answer: session rows by id, line rows by ref → question.
  const sessionById = new Map<string, RawHandoffCriterion>()
  const lineOrder: string[] = []
  const lineRows = new Map<string, Map<string, RawHandoffCriterion>>()
  for (const row of raw.criteria) {
    if (row.id === INFO_ROW_ID) continue // info row (N 显式化): rides the raw verdict, not a 总纲 slot
    if (row.layer === 'line') {
      const ref = row.lineRef ?? ''
      let byQuestion = lineRows.get(ref)
      if (byQuestion === undefined) {
        byQuestion = new Map()
        lineRows.set(ref, byQuestion)
        lineOrder.push(ref)
      }
      byQuestion.set(row.id, row)
    } else {
      sessionById.set(row.id, row)
    }
  }

  // ── 会话级 s1–s4 (reader rows verbatim + 归位 fields; missing → fail-closed fill) ──
  const criteria: HandoffCriterion[] = []
  for (const [id, question] of Object.entries(SESSION_QUESTIONS)) {
    const row = sessionById.get(id)
    criteria.push(row === undefined
      ? {
          id,
          name: SESSION_LABELS[question].name,
          expected: SESSION_LABELS[question].expected,
          actual: '读取器未产出该问（fail-closed，绝不当 pass）',
          state: 'unreadable',
          question,
          sources: ['handoff-check'],
          layer: 'session',
        }
      : { ...row, question, sources: ['handoff-check'], layer: 'session' as const })
  }

  // ── 线级 q1–q6 per line (reader rows + 归位 fields; missing → fail-closed fill) ──
  for (const ref of lineOrder) {
    const byQuestion = lineRows.get(ref) ?? new Map()
    for (const question of LINE_QUESTIONS) {
      const row = byQuestion.get(question)
      if (row === undefined) {
        criteria.push({
          id: question,
          name: LINE_LABELS[question].name,
          expected: LINE_LABELS[question].expected,
          actual: '读取器未产出该问（fail-closed，绝不当 pass）',
          state: 'unreadable',
          question,
          sources: ['handoff-check'],
          layer: 'line',
          lineRef: ref,
        })
        continue
      }
      criteria.push(mergeFourTuple(row, question, ref, fourTuple, taskRef))
    }
  }

  // ── 归位: the bound line the reader never discovered — four-tuple fills q1/q2/q4,
  //    q3/q5/q6 stay unreadable (the reader is the line-discovery authority).
  if (fourTuple !== undefined && taskRef !== undefined && !lineRows.has(taskRef)) {
    criteria.push(...synthesizedLine(taskRef, fourTuple))
  }

  // ── 无锚地板 (fail-closed): taskRef 未解出 + 四元组任一维不是 pass = 「查不清
  //    且无处可归」——非任务空转绿的对偶情形（其四维全 pass 才豁免，即 4t-non-task
  //    只在这里被放行，且贡献零维）→ 本面地板 UNKNOWN，⛔ 不许照读 reader 的绿。
  const unmappedUnreadable = taskRef === undefined && fourTuple !== undefined
    && Object.values(fourTuple).some((dim) => dim.state !== 'pass')
  const face = unmappedUnreadable ? 'UNKNOWN' : aggregateFace(criteria)
  return {
    sessionId: raw.sessionId,
    verdict: worseVerdict(face, raw.verdict),
    criteria,
    mode: raw.mode,
  }
}

/**
 * 会话级 verdict of an assembled reading (formula 乙分层, callId
 * `call_00dda47be4f24dd1ad78fba1`): fold ONLY the face's `layer: 'session'`
 * rows (S1–S4) with the reader's own state order — copied rule-for-rule from
 * {@link aggregateFace} (fail > unreadable; GREEN needs ≥1 session pass), ⛔
 * no re-definition. This is the layer the enforcement leg blocks on; an empty
 * session slice stays fail-closed UNKNOWN (never green).
 * @param reading - the assembled reading.
 * @returns GREEN | RED | UNKNOWN of the session layer.
 */
export function sessionVerdictOf(reading: HandoffReading): HandoffReading['verdict'] {
  return aggregateFace(reading.criteria.filter((row) => row.layer === 'session'))
}

/**
 * Count of line-layer `fail` rows on an assembled reading (formula 乙, callId
 * `call_00dda47be4f24dd1ad78fba1`): 线级红只报不拦 — this number is the
 * report-only carrier (`lineRedCount`), never an admission input.
 * @param reading - the assembled reading.
 * @returns how many q1–q6 rows across all lines read `fail`.
 */
export function lineRedCountOf(reading: HandoffReading): number {
  return reading.criteria.reduce(
    (count, row) => count + (row.layer === 'line' && row.state === 'fail' ? 1 : 0),
    0,
  )
}

/** Fold the four-tuple data source into one reader question of the bound line (§⑦ 归位表). */
function mergeFourTuple(
  row: RawHandoffCriterion,
  question: HandoffQuestion,
  ref: string,
  fourTuple: FourTuple | undefined,
  taskRef: string | undefined,
): HandoffCriterion {
  const base = { ...row, question, sources: ['handoff-check'] as readonly string[], layer: 'line' as const, lineRef: ref }
  const bound = fourTuple !== undefined && taskRef !== undefined && row.lineRef === taskRef
  if (!bound) {
    // Not the bound line (or no four-tuple at all): the reader row stands alone.
    return question === 'q3' ? { ...base, sources: ['handoff-check', 'grep-presence'] } : base
  }
  switch (question) {
    case 'q1':
      return {
        ...base,
        state: worst(row.state, fourTuple.contract.state),
        actual: `${row.actual}｜归位 contract=${dimNote(fourTuple.contract)}`,
        sources: ['handoff-check', anchorOf(fourTuple.contract.source)],
      }
    case 'q2':
      return {
        ...base,
        state: worst(row.state, fourTuple.e8.state, fourTuple.pushed.state),
        actual: `${row.actual}｜归位 e8=${dimNote(fourTuple.e8)}，pushed=${dimNote(fourTuple.pushed)}`,
        sources: ['handoff-check', anchorOf(fourTuple.e8.source), anchorOf(fourTuple.pushed.source)],
      }
    case 'q4':
      return {
        ...base,
        state: worst(row.state, fourTuple.debt.state),
        actual: `${row.actual}｜归位 debt=${dimNote(fourTuple.debt)}`,
        sources: ['handoff-check', anchorOf(fourTuple.debt.source)],
      }
    default:
      // q3 (在场性 grep + 人审残余) / q5 / q6 (重跑层) — the four-tuple feeds nothing here.
      return question === 'q3' ? { ...base, sources: ['handoff-check', 'grep-presence'] } : base
  }
}

/** The bound line the reader never discovered: six fail-closed rows, four-tuple filling q1/q2/q4 (§⑦). */
function synthesizedLine(ref: string, fourTuple: FourTuple): HandoffCriterion[] {
  const fill: Record<string, { state: HandoffCriterion['state']; actual: string; sources: readonly string[] }> = {
    q1: {
      state: fourTuple.contract.state,
      actual: `contract=${dimNote(fourTuple.contract)}｜读取器未发现该线，四元组补位`,
      sources: [anchorOf(fourTuple.contract.source)],
    },
    q2: {
      state: worst(fourTuple.e8.state, fourTuple.pushed.state),
      actual: `e8=${dimNote(fourTuple.e8)} ∧ pushed=${dimNote(fourTuple.pushed)}｜读取器未发现该线，四元组补位`,
      sources: [anchorOf(fourTuple.e8.source), anchorOf(fourTuple.pushed.source)],
    },
    q4: {
      state: fourTuple.debt.state,
      actual: `debt=${dimNote(fourTuple.debt)}｜读取器未发现该线，四元组补位`,
      sources: [anchorOf(fourTuple.debt.source)],
    },
  }
  return LINE_QUESTIONS.map((question) => {
    const filled = fill[question]
    const label = LINE_LABELS[question]
    return {
      id: question,
      name: label.name,
      expected: label.expected,
      actual: filled?.actual ?? '读取器未发现该线（该问判不出，fail-closed）',
      state: filled?.state ?? 'unreadable',
      question,
      sources: filled?.sources ?? ['handoff-check'],
      layer: 'line' as const,
      lineRef: ref,
    }
  })
}
