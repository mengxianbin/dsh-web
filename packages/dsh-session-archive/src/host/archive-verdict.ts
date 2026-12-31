/**
 * The archive-readiness four-tuple (lamp-wiring-1126, taskchain-governance-1125 §8.4):
 *
 *   可归档 = 回合约态 ∧ 验收E8 ∧ 产出入仓 ∧ 欠账显式化
 *
 * This module is the SINGLE structured computation behind both lamp legs
 * (contract C1's `sealCheck` pull leg and the turn/end Host push leg) and the
 * REST archive gate — replacing the transcript-text `analyzeSeal` read that
 * made the lamp and the save sentinel line同源 (the "fake independence" §8.4
 * diagnoses). Same inputs ⇒ same output on every leg
 * (先例 seal-lamp-consistency-1114).
 *
 * Fail-closed by construction: an unreadable dimension never green-lights —
 * it folds to `UNKNOWN` (gate refuses, lamp renders the unreadable ring); a
 * definitively red dimension folds to `UNSEALED` (gate refuses with the
 * failing dim named). The verdict is always recomputed from live sources on
 * the request path; this module never reads the m-note verdict cache
 * (`~/.dsh/task-verdict-cache.json`) — 门 = 现算, the cache is a render
 * accelerator for the m-note side only.
 *
 * Dimension sources (structured, injectable — tests replace the whole
 * {@link VerdictSources}; production wires {@link createVerdictSources}):
 * 1. 回合约态 — the dispatch binding from the native narrow face
 *    `GET /api/session.query?ids=` (migrated off the retired dispatch
 *    bindings endpoint by #bindings-retire-consumers-1202;
 *    row ∧ `taskRef` ∧ ¬archived = pass, archived = red
 *    `binding-not-alive`). Two triage分流 land here (archive-reliable-managed-
 *    1128 子任务A ③): **no binding record** (row absent, or the row's
 *    `taskRef: null`) goes straight to the **third source** before any
 *    non-task verdict
 *    (archive-gate-fakegreen-1203, 裁定 C): the long-lived evidence is grepped
 *    for a taskRef — the session transcript first, then the workspace's git
 *    commit messages. Either leg unreadable ⇒ contract `unreadable` (UNKNOWN
 *    拦, 宁误拦不误放); a hit ⇒ the session IS a task (keyed on that taskRef)
 *    and walks the normal four dims; only when BOTH legs read clean and find
 *    nothing is it a **non-task session** (pure query/test chat, never
 *    dispatched): it carries no contract, no task and no save chain to verify,
 *    so all four dims read vacuous-pass (`4t-non-task`) instead of demanding a
 *    sentinel it can never produce (子任务A ③, 机检 A-3). The whole point of
 *    the third source: absence of a binding record (now read from the native
 *    face `session.query`, which retired the quick-ledger
 *    #bindings-retire-1126) proves nothing — 「有任务但双源记录丢了」must not be
 *    archived away as a non-task (handoff-design-1202 §2 铁律1 投影禁独立置绿).
 *    The FSM binding-authority fallback (a record whose `session.id` matches)
 *    retired with dsh-task-fsm (L8b 批3b): the transcript leg below is exactly
 *    the net that fallback existed for — a legacy session's first message
 *    carries its taskRef, so the grep keys it identically. The activity half of 回合约态（无 active turn/job）stays
 *    on its existing legs, which the task book lists as this dimension's
 *    sources too: the `janitor.ts:913-918` running skip (auto cycles), the
 *    C′ activity waterfall + harness `archiveOne` 活动性拒 (archive time),
 *    and the lamp's client-side running short-circuit — folding `running`
 *    into the verdict here would preempt that waterfall and dead-leg it.
 * 2. 验收E8 — the task's **board row** (L8b 批3b 换源; FSM `GET
 *    /api/task-fsm/state` retired with dsh-task-fsm): `taskRef` =
 *    `<board.md>#<slug>` → the row located in that file in a TERMINAL state
 *    (`- [x]` done or `- [-]` cancelled) = accepted (`e8-done`), a located
 *    row in any other state = `task-not-done`, no located row =
 *    `task-missing`. 判据 = 行终态、不要求行成功完成 — 判据源 = 用户原话
 *    2026-12-31 14:23「E8 判据调整，判据改为 行终态，不要求行成功完成」。The source is the
 *    post-L1 task-accept landing point (task-accept.mjs: E8 POST 退役、终态 =
 *    ⑤板行 [x] + 【验收闸】随注; 「E8 记录新家 = 板行」slot-link-check.py:205)
 *    (Q4 粒度; readings 不落账另立单).
 * 3. 产出入仓 — m-note `scripts/git/save-status.py` stdout, parsed at the
 *    machine `repos=` cell (§2.1 机器可读形态 = stdout 解析, chosen over a
 *    new `--json` flag so save-status.py itself stays untouched — rationale
 *    in progress.md). Cell `n/n` green, `0/0` vacuous green (no changed
 *    repo ⇒ nothing unpushed), `n/a…` unreadable.
 *    ⚠️ **taskRef 轴单轨**（archive-reliable-managed-1128 子任务A 定罪②）:
 *    the production call passes `--taskref` + `--hashes` ONLY — `--session`
 *    was retired by m-note `8f1a9df7f`（2026-11-27 23:21, save 第七维会话轴
 *    退役改 taskRef 单轨）, and passing it made argparse exit 2 with empty
 *    stdout → this leg read `null` → `save-status-unreadable` → UNKNOWN
 *    永续（ledger 首条 UNKNOWN override = 11-27 23:31，退役后 9 分钟）。
 * 4. 欠账显式化 — m-note `scripts/dsh/debt-scan.py --json`, wired with the
 *    task commit axis as `--commits <hash,…>` (archive-gate-fakegreen-1203
 *    ④): with declared commits the script scans that commit range — at
 *    archive time the staging area is always empty, so the old staged-only
 *    call scanned nothing and every committed debt slipped by; an EMPTY axis
 *    (nothing declared to scan) keeps the documented staged leg →
 *    `diff 为空` → pass. `count === 0` pass; `count > 0` fail (markers hidden
 *    in prose); the script's fail-open `error` shape maps `diff 为空` → pass
 *    (nothing to scan) and any other git error → unreadable (the gate never
 *    inherits the save chain's fail-open).
 *
 * Commit axis (dims 3+4; 案 B, archive-lamp-head-drift-1212, T2 择定 2026-12-13):
 * both dims ride **该单自己的 save 提交**, read from the task's board row —
 * never the workspace HEAD. The old `rev-parse HEAD` feed made every
 * session's readings follow whoever committed last (词表撞叙事 → 该时点所有
 * 任务会话红; probe 22 红含 14 debt 假红, 同指标几分钟 10→0 漂移; e8-green
 * 收口会话同样红). Reading chain: {@link locateBoardRow} (self-declared
 * `taskRef 锚` first, else a unique `#slug` definition line —
 * fsm-accept-rowloc-1128 同型) → {@link extractRowCommits} (faithful port of
 * m-note `predicate-check.py _mc_extract_hashes` 钉死双源: 收口随注「落点头」
 * 主源 + 行内 save背书行 `hashes=` 辅源, 引他单截断 / 括注容忍 / 逗号续取;
 * a parity fixture spawns the python original on the same rows so the two
 * readers cannot drift silently) → git filter to commits that exist in the
 * root (落点头 实测多仓混列), ordered oldest→newest (debt-scan `a^..c` 范围
 * 语义). 读不到（无板行 / 两源皆无 / 全不在本仓）→ both dims
 * `task-commits-unreadable` → fold UNKNOWN 拦 — 共同兜底 ⛔ 读不到不放绿
 * (案 C `main..worktree` 比对已核死: E8 合入维前置保证 done ⇒ 已合 ⇒ 比对
 * 恒空, 恰在打分时点失效).
 *
 * Both python legs run with the workspace root as cwd (the session's
 * registry path); a missing script or an unresolvable root reads
 * unreadable — fail-closed, never a silent pass.
 * @module @linxin666/dsh-session-archive/host/archive-verdict
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import type { SealCheckResult, SealRef, SealVerdict } from '../core/types.ts'
import { boardLines } from './board-text.ts'
import { latestTranscriptPath } from './seal.ts'
import { canonicalSessionId } from './session-files.ts'

/** Machine state of one dimension. */
export type DimState = 'pass' | 'fail' | 'unreadable'

/** One dimension's reading: fold state + the structured source it came from + a machine note. */
export interface DimReading {
  readonly state: DimState
  /** Structured source anchor (endpoint / script) this reading came from. */
  readonly source: string
  /** Machine note (`alive-binding`, `task-not-done`, `not-reached-1of2`, …). */
  readonly note: string
}

/** The four dimensions, folded in order contract → e8 → pushed → debt. */
export interface FourTuple {
  readonly contract: DimReading
  readonly e8: DimReading
  readonly pushed: DimReading
  readonly debt: DimReading
}

/** Dimension names in fold order. */
export type DimName = keyof FourTuple

/** The session's alive binding: the taskRef + workspace the other dims key on. */
export interface AliveBinding {
  readonly taskRef: string
  readonly workspaceId: string
}

/**
 * The binding source's answer for one session (archive-reliable-managed-1128
 * 子任务A ③): `alive` = a live record (contract pass), `dead` = a record
 * exists but its session is not alive (contract red `binding-not-alive`),
 * `none` = the native face has no binding record (row absent or `taskRef: null`) → the third source
 * (transcript/git grep) decides next; `null` (read failure) stays fail-closed UNKNOWN.
 */
export type BindingOutcome =
  | (AliveBinding & { readonly kind: 'alive' })
  | (AliveBinding & { readonly kind: 'dead' })
  | { readonly kind: 'none' }

/**
 * Third-source answer (archive-gate-fakegreen-1203 裁定 C): `found` = a
 * taskRef-shaped reference (`<path>.md#<slug>`) was grepped in the leg's
 * evidence; `none` = the leg read clean and found nothing (a definitive
 * answer — a session with no transcript file is `none`, there is simply
 * nothing to grep). The read-failure convention stays `null` (unreadable →
 * fail-closed UNKNOWN).
 */
export type TaskRefEvidence =
  | { readonly kind: 'found'; readonly taskRef: string }
  | { readonly kind: 'none' }

/**
 * The E8 board-row reading (L8b 批3b 换源): `done` = the located row is in a
 * TERMINAL state — `- [x]` (accepted) or `- [-]` (cancelled; 判据 = 行终态,
 * 用户 2026-12-31) — `not-done` = a row was located in any other state
 * (`[ ]`/`[/]`), `missing` = the board read clean but no row is located for
 * this taskRef. Read failure is `null` (separate).
 */
export type E8StateOutcome =
  | { readonly kind: 'done' }
  | { readonly kind: 'not-done' }
  | { readonly kind: 'missing' }

/**
 * The injectable source surface of the four-tuple. Production wires
 * {@link createVerdictSources}; tests replace the whole object so any
 * dimension can be driven pass / fail / unreadable independently.
 *
 * Read-failure conventions: `null` = the source could not be read
 * (unreadable → fail-closed); `{kind:'none'}` from {@link VerdictSources.binding}
 * = read fine, the native face has no binding record (a definitive answer, not a
 * read failure — the third source (`transcriptTaskRef` / `commitTaskRef`)
 * decides whether a session without a record is really non-task).
 */
export interface VerdictSources {
  /**
   * Dispatch binding for a session: `null` unreadable, `none` no record.
   * @param memo - optional per-request dedup map; when given, this leg shares
   *   the `qrow:<id>` row fetch with the handoff-state read (one loopback
   *   request per seal-check instead of two, archive-verdict-hotspot-1226 ①).
   */
  binding(sessionId: string, memo?: VerdictMemo): Promise<BindingOutcome | null>
  /**
   * Workspace id that owns a session (registry `sessionIds` account) — the
   * root key the binding record itself leans on (the native face has no
   * `workspaceId` column) and the board-row root key below.
   * `null` unreadable, `undefined` = no owner (both fold to `no-root`
   * unreadable below — fail-closed, never a silent pass).
   */
  workspaceOf(sessionId: string): string | undefined | null
  /** Filesystem root of a workspace (registry path) for the script legs. */
  workspaceRoot(workspaceId: string): string | undefined
  /**
   * 验收E8 source (L8b 批3b 换源 = 板行): the task's board-row reading —
   * `done` (row `- [x]` = accepted), `not-done` (row located, other state),
   * `missing` (board read clean, no row located for this taskRef);
   * `null` = the board could not be read (root unresolvable / file unreadable /
   * taskRef carries no `#` path) → unreadable → fail-closed UNKNOWN.
   */
  e8State(root: string | undefined, taskRef: string): Promise<E8StateOutcome | null>
  /**
   * Third source leg 1 (裁定 C): first taskRef in the session transcript.
   * `null` = the transcript could not be read (unreadable → fail-closed).
   */
  transcriptTaskRef(sessionId: string): Promise<TaskRefEvidence | null>
  /**
   * Content stamp of the session's latest transcript — `mtimeMs:size`, `''`
   * when there is no transcript or it cannot be stat'ed (v3 handoff-state 的
   * `tm` 键, archive-verdict-hotspot-1226 命中率腿: the 可服务三码 serve only
   * while this stamp equals the one written with the state).
   * Optional so test doubles that never serve those codes stay source-complete.
   */
  transcriptStamp?(sessionId: string): Promise<string>
  /**
   * Third source leg 2: first taskRef in the workspace's git commit messages.
   * `null` = git could not answer (not a repository / spawn failure / timeout)
   * → unreadable; a readable log without a hit is a definitive `none`.
   */
  commitTaskRef(root: string): Promise<TaskRefEvidence | null>
  /**
   * 该单自己的 save 提交 — the shared debt/pushed commit axis (案 B,
   * archive-lamp-head-drift-1212): read from the task's board row, filtered
   * to commits that exist in `root` and ordered oldest→newest. Since
   * seal-axis-marker-absorb-1216 the row read is the **末段落点头** only
   * ({@link extractRowLatestCommits}) — a multi-round row's whole list is the
   * unbounded accumulation the structural red came from. `null` = 读不到（无
   * 板行 / 两源皆无 / 全不在本仓）→ the caller folds BOTH dims
   * `task-commits-unreadable` → UNKNOWN 拦.
   */
  taskCommits(root: string, taskRef: string): Promise<readonly string[] | null>
  /**
   * 本会话自己 save 的那一**批**提交 — the PRIMARY axis (seal-axis-marker-
   * absorb-1216): the `hashes=` cell of the transcript's last `SAVE_STATUS=
   * DONE` endorsement line ({@link declaredBatchOf}), resolved against `root`
   * (exist-filter + oldest→newest, the same resolution {@link taskCommits}
   * applies to the board row).
   *
   * Why this source exists: the board row accumulates a 落点头 per round, so
   * its axis grows monotonically and the `first^..last` debt window walks
   * through OTHER sessions' commits — their legitimate 登记词 (另立单/待施
   * 工…) then read as this task's own debt (结构性常红; measured on the
   * #auto-repair-duty-exec row: 189-commit window, count=6, all six hits in
   * foreign档). The endorsement is written by the save chain for exactly the
   * commits that save committed → 与 save 欠步同源 (same batch, same words).
   *
   * `null` = 无可用声明（转录读不到 / 末行背书格式不全 / 批内 hash 全不在本仓）
   * → the caller falls back to the board row ({@link taskCommits}); when BOTH
   * legs answer `null` the dims fold `task-commits-unreadable` → UNKNOWN 拦
   * (读不到不放绿 — unchanged).
   */
  sessionSaveHashes(root: string, sessionId: string): Promise<readonly string[] | null>
  /**
   * `save-status.py` stdout for one (root, taskRef) on the task's own commit
   * axis (`--hashes <taskCommits…>` — ⛔ never the workspace HEAD,
   * archive-lamp-head-drift-1212); `null` unreadable.
   */
  saveStatus(root: string, taskRef: string, hashes: readonly string[]): Promise<string | null>
  /**
   * `debt-scan.py --json` reading on one commit axis: `commits` non-empty =
   * scan that commit range (`--commits A,B,C`, the board-row task axis from
   * {@link VerdictSources.taskCommits}); empty = the staged-diff leg.
   * Normal `{count}`, script fail-open `{error}`, or `null` unreadable.
   */
  debtScan(root: string, commits: readonly string[]): Promise<{ readonly count: number } | { readonly error: string } | null>
}

/** One session's four-tuple verdict: the C1 row plus the per-dim readings. */
export interface ArchiveVerdict extends SealCheckResult {
  readonly readings: FourTuple
  /**
   * The taskRef this row's four-tuple keyed on — the 归位映射 anchor (批3
   * §⑦, archive-handoff-gate-brief-1205): the readings face folds
   * `contract`/`e8 ∧ pushed`/`debt` into Q1/Q2/Q4 of exactly this line, so
   * gate and reader agree on one line identity (⚠️ `(B)` 接线待拍 — additive
   * field, nothing existing reads it). Absent when the row resolved no task
   * (非任务 / `session-not-found`): the vacuous four-tuple then has no line
   * home, which is how `4t-non-task` 空转绿 dies in this face.
   */
  readonly taskRef?: string
}

/**
 * Per-operation dedup map shared across the ids of ONE request (a lamp pull
 * or an archive batch): bindings/fsm fetch once, one debt scan per root, one
 * save-status run per distinct (root, taskRef, session). Never crosses a
 * request — every request recomputes from live sources (门 = 现算, no
 * cross-request cache, zero timers).
 */
export type VerdictMemo = Map<string, Promise<unknown>>

const DIM_ORDER: readonly DimName[] = ['contract', 'e8', 'pushed', 'debt']

function dim(state: DimState, source: string, note: string): DimReading {
  return { state, source, note }
}

// Source anchors exported for handoff-state.ts (handoff-archive-unify-1223
// G2): the state→readings reconstruction must name the SAME source strings
// the 现算 leg stamps, or a state-served row would drift from a computed one.
export const SRC_SESSION_QUERY = 'GET /api/session.query?ids='
export const SRC_BOARD = 'board row (taskRef)'
export const SRC_SAVE = 'scripts/git/save-status.py (repos= cell)'
export const SRC_DEBT = 'scripts/dsh/debt-scan.py --json'
/** Exported since v3: the state read side must stamp the SAME source string the 现算 third-source leg uses (handoff-state `stateFourTuple`, byte-identical rows). */
export const SRC_THIRD = 'transcript+git-log taskRef grep'

/**
 * A taskRef-shaped reference: a `.md` path immediately followed by
 * `#<ascii-slug>` — the board row anchor form (`content/…/tasks.md#slug-1126`,
 * bare `tasks.md#slug`, worktree `.wt/…/x.md#anchor`). The ASCII slug keeps
 * markdown heading anchors with CJK text out; ASCII headings can still match,
 * which errs toward 宁误拦不误放 (a false task hit only walks the four dims).
 * Non-global: `exec` always searches from the start, first match wins.
 * Exported for {@link transcript-taskref-worker} so the off-loop decode leg
 * greps with this exact pattern (one source, both legs — 口径不变).
 */
export const TASK_REF_RE = /[A-Za-z0-9_.][A-Za-z0-9_.:/\\-]*\.md#[A-Za-z0-9][A-Za-z0-9_-]*/

/**
 * The save line's declared `hashes=` list — the DECLARED batch face
 * (声明-核验同源: save-status.py builds the cell from its `--hashes` input).
 * ⚠️ Since 案 B (archive-lamp-head-drift-1212) the gate's debt/pushed axis is
 * NOT this cell but the board-row task axis ({@link VerdictSources.taskCommits});
 * this reader stays for the declared-batch fixtures and the declaration face.
 * Absent/empty cell = no declared commit → `[]`.
 */
export function saveHashesOf(line: string | null | undefined): readonly string[] {
  if (line === null || line === undefined) return []
  const cell = /(?:^|\s)hashes=([^\s]*)/.exec(line)?.[1]
  if (cell === undefined) return []
  return cell.split(',').map((hash) => hash.trim()).filter((hash) => hash !== '')
}

/**
 * The declared save batch of a decoded transcript — the PRIMARY axis reader
 * (seal-axis-marker-absorb-1216, 方案 A 批次净 diff · A2 逐提交).
 *
 * The reader walks the transcript as JSONL records (the decode is the raw
 * `session.vN.jsonl.zstd` text, so a message's newlines are still escaped
 * inside the JSON — grepping the flat text would never see a line start),
 * collects every string leaf of a record that mentions the sentinel, and
 * applies one narrow rule to its real lines:
 *
 * - only a line that **starts with** `SAVE_STATUS=DONE` counts — the save
 *   chain's own stdout line. A quoted endorsement mid-sentence (`… 背书
 *   DONE…: \`SAVE_STATUS=DONE …\``) and the model's own prose variants
 *   (`**SAVE_STATUS=DONE**（4/4 四格全过）`) never start a line, so neither
 *   can move this axis;
 * - the LAST such line in the whole transcript wins (the newest save = the
 *   batch this session last committed), and a malformed newest line answers
 *   `null` instead of reaching back to an older, cleaner batch (⛔ never
 *   dodge a red by scanning backwards);
 * - the line must carry `commits=n/n` with `n === hashes= 清单长度` and every
 *   item a 7–40 hex after the same lexical stripping `seal.ts
 *   checkEndorsement` applies (leading backticks/whitespace, then truncate at
 *   the first non-hex — formatting tolerance only, never content): a
 *   self-inconsistent declaration is not an axis.
 *
 * Absent/legacy line (no `hashes=` cell) → `null` = 无可用声明 → the caller
 * falls back to the board row (status quo), never a guessed batch.
 * @param text - the decoded transcript (`decodeBuffer` output).
 * @returns the declared list, or `null` when no usable declaration exists.
 */
export function declaredBatchOf(text: string): readonly string[] | null {
  let found: readonly string[] | null = null
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    if (!trimmed.includes('SAVE_STATUS=DONE')) continue
    let event: { type?: unknown } | null = null
    try {
      event = JSON.parse(trimmed) as { type?: unknown }
    } catch {
      continue
    }
    // ONLY the tool output face declares a batch: `save-status.py` prints the
    // sentinel as its own line. Assistant prose (`**SAVE_STATUS=DONE**（4/4
    // 四格全过）`) and streaming fragments (`SAVE_STATUS=DONE for the new
    // batch…`) are quotes of it — a well-formed quote must not move the axis,
    // and a truncated stream fragment must not null out a real declaration.
    if (event?.type !== 'tool/result') continue
    for (const value of stringLeaves(event)) {
      for (const candidate of value.split(/\r?\n/)) {
        if (!candidate.startsWith('SAVE_STATUS=DONE')) continue
        // Newest candidate wins, valid OR not: a malformed newest declaration
        // answers `null` (fallback), it never falls through to an older one.
        found = parseDeclaration(candidate)
      }
    }
  }
  return found
}

/** Every string leaf of a parsed JSONL record (records are prefiltered to the sentinel). */
function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap((item) => stringLeaves(item))
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap((item) => stringLeaves(item))
  return []
}

/** One sentinel line's declared list; `null` = the declaration is not usable as an axis. */
function parseDeclaration(line: string): readonly string[] | null {
  const commits = /\bcommits=(\d+)\/(\d+)/.exec(line)
  const cell = /\bhashes=([^\s]*)/.exec(line)?.[1]
  if (commits === null || commits[1] !== commits[2] || cell === undefined) return null
  const list = cell.split(',').filter((item) => item !== '')
    .map((item) => (item.replace(/^[`\s]+/, '').match(/^[0-9a-f]*/) ?? [''])[0])
  if (list.length === 0 || list.some((item) => !/^[0-9a-f]{7,40}$/.test(item))) return null
  if (Number(commits[2]) !== list.length) return null
  return [...new Set(list)]
}

/**
 * The exact `debt-scan.py` argv for one root and commit axis (exported so
 * the `--commits` wiring of archive-gate-fakegreen-1203 ④ is unit-testable
 * without spawning python): declared commits → `--commits A,B,C`, none →
 * the staged-diff default (debt-scan's own `--commits 需至少一个提交` guard
 * is never reachable from the gate).
 */
export function debtScanArgs(script: string, root: string, commits: readonly string[]): string[] {
  const args = [script, '--json', '--root', root]
  if (commits.length > 0) args.push('--commits', commits.join(','))
  return args
}

/** One located board row: the 1-based definition-line number plus its block (definition line + indented continuation lines). */
export interface BoardRow {
  readonly line: number
  readonly block: readonly string[]
}

/**
 * Locate the task's board row in the board text (案 B axis reader,
 * archive-lamp-head-drift-1212). Prefer the line's self-declared
 * `taskRef 锚 = \`<full taskRef>\`` — child rows引用父 slug 是裸 `#slug`,
 * so the full-path declaration distinguishes them (fsm-accept-rowloc-1128
 * 同型); fall back to `- [` definition lines whose `#<slug>` appears in
 * exactly ONE row (0 or >1 → `null`: 定位失败 = 读不到 → fail-closed, never
 * a guessed row). The block runs until the next non-indented line
 * (merge-check `_mc_row_block` 同型).
 */
export function locateBoardRow(text: string, taskRef: string): BoardRow | null {
  return locateBoardRowInLines(text.split(/\r?\n/), taskRef)
}

/**
 * The same locator over an ALREADY split board (archive-verdict-hotspot-1226 ①):
 * the cache-backed callers ({@link boardLines}) hand in the cached lines so a
 * 1.89MB board is split once per stat instead of once per leg. The scan and
 * the block rule are byte-identical to the text form — `locateBoardRow` is now
 * a thin delegate, so every existing caller and parity fixture keeps one
 * implementation (⛔ never a second dialect).
 * @param lines - the board's lines (split on `/\r?\n/`).
 * @param taskRef - `<board path>#<slug>`.
 * @returns the located row, or `null` (0 / >1 candidates = fail-closed).
 */
export function locateBoardRowInLines(lines: readonly string[], taskRef: string): BoardRow | null {
  const at = taskRef.indexOf('#')
  if (at <= 0) return null
  const slug = taskRef.slice(at + 1)
  if (slug === '') return null
  const anchor = `taskRef 锚 = \`${taskRef}\``
  const anchored: number[] = []
  const bySlug: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('- [')) continue
    if (line.includes(anchor)) anchored.push(i)
    else if (line.includes(`#${slug}`)) bySlug.push(i)
  }
  let idx: number
  if (anchored.length === 1) idx = anchored[0]
  else if (anchored.length === 0 && bySlug.length === 1) idx = bySlug[0]
  else return null
  const block = [lines[idx]]
  for (let j = idx + 1; j < lines.length; j++) {
    const next = lines[j]
    if (next.trim() === '' || next.startsWith(' ') || next.startsWith('\t')) block.push(next)
    else break
  }
  return { line: idx + 1, block }
}

/**
 * The board row's declared save commits — a faithful port of m-note
 * `predicate-check.py _mc_extract_hashes(..., allow_save=True)` (钉死双源,
 * merge-dim-wire-1204 判据面;规格行 = 随注模板规格单源, #inplace-open-accept-1210
 * 施工面③). Primary source = every「落点头」occurrence's backtick hex run: the
 * first backtick hash always, further ones only when the gap is
 * comma/whitespace/backtick (「可多个，逗号拼」— 同对内逗号形 `h1,h2` 不匹配);
 * a `#` within the preceding 40 chars = 引他单落点 → skip that occurrence; a
 * tight single-level 括注 = 本处备注 → skipped (a 括注 containing `#` stays);
 * the segment truncates at the first （(【《. Fallback = the first in-row save
 * endorsement `hashes=` cell (随注区行 block[1:], ⛔ never the file tail —
 * 尾行是别单背书). Empty = 两源皆无.
 *
 * ⚠️ 双造面: this mirrors the python original line-for-line; the parity
 * fixture (archive-lamp-head-drift-1212) spawns that original on the same
 * rows and asserts the two readers agree, so a spec change on either side
 * goes red instead of drifting silently.
 */
export function extractRowCommits(block: readonly string[]): readonly string[] {
  const seen: string[] = []
  for (const line of block) {
    for (const marker of line.matchAll(/落点头/g)) {
      const start = marker.index ?? 0
      if (line.slice(Math.max(0, start - 40), start).includes('#')) continue
      let seg = line.slice(start + '落点头'.length)
      const paren = /^\s*[（(][^（()）]*[）)]/.exec(seg)
      if (paren !== null && !paren[0].includes('#')) seg = seg.slice(paren[0].length)
      for (const stop of '（(【《') {
        const p = seg.indexOf(stop)
        if (p >= 0) seg = seg.slice(0, p)
      }
      let lastEnd: number | undefined
      const hits: string[] = []
      for (const m of seg.matchAll(/`([0-9a-f]{7,40})`/g)) {
        const start2 = m.index ?? 0
        if (lastEnd !== undefined && !/^[\s,`]*$/.test(seg.slice(lastEnd, start2))) break
        hits.push(m[1])
        lastEnd = start2 + m[0].length
      }
      for (const hit of hits) if (!seen.includes(hit)) seen.push(hit)
    }
  }
  if (seen.length > 0) return seen
  for (const line of block.slice(1)) {
    const match = /hashes=([0-9a-f][0-9a-f,]*)/.exec(line)
    if (match === null) continue
    const hashes = match[1].replace(/,+$/, '').split(',').filter((hash) => hash !== '')
    if (hashes.length > 0) return hashes
  }
  return []
}

/**
 * The row's LAST 落点头 segment — 末段落点头, the board link of the approved
 * 读源链 (seal-axis-marker-absorb-1216). A multi-round row (常设锚行) appends
 * a 落点头 per round, so the WHOLE-row list is exactly the accumulation that
 * made the debt window grow without bound (measured: `first^..last` = 189
 * commits, count=6, all six hits in OTHER sessions' 档). The last occurrence
 * is this task's latest recorded save — round-scoped, task-scoped, and still
 * the row's own record (案 B 的读源没换，只换了段).
 *
 * Delegates to {@link extractRowCommits} on the tail slice: one parser, the
 * python parity fixture keeps pinning it (⛔ never a second extraction
 * dialect). No 落点头 anywhere = `[]` (→ the source's `null` fail-closed).
 */
export function extractRowLatestCommits(block: readonly string[]): readonly string[] {
  let last = -1
  for (let index = block.length - 1; index >= 0; index--) {
    if ((block[index] ?? '').includes('落点头')) {
      last = index
      break
    }
  }
  if (last < 0) return []
  return extractRowCommits(block.slice(last))
}

/** Memoize one source load for the duration of one request; failures stay inside the promise. */
function memoized<T>(memo: VerdictMemo | undefined, key: string, load: () => Promise<T>): Promise<T> {
  if (memo === undefined) return load()
  const hit = memo.get(key)
  if (hit !== undefined) return hit as Promise<T>
  const pending = load()
  memo.set(key, pending as Promise<unknown>)
  return pending
}

/** Await a source without letting a rejection escape as an exception (reads degrade to `null`). */
async function guarded<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load()
  } catch {
    return null
  }
}

/**
 * Fold four readings into the six-value verdict vocabulary:
 * any `fail` ⇒ `UNSEALED` (a definitive red answers even beside an
 * unreadable dim — the AND is already false); else any `unreadable` ⇒
 * `UNKNOWN` (查不清即拦); else `DONE`. The detail names the deciding dim so
 * the receipt's缺因归因 stays one grep away.
 */
export function foldFourTuple(readings: FourTuple): { verdict: SealVerdict; detail: string } {
  for (const name of DIM_ORDER) {
    if (readings[name].state === 'fail') return { verdict: 'UNSEALED', detail: `4t-red-${name}` }
  }
  for (const name of DIM_ORDER) {
    if (readings[name].state === 'unreadable') return { verdict: 'UNKNOWN', detail: `4t-unreadable-${name}` }
  }
  return { verdict: 'DONE', detail: '4t-pass' }
}

/**
 * The fold detail a forced archive's write-back may carry
 * (archive-dialog-detail-1230): the client's whitelist sends only the
 * red/unreadable forms it renders — the audit half the ledger stores next to
 * the seal marker. Byte-identical to the client's `FOUR_TUPLE_DETAIL_RE`
 * (one pattern, both ends — 口径不变).
 */
export const FOUR_TUPLE_DETAIL_RE = /^4t-(?:red|unreadable)-(?:contract|e8|pushed|debt)$/

/**
 * The legacy detail strings the native write-back may still carry — the
 * sentinel/save-tail vocabulary (and the client-synthetic `gate-timeout`)
 * that predates the four-tuple fold, mirroring the client's
 * `SessionSealDetail` set exactly: the server accepts precisely what the
 * dialog can send, nothing more.
 */
const LEGACY_SEAL_DETAILS: ReadonlySet<string> = new Set([
  'sentinel-pending', 'save-tail-no-sentinel', 'save-trace-no-sentinel',
  'sentinel-stale', 'no-endorsement', 'gate-timeout',
])

/**
 * Whether a write-back `detail` belongs to the seal vocabulary: the legacy
 * set or the four-tuple fold's spelling (whitelist — an unknown string is
 * rejected at the route and dropped at deserialize, never stored next to the
 * seal marker).
 * @param value - the untrusted `detail` from the wire or a persisted entry.
 * @returns true for a known detail.
 */
export function isSealDetail(value: unknown): value is string {
  return typeof value === 'string' && (LEGACY_SEAL_DETAILS.has(value) || FOUR_TUPLE_DETAIL_RE.test(value))
}

/**
 * Strict wire parse for the four-tuple readings a forced archive's write-back
 * carries (archive-dialog-detail-1230): every dimension must be present with a
 * known state and string source/note; anything else reads `undefined` —
 * fail-closed, so the route answers 400 and deserialize drops the field
 * instead of ever storing a half-truth beside the seal marker.
 * @param value - the untrusted JSON shape from the wire or a persisted entry.
 * @returns the readings, or `undefined` when any dimension is malformed.
 */
export function parseFourTuple(value: unknown): FourTuple | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const out: Partial<Record<DimName, DimReading>> = {}
  for (const name of DIM_ORDER) {
    const reading = raw[name]
    if (typeof reading !== 'object' || reading === null) return undefined
    const { state, source, note } = reading as { state?: unknown; source?: unknown; note?: unknown }
    if (state !== 'pass' && state !== 'fail' && state !== 'unreadable') return undefined
    if (typeof source !== 'string' || typeof note !== 'string') return undefined
    out[name] = { state, source: source.slice(0, 500), note: note.slice(0, 200) }
  }
  return { contract: out.contract as DimReading, e8: out.e8 as DimReading, pushed: out.pushed as DimReading, debt: out.debt as DimReading }
}

/**
 * Compute the four-tuple for one session.
 * @param id - canonical session id.
 * @param sources - the injectable dimension sources.
 * @param memo - optional per-request dedup map (see {@link VerdictMemo}).
 * @returns the verdict with all four readings attached (fail-closed fold).
 */
export async function computeFourTuple(
  id: string,
  sources: VerdictSources,
  memo?: VerdictMemo,
): Promise<ArchiveVerdict> {
  // -- dim 1: 回合约态 — binding record → third source 分流 -----------------
  // (activity legs stay external; the two误拦分流 land here, see module doc.
  //  L8b 批3b: the FSM binding-authority fallback is gone — `none` walks the
  //  third source directly, which is the net that fallback existed for.)
  let binding: BindingOutcome | null
  binding = await guarded(() => memoized(memo, `binding:${id}`, () => sources.binding(id, memo)))
  let contract: DimReading
  let taskRef: string | undefined
  let workspaceId: string | undefined
  let nonTask = false
  if (binding === null) {
    contract = dim('unreadable', SRC_SESSION_QUERY, 'bindings-unreadable')
  } else if (binding.kind === 'alive') {
    taskRef = binding.taskRef
    workspaceId = binding.workspaceId
    contract = dim('pass', SRC_SESSION_QUERY, 'alive-binding')
  } else if (binding.kind === 'dead') {
    // A record exists but its session is not alive: a definitive red (该拦的
    // 仍要拦) — the record still names the task the other dims key on.
    taskRef = binding.taskRef
    workspaceId = binding.workspaceId
    contract = dim('fail', SRC_SESSION_QUERY, 'binding-not-alive')
  } else {
    // No native-face binding record (row absent or `taskRef: null`), so
    // absence proves nothing — NOT yet a non-task verdict. The native face
    // only carries bindings its write side has landed, so its absence alone
    // proves nothing: the third source (裁定 C, archive-gate-fakegreen-1203)
    // greps the long-lived evidence for a taskRef — the session transcript
    // first, then the workspace's git commit messages. Either leg unreadable
    // ⇒ fail-closed UNKNOWN (查不清即拦, 宁误拦不误放 — availability④); a hit ⇒
    // the session IS a task, keyed on that taskRef, and falls through to the
    // normal four dims; only both legs read clean AND empty ⇒ definitive
    // non-task (pure query/test chat, never dispatched) — vacuous pass, never
    // a sentinel demand it can never produce (子任务A ③, 机检 A-3).
    // The git leg's root resolves FIRST (its try/catch face unchanged: any
    // throw → `undefined` = the git leg cannot run), so both legs can start
    // together.
    let thirdRoot: string | undefined
    try {
      const owner = sources.workspaceOf(id)
      thirdRoot = owner === undefined || owner === null ? undefined : sources.workspaceRoot(owner)
    } catch {
      thirdRoot = undefined
    }
    // Both legs start before either is awaited (archive-stall-fix-1209
    // 追加): the transcript decode ∥ the `git log` full-history dump
    // (1.876s / 2.4MB / 61k lines measured on m-note). A transcript hit
    // never waits for git — the dropped promise is a spawned child that
    // runs white without touching the event loop or this request; a clean
    // transcript awaits it and every judgement after is byte-identical;
    // either leg unreadable still folds fail-closed. Only the START moved:
    // no `--grep` prefilter, no memo across requests (门=现算).
    const transcriptPromise = guarded(() =>
      memoized(memo, `taskref-transcript:${id}`, () => sources.transcriptTaskRef(id)))
    const commitsPromise = thirdRoot === undefined
      ? null
      : guarded(() => memoized(memo, `taskref-commits:${thirdRoot as string}`, () => sources.commitTaskRef(thirdRoot as string)))
    const transcript = await transcriptPromise
    let evidence: { readonly taskRef: string; readonly note: string } | undefined
    let unreadable = transcript === null
    if (transcript !== null && transcript.kind === 'found') {
      evidence = { taskRef: transcript.taskRef, note: 'transcript-taskref' }
      // `commitsPromise` (started above) is dropped here on purpose: a hit
      // on the first leg decides, the un-awaited git run costs nothing.
    } else if (transcript !== null) {
      // Transcript leg read clean with no hit: the git-commit leg decides.
      if (commitsPromise === null) {
        // No root = the git leg cannot run: absence is unprovable.
        unreadable = true
      } else {
        const commits = await commitsPromise
        if (commits === null) unreadable = true
        else if (commits.kind === 'found') evidence = { taskRef: commits.taskRef, note: 'commit-taskref' }
      }
    }
    if (unreadable) {
      contract = dim('unreadable', SRC_THIRD, 'third-source-unreadable')
    } else if (evidence !== undefined) {
      taskRef = evidence.taskRef
      contract = dim('pass', SRC_THIRD, evidence.note)
      try {
        workspaceId = sources.workspaceOf(id) ?? undefined
      } catch {
        workspaceId = undefined
      }
    } else {
      nonTask = true
      contract = dim('pass', SRC_SESSION_QUERY, 'non-task-session')
    }
  }

  if (nonTask) {
    const readings: FourTuple = {
      contract,
      e8: dim('pass', SRC_BOARD, 'not-applicable'),
      pushed: dim('pass', SRC_SAVE, 'not-applicable'),
      debt: dim('pass', SRC_DEBT, 'not-applicable'),
    }
    return { id, verdict: 'DONE', detail: '4t-non-task', readings }
  }

  // -- shared root for the m-note script legs + the board-row E8 read ------
  let root: string | undefined
  if (workspaceId !== undefined) {
    try {
      root = sources.workspaceRoot(workspaceId)
    } catch {
      root = undefined
    }
  }

  // -- dim 2: 验收E8 — 板行行终态 {x,-}（判据源 用户 2026-12-31；L8b 批3b 换源）--
  // Board read clean but no row located → `task-missing` (fail, escapable by
  // force+reason — a row that left the board never returns, so an UNKNOWN
  // here would be a permanent lock; FSM `task-missing` was fail too).
  let e8: DimReading
  if (taskRef === undefined) {
    e8 = dim('unreadable', SRC_BOARD, 'no-taskref')
  } else {
    const state = await guarded(() => memoized(memo, `e8:${root ?? ''}|${taskRef}`, () => sources.e8State(root, taskRef)))
    if (state === null) {
      e8 = dim('unreadable', SRC_BOARD, 'board-unreadable')
    } else if (state.kind === 'done') {
      e8 = dim('pass', SRC_BOARD, 'e8-done')
    } else if (state.kind === 'not-done') {
      e8 = dim('fail', SRC_BOARD, 'task-not-done')
    } else {
      e8 = dim('fail', SRC_BOARD, 'task-missing')
    }
  }

  // -- the task's own save-commit axis -------------------------------------
  // 案 B (archive-lamp-head-drift-1212) replaced the workspace HEAD feed that
  // red-flagged whoever committed last; seal-axis-marker-absorb-1216 then
  // stopped the BOARD ROW list from growing without bound — the row now
  // answers its 末段落点头 only, and the transcript's save batch (与 save 欠步
  // 同源) reads FIRST. A batch wins only when this task's row corroborates it:
  // one session may save SEVERAL tasks' work (the duty-exec rows 立行 other
  // tasks inside their own 收口 round), and an uncorroborated newest
  // endorsement would key ANOTHER task's batch — and its prose — onto this
  // task's axis. Both legs run together (the decode is off-loop), and 两源皆无
  // → `null` → BOTH dims `task-commits-unreadable` → UNKNOWN 拦 (读不到不放绿).
  let axis: readonly string[] | null = null
  if (taskRef !== undefined && root !== undefined) {
    const [batchRaw, rowRaw] = await Promise.all([
      guarded(() =>
        // Keyed by session: the endorsement is per save, one decode per session
        // per request (the worker cell answers taskRef + batch in one spawn).
        memoized(memo, `batch:${id}`, () => sources.sessionSaveHashes(root as string, id))),
      guarded(() =>
        // Keyed root|taskRef (NOT the session): one axis read per distinct task
        // per request — several sessions bound to the same task share it.
        memoized(memo, `axis:${root as string}|${taskRef as string}`, () => sources.taskCommits(root as string, taskRef as string))),
    ])
    const batch = batchRaw
    const row = rowRaw
    // Three-way fold, keeping the readable-empty axis distinct from unreadable:
    // `[]` is a real answer (nothing declared → the staged leg / no-changed-
    // repos readings), `null` from BOTH legs is 读不到 → UNKNOWN below.
    axis = batch !== null && batch.length > 0 && row !== null && row.some((hash) => batch.includes(hash))
      ? batch
      : row !== null && row.length > 0
        ? row
        : batch !== null && batch.length > 0
          ? batch
          : batch !== null || row !== null
            ? []
            : null
  }

  // Dim 3 and dim 4 legs fire TOGETHER, both keyed on the same axis (the
  // board read itself is in-process): the wall clock becomes
  // max(save-status, debt-scan) instead of their sum — the perf note of
  // archive-lamp-head-drift-1212 (归档门核验向「瞬间」靠).
  let savePromise: Promise<string | null> = Promise.resolve(null)
  let debtPromise: Promise<{ readonly count: number } | { readonly error: string } | null> = Promise.resolve(null)
  if (axis !== null) {
    savePromise = guarded(() =>
      memoized(memo, `save:${root as string}|${taskRef as string}`, () => sources.saveStatus(root as string, taskRef as string, axis)))
    debtPromise = guarded(() =>
      memoized(memo, `debt:${root as string}|${axis.join(',')}`, () => sources.debtScan(root as string, axis)))
  }
  const [saveLine, debtReading] = await Promise.all([savePromise, debtPromise])

  // -- dim 3: 产出入仓 — save-status repos= cell ---------------------------
  let pushed: DimReading
  if (taskRef === undefined) {
    pushed = dim('unreadable', SRC_SAVE, 'no-taskref')
  } else if (root === undefined) {
    pushed = dim('unreadable', SRC_SAVE, 'no-root')
  } else if (axis === null) {
    // 读不到该单提交 → both dims unreadable → fold UNKNOWN 拦 (共同兜底,
    // ⛔ 读不到不放绿 — never a HEAD fallback).
    pushed = dim('unreadable', SRC_SAVE, 'task-commits-unreadable')
  } else if (saveLine === null || saveLine === '') {
    pushed = dim('unreadable', SRC_SAVE, 'save-status-unreadable')
  } else {
    const cell = /(?:^|\s)repos=([^\s]+)/.exec(saveLine)?.[1]
    if (cell === undefined) {
      pushed = dim('unreadable', SRC_SAVE, 'save-status-unparseable')
    } else if (cell === '0/0') {
      // No changed repo on either axis ⇒ nothing that could be unpushed.
      pushed = dim('pass', SRC_SAVE, 'no-changed-repos')
    } else if (/^\d+\/\d+$/.test(cell)) {
      const [reached, changed] = cell.split('/').map(Number)
      pushed = changed > 0 && reached === changed
        ? dim('pass', SRC_SAVE, 'reached-push-lines')
        : dim('fail', SRC_SAVE, `not-reached-${reached}of${changed}`)
    } else {
      // `n/a`, `n/a:registry-unavailable`, `n/a:cannot-derive` — the script
      // could not judge; the gate never inherits that as a pass.
      pushed = dim('unreadable', SRC_SAVE, 'registry-unavailable')
    }
  }

  // -- dim 4: 欠账显式化 — debt-scan count on the task's commit axis --------
  let debt: DimReading
  if (root === undefined) {
    debt = dim('unreadable', SRC_DEBT, 'no-root')
  } else if (axis === null) {
    // 读不到该单提交 → UNKNOWN 拦 (共同兜底, ⛔ 读不到不放绿).
    debt = dim('unreadable', SRC_DEBT, 'task-commits-unreadable')
  } else {
    // The archive-time staging area is always empty, so the scan rides the
    // task's own commits (④ 接线, archive-gate-fakegreen-1203; 输入轴换代 =
    // 案 B archive-lamp-head-drift-1212): `--commits A,B,C` over the board-row
    // axis (committed debt gets read for once); an EMPTY declared axis keeps
    // the staged leg's documented `diff 为空` → pass.
    const reading = debtReading
    if (reading === null) {
      debt = dim('unreadable', SRC_DEBT, 'debt-scan-unreadable')
    } else if ('error' in reading) {
      // debt-scan is fail-open by contract (exit 0 never blocks the save
      // chain); the gate reads its error shape narrowly: an empty diff is a
      // legitimate "nothing to scan" (pass), anything else could not be read.
      debt = reading.error.includes('diff 为空')
        ? dim('pass', SRC_DEBT, 'no-diff-to-scan')
        : dim('unreadable', SRC_DEBT, 'git-error')
    } else {
      debt = reading.count === 0
        ? dim('pass', SRC_DEBT, 'no-debt-markers')
        : dim('fail', SRC_DEBT, `debt-markers-${reading.count}`)
    }
  }

  const readings: FourTuple = { contract, e8, pushed, debt }
  return { id, ...foldFourTuple(readings), readings, ...(taskRef === undefined ? {} : { taskRef }) }
}

/** All-unreadable readings for a session the lookup itself could not resolve. */
export function unresolvedReadings(id: string): FourTuple {
  return {
    contract: dim('unreadable', 'session lookup', `session-not-found:${id}`),
    e8: dim('unreadable', SRC_BOARD, 'not-computed'),
    pushed: dim('unreadable', SRC_SAVE, 'not-computed'),
    debt: dim('unreadable', SRC_DEBT, 'not-computed'),
  }
}

/** Per-dim action remedies for a red receipt (§8.4 缺因归因); UNKNOWN rows carry none. */
const TUPLE_REMEDIES: Readonly<Record<string, string>> = {
  '4t-red-contract': '回合约态不满足（绑定记录已死/会话不活）：恢复任务绑定后重试归档；确需强归走 force+reason。',
  '4t-red-e8': '验收未过（FSM 任务非 done 或 history 无 E8）：完成验收使任务到终态后重试；确需强归走 force+reason。',
  '4t-red-pushed': '产出未入仓（改动仓未全达 push_lines）：push/merge 后重试；确需强归走 force+reason。',
  '4t-red-debt': '欠账未显式化（debt-scan 命中标记词）：走 ask 三选把欠账落板后重试；确需强归走 force+reason。',
}

/**
 * The `seal-required` receipt for a four-tuple verdict (replaces the
 * transcript paste-line remedy, which §8.4 retires with the护送文本 layer):
 * grouping + an actionable per-dim remedy on red; `UNKNOWN` carries only the
 * grouping (an unreadable source is not fixed by an action).
 */
export function fourTupleRefOf(result: { readonly verdict: SealVerdict; readonly detail: string }): SealRef {
  const remedy = TUPLE_REMEDIES[result.detail]
  return { verdict: result.verdict, detail: result.detail, ...(remedy === undefined ? {} : { remedy }) }
}

// ---------------------------------------------------------------------------
// Production sources
// ---------------------------------------------------------------------------

/** Collaborators the production sources read through (wired by the archive service). */
export interface VerdictSourceOptions {
  /** Loopback origin of this host (`webServer.getOrigin`); `undefined` = unreadable. */
  origin(): string | undefined
  /** Registry path of a workspace id; `undefined` = unresolvable. */
  workspacePath(workspaceId: string): string | undefined
  /**
   * Workspace id whose durable `sessionIds` account holds a session
   * (registry face, same account `workspace-store.ts` mutates);
   * `undefined` = no owner, `null` = the registry face could not be read.
   */
  workspaceOwner(sessionId: string): string | undefined | null
  /**
   * Directory holding a session's transcript files (sessions-root dir index
   * face); `undefined` = no such directory (definitive: nothing to grep —
   * a never-written or already-reaped transcript counts here), `null` = the
   * index face could not be read (unreadable → fail-closed).
   */
  sessionDir(sessionId: string): string | undefined | null | Promise<string | undefined | null>
}

/** Subprocess budget: longer than the measured ~2.9 s save-status run, short enough to fail visible. */
const RUN_TIMEOUT_MS = 20_000
const FETCH_TIMEOUT_MS = 5_000

/** One completed subprocess: exit code plus both streams (`out` = stdout, `err` = stderr). */
interface RunResult {
  readonly code: number
  readonly out: string
  readonly err: string
}

/**
 * Run one command for its streams. A non-zero exit still yields the result
 * (`save-status.py` exits 1 on PENDING while its line carries the cell the
 * gate parses); only a spawn failure or timeout reads `null`. `input`, when
 * given, is piped to stdin and closed (`git cat-file --batch-check` reads
 * its query list that way — 案 B axis filter).
 */
function runLogged(cmd: string, args: readonly string[], cwd: string, input?: string): Promise<RunResult | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, [...args], {
        cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch {
      resolve(null)
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve(null)
    }, RUN_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { out += chunk })
    child.stderr?.on('data', (chunk: string) => { err += chunk })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, out, err })
    })
    if (input !== undefined) {
      child.stdin?.on('error', () => { /* EPIPE when the child exits early — the close handler decides */ })
      child.stdin?.end(input)
    }
  })
}

/** Run one command for its stdout (exit code ignored — see {@link runLogged}). */
async function run(cmd: string, args: readonly string[], cwd: string): Promise<string | null> {
  const result = await runLogged(cmd, args, cwd)
  return result?.out ?? null
}

async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

/**
 * One `session.query` row as the handoff-state readers consume it
 * (handoff-archive-unify-1223 G2). `taskRef` keeps the S0 dual-read position
 * (`extensions.taskRef ?? taskRef`), `extensions` carries the S0 area verbatim.
 */
export interface SessionQueryRow {
  readonly id: string
  readonly taskRef?: string
  readonly extensions?: Readonly<Record<string, string>>
  readonly archived?: boolean
}

/**
 * Fetch ONE session's row from the native narrow face `GET /api/session.query?ids=`
 * (handoff-archive-unify-1223 G2). Same row-match and shape rules as the
 * binding leg above: a non-200 / malformed body / absent row all answer
 * `null` = unreadable-or-absent (the caller folds that to fail-closed).
 * Nothing here writes anything.
 * @param origin - loopback origin of this host.
 * @param sessionId - any spelling; matched after {@link canonicalSessionId}.
 * @returns the row, or `null` when the face could not answer for this id.
 */
export async function fetchSessionQueryRow(origin: string, sessionId: string): Promise<SessionQueryRow | null> {
  const row = await fetchSessionQueryRowStrict(origin, sessionId)
  // The loose contract folds 查无 (`undefined`) and 读挂 (`null`) together —
  // exactly what every caller of this helper wants; the strict face below is
  // the one that keeps them apart for the binding leg.
  return row ?? null
}

/**
 * {@link fetchSessionQueryRow} with the two failure faces kept apart
 * (archive-verdict-hotspot-1226 ① 同请求合键): a row / `undefined` = 查无
 * (read fine, this id has no row) / `null` = 读挂 (transport or shape
 * failure → fail-closed). Same URL, same row-match rules — only the
 * distinction differs, so ONE fetch can serve both the binding leg and the
 * handoff-state row read without re-hitting the loopback face.
 */
export async function fetchSessionQueryRowStrict(
  origin: string,
  sessionId: string,
): Promise<SessionQueryRow | undefined | null> {
  const wanted = canonicalSessionId(sessionId)
  const body = await fetchJson(`${origin}/api/session.query?ids=${encodeURIComponent(wanted)}`)
  if (typeof body !== 'object' || body === null) return null
  const record = body as { ok?: unknown; rows?: unknown }
  if (record.ok !== true || !Array.isArray(record.rows)) return null
  for (const raw of record.rows) {
    const entry = raw as { id?: unknown }
    if (typeof entry.id !== 'string' || canonicalSessionId(entry.id) !== wanted) continue
    const row = entry as { id: string; taskRef?: unknown; extensions?: unknown; archived?: unknown }
    const extensions = typeof row.extensions === 'object' && row.extensions !== null && !Array.isArray(row.extensions)
      ? row.extensions as Record<string, unknown>
      : undefined
    return {
      id: row.id,
      ...(typeof row.taskRef === 'string' && row.taskRef !== '' ? { taskRef: row.taskRef } : {}),
      ...(extensions === undefined ? {} : { extensions: extensions as Record<string, string> }),
      ...(row.archived === true ? { archived: true } : {}),
    }
  }
  return undefined
}

/**
 * The `?ids=` entries ONE request may carry (harness `SESSION_QUERY_IDS_MAX`);
 * {@link fetchSessionQueryRows} chunks its batches to match. A smaller
 * harness cap answers 400 → the whole batch folds to `null` rather than
 * silently returning a partial table.
 */
const SESSION_QUERY_IDS_MAX = 64

/** Shape one raw `session.query` entry into a row; malformed entries answer undefined. */
function shapeSessionQueryRow(raw: unknown): SessionQueryRow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const entry = raw as { id?: unknown; taskRef?: unknown; extensions?: unknown; archived?: unknown }
  if (typeof entry.id !== 'string' || entry.id === '') return undefined
  const extensions = typeof entry.extensions === 'object' && entry.extensions !== null && !Array.isArray(entry.extensions)
    ? entry.extensions as Record<string, unknown>
    : undefined
  return {
    id: entry.id,
    ...(typeof entry.taskRef === 'string' && entry.taskRef !== '' ? { taskRef: entry.taskRef } : {}),
    ...(extensions === undefined ? {} : { extensions: extensions as Record<string, string> }),
    ...(entry.archived === true ? { archived: true } : {}),
  }
}

/**
 * Fetch MANY sessions' rows from the native narrow face
 * `GET /api/session.query?ids=` (session-attention-ext-1228: the identity
 * gate's batch read). Same URL, same row-shape rules as
 * {@link fetchSessionQueryRowStrict} — only the batching differs: ids are
 * canonicalized, deduped and chunked at the harness cap.
 * @param origin - loopback origin of this host.
 * @param ids - session ids in any spelling; rows come back as stored.
 * @returns the rows of every id that has one, or `null` when ANY chunk
 *   fails (non-200 / malformed body / transport) — unreadable is the whole
 *   batch, never a silent partial.
 */
export async function fetchSessionQueryRows(origin: string, ids: readonly string[]): Promise<SessionQueryRow[] | null> {
  const wanted = [...new Set(ids.map((id) => canonicalSessionId(id)))]
  if (wanted.length === 0) return []
  const rows: SessionQueryRow[] = []
  for (let index = 0; index < wanted.length; index += SESSION_QUERY_IDS_MAX) {
    const chunk = wanted.slice(index, index + SESSION_QUERY_IDS_MAX)
    const body = await fetchJson(`${origin}/api/session.query?ids=${encodeURIComponent(chunk.join(','))}`)
    if (typeof body !== 'object' || body === null) return null
    const record = body as { ok?: unknown; rows?: unknown }
    if (record.ok !== true || !Array.isArray(record.rows)) return null
    for (const raw of record.rows) {
      const row = shapeSessionQueryRow(raw)
      if (row !== undefined) rows.push(row)
    }
  }
  return rows
}

/**
 * The ONE shared row read of a request (archive-verdict-hotspot-1226 ①): both
 * the binding leg ({@link VerdictSources.binding}) and the handoff-state row
 * read (janitor `sessionQueryRow`) ask the SAME face for the SAME id, so they
 * now share one memo key `qrow:<id>` — a seal-check request that falls through
 * to the live compute pays ONE loopback fetch, not two.
 * @param memo - per-request dedup map; absent memo = no sharing (single ask).
 * @returns row / `undefined` 查无 / `null` 读挂 (see {@link fetchSessionQueryRowStrict}).
 */
export function sessionQueryRowShared(
  origin: string,
  sessionId: string,
  memo?: VerdictMemo,
): Promise<SessionQueryRow | undefined | null> {
  const id = canonicalSessionId(sessionId)
  const load = (): Promise<SessionQueryRow | undefined | null> => fetchSessionQueryRowStrict(origin, id)
  if (memo === undefined) return load()
  const key = `qrow:${id}`
  const hit = memo.get(key)
  if (hit !== undefined) return hit as Promise<SessionQueryRow | undefined | null>
  const pending = load()
  memo.set(key, pending)
  return pending
}

/**
 * The input fingerprint of the §四 state (handoff-archive-unify-1223 G2 →
 * archive-seal-fastpath-1224 v2): ONE component — `b<row-sha1-12>` — the
 * sha1 (first 12 hex) of the task's board-row BLOCK: {@link locateBoardRow}
 * lines joined with `\n` (the text itself was split on `/\r?\n/`, so the hash
 * input is LF-normalized and CRLF-safe). Unlocatable row / no root / no
 * taskRef → `b-`: a read side that ALSO cannot locate the row matches `b-`
 * (serving the `task-missing` state), a read side that CAN locate it
 * mismatches → recompute. Fail-closed direction unchanged: drift → live
 * recompute, never a stale green.
 *
 * v1 (`t<transcript mtime>:b<board file>:g<HEAD>`) retired by
 * archive-seal-fastpath-1224（判据源 = 用户「修法 A」+「两清 一留」裁定）:
 *   - `t` was never a four-tuple input (only the third source reads
 *     transcripts, and third-source hits never materialize) yet every
 *     `session/extensions` append advanced it — states were born stale
 *     (实测 = 生而即旧);
 *   - `g` (HEAD) moved on every commit anywhere in the repo → unrelated
 *     work invalidated every state;
 *   - whole-file `b` died to ANY board edit (实测命中率 ≈ 0).
 * Row-level `b` covers exactly what the served dims read from the board (e8
 * status, 分期/【收口】commits in the row) — the hit-rate fix — while the
 * binding anchor rides the state's `ref` key (两清②) and `arch` stays a live
 * read-side check.
 *
 * Cross-repo contract = m-note `scripts/dsh/task-status.py`
 * `_handoff_state_fp_ok` (v2), which hashes the SAME row block through a
 * mirrored locator; both suites pin one shared golden vector so a drift on
 * either side goes red instead of silently mismatching. ⛔ 零 mtime 契约:
 * mtime enters neither side.
 * @param parts - workspace root (board base) + taskRef; no transcript input.
 * @returns `b<12 hex>` or `b-` (always well-formed).
 */
export async function handoffFingerprint(parts: {
  readonly root?: string
  readonly taskRef?: string
}): Promise<string> {
  let b = '-'
  try {
    const at = parts.taskRef?.indexOf('#') ?? -1
    if (parts.root !== undefined && parts.taskRef !== undefined && at > 0) {
      const lines = boardLines(join(parts.root, parts.taskRef.slice(0, at)))
      if (lines !== null) {
        const row = locateBoardRowInLines(lines, parts.taskRef)
        if (row !== null) b = createHash('sha1').update(row.block.join('\n')).digest('hex').slice(0, 12)
      }
    }
  } catch {
    b = '-'
  }
  return `b${b}`
}

/** Worker budget for one transcript decode: far above the measured 0.3–0.7s, short enough to fail visible. */
const TRANSCRIPT_WORKER_TIMEOUT_MS = 15_000

/** Candidates for the worker script, first existing wins: source tree (vitest) vs built lib layouts (same shape as seal-state's list). */
const TASKREF_WORKER_CANDIDATES = [
  './transcript-taskref-worker.ts',
  './transcript-taskref-worker.js',
  './host/transcript-taskref-worker.js',
  './host/transcript-taskref-worker.ts',
] as const

/**
 * One transcript decode's two answers — the off-loop cell's single round trip
 * answers BOTH the third-source taskRef leg and the axis primary source
 * (seal-axis-marker-absorb-1216), so one 0.3–0.7s zstd build feeds both.
 * `saveHashes: null` = no usable `SAVE_STATUS=DONE` declaration in the text.
 */
interface TranscriptLegs {
  readonly taskRef: TaskRefEvidence
  readonly saveHashes: readonly string[] | null
}

/**
 * Grep one transcript file's first taskRef AND declared save batch on a worker
 * thread (archive-stall-fix-1209 ②): the multi-frame zstd decode plus the
 * 7–24MB string build ran inline here and measured 0.3–0.7s of event-loop
 * stall (dump frame `decodeBuffer → transcriptTaskRef`), so the CPU half moved
 * into the same isolation cell form as `computeSealInWorker` (seal-light-host-
 * state-1109 护栏 ②; why this is a sibling worker file rather than that cell
 * is documented in {@link transcript-taskref-worker}).
 *
 * The three taskRef answers stay byte-identical to the old sync path: a
 * decoded text without a hit → `{ kind: 'none' }`, a hit → `{ kind: 'found',
 * taskRef }`, an unreadable file → `null` (fail-closed). Every INFRA failure
 * (worker script missing, timeout, crash, malformed answer) folds to that same
 * `null` — the gate cannot tell it apart from an unreadable transcript, and
 * both read `third-source-unreadable` → UNKNOWN, never a pass.
 * @param file - absolute path of the transcript `latestTranscriptPath` resolved.
 * @returns both legs, or `null` when the leg could not be read (fail-closed).
 */
function transcriptLegsInWorker(file: string): Promise<TranscriptLegs | null> {
  const base = new URL('.', import.meta.url)
  const entry = TASKREF_WORKER_CANDIDATES.map((candidate) => new URL(candidate, base))
    .find((url) => existsSync(fileURLToPath(url)))
  if (entry === undefined) {
    // Infra absence answers exactly what a read failure answers: `null`.
    return Promise.resolve(null)
  }
  const worker = new Worker(entry)
  return new Promise<TranscriptLegs | null>((resolve) => {
    let settled = false
    const settle = (answer: TranscriptLegs | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(answer)
      void worker.terminate()
    }
    const timer = setTimeout(() => settle(null), TRANSCRIPT_WORKER_TIMEOUT_MS)
    worker.once('message', (message: unknown) => {
      const frame = (message ?? {}) as { result?: unknown; saveHashes?: unknown }
      const result = frame.result
      if (result !== null && typeof result === 'object') {
        const kind = (result as { kind?: unknown }).kind
        const taskRef = (result as { taskRef?: unknown }).taskRef
        const evidence: TaskRefEvidence | null = kind === 'none'
          ? { kind: 'none' }
          : kind === 'found' && typeof taskRef === 'string' ? { kind: 'found', taskRef } : null
        if (evidence !== null) {
          // A malformed batch answer degrades to `null` (无声明 → board-row
          // fallback), never to a guessed axis.
          const batch = Array.isArray(frame.saveHashes)
            ? frame.saveHashes.filter((item): item is string => typeof item === 'string')
            : null
          settle({ taskRef: evidence, saveHashes: batch === null || batch.length === 0 ? null : batch })
          return
        }
      }
      // `null` result (unreadable file) and any malformed answer both fold
      // fail-closed — never a silent wait, never a green light.
      settle(null)
    })
    worker.once('error', () => settle(null))
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker postMessage has no window targetOrigin.
    worker.postMessage({ file })
  })
}

/**
 * Bounded, HEAD-keyed reuse of the full-history taskRef scan (see
 * {@link createVerdictSources} `commitTaskRef`, archive-verdict-hotspot-1226 ①).
 */
const commitTaskRefCache = new Map<string, { readonly head: string; readonly evidence: TaskRefEvidence }>()

/** `git rev-parse HEAD` — `null` when unreadable (never cached, never guessed). */
async function repoHead(root: string): Promise<string | null> {
  const result = await runLogged('git', ['-C', root, 'rev-parse', 'HEAD'], root)
  return result !== null && result.code === 0 && result.out.trim() !== '' ? result.out.trim() : null
}

/**
 * Content-stamped reuse of the per-commit debt scan (see
 * {@link createVerdictSources} `debtScan`, archive-verdict-hotspot-1226 ①): a
 * commit's diff never changes, so `root|script-mtime|commits` is a safe key —
 * the staged leg (empty axis) is deliberately OUTSIDE this cache because it
 * reads the mutable staging area.
 */
const debtScanCache = new Map<string, { readonly result: { readonly count: number } | { readonly error: string } }>()

/** Bounded entries for {@link debtScanCache} (FIFO drop on overflow). */
const DEBT_SCAN_CACHE_MAX = 64

/**
 * Content-stamped cache of one transcript's decode ({@link transcriptLegsInWorker},
 * archive-verdict-hotspot-1226 ①): the legs are a pure function of the file's
 * bytes (zstd decode + first-taskRef / last-endorsement grep), so a stat-keyed
 * reuse across requests drops the biggest single leg of a cold recompute —
 * the worker still pays it ONCE per transcript version, then every later
 * verdict reads the answer here.
 *
 * - 键 = `mtimeMs + size` taken BEFORE the decode and re-checked after it: a
 *   transcript appended mid-decode is not cached under the new stamp (the
 *   same PRE-read pairing `seal-async.ts` documents), so a hit can never
 *   answer from older bytes than its key claims.
 * - `null` (infra failure / unreadable) is NEVER cached — a transient worker
 *   absence must heal on the next ask, not persist until the file changes.
 * - ⛔ 门=现算 不变: this caches an INPUT read keyed by its content stamp, not
 *   a verdict; the four-tuple still folds live on every request.
 */
const transcriptLegsCache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly legs: TranscriptLegs }>()

/** Bounded entries (transcripts in play are session-counted; FIFO drop on overflow). */
const TRANSCRIPT_LEGS_CACHE_MAX = 64

/** {@link transcriptLegsInWorker} through the content-stamped cache. */
function transcriptLegsCached(file: string): Promise<TranscriptLegs | null> {
  let before: { readonly mtimeMs: number; readonly size: number }
  try {
    const stat = statSync(file)
    before = { mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return transcriptLegsInWorker(file) // no stat = no key → straight to the worker
  }
  const hit = transcriptLegsCache.get(file)
  if (hit !== undefined && hit.mtimeMs === before.mtimeMs && hit.size === before.size) {
    return Promise.resolve(hit.legs)
  }
  return transcriptLegsInWorker(file).then((legs) => {
    if (legs === null) return null
    let after: { readonly mtimeMs: number; readonly size: number }
    try {
      const stat = statSync(file)
      after = { mtimeMs: stat.mtimeMs, size: stat.size }
    } catch {
      return legs // vanished after the read: serve the answer, cache nothing
    }
    if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) return legs
    if (transcriptLegsCache.size >= TRANSCRIPT_LEGS_CACHE_MAX) {
      const oldest = transcriptLegsCache.keys().next().value
      if (oldest !== undefined) transcriptLegsCache.delete(oldest)
    }
    transcriptLegsCache.set(file, { mtimeMs: before.mtimeMs, size: before.size, legs })
    return legs
  })
}

/**
 * Resolve a raw hash list against one repo — the shared axis reader behind
 * BOTH axis sources ({@link VerdictSources.taskCommits} board row and
 * {@link VerdictSources.sessionSaveHashes} endorsement batch): 落点头 实测
 * 多仓混列（harness / dsh-web / m-note 同行多枚）and a `repo=A+B` save names
 * both repos' commits, so keep only commits that EXIST in `root` (外仓 hash
 * 进 debt-scan/save-status = git 错 → 误 UNKNOWN), then order oldest→newest
 * (debt-scan 的 `commits[0]^..commits[-1]` 范围语义). Nothing survives the
 * filter = `null` (all-foreign → fail-closed, ⛔ never a staged-leg pass).
 */
async function resolveAxisCommits(root: string, raw: readonly string[]): Promise<readonly string[] | null> {
  if (raw.length === 0) return null
  const check = await runLogged('git', ['-C', root, 'cat-file', '--batch-check'], root, `${raw.join('\n')}\n`)
  if (check === null || check.code !== 0) return null
  const checked = check.out.split(/\r?\n/)
  const valid: string[] = []
  raw.forEach((hash, i) => {
    const fields = (checked[i] ?? '').split(' ')
    if (fields[1] === 'commit' && fields[0] !== undefined && fields[0] !== '') valid.push(fields[0])
  })
  if (valid.length === 0) return null
  if (valid.length === 1) return valid
  const log = await run('git', ['-C', root, 'log', '--no-walk', '--format=%H %ct', ...valid], root)
  if (log === null || log.trim() === '') return null
  const dated: Array<{ readonly hash: string; readonly ct: number }> = []
  for (const line of log.split(/\r?\n/)) {
    const [hash, ct] = line.split(' ')
    if (hash !== undefined && ct !== undefined && /^\d+$/.test(ct)) dated.push({ hash, ct: Number(ct) })
  }
  if (dated.length !== valid.length) return null
  dated.sort((a, b) => a.ct - b.ct)
  return dated.map((entry) => entry.hash)
}

/** Concurrent `debt-scan.py` spawns allowed for one axis (A2 逐提交): a batch
 * archive checks many sessions in parallel, so each axis keeps its own spawns
 * small — wall clock ≈ one python round trip, CPU面 stays bounded. */
const DEBT_SCAN_CONCURRENCY = 4

/** One `debt-scan.py` run's parsed reading: `{count}` / fail-open `{error}` / `null` unreadable. */
async function runDebtScan(root: string, script: string, commits: readonly string[]): Promise<{ readonly count: number } | { readonly error: string } | null> {
  const out = await run('python', debtScanArgs(script, root, commits), root)
  if (out === null || out.trim() === '') return null
  try {
    const parsed = JSON.parse(out) as { count?: unknown; error?: unknown }
    if (typeof parsed.error === 'string') return { error: parsed.error }
    if (typeof parsed.count === 'number') return { count: parsed.count }
    return null
  } catch {
    return null
  }
}

/**
 * The commits of one axis that are NOT merges — the debt face's own-content
 * scope (A2 逐提交, seal-axis-marker-absorb-1216). `debt-scan --commits h`
 * reads `h^..h`, and for a merge that is the FIRST-parent diff = everything
 * the merge brought in from the other side — other sessions' commits whose
 * legitimate 登记词 would read as this task's debt (the structural red). A
 * merge adds no content of its own, so skipping it still scans every line the
 * session actually added.
 * @param root - the repo the axis commits must live in (same resolve as the axis).
 * @param axis - the axis, abbreviated or full hashes.
 * @returns the non-merge subset (full hashes, deduped), or `null` when git
 *   could not answer for a requested hash → the whole dim fails closed.
 */
async function ownCommitsOf(root: string, axis: readonly string[]): Promise<readonly string[] | null> {
  const out = await run('git', ['-C', root, 'rev-list', '--no-walk', '--parents', ...axis], root)
  if (out === null) return null
  const rows = out.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (rows.length === 0) return null
  const seen: string[] = []
  const own: string[] = []
  for (const row of rows) {
    const parts = row.split(' ')
    const hash = parts[0]
    if (hash === undefined || hash === '') continue
    seen.push(hash)
    // `rev-list --parents` prints every parent after the hash: ≤1 parent = not a merge.
    if (parts.length <= 2) own.push(hash)
  }
  // rev-list echoes FULL hashes while an axis entry may be abbreviated, so
  // match in either direction; an unanswered entry = git could not read it.
  for (const wanted of new Set(axis)) {
    if (!seen.some((hash) => hash === wanted || hash.startsWith(wanted) || wanted.startsWith(hash))) return null
  }
  return [...new Set(own)]
}

/** Bounded-parallel map preserving input order (the per-commit debt spawns). */
async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Map<number, R>()
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      // oxlint-disable-next-line eslint/no-await-in-loop -- the await-in-sequence IS the feature: a bounded pool keeps the per-axis python spawns ≤ limit (an unbounded Promise.all here is the load spike the gate exists to avoid).
      results.set(index, await task(items[index] as T))
    }
  })
  await Promise.all(workers)
  return items.map((_, index) => results.get(index) as R)
}

/**
 * The production {@link VerdictSources}: a loopback fetch for the binding
 * leg, the board file for the E8 leg, the workspace registry for the script
 * roots, and two python subprocesses for the m-note legs. Every read failure
 * returns `null` (unreadable → fail-closed fold); nothing here writes anything.
 */
export function createVerdictSources(options: VerdictSourceOptions): VerdictSources {
  return {
    async binding(sessionId: string, memo?: VerdictMemo): Promise<BindingOutcome | null> {
      const origin = options.origin()
      if (origin === undefined) return null
      const wanted = canonicalSessionId(sessionId)
      // Native face mode② (by-id, includes archived): 查无 = 行缺席 (`undefined`),
      // 读挂 = 非 200 (`null`) — the two failure faces stay orthogonal
      // (#bindings-retire-consumers-1202 待钉点3); every transport/shape failure
      // folds to `null` = unreadable, fail-closed unchanged. The fetch itself is
      // SHARED with the handoff-state row read via the same memo key (one
      // loopback ask per request, archive-verdict-hotspot-1226 ①).
      const row = await sessionQueryRowShared(origin, wanted, memo)
      if (row === null) return null
      if (row === undefined) return { kind: 'none' }
      // Row field dual-read (S0 `session-ext-area-design-1217` shape, 2026-12-18
      // 分期4): `extensions.taskRef ?? taskRef` — both row generations agree.
      const extensions = row.extensions
      const taskRef = (typeof extensions === 'object' && extensions !== null
        ? (extensions as Record<string, unknown>).taskRef
        : undefined) ?? row.taskRef
      // No row (查无) or no binding value (write side not landed = `taskRef: null`
      // / `extensions` 缺键) = NO binding record → the third source decides next —
      // a taskRef-less row must not count as a record or the 4t-non-task chain
      // breaks (待钉点1).
      if (typeof taskRef !== 'string' || taskRef === '') return { kind: 'none' }
      // workspaceId is not a native-face column (回执 workspaceid-row: dsh-web
      // resolves it in-process). No owner → no record, mirroring the old
      // row-without-workspaceId skip (both fold to the third source below).
      let owner: string | undefined | null
      try {
        owner = options.workspaceOwner(sessionId)
      } catch {
        owner = null
      }
      if (typeof owner !== 'string' || owner === '') return { kind: 'none' }
      if (row.archived === true) return { kind: 'dead', taskRef, workspaceId: owner }
      return { kind: 'alive', taskRef, workspaceId: owner }
    },

    workspaceOf(sessionId: string): string | undefined | null {
      try {
        return options.workspaceOwner(sessionId)
      } catch {
        return null
      }
    },

    workspaceRoot(workspaceId: string): string | undefined {
      try {
        return options.workspacePath(workspaceId)
      } catch {
        return undefined
      }
    },

    // -- dim 2 source: the task's board row (L8b 批3b 换源, FSM /state 死) --
    // `taskRef` = `<board.md>#<slug>` → read that file, locate the row with
    // the SAME reader the save-axis leg uses ({@link locateBoardRow}), then
    // read its status cell. locateBoardRow answers null for both "no row"
    // and "ambiguous rows" — both map to `missing` (fail): a row that left
    // the board never returns, and an UNKNOWN here would lock the id forever
    // (force+reason is the red's escape; FSM `task-missing` was fail too).
    // 判据 = 行终态 {x,-}：`- [-]` 取消行与 `- [x]` 完结行同过 E8，不要求行
    // 成功完成（`[ ]`/`[/]` 等非终态仍 not-done 红、缺行仍 missing 红，fail-
    // closed 不动）——判据源 = 用户原话 2026-12-31 14:23「E8 判据调整，判据改
    // 为 行终态，不要求行成功完成」。
    async e8State(root: string | undefined, taskRef: string): Promise<E8StateOutcome | null> {
      if (root === undefined) return null
      const at = taskRef.indexOf('#')
      if (at <= 0) return null
      const lines = boardLines(join(root, taskRef.slice(0, at)))
      if (lines === null) return null // board unreadable (missing file / bad root) → fail-closed
      const row = locateBoardRowInLines(lines, taskRef)
      if (row === null) return { kind: 'missing' }
      const status = /^- \[(.)\]/.exec(row.block[0] ?? '')?.[1]
      return status === 'x' || status === '-' ? { kind: 'done' } : { kind: 'not-done' }
    },

    // -- third source, leg 1: the session transcript (裁定 C) ---------------
    async transcriptTaskRef(sessionId: string): Promise<TaskRefEvidence | null> {
      let dir: string | undefined | null
      try {
        dir = await options.sessionDir(sessionId)
      } catch {
        return null
      }
      if (dir === null) return null
      if (dir === undefined) return { kind: 'none' }
      const file = latestTranscriptPath(dir)
      if (file === undefined) return { kind: 'none' }
      // The dir/file resolution stays here (cheap, and the `none` answers
      // never spawn anything); the CPU-heavy read + decode + grep runs on
      // the worker (archive-stall-fix-1209 ②) and answers the same three
      // values the inline `decodeBuffer(file, readFileSync(file))` did.
      const legs = await transcriptLegsCached(file)
      return legs === null ? null : legs.taskRef
    },

    // The freshness stamp behind the v3 handoff-state `tm` key: same
    // `mtimeMs:size` shape the transcript-leg cache keys on, so both sides of
    // the contract spell a transcript version the same way.
    async transcriptStamp(sessionId: string): Promise<string> {
      let dir: string | undefined | null
      try {
        dir = await options.sessionDir(sessionId)
      } catch {
        return ''
      }
      if (dir === null || dir === undefined) return ''
      const file = latestTranscriptPath(dir)
      if (file === undefined) return ''
      try {
        const stat = statSync(file)
        return `${String(stat.mtimeMs)}:${String(stat.size)}`
      } catch {
        return ''
      }
    },

    // -- the axis primary source: this session's own save batch ------------
    // (seal-axis-marker-absorb-1216, 方案 A 批次净 diff · A2 逐提交)
    async sessionSaveHashes(root: string, sessionId: string): Promise<readonly string[] | null> {
      let dir: string | undefined | null
      try {
        dir = await options.sessionDir(sessionId)
      } catch {
        return null
      }
      if (dir === null || dir === undefined) return null
      const file = latestTranscriptPath(dir)
      if (file === undefined) return null
      // Same decode cell as the taskRef leg: one spawn answers both when both
      // legs run for a session (the third-source path), and this leg's memo
      // key in `computeFourTuple` keeps a bound session to exactly one.
      const legs = await transcriptLegsCached(file)
      const declared = legs === null ? null : legs.saveHashes
      if (declared === null || declared.length === 0) return null
      // The endorsement may name commits of ANOTHER repo of the same save
      // (`repo=A+B`): resolve against THIS root, so a batch that has nothing
      // here reads `null` → board-row fallback (never a foreign axis).
      return resolveAxisCommits(root, declared)
    },

    // -- third source, leg 2: the workspace's git commit messages (裁定 C) --
    async commitTaskRef(root: string): Promise<TaskRefEvidence | null> {
      // archive-verdict-hotspot-1226 ①: the full-history `git log --format=%B`
      // scan answers from COMMIT CONTENT, so it is a pure function of HEAD —
      // key the reuse on `git rev-parse HEAD` (a HEAD read is one cheap spawn
      // instead of a whole-history scan). HEAD unreadable → NO cache, straight
      // to the original scan; a hit never answers from another HEAD.
      const head = await repoHead(root)
      if (head !== null) {
        const hit = commitTaskRefCache.get(root)
        if (hit !== undefined && hit.head === head) return hit.evidence
      }
      const result = await runLogged('git', ['-C', root, 'log', '--format=%B'], root)
      if (result === null) return null
      if (result.code !== 0) {
        // A repository without any commit is a definitive "no commit carries
        // a taskRef"; every other git failure (not a repository, corrupt
        // object) could not be read → fail-closed.
        return /does not have any commits/i.test(result.err) ? { kind: 'none' } : null
      }
      const hit = TASK_REF_RE.exec(result.out)
      const evidence: TaskRefEvidence = hit === null ? { kind: 'none' } : { kind: 'found', taskRef: hit[0] }
      if (head !== null) commitTaskRefCache.set(root, { head, evidence })
      return evidence
    },

    // -- the task's own save-commit axis (案 B, archive-lamp-head-drift-1212) --
    // Board-row leg = the FALLBACK axis since seal-axis-marker-absorb-1216
    // (the endorsement batch above is primary); its reader is unchanged.
    async taskCommits(root: string, taskRef: string): Promise<readonly string[] | null> {
      const at = taskRef.indexOf('#')
      if (at <= 0) return null
      const lines = boardLines(join(root, taskRef.slice(0, at)))
      if (lines === null) {
        // No board on disk (or unreadable) = 读不到该单提交 → fail-closed.
        return null
      }
      const row = locateBoardRowInLines(lines, taskRef)
      if (row === null) return null
      return resolveAxisCommits(root, extractRowLatestCommits(row.block))
    },

    async saveStatus(root: string, taskRef: string, hashes: readonly string[]): Promise<string | null> {
      const script = join(root, 'scripts', 'git', 'save-status.py')
      if (!existsSync(script)) return null
      if (hashes.length === 0) return null
      // The output tip: `--hashes` = 该单自己的 save 提交（board-row axis, 案 B
      // archive-lamp-head-drift-1212）— the old workspace-HEAD feed made the
      // pushed/debt readings follow whoever committed last (probe: 22 红含
      // 14 debt 假红、同指标几分钟 10→0 漂移). HEAD axis retired with it.
      // ⛔ NO `--session`: the save-status 会话轴 was retired by m-note
      // `8f1a9df7f`（2026-11-27 taskRef 轴单轨）; passing it makes argparse
      // exit 2 with empty stdout and this leg read `null` forever
      // (archive-reliable-managed-1128 子任务A 定罪②, UNKNOWN 永续事故).
      const out = await run('python', [script, '--taskref', taskRef, '--hashes', hashes.join(',')], root)
      return out === null || out.trim() === '' ? null : out
    },

    async debtScan(root: string, commits: readonly string[]): Promise<{ readonly count: number } | { readonly error: string } | null> {
      const script = join(root, 'scripts', 'dsh', 'debt-scan.py')
      if (!existsSync(script)) return null
      // The staged leg (axis empty) is untouched: the script's own default
      // reads the staging area and answers with its own wording.
      if (commits.length === 0) return runDebtScan(root, script, [])
      // archive-verdict-hotspot-1226 ①: the per-commit scans answer from
      // immutable commit content → reuse keyed on root|script-mtime|commits
      // (`null`/infra failures stay uncached; the staged leg above reads the
      // mutable staging area and never enters this cache).
      const scanOwnCommits = async (): Promise<{ readonly count: number } | { readonly error: string } | null> => {
      // A2 逐提交 (方案 A 批次净 diff, seal-axis-marker-absorb-1216): scan each
      // OWN commit separately instead of one `first^..last` range. Two things
      // that buys: a multi-commit axis no longer spans the window BETWEEN its
      // ends (other sessions' commits in that span are out of scope), and a
      // merge never scans `h^..h` — that diff is everything the merge brought
      // in from the other side (他方内容), the exact absorption this task
      // removes. `debt-scan.py` itself is untouched (词表/判定/save 链零影响).
      const own = await ownCommitsOf(root, commits)
      if (own === null) return null
      if (own.length === 0) return { count: 0 }
      const readings = await mapLimit(own, DEBT_SCAN_CONCURRENCY, (hash) => runDebtScan(root, script, [hash]))
      let total = 0
      let sawScan = false
      let emptyOnly: string | undefined
      for (const reading of readings) {
        if (reading === null) return null
        if ('error' in reading) {
          // debt-scan is fail-open by contract; the gate reads its error shape
          // narrowly — an empty diff is a legitimate "nothing to scan", any
          // other error could not be read. Per commit: an empty diff just
          // contributes 0, a real git error fails the whole dim closed.
          if (!reading.error.includes('diff 为空')) return reading
          emptyOnly ??= reading.error
          continue
        }
        sawScan = true
        total += reading.count
      }
      // Every commit had no md diff at all → keep the script's own wording so
      // the gate still folds it to `no-diff-to-scan` (note-identical to the
      // old single-range read); otherwise the summed own-commit count.
      if (!sawScan && emptyOnly !== undefined) return { error: emptyOnly }
      return { count: total }
      }
      let scriptMtime: number | null = null
      try {
        scriptMtime = statSync(script).mtimeMs
      } catch {
        scriptMtime = null
      }
      if (scriptMtime === null) return scanOwnCommits()
      const key = `${root}|${scriptMtime}|${commits.join(',')}`
      const cached = debtScanCache.get(key)
      if (cached !== undefined) return cached.result
      const result = await scanOwnCommits()
      if (result !== null) {
        if (debtScanCache.size >= DEBT_SCAN_CACHE_MAX) {
          const oldest = debtScanCache.keys().next().value
          if (oldest !== undefined) debtScanCache.delete(oldest)
        }
        debtScanCache.set(key, { result })
      }
      return result
    },
  }
}
