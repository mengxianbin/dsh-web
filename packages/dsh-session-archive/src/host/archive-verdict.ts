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
 * 1. 回合约态 — the dispatch binding from `GET /api/session-dispatch/bindings`
 *    (alive record = pass; a record present but not alive = red
 *    `binding-not-alive`). Two triage分流 land here (archive-reliable-managed-
 *    1128 子任务A ③): **the bindings quick-ledger is half-retired**
 *    (`#bindings-retire-1126`, append-only with EPERM write misses), so a
 *    session with NO record falls back to the **FSM binding authority** (a
 *    record whose `session.id` matches — `m-note task-status.py tri_source`
 *    「活」改由 FSM 记录自答); and a session neither source knows is checked
 *    against the **third source** before any non-task verdict
 *    (archive-gate-fakegreen-1203, 裁定 C): the long-lived evidence is grepped
 *    for a taskRef — the session transcript first, then the workspace's git
 *    commit messages. Either leg unreadable ⇒ contract `unreadable` (UNKNOWN
 *    拦, 宁误拦不误放); a hit ⇒ the session IS a task (keyed on that taskRef)
 *    and walks the normal four dims; only when BOTH legs read clean and find
 *    nothing is it a **non-task session** (pure query/test chat, never
 *    dispatched): it carries no contract, no task and no save chain to verify,
 *    so all four dims read vacuous-pass (`4t-non-task`) instead of demanding a
 *    sentinel it can never produce (子任务A ③, 机检 A-3). The whole point of
 *    the third source: absence of the half-retired quick-ledger
 *    (#bindings-retire-1126) or the rotating FSM (#fsm-retention-1202) proves
 *    nothing — 「有任务但双源记录丢了」must not be archived away as a
 *    non-task (handoff-design-1202 §2 铁律1 投影禁独立置绿). The activity half of 回合约态（无 active turn/job）stays
 *    on its existing legs, which the task book lists as this dimension's
 *    sources too: the `janitor.ts:913-918` running skip (auto cycles), the
 *    C′ activity waterfall + harness `archiveOne` 活动性拒 (archive time),
 *    and the lamp's client-side running short-circuit — folding `running`
 *    into the verdict here would preempt that waterfall and dead-leg it.
 * 2. 验收E8 — `GET /api/task-fsm/state`: record `state === 'done'` ∧
 *    `history` contains the `E8` event (Q4 粒度; readings 不落账另立单).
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
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import type { SealCheckResult, SealRef, SealVerdict } from '../core/types.ts'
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
 * `none` = the quick-ledger has no record at all → the FSM authority is
 * consulted next; `null` (read failure) stays fail-closed UNKNOWN.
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

/** Structural view of one FSM task record (only the fields the E8 dim and the binding fallback read). */
export interface FsmTaskLike {
  readonly state?: unknown
  readonly history?: readonly { readonly event?: unknown }[]
  /** Session node of the record (binding-authority fallback: `session.id` match). */
  readonly session?: { readonly id?: unknown }
}

/**
 * The injectable source surface of the four-tuple. Production wires
 * {@link createVerdictSources}; tests replace the whole object so any
 * dimension can be driven pass / fail / unreadable independently.
 *
 * Read-failure conventions: `null` = the source could not be read
 * (unreadable → fail-closed); `{kind:'none'}` from {@link VerdictSources.binding}
 * = read fine, the quick-ledger has no record (a definitive answer, not a
 * read failure — the FSM authority decides next whether the session is
 * fsm-bound, and the third source (`transcriptTaskRef` / `commitTaskRef`)
 * decides whether a session neither source knows is really non-task).
 */
export interface VerdictSources {
  /** Dispatch binding for a session: `null` unreadable, `none` no record. */
  binding(sessionId: string): Promise<BindingOutcome | null>
  /**
   * Workspace id that owns a session (registry `sessionIds` account) — the
   * root key for an FSM-fallback binding whose quick-ledger record is gone.
   * `null` unreadable, `undefined` = no owner (both fold to `no-root`
   * unreadable below — fail-closed, never a silent pass).
   */
  workspaceOf(sessionId: string): string | undefined | null
  /** Filesystem root of a workspace (registry path) for the script legs. */
  workspaceRoot(workspaceId: string): string | undefined
  /** FSM task records keyed by taskRef; `null` unreadable. */
  fsmTasks(): Promise<Readonly<Record<string, FsmTaskLike>> | null>
  /**
   * Third source leg 1 (裁定 C): first taskRef in the session transcript.
   * `null` = the transcript could not be read (unreadable → fail-closed).
   */
  transcriptTaskRef(sessionId: string): Promise<TaskRefEvidence | null>
  /**
   * Third source leg 2: first taskRef in the workspace's git commit messages.
   * `null` = git could not answer (not a repository / spawn failure / timeout)
   * → unreadable; a readable log without a hit is a definitive `none`.
   */
  commitTaskRef(root: string): Promise<TaskRefEvidence | null>
  /**
   * 该单自己的 save 提交 — the shared debt/pushed commit axis (案 B,
   * archive-lamp-head-drift-1212): read from the task's board row (落点头 /
   * 行内背书行), filtered to commits that exist in `root` and ordered
   * oldest→newest. `null` = 读不到（无板行 / 两源皆无 / 全不在本仓）→ the
   * caller folds BOTH dims `task-commits-unreadable` → UNKNOWN 拦.
   */
  taskCommits(root: string, taskRef: string): Promise<readonly string[] | null>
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

const SRC_BINDINGS = 'GET /api/session-dispatch/bindings'
const SRC_FSM = 'GET /api/task-fsm/state'
const SRC_SAVE = 'scripts/git/save-status.py (repos= cell)'
const SRC_DEBT = 'scripts/dsh/debt-scan.py --json'
const SRC_THIRD = 'transcript+git-log taskRef grep'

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
  const at = taskRef.indexOf('#')
  if (at <= 0) return null
  const slug = taskRef.slice(at + 1)
  if (slug === '') return null
  const lines = text.split(/\r?\n/)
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
 * The FSM record bound to one session (binding-authority fallback): any
 * record whose `session.id` matches canonically. A live (non-terminal)
 * contract wins over a terminal one, so a rebound session answers with its
 * current task instead of a stale done/cancelled record; among equals the
 * first in taskRef order decides (deterministic).
 * @param tasks - FSM records keyed by taskRef (readable by construction).
 * @param id - the session id being judged.
 * @returns the bound taskRef, or `undefined` when the FSM knows no record for it.
 */
function sessionRecordOf(tasks: Readonly<Record<string, FsmTaskLike>>, id: string): { readonly taskRef: string } | undefined {
  const wanted = canonicalSessionId(id)
  let terminal: string | undefined
  for (const [taskRef, record] of Object.entries(tasks)) {
    const sid = record.session?.id
    if (typeof sid !== 'string' || sid === '') continue
    if (canonicalSessionId(sid) !== wanted) continue
    if (record.state !== 'done' && record.state !== 'cancelled') return { taskRef }
    terminal ??= taskRef
  }
  return terminal === undefined ? undefined : { taskRef: terminal }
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
  // The FSM state fetch starts together with the binding lookup
  // (archive-stall-fix-1209 追加, the optional parallel leg): both are
  // loopback GETs, the per-request memo still dedups this promise to one
  // fetch per request, and the binding-authority branch and the e8 dim both
  // reuse the exact promise below. A row that reaches neither (binding
  // unreadable) pays one discarded fetch at most.
  const fsmPromise = guarded(() => memoized(memo, 'fsm', () => sources.fsmTasks()))
  // -- dim 1: 回合约态 — binding record → FSM authority → non-task 分流 ----
  // (activity legs stay external; the two误拦分流 land here, see module doc)
  let binding: BindingOutcome | null
  binding = await guarded(() => memoized(memo, `binding:${id}`, () => sources.binding(id)))
  let contract: DimReading
  let taskRef: string | undefined
  let workspaceId: string | undefined
  let nonTask = false
  if (binding === null) {
    contract = dim('unreadable', SRC_BINDINGS, 'bindings-unreadable')
  } else if (binding.kind === 'alive') {
    taskRef = binding.taskRef
    workspaceId = binding.workspaceId
    contract = dim('pass', SRC_BINDINGS, 'alive-binding')
  } else if (binding.kind === 'dead') {
    // A record exists but its session is not alive: a definitive red (该拦的
    // 仍要拦) — the record still names the task the other dims key on.
    taskRef = binding.taskRef
    workspaceId = binding.workspaceId
    contract = dim('fail', SRC_BINDINGS, 'binding-not-alive')
  } else {
    // No quick-ledger record: the bindings file is half-retired
    // (#bindings-retire-1126, EPERM append misses), so absence proves
    // nothing — the FSM is the binding authority and decides next.
    const tasks = await fsmPromise
    const hit = tasks === null ? undefined : sessionRecordOf(tasks, id)
    if (tasks === null) {
      // Can't prove non-task without the authority: fail-closed UNKNOWN.
      contract = dim('unreadable', SRC_FSM, 'fsm-unreadable')
    } else if (hit !== undefined) {
      taskRef = hit.taskRef
      contract = dim('pass', SRC_FSM, 'fsm-bound')
      try {
        workspaceId = sources.workspaceOf(id) ?? undefined
      } catch {
        workspaceId = undefined
      }
    } else {
      // Both authoritative sources readable and neither knows this session —
      // NOT yet a non-task verdict. The quick-ledger is half-retired
      // (#bindings-retire-1126) and the FSM rotates (#fsm-retention-1202), so
      // their absence proves nothing: the third source (裁定 C,
      // archive-gate-fakegreen-1203) greps the long-lived evidence for a
      // taskRef — the session transcript first, then the workspace's git
      // commit messages. Either leg unreadable ⇒ fail-closed UNKNOWN (查不清
      // 即拦, 宁误拦不误放 — availability④); a hit ⇒ the session IS a task,
      // keyed on that taskRef, and falls through to the normal four dims;
      // only both legs read clean AND empty ⇒ definitive non-task (pure
      // query/test chat, never dispatched) — vacuous pass, never a sentinel
      // demand it can never produce (子任务A ③, 机检 A-3).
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
        contract = dim('pass', SRC_BINDINGS, 'non-task-session')
      }
    }
  }

  if (nonTask) {
    const readings: FourTuple = {
      contract,
      e8: dim('pass', SRC_FSM, 'not-applicable'),
      pushed: dim('pass', SRC_SAVE, 'not-applicable'),
      debt: dim('pass', SRC_DEBT, 'not-applicable'),
    }
    return { id, verdict: 'DONE', detail: '4t-non-task', readings }
  }

  // -- dim 2: 验收E8 — FSM done ∧ history contains E8 ----------------------
  let e8: DimReading
  if (taskRef === undefined) {
    e8 = dim('unreadable', SRC_FSM, 'no-taskref')
  } else {
    const tasks = await fsmPromise
    if (tasks === null) {
      e8 = dim('unreadable', SRC_FSM, 'fsm-unreadable')
    } else {
      const record = tasks[taskRef]
      if (record === undefined) {
        e8 = dim('fail', SRC_FSM, 'task-missing')
      } else if (record.state !== 'done') {
        e8 = dim('fail', SRC_FSM, 'task-not-done')
      } else if (!(record.history ?? []).some((entry) => entry.event === 'E8')) {
        e8 = dim('fail', SRC_FSM, 'no-e8-event')
      } else {
        e8 = dim('pass', SRC_FSM, 'e8-done')
      }
    }
  }

  // -- shared root for the two m-note script legs --------------------------
  let root: string | undefined
  if (workspaceId !== undefined) {
    try {
      root = sources.workspaceRoot(workspaceId)
    } catch {
      root = undefined
    }
  }

  // -- the task's own save-commit axis (案 B, archive-lamp-head-drift-1212): --
  // -- board row 落点头/背书行 → root-repo commits, oldest→newest; replaces --
  // -- the workspace HEAD feed that red-flagged whoever committed last.
  const axisRaw = taskRef !== undefined && root !== undefined
    ? await guarded(() =>
      // Keyed root|taskRef (NOT the session): one axis read per distinct task
      // per request — several sessions bound to the same task share it.
      memoized(memo, `axis:${root as string}|${taskRef as string}`, () => sources.taskCommits(root as string, taskRef as string)))
    : undefined
  const axis: readonly string[] | null = axisRaw ?? null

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
    e8: dim('unreadable', SRC_FSM, 'not-computed'),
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
 * Grep one transcript file's first taskRef on a worker thread
 * (archive-stall-fix-1209 ②): the multi-frame zstd decode plus the 7–24MB
 * string build ran inline here and measured 0.3–0.7s of event-loop stall
 * (dump frame `decodeBuffer → transcriptTaskRef`), so the CPU half moved into
 * the same isolation cell form as `computeSealInWorker` (seal-light-host-
 * state-1109 护栏 ②; why this is a sibling worker file rather than that cell
 * is documented in {@link transcript-taskref-worker}).
 *
 * The three answers stay byte-identical to the old sync path: a decoded text
 * without a hit → `{ kind: 'none' }`, a hit → `{ kind: 'found', taskRef }`,
 * an unreadable file → `null` (fail-closed). Every INFRA failure (worker
 * script missing, timeout, crash, malformed answer) folds to that same
 * `null` — the gate cannot tell it apart from an unreadable transcript, and
 * both read `third-source-unreadable` → UNKNOWN, never a pass.
 * @param file - absolute path of the transcript `latestTranscriptPath` resolved.
 * @returns the evidence, or `null` when the leg could not be read (fail-closed).
 */
function transcriptTaskRefInWorker(file: string): Promise<TaskRefEvidence | null> {
  const base = new URL('.', import.meta.url)
  const entry = TASKREF_WORKER_CANDIDATES.map((candidate) => new URL(candidate, base))
    .find((url) => existsSync(fileURLToPath(url)))
  if (entry === undefined) {
    // Infra absence answers exactly what a read failure answers: `null`.
    return Promise.resolve(null)
  }
  const worker = new Worker(entry)
  return new Promise<TaskRefEvidence | null>((resolve) => {
    let settled = false
    const settle = (answer: TaskRefEvidence | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(answer)
      void worker.terminate()
    }
    const timer = setTimeout(() => settle(null), TRANSCRIPT_WORKER_TIMEOUT_MS)
    worker.once('message', (message: unknown) => {
      const result = (message as { result?: unknown } | null)?.result
      if (result !== null && typeof result === 'object') {
        const kind = (result as { kind?: unknown }).kind
        if (kind === 'none') {
          settle({ kind: 'none' })
          return
        }
        const taskRef = (result as { taskRef?: unknown }).taskRef
        if (kind === 'found' && typeof taskRef === 'string') {
          settle({ kind: 'found', taskRef })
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
 * The production {@link VerdictSources}: loopback fetches for the binding
 * and FSM legs, the workspace registry for the script roots, and two python
 * subprocesses for the m-note legs. Every read failure returns `null`
 * (unreadable → fail-closed fold); nothing here writes anything.
 */
export function createVerdictSources(options: VerdictSourceOptions): VerdictSources {
  return {
    async binding(sessionId: string): Promise<BindingOutcome | null> {
      const origin = options.origin()
      if (origin === undefined) return null
      const body = await fetchJson(`${origin}/api/session-dispatch/bindings`)
      if (typeof body !== 'object' || body === null) return null
      const record = body as { ok?: unknown; bindings?: unknown }
      if (record.ok !== true || !Array.isArray(record.bindings)) return null
      const wanted = canonicalSessionId(sessionId)
      let dead: BindingOutcome | undefined
      for (const raw of record.bindings) {
        const entry = raw as { sessionId?: unknown; alive?: unknown; taskRef?: unknown; workspaceId?: unknown }
        if (typeof entry.sessionId !== 'string') continue
        if (canonicalSessionId(entry.sessionId) !== wanted) continue
        if (typeof entry.taskRef !== 'string' || entry.taskRef === '' || typeof entry.workspaceId !== 'string') continue
        if (entry.alive === true) return { kind: 'alive', taskRef: entry.taskRef, workspaceId: entry.workspaceId }
        // A record whose session is not alive: remember it (an alive twin for
        // the same session, if any, still wins above).
        dead ??= { kind: 'dead', taskRef: entry.taskRef, workspaceId: entry.workspaceId }
      }
      return dead ?? { kind: 'none' }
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

    async fsmTasks(): Promise<Readonly<Record<string, FsmTaskLike>> | null> {
      const origin = options.origin()
      if (origin === undefined) return null
      const body = await fetchJson(`${origin}/api/task-fsm/state`)
      if (typeof body !== 'object' || body === null) return null
      const record = body as { ok?: unknown; file?: { tasks?: unknown } | null }
      const tasks = record.ok === true && typeof record.file === 'object' && record.file !== null
        ? record.file.tasks
        : undefined
      if (typeof tasks !== 'object' || tasks === null) return null
      return tasks as Readonly<Record<string, FsmTaskLike>>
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
      return transcriptTaskRefInWorker(file)
    },

    // -- third source, leg 2: the workspace's git commit messages (裁定 C) --
    async commitTaskRef(root: string): Promise<TaskRefEvidence | null> {
      const result = await runLogged('git', ['-C', root, 'log', '--format=%B'], root)
      if (result === null) return null
      if (result.code !== 0) {
        // A repository without any commit is a definitive "no commit carries
        // a taskRef"; every other git failure (not a repository, corrupt
        // object) could not be read → fail-closed.
        return /does not have any commits/i.test(result.err) ? { kind: 'none' } : null
      }
      const hit = TASK_REF_RE.exec(result.out)
      return hit === null ? { kind: 'none' } : { kind: 'found', taskRef: hit[0] }
    },

    // -- the task's own save-commit axis (案 B, archive-lamp-head-drift-1212) --
    async taskCommits(root: string, taskRef: string): Promise<readonly string[] | null> {
      const at = taskRef.indexOf('#')
      if (at <= 0) return null
      let text: string
      try {
        text = readFileSync(join(root, taskRef.slice(0, at)), 'utf8')
      } catch {
        // No board on disk (or unreadable) = 读不到该单提交 → fail-closed.
        return null
      }
      const row = locateBoardRow(text, taskRef)
      if (row === null) return null
      const raw = extractRowCommits(row.block)
      if (raw.length === 0) return null
      // 落点头 实测多仓混列（harness / dsh-web / m-note 同行多枚）→ keep only
      // commits that EXIST in this repo (外仓 hash 进 debt-scan/save-status =
      // git 错 → 误 UNKNOWN), then order oldest→newest (debt-scan 的
      // `commits[0]^..commits[-1]` 范围语义). Nothing survives the filter =
      // 读不到 (all-foreign) → fail-closed null, ⛔ never a staged-leg pass.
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
    },
  }
}
