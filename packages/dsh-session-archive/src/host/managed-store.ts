/**
 * 归档托管档 persistence + resolution (archive-reliable-managed-1128 子任务B;
 * 推导面 reworked by session-row-build-1202 §九② 拍板): every session has an
 * effective archive mode — **托管** (managed: archive itself at the 🟢 terminal)
 * or **非托管** (non-managed: wait for a human) — resolved as
 *
 *   effective = explicit per-session override ?? 冻结档位推导 (freeze control)
 *
 * The DEFAULT now derives from the session's freeze control (归档档位被冻结
 * 档位收编, §二#8): `human-thaw` / `human-freeze` → non-managed (人工领地,
 * 机器连归档都不动), `auto` → managed (托管 → 自动归档). A session with NO FSM
 * record falls back to the session-type default (fail-safe, unchanged):
 * `human` → non-managed, any `bot-*` class → managed. A human can still flip
 * either way through `POST /managed`; the override persists in
 * `$DSH_HOME/dsh-session-archive/managed.json` (atomic write, restart-safe)
 * and always wins over the derivation — this module's WRITE face is untouched.
 *
 * Fail-closed by construction (可用性四问 ④): an unreadable override document
 * reads `null` and every consumer treats it as **non-managed**; an unreadable
 * freeze projection mirror reads `null` and the derivation likewise refuses to
 * guess — an automated archive refuses rather than guessing, so a broken store
 * can never cause a mis-archive (等人工, not 误归档).
 * @module @linxin666/dsh-session-archive/host/managed-store
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { IdentityClass } from './identity.ts'
import { writeJsonAtomic } from './ledger.ts'
import { canonicalSessionId } from './session-files.ts'

/** The two archive modes (托管/非托管). */
export type ManagedMode = 'managed' | 'non-managed'

/** One session's resolved mode: the effective mode + where it came from. */
export interface ManagedReading {
  readonly mode: ManagedMode
  /** `override` = an explicit human flip; `default` = the derived default (冻结档位推导, fallback = session type). */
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
 * The default archive mode (session-row-build-1202 §九② 拍板, 2026-12-02):
 * derived from the FREEZE control first; the session class is only the
 * no-gear fallback (its values coincide with §6.2 分档 — see
 * {@link readFreezeControls}).
 *   · `human-thaw` / `human-freeze` → non-managed (人解/人冻 = 人工领地,
 *     机器连归档都不动);
 *   · `auto` (a gear this session's projection checkpoint actually carries)
 *     → managed (托管 → 自动归档);
 *   · `null` (the freeze mirror unreadable) → non-managed: fail-closed, the
 *     derivation refuses to guess (读不到 = 保守, 自动化宁可不归档);
 *   · absent (the session carries no stored gear → 分档缺省) → the
 *     session-type default (fail-safe, unchanged): `human`/unrecorded →
 *     non-managed so automation never sweeps an unclassified session,
 *     `bot-*` → managed.
 * @param sessionClass - the target's identity class; `undefined` = unrecorded.
 * @param freezeControl - the session's stored gear; `null` = mirror unreadable; absent = no stored gear.
 * @returns the default mode.
 */
export function defaultManagedMode(
  sessionClass: IdentityClass | undefined,
  freezeControl?: FreezeControl | null,
): ManagedMode {
  if (freezeControl === 'human-thaw' || freezeControl === 'human-freeze') return 'non-managed'
  if (freezeControl === 'auto') return 'managed'
  if (freezeControl === null) return 'non-managed'
  return sessionClass === 'human' || sessionClass === undefined ? 'non-managed' : 'managed'
}

/**
 * Resolve one session's effective mode.
 * @param doc - the override document; `null` = unreadable → fail-closed
 *   `non-managed` with source `default` (the automated leg refuses below).
 * @param id - canonical session id.
 * @param sessionClass - the target's identity class (undefined = human default).
 * @param freezeControls - the stored-gear map (`readFreezeControls`);
 *   `null` = the freeze mirror unreadable (fail-closed non-managed), absent =
 *   derivation not consulted (session-class default — the pre-rework
 *   behaviour). The predicate itself is unchanged by 分期 3 (§6.7.3 逐字不变).
 * @returns the effective mode + its source.
 */
export function resolveManaged(
  doc: ManagedDocument | null,
  id: string,
  sessionClass: IdentityClass | undefined,
  freezeControls?: FreezeControlMap | null,
): ManagedReading {
  if (doc === null) return { mode: 'non-managed', source: 'default' }
  const override = doc.entries[id]
  if (override !== undefined) return { mode: override, source: 'override' }
  const control = freezeControls === undefined
    ? undefined
    : freezeControls === null ? null : freezeControls.get(id)
  return { mode: defaultManagedMode(sessionClass, control), source: 'default' }
}

/** One session's stored gear as the freeze projection checkpoint carries it (§6.4 三态). */
export type FreezeControl = 'human-thaw' | 'human-freeze' | 'auto'

/** Canonical session id → stored gear (one entry per session whose checkpoint carries one). */
export type FreezeControlMap = ReadonlyMap<string, FreezeControl>

/**
 * The gear as the CHECKPOINT stores it: `rows.freezeControl.val` is the unit's
 * internal state (`{control, audit, class}`) — the wire's resolved gear folds
 * from it, so `control` may legitimately be `null` (never set).
 */
interface CheckpointShape {
  readonly record?: { readonly rows?: CheckpointRows }
  readonly rows?: CheckpointRows
}

interface CheckpointRows {
  readonly freezeControl?: { readonly val?: { readonly control?: unknown } }
}

/** Per-file memo row: the (mtimeMs, size) stamp and the gear it proved. */
interface ControlStampRow {
  readonly stamp: string
  readonly control: FreezeControl | null
}

/** dir → file name → the last stamp this process proved (incremental re-read). */
const controlStamps = new Map<string, Map<string, ControlStampRow>>()

/** One checkpoint file's stored gear; a malformed/foreign file reads `null`. */
function gearOf(raw: string): FreezeControl | null {
  try {
    const parsed = JSON.parse(raw) as CheckpointShape
    const control = (parsed.record ?? parsed).rows?.freezeControl?.val?.control
    return control === 'human-thaw' || control === 'human-freeze' || control === 'auto' ? control : null
  } catch {
    return null
  }
}

/**
 * Read the FREEZE projection checkpoint mirror and map every session that
 * carries a stored gear — the derivation input for the archive default (§九②;
 * freeze-exit-fsm-1203 分期 3 三消费方改读, design §6.7.3). READ-ONLY:
 * dsh-task-fsm's freeze face writes these files, this plugin never writes them.
 *
 * Source (§6.7.3 终态): `<dsh-home>/storages/session_projcache/sessions/<id>.json`
 * → `record.rows.freezeControl.val` — the same projection `SessionSummary.
 * freezeControl` rides on `session/list`, read off disk exactly like
 * `dsh-session-revive/ask-pending` reads its own key. The cross-package read
 * of `$DSH_HOME/task-fsm-state.json` (record leg + session-scoped gear leg) is
 * DELETED (跨包读 FSM 文件的腿删除).
 *
 * Field mapping (逐条对 §6.7.3 + §6.2 缺省单源, ⛔ 本文件不自立缺省规则):
 *   · stored `'human-thaw' | 'human-freeze' | 'auto'` → in the map, that value;
 *   · stored `null` (never set), no `freezeControl` row, or one session file
 *     that cannot be read → the session stays ABSENT from the map, so
 *     `resolveManaged` falls through to its existing session-class leg — which
 *     resolves **identically** to §6.2 分档 over the shared triclass
 *     (human · unknown → `human-thaw` → non-managed; bot-boss/bot-worker →
 *     `auto` → managed; `IdentityClass` = the same three values), i.e. the
 *     同一缺省, reached through the caller rather than re-stated here;
 *   · the sessions directory missing (ENOENT) → EMPTY map = the old FSM-file
 *     ENOENT leg (plugin absent = no rows → session-class default);
 *   · any other directory read failure → `null` (fail-closed 保守: 读不到 →
 *     `resolveManaged` answers non-managed, 语义逐字不变).
 *
 * Freshness / cost: every call revalidates the directory itself
 * (`readdir` + `stat`, ~120ms warm, async — never a sync stall) and re-reads
 * ONLY the files whose mtime/size moved, so read-after-write stays immediate
 * exactly like the old single-file read (no TTL cache ⇒ no staleness window);
 * a file that vanishes mid-scan keeps its last proven value (fail-toward-known).
 * @param dshHome - the DSH home holding the projection cache.
 * @returns the session→stored-gear map, or null when the mirror is unreadable.
 */
export async function readFreezeControls(dshHome: string): Promise<FreezeControlMap | null> {
  const dir = join(dshHome, 'storages', 'session_projcache', 'sessions')
  let names: string[]
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort()
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return new Map()
    return null // directory unreadable → fail-closed, never a silent empty guess
  }
  const known = controlStamps.get(dir) ?? new Map<string, ControlStampRow>()
  const next = new Map<string, ControlStampRow>()
  const map = new Map<string, FreezeControl>()
  const remember = (name: string, row: ControlStampRow | undefined, id: string): void => {
    if (row === undefined) return
    next.set(name, row)
    if (row.control !== null) map.set(id, row.control)
  }
  for (const name of names) {
    const path = join(dir, name)
    const id = canonicalSessionId(name.slice(0, -'.json'.length))
    const previous = known.get(name)
    let stamp: string
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the directory walk IS the work unit: one bounded sequential read per call (1029 files) leaves the threadpool free for the host instead of queueing a thousand ops (session-files.ts walk precedent).
      const stats = await stat(path)
      stamp = `${stats.mtimeMs}/${stats.size}`
    } catch {
      // Vanished / metadata-unreadable between readdir and stat: keep the last
      // proven row (a deleted file drops out of `names` next pass anyway).
      remember(name, previous, id)
      continue
    }
    if (previous !== undefined && previous.stamp === stamp) {
      remember(name, previous, id) // unchanged checkpoint: no re-read
      continue
    }
    let raw: string
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- same walk discipline as above (sequential, threadpool-polite).
      raw = await readFile(path, 'utf8')
    } catch {
      // Unreadable NOW: keep the last proven value, and remember NOTHING new —
      // a transient failure is retried next pass instead of caching a miss.
      remember(name, previous, id)
      continue
    }
    remember(name, { stamp, control: gearOf(raw) }, id)
  }
  controlStamps.set(dir, next)
  return map
}
