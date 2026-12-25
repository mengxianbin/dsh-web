/**
 * 档2 kill（freeze-phase3-1202 · design §6.6.6 触发式 + §6.6.7 step 6;
 * 裁定 D7 K=3 / D12 逐个杀·每杀回读 / #4 白名单 / #15 自账池零账外）。
 *
 * Trigger — the design's own conjunction, judged per tick off existing faces:
 *   档1已生效（tier1-hold 信号在）∧ free < 进场线 ∧ 持续满轴 → 每拍至多 1 杀。
 *
 * Budget (D7): three consecutive kill ticks without the water crossing back
 * over the enter line → stop and escalate. The 4th below-enter observation
 * after 3 kills IS the「水位未回」evidence, so escalation fires there before
 * any 4th attempt (one `escalate` audit line, then silence). State lives in
 * the watcher's `killState`: in-memory, cleared when the zone leaves
 * below-enter — no persistence, no batch queue / seq / inter-batch timer
 * (D9 untouched; the budget itself is D7-sanctioned).
 *
 * Read-back (D12): no busy-wait — the next tick's free reading IS the
 * read-back (杀后回稳 8.7s < 10s 拍); crossing back ≥ enter line returns
 * `EMPTY_KILL_STATE` (回线即停 + budget reset).
 *
 * Pool (protection #15): dsh 自账 pids only — `gate-run-metrics.jsonl`
 * (per-pid latest footprint) ∪ gate `history.log` live acquires. owner.json
 * is written at the same acquire moment as history, so history already
 * carries the holder; a stale-broken or crashed holder dies at the alive
 * filter. A pid no dsh file names is never a candidate — pool admission never
 * enumerates the process table (the relocation / degrade legs below read it
 * once, only to re-resolve a command a 自账 row already recorded, and never
 * to admit a candidate). A live holder with no flushed metrics row keeps
 * releaseMB 0 → ranks last (safe direction).
 *
 * Queued exclusion (auto-repair linked-build 4b6c0d881, 2026-12-17): a
 * metrics row is a RELEASED run — `peakWS_MB` describes a tree that has
 * already unwound. When the pid's LATEST gate event in the history tail says
 * it is queued right now (`waiting` / `tier1-hold`), that stale peak is not
 * an estimate of what a kill frees: the 2026-12-16 linked build was killed
 * mid-queue on the 1857.8MB stage-1 peak recorded 26 minutes earlier,
 * freeing almost nothing while destroying a 33-minute build (signal death →
 * `exit=1` → failure-class=unknown alert). So a metrics row whose pid is
 * queued is not admitted; a live acquire (lock held, tree assembled) and a
 * pid the history tail cannot see keep the pre-existing behaviour — the
 * exclusion only fires on positive queue evidence (少杀不误杀方向不变).
 *
 * Whitelist (#4): `killOrder` partitions first — git/gh/write shapes are
 * 恒人 and never enter the auto list; only the auto head is ever killed.
 *
 * Identity (kill-pool-identity-1204): alive alone never authorized a kill —
 * Windows recycles pids, so a pool row can outlive the process it named (3
 * local hits, incl. pid 34624 = audit「OpenConsole」→ killed as a typecheck).
 * The executor now runs the candidate through the identity gate first: the
 * creation FILETIME is read TWICE from ONE source (同源复读) and reconciled
 * with the 自账 cmdline snapshot. Disagreement = pid reuse → the candidate is
 * dropped from this tick's pool with a `skip-mismatch` audit line, never killed.
 *
 * Relocation (reclaim-skipmismatch-1208 · B 类有效性修): a `cmdline-mismatch`
 * is no longer a straight drop, because the gate ledger records TWO different
 * layers — `history.log`'s `pid` is the job's ROOT process (a driver imports
 * this gate in-process, so `process.pid` = `scripts/build.ts …`), while its
 * `cmd` carries the CURRENT SUB-STEP label (`tsc -b tsconfig.host.json`). The
 * root's own line therefore can never contain the snapshot, yet the recorded
 * job is demonstrably alive inside that pid's tree — that is the 4.3 GB
 * aggregate tsc the 2026-12-08 hard-floor window could not kill (5 of 28
 * skip-mismatch rows, pid 13116). So on `cmdline-mismatch` ONLY, the executor
 * re-resolves the recorded command in one process-table read, runs the SAME
 * `verifyCandidateIdentity` gate on the located process, and then:
 *   · located inside the candidate's tree → kill the 自账 candidate
 *     (the tree kill takes the job's real body with it);
 *   · located elsewhere → the 自账 pid has been recycled, so kill the located
 *     process and never the innocent pid that now wears the number;
 *   · nothing located, or the located pid failing the gate → the old skip,
 *     fail-closed (A 类: the recorded job is dead, its memory already gone).
 * `creation-mismatch` never reaches relocation — it stays fail-closed exactly
 * as kill-pool-identity-1204 left it, and the gate function itself is
 * byte-unchanged (zero 防误杀回退).
 *
 * Matching width (reclaim-skipmismatch-recur-1217 · B 修): the original
 * `relocationMatch` demanded WHOLE-SENTENCE containment, but 自账 `cmd` is a
 * logical label while the live line is a wrapper (`tsc -b X` vs
 * `node …\tsc.js -b X`, tsx `--import file://…`, `cmd.exe /c ""pnpm…"`,
 * `runner.js -- bash --norc -s` with the real command on stdin). Two-day
 * reading: 1536/1537 rows missed. The match now falls back, ONLY when the
 * whole sentence fails, to `programHead` agreement AND every path-shaped
 * token of the recorded command (separator or extension; program head
 * excluded) appearing verbatim in the live line — a command with no
 * path-shaped token keeps whole-sentence strictness (labels do not relax).
 * The located pid still clears the full `verifyCandidateIdentity` gate before
 * anything dies, so the wider net changes who gets FOUND, never who gets
 * KILLED without a gate pass.
 *
 * Degrade (reclaim-skipmismatch-recur-1217 · C 修): `identity-unreadable`
 * used to be a straight fail-closed drop, which is right when the 自账 row is
 * stale (job ended days ago) but wrong when the per-pid CIM read itself
 * failed (spawn / 5s timeout / parse — five causes folded into one unaudited
 * sentence until this change). Two legs:
 *   · C0 telemetry — the identity read now returns a `cause`
 *     (`no-process` / `spawn-fail` / `timeout` / `script-error` / `parse-fail`
 *     / `creation-unreadable` / …) and the skip line carries `cause=`; still
 *     fail-closed, behaviour unchanged, the next tick is attributable.
 *   · C1 degrade gate — on `identity-unreadable` ONLY, re-resolve the
 *     recorded command against the SAME once-per-tick table read, but with
 *     the STRICT whole-sentence leg (a degrade without the creation read
 *     demands the strongest cmd evidence) AND require the located process to
 *     sit INSIDE the 自账 pid's tree (双闸 = 整句最严匹配 ∧ 树内). Both
 *     hold → kill the 自账 pid (tree kill takes the body). Miss / out-of-tree
 *     (the pid wears someone else's number) / unreadable table → the old
 *     skip, fail-closed — the A-class direction is untouched.
 *
 * The executor lives here, not in the watcher: `taskkill /T /F`, the one
 * identity query behind it, and (only after a `cmdline-mismatch`) the single
 * relocation table read are the only spawns in the reclaim face, so the
 * watcher source itself stays zero-child-process (its spec greps for that,
 * scoped to the watcher file).
 * @module dsh-session-freeze/host/reclaim-kill
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  killOrder,
  readTailSync,
  resolveHistoryPath,
  type KillCandidate,
} from './freeze-order.ts'
import { recordReclaimAudit } from './reclaim-audit.ts'
import { recordKillIntent, recordKillOutcome } from './kill-audit.ts'
import type { PidSessionTable } from './pid-session-map.ts'

const MB = 1024 * 1024
/** Tail-read cap per 自账 file (bounded parse; the holder lives at the tail). */
const TAIL_BYTES = 512 * 1024
/** D7 kill budget: 连 3 杀水位未回进场线 → 停手升级人裁. */
export const KILL_BUDGET = 3

/** In-memory kill budget carried across ticks (cleared on zone leave). */
export interface KillState {
  /** Consecutive kill attempts since the budget last reset. */
  readonly streak: number
  /** True once KILL_BUDGET was hit — silence until the watcher resets. */
  readonly escalated: boolean
}

/** Fresh budget (also the recovery answer: 回线即复位). */
export const EMPTY_KILL_STATE: KillState = { streak: 0, escalated: false }

/** Inputs for one pool collection (all dsh 自账 faces, seams for tests). */
export interface KillPoolDeps {
  /** DSH home holding `gate-run-metrics.jsonl` (and the audit file). */
  readonly dshHome: string
  /** Environment for the gate history path (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Clock for live-hold ages (default `Date.now()`). */
  readonly now?: number
  /** D15 pid→session table for attribution (default: unattributed). */
  readonly pidTable?: PidSessionTable
  /** Liveness seam (default: `process.kill(pid, 0)` probe). */
  readonly isAlive?: (pid: number) => boolean
}

/** Default liveness probe — zero subprocess, EPERM still counts as alive. */
function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * One source's answer about one pid at one instant — creation FILETIME and
 * command line arrive together, never split across sources (pid read here,
 * creation read there = the pair can describe two different processes after a
 * reuse, and no comparison below would notice).
 */
export interface PidIdentity {
  /** Windows FILETIME (100ns ticks since 1601-01-01 UTC) — kill-audit `creation_ft` 同型. */
  readonly creationFt: number
  /** Command line verbatim from that same source (`''` = source reports none). */
  readonly cmdline: string
  /** Source name — both reads of one check must name the same source (同源). */
  readonly source: string
}

/** Identity seam: one read, one source. Default = win32 CIM single query. */
export type ReadPidIdentity = (pid: number) => IdentityReadResult | Promise<IdentityReadResult>

/**
 * Why an identity read returned nothing (C0 遥测, reclaim-skipmismatch-recur-1217).
 * Every null the default reader can produce names its bucket, so a
 * `skip=identity-unreadable … cause=<bucket>` audit line is attributable;
 * `unreadable` = a seam answered plain `null` (tests / unknown).
 */
export type IdentityReadCause =
  | 'non-win32'
  | 'invalid-pid'
  | 'spawn-fail'
  | 'timeout'
  | 'script-error'
  | 'no-process'
  | 'parse-fail'
  | 'creation-unreadable'
  | 'unreadable'

/** A failed identity read carries its cause; `null` stays legal (seam 约定 = 未分类). */
export interface IdentityReadFailure {
  readonly cause: IdentityReadCause
}

/** What one identity read can answer. */
export type IdentityReadResult = PidIdentity | IdentityReadFailure | null

/** Narrow: a vouching read (has creation) vs a failure bucket vs plain null. */
function isPidIdentity(value: IdentityReadResult): value is PidIdentity {
  return value !== null && 'creationFt' in value
}

/** Cause of a non-vouching read (`null` = seam said nothing → 未分类). */
function failureCause(value: IdentityReadResult): IdentityReadCause {
  if (value === null) return 'unreadable'
  return 'cause' in value ? value.cause : 'unreadable'
}

/** Why a candidate never reached the executor. */
export type IdentitySkip = 'creation-mismatch' | 'cmdline-mismatch' | 'identity-unreadable'

/** Verdict of the pre-kill identity gate (ok = cleared to be killed). */
export interface IdentityVerdict {
  /** True when every leg agrees — the candidate may be killed. */
  readonly ok: boolean
  /** Why it was dropped (absent when `ok`). */
  readonly skip?: IdentitySkip
  /** Evidence line for the `skip-mismatch` audit record. */
  readonly detail?: string
}

/** The default identity source (one `Win32_Process` query answers both fields). */
const IDENTITY_SOURCE = 'win32-cim'

/** One async spawn outcome, shaped like the spawnSync fields the interpreter reads. */
interface AsyncSpawnResult {
  readonly status: number | null
  readonly error: Error | null
  readonly stdout: string | null
}

/**
 * Promise form of a bounded child spawn (restart-frame-lag 批3 = 去事件循环钉):
 * the child runs while other frames turn — a cold `pwsh` under memory pressure
 * used to pin the loop for the whole spawnSync (observed 60s), and the 5s cap
 * now resolves with the same `ETIMEDOUT` shape `spawnSync` produced, so the
 * interpreter's vocabulary is unchanged.
 * @param command - executable to run.
 * @param args - argv (copied — callers pass literals).
 * @param options - `windowsHide` + `timeout` cap + optional `maxBuffer` cap.
 * @returns exit status / error / stdout — the interpreter's three inputs.
 */
function spawnAsync(
  command: string,
  args: readonly string[],
  options: { readonly windowsHide: boolean; readonly timeout: number; readonly maxBuffer?: number },
): Promise<AsyncSpawnResult> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let timer: NodeJS.Timeout | undefined
    const finish = (result: AsyncSpawnResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(result)
    }
    try {
      const child = spawn(command, [...args], { windowsHide: options.windowsHide, stdio: ['ignore', 'pipe', 'ignore'] })
      timer = setTimeout(() => {
        child.kill()
        finish({ status: null, error: Object.assign(new Error('spawn timed out'), { code: 'ETIMEDOUT' }), stdout })
      }, options.timeout)
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (options.maxBuffer === undefined || stdout.length < options.maxBuffer) stdout += chunk
      })
      child.on('error', (error) => {
        finish({ status: null, error, stdout })
      })
      child.on('close', (code) => {
        finish({ status: code, error: null, stdout })
      })
    } catch (error) {
      finish({ status: null, error: error instanceof Error ? error : new Error(String(error)), stdout })
    }
  })
}

/**
 * Default identity read — ONE source, ONE query: `Win32_Process` carries both
 * `CreationDate` and `CommandLine`, so pid + creation can never describe two
 * different processes. Non-win32 / dead pid / spawn or parse failure → a
 * `cause` bucket (C0 遥测; the gate reads that as「unreadable」and refuses to
 * kill, fail-closed — behaviour identical to the pre-telemetry `null`).
 * Async since 批3: the cold `pwsh` spawn must never block the event loop
 * (double-read per candidate = two spawns; sync = the observed 60s pin).
 * @param pid - the candidate pid.
 * @returns its identity, or the bucket explaining why this source cannot vouch.
 */
async function defaultReadIdentity(pid: number): Promise<IdentityReadResult> {
  if (process.platform !== 'win32') return { cause: 'non-win32' }
  if (!Number.isInteger(pid) || pid <= 0) return { cause: 'invalid-pid' }
  try {
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${String(pid)}" -ErrorAction SilentlyContinue; ` +
      'if ($null -eq $p) { exit 0 }; ' +
      '$ft = [int64](([datetime]$p.CreationDate).ToUniversalTime().Ticks); ' +
      'Write-Output (@{ creationFt = $ft; cmdline = [string]$p.CommandLine } | ConvertTo-Json -Compress)'
    const result = await spawnAsync('pwsh', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      timeout: 5_000,
    })
    return interpretIdentitySpawn(result.status, result.error, result.stdout)
  } catch {
    return { cause: 'spawn-fail' }
  }
}

/**
 * Pure interpreter of ONE spawn result (exported so fixtures can forge every
 * `cause` bucket without spawning a real pwsh — isolation discipline: zero
 * child processes in tests).
 * @param status - `spawnSync` exit status (`null` = killed/never ran).
 * @param error - `spawnSync` error (`ETIMEDOUT` = the 5s cap fired).
 * @param stdout - raw stdout the query printed.
 * @returns the vouching identity, or the failure bucket.
 */
export function interpretIdentitySpawn(
  status: number | null,
  error: Error | null | undefined,
  stdout: string | null,
): IdentityReadResult {
  if (error !== undefined && error !== null) {
    return { cause: (error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'timeout' : 'spawn-fail' }
  }
  if (status === null) return { cause: 'spawn-fail' }
  if (status !== 0) return { cause: 'script-error' }
  if (stdout === null || stdout.trim() === '') return { cause: 'no-process' } // $p 查无此人
  let row: unknown
  try {
    row = JSON.parse(stdout)
  } catch {
    return { cause: 'parse-fail' }
  }
  const creationFt = typeof (row as { creationFt?: unknown }).creationFt === 'number' ? (row as { creationFt: number }).creationFt : 0
  if (!Number.isFinite(creationFt) || creationFt <= 0) return { cause: 'creation-unreadable' } // 读不到 creation = 不敢杀
  const cmdline = (row as { cmdline?: unknown }).cmdline
  return { creationFt, cmdline: typeof cmdline === 'string' ? cmdline : '', source: IDENTITY_SOURCE }
}

/** Lower-case, collapse runs of whitespace, drop one layer of quoting. */
function normalizeCmdline(value: string): string {
  const trimmed = value.trim().toLowerCase().replace(/\s+/g, ' ')
  const unquoted = /^"(.*)"$/.exec(trimmed)
  return unquoted === null ? trimmed : unquoted[1]
}

/** Program identity of a command line: last path segment, without extension. */
function programHead(value: string): string {
  const head = /^(\S+)/.exec(normalizeCmdline(value))?.[1]
  if (head === undefined) return ''
  const last = head.split(/[\\/]/).pop() ?? ''
  return last.replace(/\.(exe|cmd|bat|com|cjs|mjs|js)$/i, '')
}

/**
 * cmdline 快照核对 — the live command line must still be the process the 自账
 * recorded for that pid. Full-sentence containment first (strongest), then
 * program identity (the 自账 cmd is a label: `tsc -b … round 1` vs the live
 * `node.exe …\tsc.js -b …`). No snapshot, or no readable live line = cannot
 * vouch → false (fail-closed: an unverifiable pid is not killed).
 * @param recorded - the cmd snapshot the pool row carries (自账).
 * @param live - the command line the identity source just read.
 * @returns true when the live line can be the recorded one's process.
 */
export function cmdlineSnapshotMatches(recorded: string, live: string): boolean {
  const rec = normalizeCmdline(recorded)
  const liv = normalizeCmdline(live)
  if (rec === '' || liv === '') return false
  if (liv.includes(rec)) return true
  const head = programHead(rec)
  if (head === '') return false
  return liv.includes(head) || programHead(liv) === head
}

/**
 * Pre-kill identity gate (kill-pool-identity-1204) — read the candidate's
 * identity TWICE through the same source (creation_ft 同源复读) and reconcile
 * both readings with the 自账 cmdline snapshot:
 *
 * 1. either read missing → `identity-unreadable` (fail-closed, no kill);
 * 2. the two reads naming different sources → `creation-mismatch`
 *    (两读不同源 = the pair is incoherent, never trusted);
 * 3. creation FILETIME or cmdline disagreeing between the two reads →
 *    `creation-mismatch` (the pid changed hands inside the read window);
 * 4. live cmdline not matching the recorded snapshot → `cmdline-mismatch`
 *    (the pid was recycled between the 自账 write and now — the 34624 shape).
 *
 * Any of these = drop from the pool, audit `skip-mismatch`, do NOT kill.
 * @param candidate - pool row under consideration.
 * @param read - the identity source (one source serves both reads).
 * @returns whether it may be killed, and the evidence when it may not.
 */
export async function verifyCandidateIdentity(candidate: KillCandidate, read: ReadPidIdentity): Promise<IdentityVerdict> {
  const first = await read(candidate.pid)
  const second = await read(candidate.pid)
  if (!isPidIdentity(first) || !isPidIdentity(second)) {
    const cause = failureCause(!isPidIdentity(first) ? first : second)
    return {
      ok: false,
      skip: 'identity-unreadable',
      detail: `pid=${String(candidate.pid)} creation 读不到（fail-closed 不杀） cause=${cause}`,
    }
  }
  if (first.source !== second.source) {
    return {
      ok: false,
      skip: 'creation-mismatch',
      detail: `creation 两读不同源 first=${first.source} second=${second.source}`,
    }
  }
  if (first.creationFt !== second.creationFt || first.cmdline !== second.cmdline) {
    return {
      ok: false,
      skip: 'creation-mismatch',
      detail: `creation 复读不等 first=${String(first.creationFt)} second=${String(second.creationFt)}`,
    }
  }
  if (!cmdlineSnapshotMatches(candidate.cmd, first.cmdline)) {
    return {
      ok: false,
      skip: 'cmdline-mismatch',
      detail: `cmdline 快照不符 recorded=${candidate.cmd} live=${first.cmdline}`,
    }
  }
  return { ok: true, detail: `creation=${String(first.creationFt)} cmdline=${first.cmdline}` }
}

/** One row of the process table, as the relocation read sees it. */
export interface ProcessRow {
  /** Process id. */
  readonly pid: number
  /** Parent process id (0/absent = no parent known). */
  readonly ppid: number
  /** Command line verbatim (`''` = the source reports none). */
  readonly cmdline: string
}

/**
 * Process-table seam for relocation (default: one win32 CIM query). Answers
 * `[]` on non-win32 / on any failure — no rows = no relocation = the old
 * skip (fail-closed, never a kill).
 */
export type ListProcesses = () => readonly ProcessRow[]

/** Where the recorded command's live process was found (reclaim-skipmismatch-1208). */
export interface RelocatedTarget {
  /** pid the executor may take: the 自账 candidate when the job lives in its tree, else the located pid. */
  readonly killPid: number
  /** The located process — the recorded cmd's live embodiment. */
  readonly locatedPid: number
  /** Its command line, as the table read saw it (the gate re-reads it itself). */
  readonly locatedCmdline: string
  /** True when the located process is the candidate itself or one of its descendants. */
  readonly inTree: boolean
}

/** Ancestry walk cap — a pid chain this deep is not a job tree we trust. */
const RELOCATE_MAX_DEPTH = 32

/**
 * Default relocation source — ONE `Win32_Process` read returning pid / parent /
 * command line for the table. Non-win32, spawn failure, timeout, torn or
 * unparseable JSON → `[]` (the caller keeps the skip; never a kill).
 * @returns the process rows, or none when this source cannot vouch.
 */
function defaultListProcesses(): readonly ProcessRow[] {
  if (process.platform !== 'win32') return []
  try {
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      '$rows = Get-CimInstance Win32_Process | ForEach-Object { ' +
      '[pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; cmdline=[string]$_.CommandLine } }; ' +
      'ConvertTo-Json -InputObject @($rows) -Compress'
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (result.status !== 0 || result.stdout === null || result.stdout.trim() === '') return []
    const parsed: unknown = JSON.parse(result.stdout)
    const list = Array.isArray(parsed) ? parsed : [parsed]
    const rows: ProcessRow[] = []
    for (const item of list) {
      if (typeof item !== 'object' || item === null) continue
      const record = item as Record<string, unknown>
      const pid = typeof record.pid === 'number' ? record.pid : Number(record.pid)
      if (!Number.isInteger(pid) || pid <= 0) continue
      rows.push({
        pid,
        ppid: typeof record.ppid === 'number' ? record.ppid : 0,
        cmdline: typeof record.cmdline === 'string' ? record.cmdline : '',
      })
    }
    return rows
  } catch {
    return []
  }
}

/**
 * Is `pid` the ancestor of (or equal to) `ancestor`? Walks the parent chain
 * from the located process up, bounded by `RELOCATE_MAX_DEPTH`.
 * @param pid - process to test (usually the located one).
 * @param ancestor - the 自账 candidate pid.
 * @param byPid - parent lookup built from the same table read.
 * @returns true when `pid` sits inside `ancestor`'s tree.
 */
function isInTree(pid: number, ancestor: number, byPid: ReadonlyMap<number, ProcessRow>): boolean {
  let current: number | undefined = pid
  for (let depth = 0; current !== undefined && depth < RELOCATE_MAX_DEPTH; depth += 1) {
    if (current === ancestor) return true
    const row: ProcessRow | undefined = byPid.get(current)
    if (row === undefined || row.ppid <= 0 || row.ppid === current) return false
    current = row.ppid
  }
  return false
}

/**
 * Strict relocation match — WHOLE-SENTENCE containment only (the original
 * 1208 leg). This is the strongest cmd evidence there is, so it is what the
 * C-class degrade gate (no creation read available) stands on: a miss = the
 * old skip (fail-closed) — 漏杀不误杀.
 * @param recorded - the cmd snapshot the 自账 row carries.
 * @param live - a candidate process's command line from the table read.
 * @returns true only when the live line contains the whole recorded command.
 */
function strictRelocationMatch(recorded: string, live: string): boolean {
  const rec = normalizeCmdline(recorded)
  const liv = normalizeCmdline(live)
  if (rec === '' || liv === '') return false
  return liv.includes(rec)
}

/**
 * Relocation match (B 修, reclaim-skipmismatch-recur-1217): whole-sentence
 * first; only when that fails, fall back to `programHead` agreement AND every
 * PATH-SHAPED token of the recorded command (separator or extension, program
 * head excluded) appearing verbatim in the live line. The fallback exists
 * because 自账 `cmd` is a logical label while the live line is a wrapper
 * (`tsc -b X` vs `node …tsc.js -b X`, tsx `--import file://…`, `cmd.exe /c
 * ""pnpm…"`) — whole-sentence alone missed 1536/1537 rows in the two-day
 * window (reclaim-skipmismatch-recur-1217 readings). A recorded command with
 * NO path-shaped token never relaxes (labels keep whole-sentence strictness),
 * and the located pid still clears the full identity gate before anything
 * dies — the wider net changes who gets FOUND, never who gets KILLED ungated.
 * @param recorded - the cmd snapshot the 自账 row carries.
 * @param live - the candidate process's command line from the table read.
 * @returns true when the live line can be the recorded one's process.
 */
function relocationMatch(recorded: string, live: string): boolean {
  if (strictRelocationMatch(recorded, live)) return true
  const rec = normalizeCmdline(recorded)
  const liv = normalizeCmdline(live)
  if (rec === '' || liv === '') return false
  const head = programHead(rec)
  if (head === '') return false
  const tokens = rec.split(' ').slice(1).filter((token) =>
    token.includes('/') || token.includes('\\') || token.includes('.'),
  )
  if (tokens.length === 0) return false // 无路径型参数 = 不放宽（整句最严）
  if (!liv.includes(head) && programHead(liv) !== head) return false
  return tokens.every((token) => liv.includes(token))
}

/** Row matcher seam shared by the B (relaxed) and C (strict) locate legs. */
type RowMatch = (recorded: string, live: string) => boolean

/**
 * Shared locate step: filter the one table read by `match`, prefer a hit
 * inside the candidate's own tree, fall back to the first hit elsewhere.
 * @param candidate - the pool row whose recorded cmd is being re-resolved.
 * @param rows - one process-table read.
 * @param match - which matching leg to apply (relaxed = B, strict = C).
 * @returns where the recorded command lives, or null when it is gone (A 类).
 */
function locateRecordedTarget(
  candidate: KillCandidate,
  rows: readonly ProcessRow[],
  match: RowMatch,
): RelocatedTarget | null {
  const matches = rows.filter((row) => match(candidate.cmd, row.cmdline))
  if (matches.length === 0) return null
  const byPid = new Map(rows.map((row) => [row.pid, row] as const))
  const inTree = matches.find((row) => isInTree(row.pid, candidate.pid, byPid))
  const chosen = inTree ?? matches[0]
  return {
    killPid: inTree === undefined ? chosen.pid : candidate.pid,
    locatedPid: chosen.pid,
    locatedCmdline: chosen.cmdline,
    inTree: inTree !== undefined,
  }
}

/**
 * B 类重定位 (reclaim-skipmismatch-1208, 宽度补丁 = reclaim-skipmismatch-recur-1217)
 * — re-resolve the 自账 `cmd` snapshot against one process-table read with the
 * RELAXED `relocationMatch`. A match inside the candidate's own tree wins (the
 * recorded job IS this pid's job → kill the 自账 pid, tree kill takes the
 * body); otherwise the first match elsewhere is the真身 of a recycled 自账
 * pid (kill it, never the innocent pid wearing the number). This only ever
 * *locates* — the located pid still has to clear `verifyCandidateIdentity`
 * before anything is killed, and no row enters the pool from here (#15
 * admission face untouched).
 * @param candidate - the pool row whose snapshot just failed to match.
 * @param rows - one process-table read.
 * @returns where the recorded command lives, or null when it is gone (A 类).
 */
export function relocateRecordedTarget(candidate: KillCandidate, rows: readonly ProcessRow[]): RelocatedTarget | null {
  return locateRecordedTarget(candidate, rows, relocationMatch)
}

/** Parse the metrics jsonl: latest row wins per pid (file order = time order). */
function parseMetrics(text: string): Map<number, { cmd: string; releaseMB: number; heldMs: number }> {
  const latest = new Map<number, { cmd: string; releaseMB: number; heldMs: number }>()
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue // torn tail line — fail-open contribution
    }
    if (typeof row !== 'object' || row === null) continue
    const record = row as Record<string, unknown>
    if (typeof record.pid !== 'number') continue
    latest.set(record.pid, {
      cmd: typeof record.cmd === 'string' ? record.cmd : '',
      releaseMB: typeof record.peakWS_MB === 'number' ? record.peakWS_MB : 0,
      heldMs: typeof record.heldMs === 'number' ? record.heldMs : 0,
    })
  }
  return latest
}

/**
 * Parse history.log for live acquires: `acquire` opens, `release` closes
 * (line shape = `<ISO> <event> pid=N … cmd=<command>`, cmd always last).
 * A holder with no release (crash / stale-break) stays live here and dies
 * at the alive filter instead.
 */
function parseLiveAcquires(text: string, now: number): Map<number, { cmd: string; heldMs: number }> {
  const live = new Map<number, { cmd: string; heldMs: number }>()
  for (const line of text.split('\n')) {
    const head = /^(\S+) (\S+) pid=(\d+)/.exec(line)
    if (head === null) continue
    const [, iso, event, pidText] = head
    const pid = Number(pidText)
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (event === 'acquire') {
      const cmdAt = line.lastIndexOf(' cmd=')
      const ts = Date.parse(iso)
      live.set(pid, {
        cmd: cmdAt >= 0 ? line.slice(cmdAt + 5) : '',
        heldMs: Number.isFinite(ts) ? Math.max(0, now - ts) : 0,
      })
    } else if (event === 'release') {
      live.delete(pid)
    }
  }
  return live
}

/**
 * Parse history.log for each pid's LATEST gate event (file order = time
 * order, tail window). Used by pool admission to tell a pid that is QUEUED
 * right now (`waiting` / `tier1-hold` = it released its lock and sits in the
 * queue) from one whose rows describe an assembled tree.
 * @param text - the history tail already read for the live-acquire pass.
 * @returns pid → last event token seen for that pid (e.g. `acquire`, `release`, `waiting`).
 */
function parseLatestGateEvent(text: string): Map<number, string> {
  const latest = new Map<number, string>()
  for (const line of text.split('\n')) {
    const head = /^(\S+) (\S+) pid=(\d+)/.exec(line)
    if (head === null) continue
    const pid = Number(head[3])
    if (!Number.isInteger(pid) || pid <= 0) continue
    latest.set(pid, head[2])
  }
  return latest
}

/**
 * Assemble the kill pool from dsh 自账 only (protection #15): metrics
 * footprint rows ∪ history live acquires, deduped per pid, alive-filtered.
 * A metrics row whose pid's latest gate event shows it queued (`waiting` /
 * `tier1-hold`) is skipped — its peak describes an unwound tree (see the
 * module header's queued-exclusion note).
 * @param deps - file seats, clock, attribution table and the liveness seam.
 * @returns the candidates (unpartitioned — `killOrder` splits auto/human).
 */
export function collectKillPool(deps: KillPoolDeps): KillCandidate[] {
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now()
  const isAlive = deps.isAlive ?? defaultIsAlive
  const metrics = parseMetrics(readTailSync(join(deps.dshHome, 'gate-run-metrics.jsonl'), TAIL_BYTES))
  const historyPath = resolveHistoryPath(env)
  const historyText = historyPath === null ? '' : readTailSync(historyPath, TAIL_BYTES)
  const live = historyPath === null
    ? new Map<number, { cmd: string; heldMs: number }>()
    : parseLiveAcquires(historyText, now)
  const latestEvent = parseLatestGateEvent(historyText)

  const byPid = new Map<number, KillCandidate>()
  for (const [pid, row] of metrics) {
    // 排队中不入池（auto-repair linked-build 4b6c0d881）：最近事件 =
    // waiting/tier1-hold = 已放锁在闸里等、树已解体——陈旧峰值不是现值，
    // 杀之回收近零还整树摧毁在途作业；live（正持有）随后覆盖写入不受此跳过影响。
    const event = latestEvent.get(pid)
    if (event === 'waiting' || event === 'tier1-hold') continue
    byPid.set(pid, {
      pid,
      sessionId: deps.pidTable?.get(pid)?.sessionId ?? null,
      cmd: row.cmd,
      releaseMB: row.releaseMB,
      heldMs: row.heldMs,
    })
  }
  for (const [pid, holder] of live) {
    const prior = byPid.get(pid)
    byPid.set(pid, {
      pid,
      sessionId: deps.pidTable?.get(pid)?.sessionId ?? prior?.sessionId ?? null,
      cmd: holder.cmd !== '' ? holder.cmd : (prior?.cmd ?? ''),
      // Live hold time is fresher than the last flush; releaseMB keeps the
      // flushed footprint (0 for a never-flushed holder → ranks last).
      releaseMB: prior?.releaseMB ?? 0,
      heldMs: holder.heldMs,
    })
  }
  return [...byPid.values()].filter((candidate) => isAlive(candidate.pid))
}

/** Inputs for one tier-2 kill tick (the watcher passes its tick faces). */
export interface KillTickInput {
  /** This tick's free bytes (the D12 read-back face). */
  readonly free: number
  /** Clock (audit timestamps + live-hold ages). */
  readonly now: number
  /** DSH home (pool + audit seats). */
  readonly dshHome: string
  /** Environment for the history path (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** D15 pid→session table (attribution). */
  readonly pidTable?: PidSessionTable
  /** 档1 signal path (`null` = signal face disabled → tier-2 never arms). */
  readonly tier1Path: string | null
  /** How long the reading has held below-enter (the axis input). */
  readonly zoneHeldMs: number
  /** Time axis ms (kill needs sustained line, same as freeze). */
  readonly timeAxisMs: number
  /** Enter line bytes (recovery reset — watcher's ENTER_LINE_BYTES). */
  readonly enterLineBytes: number
  /** Carried budget state (watcher owns it across ticks). */
  readonly state: KillState
  /** Liveness seam (default `process.kill(pid, 0)` probe). */
  readonly isAlive?: (pid: number) => boolean
  /** Identity seam (creation_ft 同源复读 + cmdline 快照核对; default win32 CIM 单源). */
  readonly readIdentity?: ReadPidIdentity
  /**
   * Process-table seam for B 类重定位 (reclaim-skipmismatch-1208; default: one
   * win32 CIM query, read lazily and at most once per tick). `[]`/absent on a
   * non-win32 seat = never relocates → the pre-existing skip behaviour.
   */
  readonly listProcesses?: ListProcesses
  /** Kill executor seam (default win32 `taskkill /T /F`). */
  readonly killPid?: (pid: number) => boolean
  /**
   * kill-audit.log seat for the intent-before-kill line (kill-preaudit-1204).
   * The watcher passes `resolveKillAuditPath()` in production; `null`/absent
   * disables the intent write (tests seat their own file or stay write-free).
   */
  readonly killAuditPath?: string | null
}

/** Outcome of one kill tick — the watcher stores `state` back. */
export interface KillTickResult {
  /** Next budget state (watcher assigns it). */
  readonly state: KillState
  /** Pid attempted this tick, or null when nothing ran. */
  readonly killed: number | null
  /** True when the K=3 escalation fired this tick. */
  readonly escalated: boolean
}

/**
 * Default executor: win32 `taskkill /T /F` (tree kill — the gate wrapper's
 * whole gated command goes down together; gate `killChildTree` 同约).
 * Non-win32 answers false (no-op — this machine's seat is Windows).
 */
function defaultKillPid(pid: number): boolean {
  if (process.platform !== 'win32') return false
  try {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    return result.status === 0
  } catch {
    return false
  }
}

/**
 * One tier-2 kill tick (§6.6.6 档2 row): armed gate → budget check →
 * one attempt at most → audit → next state. Never throws (audit and pool
 * reads fail open; a kill failure still consumes budget — it will not
 * recover either, and the budget exists to stop whack-a-mole).
 * @param input - tick faces + carried state + seams.
 * @returns the state to carry and what ran.
 */
export async function reclaimKillTick(input: KillTickInput): Promise<KillTickResult> {
  if (input.state.escalated) {
    return { state: input.state, killed: null, escalated: true } // silent after escalation
  }
  if (input.free >= input.enterLineBytes) {
    return { state: EMPTY_KILL_STATE, killed: null, escalated: false } // 回线即复位
  }
  if (input.zoneHeldMs < input.timeAxisMs) {
    return { state: input.state, killed: null, escalated: false } // 未满轴：不杀（D12 与冻结同轴）
  }
  if (input.tier1Path === null || !existsSync(input.tier1Path)) {
    return { state: input.state, killed: null, escalated: false } // 档1 未生效 → 档2 不开（触发式合取）
  }
  if (input.state.streak >= KILL_BUDGET) {
    recordReclaimAudit(input.dshHome, {
      ts: new Date(input.now).toISOString(),
      action: 'escalate',
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier2-kill',
      freeMb: Math.round(input.free / MB),
      targets: [],
      detail: `K=${KILL_BUDGET} 连杀未回进场线 → 停手归人 (D7); streak=${input.state.streak}`,
    })
    return { state: { streak: input.state.streak, escalated: true }, killed: null, escalated: true }
  }

  const pool = collectKillPool({
    dshHome: input.dshHome,
    env: input.env,
    now: input.now,
    pidTable: input.pidTable,
    isAlive: input.isAlive,
  })
  const { auto } = killOrder(pool)
  // 身份闸（kill-pool-identity-1204）：auto 行按序过 creation 同源复读 +
  // cmdline 快照核对，mismatch → 剔出本拍池 + skip-mismatch 留痕、绝不杀；
  // 全部不符 = 池空语义（无尝试、不耗预算）。
  const readIdentity = input.readIdentity ?? defaultReadIdentity
  // 重定位 / 降级共用的进程表：lazy、整拍至多读一次（只有真撞上
  // cmdline-mismatch 或 identity-unreadable 才读；正常拍零成本）。
  let tableRows: readonly ProcessRow[] | null = null
  const processTable = (): readonly ProcessRow[] => {
    if (tableRows !== null) return tableRows
    try {
      const rows = (input.listProcesses ?? defaultListProcesses)()
      tableRows = Array.isArray(rows) ? rows : []
    } catch {
      tableRows = [] // 表读不到 = 不重定位/不降级 = 维持原 skip（fail-closed，绝不因此多杀）
    }
    return tableRows
  }
  let target: KillCandidate | undefined
  for (const candidate of auto) {
    // eslint-disable-next-line no-await-in-loop -- 批3（restart-frame-lag）：逐候选身份双读必须串行让位；硬地板拍的同步冷 spawn 正是被修的 60s 钉，循环内 await 是刻意行为
    const verdict = await verifyCandidateIdentity(candidate, readIdentity)
    if (verdict.ok) {
      target = candidate
      break
    }
    // cmdline-mismatch → B 类重定位（放宽匹配，被定位者仍过同一身份闸）；
    // identity-unreadable → C1 降级双闸（整句最严匹配 ∧ 树内，不依赖 creation）；
    // creation-mismatch（pid 已换主）→ 仍 fail-closed 原样，绝不降级。
    let relocate = ''
    if (verdict.skip === 'cmdline-mismatch') {
      const hit = relocateRecordedTarget(candidate, processTable())
      if (hit === null) {
        relocate = ' relocate=miss' // A 类：真身已死，skip 正确
      } else {
        // 被定位者再走一遍同一身份闸（verifyCandidateIdentity 本体零改）——过闸才谈杀谁。
        const located: KillCandidate = { ...candidate, pid: hit.locatedPid, sessionId: null }
        // eslint-disable-next-line no-await-in-loop -- 批3：同上——被定位者复闸也逐个让位，串行语义（同源双读）保持不变
        const locatedVerdict = await verifyCandidateIdentity(located, readIdentity)
        if (locatedVerdict.ok) {
          // 树内 → 杀自账 pid（树杀连带真身，整条作业停掉）；
          // 树外 → 自账 pid 已被复用，杀真身、绝不碰戴着这个号的无辜进程。
          target = hit.killPid === candidate.pid ? candidate : located
          break
        }
        relocate = ` relocate=gate-refused(${locatedVerdict.skip ?? 'identity-unreadable'})`
      }
    } else if (verdict.skip === 'identity-unreadable') {
      // C1 降级闸（cmd + 进程树双闸，仍防误杀）：身份读不到（C0 已在 detail 记
      // cause=）→ 同一份整拍进程表按自账 cmd **整句最严**匹配定位（降级没有
      // creation 读，就要求最强 cmd 证据）；命中且在自账 pid 树内 = 双闸成立
      // → 杀自账 pid（树杀连带真身）。树外 = 号被别人复用，不杀；无命中 /
      // 表读不到 = 维持 fail-closed skip（A 类正确方向零回退）。
      const hit = locateRecordedTarget(candidate, processTable(), strictRelocationMatch)
      if (hit === null) {
        relocate = ' relocate=miss'
      } else if (!hit.inTree) {
        relocate = ' relocate=out-of-tree'
      } else {
        target = candidate
        break
      }
    }
    recordReclaimAudit(input.dshHome, {
      ts: new Date(input.now).toISOString(),
      action: 'skip-mismatch',
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier2-kill',
      freeMb: Math.round(input.free / MB),
      targets: [String(candidate.pid)],
      detail: `skip=${verdict.skip ?? 'identity-unreadable'} ${verdict.detail ?? ''} cmd=${candidate.cmd}${relocate}`,
    })
  }
  if (target === undefined) {
    return { state: input.state, killed: null, escalated: false } // 池空/身份不符：无尝试、不耗预算
  }

  // intent-before-kill（kill-preaudit-1204）：动手前先落 outcome=pending 意图行
  // （谁/杀谁/为什么/当时长什么样），杀后由下方既有 recordReclaimAudit 补结果行。
  // recordKillIntent fail-open：写账失败绝不挡杀（与 reclaim-audit 同裁）。
  recordKillIntent({
    path: input.killAuditPath ?? null,
    actor: 'reclaim-kill',
    pid: target.pid,
    cmd: target.cmd,
    reason: 'mem-reclaim:hard-floor',
    now: input.now,
  })

  const killPid = input.killPid ?? defaultKillPid
  const ok = killPid(target.pid)
  const streak = input.state.streak + 1
  // 杀后补 outcome（同 kill-audit 单账本、同 actor+pid+cmd 配对闭合 intent 行）；
  // 与下方 mem-reclaim 账并行不改其字段语义（两账各司其职）。
  recordKillOutcome({
    path: input.killAuditPath ?? null,
    actor: 'reclaim-kill',
    pid: target.pid,
    cmd: target.cmd,
    reason: 'mem-reclaim:hard-floor',
    now: input.now,
    outcome: ok ? 'killed' : 'kill-failed',
    detail: `ok=${String(ok)} streak=${streak}`,
  })
  recordReclaimAudit(input.dshHome, {
    ts: new Date(input.now).toISOString(),
    action: 'kill',
    reason: 'mem-reclaim:hard-floor',
    tier: 'tier2-kill',
    freeMb: Math.round(input.free / MB),
    targets: [String(target.pid)],
    detail: `cmd=${target.cmd} releaseMB=${target.releaseMB} heldMs=${target.heldMs} ok=${String(ok)} streak=${streak}`,
  })
  return { state: { streak, escalated: false }, killed: target.pid, escalated: false }
}
