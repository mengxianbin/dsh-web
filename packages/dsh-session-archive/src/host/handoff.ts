/**
 * The session-local handoff readings behind `POST /seal-check` (批2 数据面,
 * archive-seal-criteria-1205): the gate spawns the m-note reader
 * `scripts/dsh/handoff-check.py <sessionId>` (spec =
 * `content/tech/ai/dsh/handoff-standard-twolevel-1205.md` §五) and ships its
 * `criteria[]` — plus `layer`/`lineRef` — on the row, so the dialog renders
 * the handoff judgement verbatim without owning a single 判据 word.
 *
 * Cross-repo data source, same dependency shape as `save-status.py` /
 * `debt-scan.py`: the reader runs with **cwd = the session's workspace root**
 * (`workspace.path`, the m-note checkout), which is where the script, the
 * board and the worktree roots live.
 *
 * **非任务会话同判（判据源 = 用户 2026-12-06 原话「Q2 按两层结构判」）**: the
 * reader is session-anchored, so a session with NO taskRef is asked exactly
 * the same way — it walks the session-level four dimensions with N=0 line
 * criteria and CAN answer red (孤儿/未提交/无交接块 → fail). The four-tuple's
 * `4t-non-task` vacuous-green channel is **retired in this readings face**:
 * nothing here branches on task presence, and no row skips the reader for
 * being a non-task session.
 *
 * Fail-closed is the whole point of this module (⛔ 绝不静默绿): a spawn
 * failure, a timeout, a non-JSON answer or a shape-invalid answer all fold to
 * `verdict: 'UNKNOWN'` carrying ONE `unreadable` row that says which leg
 * broke. Nothing here can produce `GREEN`, and nothing here ever throws into
 * the route — {@link readHandoff} always resolves to a reading.
 *
 * Cost shape (可用性四问②③): one python process per row, measured ~1.2s cold
 * on a live session (2026-12-06 实测), bounded by {@link HANDOFF_TIMEOUT_MS},
 * and only when the request asks for it (`handoff: true`) — the row-light's
 * polling pulls never ask, so the lamp's cadence and the 5s seal-check budget
 * are untouched.
 * @module @linxin666/dsh-session-archive/host/handoff
 */

import { execFile } from 'node:child_process'
import type { HandoffCriterion, HandoffMode, HandoffReading } from '../core/types.ts'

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
 * The spawn seam: one session id + its workspace root → the reader's raw
 * stdout. Specs inject fakes (a RED answer, a hang, a garbage stream) so the
 * fail-closed paths are covered without python on the test path.
 */
export type HandoffRunner = (sessionId: string, root: string) => Promise<string>

/** The reader's criterion `state` vocabulary — the seal vocabulary plus its fail-closed value. */
const HANDOFF_STATES: ReadonlySet<string> = new Set(['pass', 'fail', 'na', 'unreadable'])

/** The reader's verdict vocabulary. */
const HANDOFF_VERDICTS: ReadonlySet<string> = new Set(['GREEN', 'RED', 'UNKNOWN'])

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
 * The fail-closed reading a broken reader leg answers with — one `unreadable`
 * row naming the leg, verdict `UNKNOWN`, never green, never absent.
 * @param sessionId - the row's session id (the gate's spelling).
 * @param reason - what broke, in the same 现状 voice the reader uses.
 * @param mode - the switch that was asked for (echoed).
 * @returns the synthetic reading.
 */
export function failClosedHandoff(sessionId: string, reason: string, mode: HandoffMode): HandoffReading {
  const criterion: HandoffCriterion = {
    id: 'handoff-reader',
    layer: 'session',
    name: '交接判据读取器（handoff-check）',
    expected: `执行 python ${HANDOFF_SCRIPT} <sessionId>（cwd = 会话工作区根）并在限时内输出合法 JSON {sessionId, verdict, criteria[]}；任一腿读不出 = 本维 unreadable → verdict UNKNOWN（fail-closed，绝不 pass）`,
    actual: reason,
    state: 'unreadable',
  }
  return { sessionId, verdict: 'UNKNOWN', criteria: [criterion], mode, error: reason }
}

/**
 * Parse and shape-check the reader's stdout into a {@link HandoffReading}.
 * The five field names are the contract (`id/name/expected/actual/state`);
 * `layer`/`lineRef` ride when present. Anything that fails the shape —
 * non-JSON, a foreign verdict, a non-string field, an unknown `state` —
 * folds to the fail-closed reading instead of being half-trusted.
 * @param stdout - the raw stdout the reader printed.
 * @param sessionId - the row's session id (the gate's spelling).
 * @param mode - the switch that was asked for (echoed).
 * @returns the parsed reading, or the synthetic UNKNOWN when the shape fails.
 */
export function parseHandoff(stdout: string, sessionId: string, mode: HandoffMode): HandoffReading {
  let payload: unknown
  try {
    payload = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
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
  const criteria: HandoffCriterion[] = []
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
    const layer = text('layer')
    const lineRef = text('lineRef')
    if (layer !== undefined && layer !== 'session' && layer !== 'line') {
      return failClosedHandoff(sessionId, `criteria[${index}] layer 越界（${layer}）`, mode)
    }
    criteria.push({
      id,
      name,
      expected,
      actual,
      state: state as HandoffCriterion['state'],
      ...(layer === undefined ? {} : { layer: layer as HandoffCriterion['layer'] }),
      ...(lineRef === undefined ? {} : { lineRef }),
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
 * Read one session's handoff judgement. Never throws, never green-washes:
 * a reader that hangs, dies or lies about its shape answers the fail-closed
 * `UNKNOWN` row naming the leg.
 * @param sessionId - the row's session id.
 * @param root - the workspace root to spawn the reader in (cwd).
 * @param mode - the report/block switch the row was asked under.
 * @param runner - the spawn seam (specs inject fakes; default spawns python).
 * @returns the reading to attach to the row.
 */
export async function readHandoff(
  sessionId: string,
  root: string | undefined,
  mode: HandoffMode,
  runner: HandoffRunner = runHandoffReader,
): Promise<HandoffReading> {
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
