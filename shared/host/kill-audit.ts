/**
 * kill-audit.log intent face (kill-preaudit-1204): the single-account JSONL
 * that build-watchdog.py / orphan-reaper.py / stop.py already append to
 * (`$HOME/.dsh/kill-audit.log`, env `ORPHAN_REAPER_KILL_AUDIT` override =
 * the machine-check isolation seat shared across the python actors).
 *
 * This module is the **intent-before-kill** writer for the host-side actors:
 * one line *before* the kill attempt with `outcome: "pending"` (who / which
 * pid / what it looked like / why); the outcome row is left to each actor's
 * own audit face afterwards. Rows keep the account's shape —
 * `{ts, actor, pid, creation_ft, name, cmd, reason, outcome[, detail]}` —
 * `actor` only ever grows (new here: `reclaim-kill`, `dsh-update`), and no
 * existing field's semantics change (this module only adds the `pending`
 * phase).
 *
 * Failure direction: **fail-open** — an unwritable audit never blocks the
 * kill (same ruling as `reclaim-audit` and the python `kill_audit`s: the
 * line is 复盘 value, not a gate). `ts` renders in the account's local
 * offset form (`2026-12-07T02:35:31+08:00`, ISO `T` + offset) so these rows
 * match the existing python-authored ones byte-shape-wise.
 * @module shared/host/kill-audit
 */
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** File name under the DSH home (single seat shared with the python actors). */
export const KILL_AUDIT_NAME = 'kill-audit.log'

/** Env override shared with orphan-reaper.py / build-watchdog.py / stop.py (机检隔离). */
export const KILL_AUDIT_ENV = 'ORPHAN_REAPER_KILL_AUDIT'

/**
 * Resolve the kill-audit seat: env override wins, `$HOME/.dsh/kill-audit.log`
 * follows — identical precedence to the python actors' `kill_audit_path()`.
 * @param env - environment to read the override from (default `process.env`).
 * @param home - platform home fallback (test seam).
 * @returns the absolute audit path.
 */
export function resolveKillAuditPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env[KILL_AUDIT_ENV]
  if (override !== undefined && override.trim() !== '') return override.trim()
  const isPosix = home.startsWith('/')
  return isPosix ? `${home}/.dsh/${KILL_AUDIT_NAME}` : join(home, '.dsh', KILL_AUDIT_NAME)
}

/** Input for one intent line. */
export interface KillIntentInput {
  /**
   * Audit seat; `null`/undefined = intent writes disabled (production call
   * sites pass `resolveKillAuditPath()`, tests seat their own file so nothing
   * is written outside tmp).
   */
  readonly path: string | null | undefined
  /** Actor name — only ever added to, never renamed (account invariant). */
  readonly actor: string
  /** Target pid. */
  readonly pid: number
  /** Command line as known at decision time. */
  readonly cmd: string
  /** Why the kill is about to run (machine-readable reason code). */
  readonly reason: string
  /** Windows FILETIME of the target's creation (0 = unknown, python 同型). */
  readonly creationFt?: number
  /** Clock for the ts field (default `Date.now()`). */
  readonly now?: number
}

/** Input for one outcome line (the row that closes a pending intent). */
export interface KillOutcomeInput extends KillIntentInput {
  /** `killed` when the kill landed, `kill-failed` when it did not. */
  readonly outcome: 'killed' | 'kill-failed'
  /** Extra context (exit code / error / why). */
  readonly detail?: string
}

/** Local-offset ISO timestamp with seconds — matches python `astimezone().isoformat(timespec='seconds')`. */
function localIso(epochMs: number): string {
  const d = new Date(epochMs)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

/** Build one account row (shared shape for intent and outcome lines). */
function buildRow(input: KillIntentInput, outcome: string, detail?: string): Record<string, unknown> {
  const row: Record<string, unknown> = {
    ts: localIso(input.now ?? Date.now()),
    actor: input.actor,
    pid: input.pid,
    creation_ft: input.creationFt ?? 0,
    name: input.cmd.split(/\s+/)[0]?.slice(0, 80) ?? '-',
    cmd: input.cmd,
    reason: input.reason,
    outcome,
  }
  if (detail !== undefined) row.detail = detail
  return row
}

/** Append one row; every failure is swallowed (fail-open, never throws). */
function appendRow(path: string | null | undefined, row: Record<string, unknown>): boolean {
  if (path === null || path === undefined) return false
  try {
    appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8')
    return true
  } catch {
    // line lost — never propagate into the kill path (fail-open).
    return false
  }
}

/**
 * Append one `outcome: "pending"` intent line **before** a kill attempt.
 * @param input - intent row (path null/undefined = disabled seat).
 * @returns whether the line was written (false = disabled or failed).
 */
export function recordKillIntent(input: KillIntentInput): boolean {
  return appendRow(input.path, buildRow(input, 'pending'))
}

/**
 * Append the outcome row that closes a pending intent (same pid/cmd prefix,
 * paired by `actor + pid + cmd`).
 * @param input - outcome row (path null/undefined = disabled seat).
 * @returns whether the line was written (false = disabled or failed).
 */
export function recordKillOutcome(input: KillOutcomeInput): boolean {
  return appendRow(input.path, buildRow(input, input.outcome, input.detail))
}
