/**
 * Archive identity gate: the triclass decision table that every plugin
 * archive passes before touching a session (user ruling, 2026-10-29).
 *
 * The table reads each Session's OWN extension area — the `attention`
 * record the dispatch plugin writes through `sessionController.updateExtensions`
 * and harness persists as the session's sidecar `state.json`
 * (session-attention-ext-1228) — fetched in one batch off the native
 * `GET /api/session.query?ids=` row face, so the archive channel and the
 * dispatch channel answer "who is this session" from one per-session
 * carrier. The device-level account `$DSH_HOME/session-attention.json`
 * that this gate used to read retired with that task: its live records
 * were folded into their Sessions and the file renamed out of service,
 * and nothing here reads it any more. Three classes exist:
 * `human`, `bot-boss` (duty: rotation shifts, watchdog takeovers), and
 * `bot-worker` (bot-dispatched task work); a row with the legacy two-value
 * `bot` class counts as `bot-worker`, and a session with no record at all
 * counts as `human` (the fail-toward-protection default shared with the
 * attention writer itself).
 *
 * The decision table, with no exemptions (worker archived by boss, boss
 * archived by the successor boss, everything else by a human):
 *
 * | actor \ target | human | bot-boss | bot-worker |
 * |----------------|-------|----------|------------|
 * | `human`        | allow | allow    | allow      |
 * | `bot-boss`     | deny  | allow    | allow      |
 * | `bot-worker`   | deny  | deny     | deny       |
 *
 * One scoped exemption rides on top (duty-flag-guard-1121, user ruling
 * 2026-12-14): a target session that opted into duty — `duty: true` in
 * `$DSH_HOME/duty-flags.json` — may be archived by a `bot-boss` even when
 * its class is `human` (the boss archives a duty-flagged session after its
 * board row closes). The exemption is target-side only: it never changes a
 * session's class, never widens a `bot-worker`'s denial, and an unreadable
 * duty ledger simply yields no exemption (fail toward refusing automation).
 *
 * An `actor` resolves as follows: absent or blank denies (the route also
 * answers 400 before reaching here, so a denial means a caller bypassed the
 * contract); a `session-…` id (or a bare uuid, the harness's native
 * spelling) looks itself up in the table and an unrecorded session actor is
 * denied — an unclassified identity archives nothing; anything else is a
 * channel name declared by a human caller and resolves to `human`. The
 * actor is self-reported over the loopback REST — a self-reported identity
 * stops honest-but-mistaken automation (the 13:53 R16 misarchive), not a
 * lying caller.
 *
 * Failure direction (unchanged from the file era): an unreadable row face
 * yields an EMPTY table, which the rules above turn into "every target
 * counts human, every session actor is denied" — fail toward refusing
 * automation, while channel (`manual`) actors keep human-driven archives
 * working.
 * @module @linxin666/dsh-session-archive/host/identity
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalSessionId } from './session-files.ts'

/** One session identity class, mirroring the attention writer's SessionClass. */
export type IdentityClass = 'human' | 'bot-boss' | 'bot-worker'

/**
 * The extension key carrying a session's attention record (string JSON).
 * Business-layer copy of the dispatch plugin's key — both sides own the
 * spelling themselves, no cross-package import (same convention as
 * `handoffState`).
 */
export const ATTENTION_EXTENSION_KEY = 'attention'

const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One `session.query` row as the identity reader consumes it. */
export interface IdentityRow {
  readonly id: string
  readonly extensions?: Readonly<Record<string, string>>
}

/**
 * The batch row source the identity table reads through: canonical ids in,
 * rows out. `null` = the face is unreadable (transport / shape failure) —
 * the caller folds that to an empty table, exactly like the old absent
 * file. Production defaults to the loopback `session.query` batch fetch;
 * specs inject an in-memory map (or `null` for the unreadable face).
 */
export type IdentityRowsSource = (ids: readonly string[]) => Promise<readonly IdentityRow[] | null>

/**
 * The canonical id a session-shaped actor spells, or `undefined` for a
 * channel name / blank / absent actor.
 * @param actor - caller-declared session id or channel name.
 * @returns the canonical session id, or undefined when the actor is not session-shaped.
 */
export function actorSessionId(actor: string | undefined): string | undefined {
  if (actor === undefined) return undefined
  const trimmed = actor.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('session-')) return trimmed
  return BARE_UUID.test(trimmed) ? `session-${trimmed}` : undefined
}

/**
 * Resolve the acting identity of one archive call against the table.
 * @param actor - caller-declared session id or channel name (from `POST /archive`).
 * @param table - identity classes by canonical session id.
 * @returns the actor's class, or `undefined` when the actor is absent,
 * blank, or a session id with no record (an unclassified identity archives
 * nothing).
 */
export function resolveActorClass(actor: string | undefined, table: ReadonlyMap<string, IdentityClass>): IdentityClass | undefined {
  if (actor === undefined) return undefined
  if (actor.trim() === '') return undefined
  const canonical = actorSessionId(actor)
  // A non-session name is a channel declared by a human caller.
  return canonical === undefined ? 'human' : table.get(canonical)
}

/**
 * The decision table itself (triclass ruling, 2026-10-29), plus the scoped
 * duty exemption (2026-12-14).
 * @param actorClass - resolved actor class; `undefined` denies.
 * @param targetClass - the target session's class (`human` when unrecorded).
 * @param targetDuty - whether the target opted into duty (`duty: true` in
 * `$DSH_HOME/duty-flags.json`); lets a `bot-boss` archive a duty-flagged
 * `human` target. Defaults to `false`, so the table stays exact for every
 * caller that does not read the duty ledger.
 * @returns whether this archive may proceed.
 */
export function mayArchive(actorClass: IdentityClass | undefined, targetClass: IdentityClass, targetDuty = false): boolean {
  if (actorClass === undefined) return false
  if (actorClass === 'human') return true
  if (actorClass === 'bot-boss') return targetClass !== 'human' || targetDuty
  return false // a bot-worker archives nothing
}

/**
 * Parse one row's `extensions.attention` value into an identity class.
 * Tolerant by construction: a malformed or foreign value reads as no
 * record (the caller counts that session `human`), and the legacy
 * two-value `bot` spelling normalizes to `bot-worker`.
 * @param row - one `session.query` row.
 * @returns the class, or undefined when the row carries no readable record.
 */
export function identityClassOfRow(row: IdentityRow): IdentityClass | undefined {
  const value = row.extensions?.[ATTENTION_EXTENSION_KEY]
  if (typeof value !== 'string') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const cls = (parsed as { class?: unknown }).class
  if (cls === 'human' || cls === 'bot-boss' || cls === 'bot-worker') return cls
  if (cls === 'bot') return 'bot-worker' // pre-triclass record
  return undefined
}

/**
 * Read the identity table for a set of sessions through the batch row
 * source (session-attention-ext-1228: `session.query` rows in, classes
 * out). Empty table on ANY failure — absent ids, an unreadable face, a
 * throwing source — which the rules above turn into "every target counts
 * human, every session actor is denied" (fail toward refusing automation,
 * while channel actors keep human-driven archives working).
 * @param source - the batch row face (production = loopback `session.query`).
 * @param ids - canonical session ids the caller needs classes for (targets
 * plus the session-shaped actor).
 * @returns identity classes keyed by canonical session id.
 */
export async function readIdentityTable(source: IdentityRowsSource, ids: readonly string[]): Promise<Map<string, IdentityClass>> {
  const table = new Map<string, IdentityClass>()
  const wanted = [...new Set(ids.map((id) => canonicalSessionId(id)))]
  if (wanted.length === 0) return table
  let rows: readonly IdentityRow[] | null
  try {
    rows = await source(wanted)
  } catch {
    return table
  }
  if (rows === null) return table
  for (const row of rows) {
    if (typeof row?.id !== 'string' || row.id === '') continue
    const cls = identityClassOfRow(row)
    if (cls !== undefined) table.set(canonicalSessionId(row.id), cls)
  }
  return table
}

/**
 * Read the duty ledger as a set of opted-in session ids. Tolerant by
 * construction, mirroring {@link readIdentityTable}: an absent, unreadable,
 * or corrupt `$DSH_HOME/duty-flags.json` yields an empty set, so the scoped
 * exemption above simply does not apply (fail toward refusing automation).
 * Only rows with `duty: true` count — the flag is written by the m-note
 * switch script `scripts/dsh/duty-flag-switch.py` (duty-flag-guard-1121).
 * @param dshHome - resolved DSH home directory.
 * @returns session ids currently on duty.
 */
export async function readDutyFlags(dshHome: string): Promise<ReadonlySet<string>> {
  const flags = new Set<string>()
  let raw: string
  try {
    raw = await readFile(join(dshHome, 'duty-flags.json'), 'utf8')
  } catch {
    return flags
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return flags
  }
  if (typeof parsed !== 'object' || parsed === null) return flags
  const entries = (parsed as { flags?: unknown }).flags
  if (typeof entries !== 'object' || entries === null) return flags
  for (const [id, value] of Object.entries(entries as Record<string, unknown>)) {
    if (id === '' || typeof value !== 'object' || value === null) continue
    if ((value as { duty?: unknown }).duty === true) flags.add(id)
  }
  return flags
}
