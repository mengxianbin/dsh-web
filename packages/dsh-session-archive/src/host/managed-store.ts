/**
 * 归档托管档 persistence + resolution (archive-reliable-managed-1128 子任务B;
 * 推导面 reworked by session-row-build-1202 §九② 拍板; **冻结档位推导层切除 =
 * row-perm-triaxis-1221, 2026-12-21**): every session has an effective archive
 * mode — **托管** (managed: archive itself at the 🟢 terminal) or
 * **非托管** (non-managed: wait for a human) — resolved as
 *
 *   effective = explicit per-session override ?? 类型缺省 (write-time initial value)
 *
 * 三轴拆分判据 (详情档 §二): the freeze gear no longer folds into the archive
 * default — 冻结权限与归档权限是两条独立轴, 8 组合全可表达. The default is the
 * session-type class default, taken as-is (直切, no backfill of previously
 * derived values): `human`/unrecorded → non-managed (双非), any `bot-*` class
 * → managed (双托, boss included — boss 改双托 = 用户裁定 2026-12-21). A human
 * can still flip either way through `POST /managed`; the override persists in
 * `$DSH_HOME/dsh-session-archive/managed.json` (atomic write, restart-safe)
 * and always wins — this module's WRITE face is untouched.
 *
 * Fail-closed by construction (可用性四问 ④): an unreadable override document
 * reads `null` and every consumer treats it as **non-managed** — an automated
 * archive refuses rather than guessing, so a broken store can never cause a
 * mis-archive (等人工, not 误归档).
 * @module @linxin666/dsh-session-archive/host/managed-store
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IdentityClass } from './identity.ts'
import { writeJsonAtomic } from './ledger.ts'

/** The two archive modes (托管/非托管). */
export type ManagedMode = 'managed' | 'non-managed'

/** One session's resolved mode: the effective mode + where it came from. */
export interface ManagedReading {
  readonly mode: ManagedMode
  /** `override` = an explicit human flip; `default` = the class default (类型缺省, row-perm-triaxis-1221). */
  readonly source: 'override' | 'default'
}

/** Persisted document: explicit overrides only (absent = type default). */
export interface ManagedDocument {
  version: 1
  entries: Record<string, ManagedMode>
}

export function createManagedDocument(): ManagedDocument {
  return { version: 1, entries: {} }
}

/** Tolerant deserialize: corrupt or foreign documents start fresh (no override). */
export function deserializeManaged(raw: string): ManagedDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return createManagedDocument()
  }
  if (typeof parsed !== 'object' || parsed === null) return createManagedDocument()
  const doc = parsed as { version?: unknown; entries?: unknown }
  if (doc.version !== 1 || typeof doc.entries !== 'object' || doc.entries === null) return createManagedDocument()
  const entries: Record<string, ManagedMode> = {}
  for (const [id, value] of Object.entries(doc.entries as Record<string, unknown>)) {
    if (value === 'managed' || value === 'non-managed') entries[id] = value
  }
  return { version: 1, entries }
}

/** File name under `$DSH_HOME/dsh-session-archive/`. */
export function managedPath(dshHome: string): string {
  return join(dshHome, 'dsh-session-archive', 'managed.json')
}

/**
 * Read the override document. `null` = unreadable (missing file reads as an
 * EMPTY document — absence of overrides is a legitimate state, not a failure;
 * a read *error* other than ENOENT reads `null` so consumers fail closed).
 */
export async function readManaged(dshHome: string): Promise<ManagedDocument | null> {
  try {
    return deserializeManaged(await readFile(managedPath(dshHome), 'utf8'))
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'ENOENT') return createManagedDocument()
    return null
  }
}

/** Persist the whole override document (atomic: temp + fsync + rename). */
export async function writeManaged(dshHome: string, doc: ManagedDocument): Promise<void> {
  await writeJsonAtomic(managedPath(dshHome), doc)
}

/**
 * The default archive mode (类型缺省, row-perm-triaxis-1221 切轴后唯一来源):
 * the session class alone — no freeze-gear derivation (推导层已删, 8 组合里
 * 归档轴不再被冻结轴收编).
 *   · `human` / `undefined` (unrecorded) → non-managed (双非: automation never
 *     sweeps an unclassified session);
 *   · any `bot-*` class → managed (双托, boss included).
 * @param sessionClass - the target's identity class; `undefined` = unrecorded.
 * @returns the default mode.
 */
export function defaultManagedMode(sessionClass: IdentityClass | undefined): ManagedMode {
  return sessionClass === 'human' || sessionClass === undefined ? 'non-managed' : 'managed'
}

/**
 * Resolve one session's effective mode.
 * @param doc - the override document; `null` = unreadable → fail-closed
 *   `non-managed` with source `default` (the automated leg refuses below).
 * @param id - canonical session id.
 * @param sessionClass - the target's identity class (undefined = human default).
 * @returns the effective mode + its source.
 */
export function resolveManaged(
  doc: ManagedDocument | null,
  id: string,
  sessionClass: IdentityClass | undefined,
): ManagedReading {
  if (doc === null) return { mode: 'non-managed', source: 'default' }
  const override = doc.entries[id]
  if (override !== undefined) return { mode: override, source: 'override' }
  return { mode: defaultManagedMode(sessionClass), source: 'default' }
}
