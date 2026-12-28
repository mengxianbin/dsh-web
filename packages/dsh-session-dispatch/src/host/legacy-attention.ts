/**
 * One-time migration and retirement of the device-level attention account
 * `$DSH_HOME/session-attention.json` (session-attention-ext-1228 存量腿).
 *
 * The account was the second, device-level source of truth for Session
 * classes: it grew forever (2026-12-28 reading: 258 KB, append-only in
 * practice) and outlived every Session it described. The carrier moved to
 * each Session's own extension area (`extensions.attention`, see
 * `./attention.ts`), so this unit folds the OLD account into the live
 * members once, at boot, and then takes the file out of service:
 *
 * - only **current workspace members** migrate (the "一次性搬迁活会话"
 *   option the task book allows): a member's record lands through the SAME
 *   single-writer port the ledger writes through, and only when the
 *   Session does not already carry a fresher record;
 * - records for sessions that are no longer members (archived, detached,
 *   deleted) are **dropped by design** — nothing gates on them any more,
 *   and re-materializing them would resume cold Sessions for no consumer;
 * - on a clean run the file is renamed to
 *   `session-attention.json.retired-<epoch>` (evidence, no longer a live
 *   path); a corrupt document is quarantined to
 *   `session-attention.json.corrupt-<epoch>` and rebuilt empty, exactly
 *   like the old ledger's own corrupt path;
 * - any unresolved migration (row face unreadable, a write that rejects)
 *   keeps the file in place and warns loudly — the next boot retries.
 *   ⛔ never a silent partial: the account only retires when every member
 *   record landed or was already present.
 *
 * Nothing else in the plugin reads or writes this file; once the rename
 * lands, the path is dead.
 * @module dsh-session-dispatch/host/legacy-attention
 */

import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { AttentionRecord, AttentionSource, AttentionStore } from './attention.ts'

/** The retired account's file name under a DSH home directory. */
export const LEGACY_ATTENTION_FILENAME = 'session-attention.json'

/** Resolve the retired account's path under a DSH home directory. */
export function defaultLegacyAttentionPath(dshHome: string): string {
  return join(dshHome, LEGACY_ATTENTION_FILENAME)
}

/** One record as the OLD account stored it (the pin-era shape). */
export interface LegacyAttentionRecord {
  readonly class: string
  /** Pin-era flag; read for shape validation only, dropped on migration (the pin leg retired). */
  readonly defaultApplied: boolean
  readonly source: string
  readonly updatedAt: string
}

/** The OLD account document. */
export interface LegacyAttentionDocument {
  readonly version: 1
  readonly sessions: Record<string, LegacyAttentionRecord>
}

/**
 * Tolerant deserialize of the OLD account: a foreign document yields
 * `undefined` so the caller can quarantine the file; individual malformed
 * rows are dropped (they re-declare as `human` on the startup pass — fail
 * toward protection). Kept byte-compatible with the reader the live ledger
 * used before the migration.
 * @param raw - file contents.
 * @returns the parsed document, or undefined when the file itself is corrupt.
 */
export function deserializeLegacyAttention(raw: string): LegacyAttentionDocument | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const doc = parsed as { version?: unknown; sessions?: unknown }
  if (doc.version !== 1 || typeof doc.sessions !== 'object' || doc.sessions === null || Array.isArray(doc.sessions)) return undefined
  const sessions: Record<string, LegacyAttentionRecord> = {}
  for (const [id, value] of Object.entries(doc.sessions as Record<string, unknown>)) {
    if (id === '') continue
    if (typeof value !== 'object' || value === null) continue
    const row = value as { class?: unknown; defaultApplied?: unknown; source?: unknown; updatedAt?: unknown }
    const rowClass: string | undefined =
      row.class === 'human' || row.class === 'bot-boss' || row.class === 'bot-worker' || row.class === 'bot' ? row.class : undefined
    if (rowClass === undefined) continue
    if (typeof row.defaultApplied !== 'boolean') continue
    const source: AttentionSource = row.source === 'dispatch' || row.source === 'first-message' ? row.source : 'startup'
    sessions[id] = {
      class: rowClass,
      defaultApplied: row.defaultApplied,
      source,
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    }
  }
  return { version: 1, sessions }
}

/** Outcome of one migration run (logged by the caller; tests pin the kinds). */
export type LegacyMigrationKind =
  /** No account on disk — nothing to do (the normal steady state). */
  | 'absent'
  /** Every member record landed (or was already present); the file was retired. */
  | 'migrated'
  /** The document was corrupt; quarantined and treated as empty. */
  | 'corrupt'
  /** Some member record could not be migrated; the file stays for the next boot. */
  | 'partial'
  /** The account could not be read; the file stays for the next boot. */
  | 'unreadable'

/** Result of one migration run. */
export interface LegacyMigrationResult {
  readonly kind: LegacyMigrationKind
  /** Member records written into their Sessions. */
  readonly migrated: number
  /** Member records that already had a fresher record (kept as-is). */
  readonly kept: number
  /** Account records whose session is no longer a member (dropped by design). */
  readonly dropped: number
  /** Member records that failed to land (only > 0 for `partial`). */
  readonly unresolved: number
}

/** Options for {@link migrateLegacyAttention}. */
export interface LegacyMigrationOptions {
  /** The retired account's path (`defaultLegacyAttentionPath`). */
  readonly legacyPath: string
  /** The SAME storage port the ledger writes through (single writer). */
  readonly store: Pick<AttentionStore, 'read' | 'write'>
  /**
   * Current members, canonical id → the id spelling the workspace lists.
   * Only records whose key hits a canonical member migrate, and the write
   * goes out under the listed spelling (the id the harness knows).
   */
  readonly members: ReadonlyMap<string, string>
  /** Clock seam for the retire/quarantine suffix (test injection). */
  readonly now?: () => number
}

/** Best-effort rename; a failed rename leaves the file for the next run. */
async function retire(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to)
    return true
  } catch {
    return false
  }
}

/**
 * Fold the old account's live-member records into their Sessions' extension
 * area, then take the file out of service (see the module doc for the exact
 * contract). Runs once per boot at most — after a successful retire the
 * path no longer exists and every later call answers `absent`.
 * @param options - path, store, member scope, clock seam.
 * @returns the outcome for logging and tests.
 */
export async function migrateLegacyAttention(options: LegacyMigrationOptions): Promise<LegacyMigrationResult> {
  const { legacyPath, store, members } = options
  const now = options.now ?? Date.now
  let raw: string
  try {
    raw = await readFile(legacyPath, 'utf8')
  } catch {
    // Absent = the steady state; any other read error also leaves the file
    // untouched (loud only when a document then turns out to exist — here
    // there is nothing to report).
    return { kind: 'absent', migrated: 0, kept: 0, dropped: 0, unresolved: 0 }
  }

  const doc = deserializeLegacyAttention(raw)
  if (doc === undefined) {
    await retire(legacyPath, `${legacyPath}.corrupt-${String(now())}`)
    return { kind: 'corrupt', migrated: 0, kept: 0, dropped: 0, unresolved: 0 }
  }

  const candidates: string[] = []
  let dropped = 0
  for (const id of Object.keys(doc.sessions)) {
    if (members.has(id)) candidates.push(id)
    else dropped += 1
  }

  let migrated = 0
  let kept = 0
  let unresolved = 0
  if (candidates.length > 0) {
    const table = await store.read(candidates)
    if (table === null) {
      console.warn(`[session-attention] legacy migration unreadable: extension face down (${String(candidates.length)} member records pending) — account kept for the next boot`)
      return { kind: 'unreadable', migrated: 0, kept: 0, dropped, unresolved: candidates.length }
    }
    for (const id of candidates) {
      if (table.has(id)) {
        kept += 1
        continue
      }
      const legacy = doc.sessions[id]
      if (legacy === undefined) continue
      const record: AttentionRecord = {
        // The account's rows were written triclass (the pre-triclass `bot`
        // spelling normalizes here, exactly as the live reader did).
        class: legacy.class === 'bot' ? 'bot-worker' : legacy.class as AttentionRecord['class'],
        source: legacy.source as AttentionSource,
        updatedAt: legacy.updatedAt,
      }
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential by design: one member's write at a time, failures counted per record.
        await store.write(members.get(id) ?? id, record)
        migrated += 1
      } catch (error) {
        unresolved += 1
        console.warn(`[session-attention] legacy migration write failed session=${id}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`)
      }
    }
  }

  if (unresolved > 0) {
    console.warn(`[session-attention] legacy migration partial: ${String(unresolved)} member record(s) unresolved — account kept at ${legacyPath} for the next boot`)
    return { kind: 'partial', migrated, kept, dropped, unresolved }
  }
  const retired = await retire(legacyPath, `${legacyPath}.retired-${String(now())}`)
  if (!retired) {
    console.warn(`[session-attention] legacy migration landed but the account could not be renamed — kept at ${legacyPath} (retrying next boot)`)
    return { kind: 'partial', migrated, kept, dropped, unresolved: 0 }
  }
  return { kind: 'migrated', migrated, kept, dropped, unresolved: 0 }
}
