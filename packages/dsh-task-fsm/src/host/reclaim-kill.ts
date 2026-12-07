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
 * filter. A pid no dsh file names is never a candidate — nothing enumerates
 * the process table. A live holder with no flushed metrics row keeps
 * releaseMB 0 → ranks last (safe direction).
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
 * The executor lives here, not in the watcher: `taskkill /T /F` (and the one
 * identity query behind it) are the only spawns in the reclaim face, so the
 * watcher source itself stays zero-child-process (its spec greps for that,
 * scoped to the watcher file).
 * @module dsh-task-fsm/host/reclaim-kill
 */
import { spawnSync } from 'node:child_process'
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
export type ReadPidIdentity = (pid: number) => PidIdentity | null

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

/**
 * Default identity read — ONE source, ONE query: `Win32_Process` carries both
 * `CreationDate` and `CommandLine`, so pid + creation can never describe two
 * different processes. Non-win32 / dead pid / spawn or parse failure → null
 * (the gate reads that as「unreadable」and refuses to kill, fail-closed).
 * @param pid - the candidate pid.
 * @returns its identity, or null when this source cannot vouch for it.
 */
function defaultReadIdentity(pid: number): PidIdentity | null {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null
  try {
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${String(pid)}" -ErrorAction SilentlyContinue; ` +
      'if ($null -eq $p) { exit 0 }; ' +
      '$ft = [int64](([datetime]$p.CreationDate).ToUniversalTime().Ticks); ' +
      'Write-Output (@{ creationFt = $ft; cmdline = [string]$p.CommandLine } | ConvertTo-Json -Compress)'
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5_000,
    })
    if (result.status !== 0 || result.stdout === null || result.stdout.trim() === '') return null
    const row = JSON.parse(result.stdout) as { creationFt?: unknown; cmdline?: unknown }
    const creationFt = typeof row.creationFt === 'number' ? row.creationFt : 0
    if (!Number.isFinite(creationFt) || creationFt <= 0) return null // 读不到 creation = 不敢杀
    return { creationFt, cmdline: typeof row.cmdline === 'string' ? row.cmdline : '', source: IDENTITY_SOURCE }
  } catch {
    return null
  }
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
export function verifyCandidateIdentity(candidate: KillCandidate, read: ReadPidIdentity): IdentityVerdict {
  const first = read(candidate.pid)
  const second = read(candidate.pid)
  if (first === null || second === null) {
    return { ok: false, skip: 'identity-unreadable', detail: `pid=${String(candidate.pid)} creation 读不到（fail-closed 不杀）` }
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
 * Assemble the kill pool from dsh 自账 only (protection #15): metrics
 * footprint rows ∪ history live acquires, deduped per pid, alive-filtered.
 * @param deps - file seats, clock, attribution table and the liveness seam.
 * @returns the candidates (unpartitioned — `killOrder` splits auto/human).
 */
export function collectKillPool(deps: KillPoolDeps): KillCandidate[] {
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now()
  const isAlive = deps.isAlive ?? defaultIsAlive
  const metrics = parseMetrics(readTailSync(join(deps.dshHome, 'gate-run-metrics.jsonl'), TAIL_BYTES))
  const historyPath = resolveHistoryPath(env)
  const live = historyPath === null
    ? new Map<number, { cmd: string; heldMs: number }>()
    : parseLiveAcquires(readTailSync(historyPath, TAIL_BYTES), now)

  const byPid = new Map<number, KillCandidate>()
  for (const [pid, row] of metrics) {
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
export function reclaimKillTick(input: KillTickInput): KillTickResult {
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
  let target: KillCandidate | undefined
  for (const candidate of auto) {
    const verdict = verifyCandidateIdentity(candidate, readIdentity)
    if (verdict.ok) {
      target = candidate
      break
    }
    recordReclaimAudit(input.dshHome, {
      ts: new Date(input.now).toISOString(),
      action: 'skip-mismatch',
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier2-kill',
      freeMb: Math.round(input.free / MB),
      targets: [String(candidate.pid)],
      detail: `skip=${verdict.skip ?? 'identity-unreadable'} ${verdict.detail ?? ''} cmd=${candidate.cmd}`,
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
