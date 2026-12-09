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
 *    save line's `hashes=` cell as `--commits <hash,…>` (archive-gate-
 *    fakegreen-1203 ④): with declared commits the script scans that commit
 *    range — at archive time the staging area is always empty, so the old
 *    staged-only call scanned nothing and every committed debt slipped by;
 *    `hashes=` empty = truly no commit to scan → the staged leg's documented
 *    `diff 为空` → pass. `count === 0` pass; `count > 0` fail (markers hidden
 *    in prose); the script's fail-open `error` shape maps `diff 为空` → pass
 *    (nothing to scan) and any other git error → unreadable (the gate never
 *    inherits the save chain's fail-open).
 *
 * Both python legs run with the workspace root as cwd (the session's
 * registry path); a missing script or an unresolvable root reads
 * unreadable — fail-closed, never a silent pass.
 * @module @linxin666/dsh-session-archive/host/archive-verdict
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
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
  /** `save-status.py` stdout for one (root, taskRef); `null` unreadable. */
  saveStatus(root: string, taskRef: string): Promise<string | null>
  /**
   * `debt-scan.py --json` reading on one commit axis: `commits` non-empty =
   * scan that commit range (`--commits A,B,C`, the save line's `hashes=`);
   * empty = the staged-diff leg. Normal `{count}`, script fail-open `{error}`,
   * or `null` unreadable.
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
 * The save line's declared `hashes=` list — the debt dim's commit axis
 * (声明-核验同源: save-status.py builds the cell from its `--hashes` input).
 * Absent/empty cell = no declared commit → `[]` (the staged leg decides).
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

  // -- shared save-status line: dim 3 parses its `repos=` cell, dim 4 takes --
  // -- its `hashes=` as the debt-scan commit axis (one run per root|taskRef)
  let saveLine: string | null | undefined
  if (taskRef !== undefined && root !== undefined) {
    saveLine = await guarded(() =>
      // Keyed root|taskRef (NOT the session): the leg reads the task's save
      // chain, so one run per distinct task per request — several sessions
      // bound to the same task share the reading.
      memoized(memo, `save:${root as string}|${taskRef as string}`, () => sources.saveStatus(root as string, taskRef as string)))
  }

  // -- dim 3: 产出入仓 — save-status repos= cell ---------------------------
  let pushed: DimReading
  if (taskRef === undefined) {
    pushed = dim('unreadable', SRC_SAVE, 'no-taskref')
  } else if (root === undefined) {
    pushed = dim('unreadable', SRC_SAVE, 'no-root')
  } else if (saveLine === null || saveLine === undefined || saveLine === '') {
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

  // -- dim 4: 欠账显式化 — debt-scan count on the save line's commit axis ---
  let debt: DimReading
  if (root === undefined) {
    debt = dim('unreadable', SRC_DEBT, 'no-root')
  } else {
    // The archive-time staging area is always empty, so the scan rides the
    // save line's declared `hashes=` commits (④ 接线, archive-gate-fakegreen-
    // 1203): declared commits → `--commits A,B,C` (committed debt gets read
    // for once); `hashes=` empty = truly nothing to scan → the staged leg's
    // documented `diff 为空` → pass.
    const commits = saveHashesOf(saveLine)
    const reading = await guarded(() =>
      memoized(memo, `debt:${root as string}|${commits.join(',')}`, () => sources.debtScan(root as string, commits)))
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
 * gate parses); only a spawn failure or timeout reads `null`.
 */
function runLogged(cmd: string, args: readonly string[], cwd: string): Promise<RunResult | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, [...args], {
        cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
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

    async saveStatus(root: string, taskRef: string): Promise<string | null> {
      const script = join(root, 'scripts', 'git', 'save-status.py')
      if (!existsSync(script)) return null
      // The output tip: the workspace's HEAD travels as the hash axis, so the
      // current repo's `pushedMain` reading answers "is this task's tip at a
      // push line" (§8.4 会话 hash 可达 push_lines) without the gate having
      // to know the session's batch hashes.
      // ⛔ NO `--session`: the save-status 会话轴 was retired by m-note
      // `8f1a9df7f`（2026-11-27 taskRef 轴单轨）; passing it makes argparse
      // exit 2 with empty stdout and this leg read `null` forever
      // (archive-reliable-managed-1128 子任务A 定罪②, UNKNOWN 永续事故).
      const head = await run('git', ['-C', root, 'rev-parse', 'HEAD'], root)
      const hash = head?.trim()
      if (hash === undefined || hash === '' || !/^[0-9a-f]{7,64}$/i.test(hash)) return null
      const out = await run('python', [script, '--taskref', taskRef, '--hashes', hash], root)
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
