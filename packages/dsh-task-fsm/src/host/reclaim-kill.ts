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
 * The executor lives here, not in the watcher: `taskkill /T /F` is the only
 * spawn in the reclaim face, so the watcher source itself stays zero-child-
 * process (its spec greps for that, scoped to the watcher file).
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
  const target = auto[0]
  if (target === undefined) {
    return { state: input.state, killed: null, escalated: false } // 池空：无尝试、不耗预算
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
