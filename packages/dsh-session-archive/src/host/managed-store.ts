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
 * FSM state reads `null` and the derivation likewise refuses to guess — an
 * automated archive refuses rather than guessing, so a broken store can never
 * cause a mis-archive (等人工, not 误归档).
 * @module @linxin666/dsh-session-archive/host/managed-store
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IdentityClass } from './identity.ts'
import { writeJsonAtomic } from './ledger.ts'
import { fsmStatePath } from './reconcile.ts'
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
 * no-record fallback.
 *   · `human-thaw` / `human-freeze` → non-managed (人解/人冻 = 人工领地,
 *     机器连归档都不动);
 *   · `auto` — including a record that carries no control field (the FSM
 *     schema default) — → managed (托管 → 自动归档);
 *   · `null` (FSM state unreadable) → non-managed: fail-closed, the
 *     derivation refuses to guess (读不到 = 保守, 自动化宁可不归档);
 *   · `undefined` (no FSM record names this session) → the session-type
 *     default (fail-safe, unchanged): `human`/unrecorded → non-managed so
 *     automation never sweeps an unclassified session, `bot-*` → managed.
 * @param sessionClass - the target's identity class; `undefined` = unrecorded.
 * @param freezeControl - the session's freeze control; `null` = FSM unreadable; absent = no FSM record.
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
 * @param freezeControls - the FSM freeze-control map (`readFreezeControls`);
 *   `null` = FSM unreadable (fail-closed non-managed), absent = derivation not
 *   consulted (session-class default — the pre-rework behaviour).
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

/** One session's freeze control as dsh-task-fsm records it (§6.4 三态). */
export type FreezeControl = 'human-thaw' | 'human-freeze' | 'auto'

/** Canonical session id → freeze control (one entry per session-bound FSM record). */
export type FreezeControlMap = ReadonlyMap<string, FreezeControl>

/**
 * Read `$DSH_HOME/task-fsm-state.json` and map every session to its freeze
 * control — the derivation input for the archive default (§九②). READ-ONLY:
 * dsh-task-fsm owns that file (先例 = reconcile.ts `fsmStatePath` /
 * `readFsmDoneRows`); this plugin never writes it. Two legs, **会话维度单源
 * 覆盖记录维度**（freeze-gear-placement-1203 A案 cutover）:
 *   · `file.sessionControls[session.id]` — 活值（迁移来的记录侧值 + 无记录会话
 *     行上人改的档），按会话 id 键、最后写入者胜；
 *   · record `session.id → freezeControl` — cutover 前的旧脸，未迁移的账照旧
 *     推导（双态兼容，与落地知会给 session-ae71cbf5 的读法同式）。A record without a
 *     `freezeControl` field reads as `auto` (the FSM schema default).
 *
 * Fail-safe / fail-closed split (可用性门 ④):
 *   · ENOENT → EMPTY map — the FSM plugin may simply be off; every session
 *     then falls back to its session-class default (no aggressive guess);
 *   · any other read/parse failure → `null` — the derivation refuses to
 *     guess and consumers fold it to non-managed (读不到 = 保守).
 * @param dshHome - the DSH home holding the FSM state file.
 * @returns the session→control map, or null when the file could not be read.
 */
export async function readFreezeControls(dshHome: string): Promise<FreezeControlMap | null> {
  let raw: string
  try {
    raw = await readFile(fsmStatePath(dshHome), 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return new Map()
    return null
  }
  try {
    const parsed = JSON.parse(raw) as { tasks?: unknown; sessionControls?: unknown }
    const tasks = typeof parsed === 'object' && parsed !== null && typeof parsed.tasks === 'object' && parsed.tasks !== null
      ? parsed.tasks as Record<string, unknown>
      : null
    if (tasks === null) return null // malformed authority → fail-closed, never a silent empty guess
    const map = new Map<string, FreezeControl>()
    for (const record of Object.values(tasks)) {
      if (typeof record !== 'object' || record === null) continue
      const session = (record as { session?: unknown }).session
      const rawId = typeof session === 'object' && session !== null ? (session as { id?: unknown }).id : undefined
      if (typeof rawId !== 'string') continue
      const id = rawId.trim()
      if (id === '' || id === 'session-') continue // session-less record: no row to derive for
      const control = (record as { freezeControl?: unknown }).freezeControl
      map.set(canonicalSessionId(id), control === 'human-thaw' || control === 'human-freeze' ? control : 'auto')
    }
    // A案会话维度腿（freeze-gear-placement-1203）：`sessionControls` 逐条覆盖，
    // 会话维度单源最后写者胜 —— cutover 后记录侧字段已被迁移清除（上面 record
    // 腿读出的全是 `auto` 兜底），活值与「无记录会话行上人改的档」都只在这里；
    // 坏形容器照旧 fail-closed（与 tasks 容器同纪律）。
    const sessionControls = parsed.sessionControls
    if (sessionControls !== undefined && sessionControls !== null) {
      if (typeof sessionControls !== 'object' || Array.isArray(sessionControls)) return null
      for (const [rawKey, entry] of Object.entries(sessionControls as Record<string, unknown>)) {
        if (typeof entry !== 'object' || entry === null) return null
        const control = (entry as { freezeControl?: unknown }).freezeControl
        map.set(canonicalSessionId(rawKey), control === 'human-thaw' || control === 'human-freeze' ? control : 'auto')
      }
    }
    return map
  } catch {
    return null // unparseable → fail-closed (读不到 = 保守)
  }
}
