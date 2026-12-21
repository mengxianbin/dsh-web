/**
 * §5.4 留痕（freeze-reclaim-design-1127）: every reclaim-side action appends
 * one JSON line — who / why / readings (free, tier, reason code) / targets —
 * to `$DSH_HOME/mem-reclaim-audit.jsonl`. 「标准答案是复盘长出来的」:
 * the audit is the escalation trail D7 (K=3 停手升级人裁) and the 复盘 read
 * both hang off this one file.
 *
 * Reason codes are the design's machine-distinguishable set (§5.2):
 * `mem-reclaim:soft-floor` (tier-1 stop) / `mem-reclaim:hard-floor`
 * (tier-2 kill) / `human-kill` / `external-kill` — an audit line must tell
 * machine-kill from human-kill without reading the action name.
 *
 * Failure direction: an unwritable audit never blocks the action it logs
 * (appendFileSync wrapped; the kill/stop decisions are already made by the
 * time this runs — losing a line costs 复盘, never availability). The loss is
 * reported loud on the host console instead of vanishing (freeze-tier1-nofire-1217 R2).
 * @module dsh-session-freeze/host/reclaim-audit
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

/** File name under DSH home (single seat for the reclaim audit trail). */
export const RECLAIM_AUDIT_NAME = 'mem-reclaim-audit.jsonl'

/** Machine vs human distinguishability (§5.2 reason code set). */
export type ReclaimReason = 'mem-reclaim:soft-floor' | 'mem-reclaim:hard-floor' | 'human-kill' | 'external-kill'

/** One audit line — flat JSON, one action per line. */
export interface ReclaimAuditEntry {
  /** ISO timestamp of the action. */
  readonly ts: string
  /**
   * What ran: tier-1 red stop, a red tick that stopped nothing (seam absent /
   * no running / seam throw — freeze-tier1-nofire-1217), tier-2 kill, the K=3
   * escalation, or an identity-gate exclusion (pid 撞号 → 没杀).
   */
  readonly action: 'stop-red' | 'stop-red-skip' | 'kill' | 'escalate' | 'skip-mismatch'
  /** §5.2 reason code (machine/human distinguishable). */
  readonly reason: ReclaimReason
  /** Tier label for the 复盘 read. */
  readonly tier: 'tier1-red' | 'tier2-kill'
  /** Free reading at decision time (MB). */
  readonly freeMb: number
  /** Session ids (stop) or pids (kill) the action targeted. */
  readonly targets: readonly string[]
  /** Extra context (kill command shape, cancel HTTP status, …). */
  readonly detail?: string
}

/**
 * Append one audit line; every failure is swallowed (fail-open — the
 * action already happened, the line is 复盘 value not a gate).
 * @param dshHome - DSH home holding the audit file.
 * @param entry - the action record.
 */
export function recordReclaimAudit(dshHome: string, entry: ReclaimAuditEntry): void {
  try {
    appendFileSync(join(dshHome, RECLAIM_AUDIT_NAME), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch (error) {
    // 复盘 line lost — never propagate into the tick/kill path, but the loss
    // itself must be loud (freeze-tier1-nofire-1217 R2): a silently-swallowed
    // write face is exactly how a whole action class went zero-footprint.
    console.error(`[task-fsm] reclaim-audit line LOST action=${entry.action} tier=${entry.tier}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
