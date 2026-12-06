/**
 * §6.3 唤醒对账 (freeze-reclaim-design-1127 Phase 1): the revive gate's
 * synchronous view of the FROZEN sessions. A frozen/locked session must never
 * be auto-woken — the observed failure this seals is the revive-vs-freeze
 * conflict (evidence 4: a frozen row kept running).
 *
 * Data source (freeze-exit-fsm-1203 分期 3, design §6.7.3 终态): the freeze
 * projection checkpoint mirror on disk —
 * `<dsh-home>/storages/session_projcache/sessions/<id>.json` →
 * `record.rows.frozen.val` — the same projection `SessionSummary.frozen`
 * rides on `session/list`, read off disk exactly like this package's
 * `ask-pending` reader reads its own key (先例同式: sync read + 1s TTL +
 * fail-open). The cross-package read of `$DSH_HOME/task-fsm-state.json`
 * (`record.session.mode`) is DELETED (跨包读 FSM 文件的腿删除).
 *
 * Design notes:
 *   - synchronous on purpose: the v2 machine's gates are sync, so the reader
 *     scans at gate time behind a short TTL cache — one directory
 *     revalidation per TTL window, zero new timers, zero polling;
 *   - fail-open: an unreadable directory (the whole authority gone) reads as
 *     "nothing frozen" — availability first, mirroring the task-fsm watcher's
 *     own fail-open, and one session file that cannot be read keeps its LAST
 *     proven value (a half-torn mirror never unfreezes anything);
 *   - 1029 checkpoints / 14MB on the production box (2026-12-04 实测: cold
 *     full read ≈ 3.1s, warm ≈ 0.45s, warm stat-all ≈ 87ms) ⇒ every TTL
 *     window only revalidates `readdir` + `stat` (~100ms) and re-reads the
 *     files whose mtime/size moved, and construction kicks an ASYNC prewarm
 *     scan so the first sync gate call usually never pays the cold read;
 *   - zero new timers: the reader is pulled at gate time only (the prewarm is
 *     a one-shot promise, not a cadence).
 * @module dsh-session-revive/fsm-frozen
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome } from './dsh-home.ts'

/** Gate-time re-read ceiling: a burst of gate calls shares one scan. */
const TTL_MS = 1_000

/** One checkpoint file's proven row: the (mtimeMs, size) stamp + its verdict. */
interface StampRow {
  readonly stamp: string
  /** This session's frozen verdict: `true` = `frozen` or `locked` in the row. */
  readonly frozen: boolean
}

/** One scan's answer: the id set (both id spellings) it could prove. */
type FrozenScan = ReadonlySet<string>

interface ProjectionRoot {
  readonly record?: { readonly rows?: ProjectionRows }
  readonly rows?: ProjectionRows
}

interface ProjectionRows {
  readonly frozen?: { readonly val?: unknown }
}

/** Both id spellings one checkpoint answers to (canonical first). */
function spellings(stem: string): readonly string[] {
  const canonical = stem.startsWith('session-') ? stem : `session-${stem}`
  const bare = canonical.slice('session-'.length)
  return bare === canonical ? [canonical] : [canonical, bare]
}

function jsonNames(names: readonly string[]): string[] {
  return names.filter((name) => name.endsWith('.json')).sort()
}

/** One checkpoint file's frozen verdict: `true` only for `frozen` / `locked`. */
function frozenOf(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as ProjectionRoot
    const value = (parsed.record ?? parsed).rows?.frozen?.val
    if (typeof value !== 'object' || value === null) return false
    const mode = (value as { mode?: unknown }).mode
    return mode === 'frozen' || mode === 'locked'
  } catch {
    return false
  }
}

function stampOf(stats: { mtimeMs: number; size: number }): string {
  return `${stats.mtimeMs}/${stats.size}`
}

/**
 * Build the frozen-set reader the machine gates call.
 * @param options - test seams: explicit checkpoint directory and clock.
 * @returns a sync source of the session ids currently frozen or locked.
 */
export function makeFrozenSetReader(
  options: { dir?: string; now?: () => number } = {},
): () => ReadonlySet<string> {
  const dir = options.dir ?? join(dshHome(), 'storages', 'session_projcache', 'sessions')
  const now = options.now ?? (() => Date.now())
  /** Last proven rows by file name (incremental re-read; undefined = cold). */
  let rows: Map<string, StampRow> | undefined
  /** The served snapshot and when it was produced (TTL window). */
  let snapshot: { at: number; set: FrozenScan } | undefined

  /** Assemble one scan's set from `names` + the rows this scan proved. */
  const assemble = (names: readonly string[], proven: ReadonlyMap<string, StampRow>): FrozenScan => {
    const set = new Set<string>()
    for (const name of names) {
      const row = proven.get(name)
      if (row?.frozen !== true) continue
      for (const id of spellings(name.slice(0, -'.json'.length))) set.add(id)
    }
    return set
  }

  /**
   * Async prewarm (availability, 2026-12-04 实测): a cold full scan costs
   * seconds of SYNC work, which is exactly what a gate must never pay at
   * boot. One background pass fills `rows` so the first gate call only pays
   * `readdir` + `stat`; a sync scan that starts first wins (this result is
   * dropped, never merged, so a file created in between is never lost).
   */
  const prewarm = async (): Promise<void> => {
    try {
      const names = jsonNames(await readdir(dir))
      const built = new Map<string, StampRow>()
      for (let i = 0; i < names.length; i += 64) {
        const chunk = names.slice(i, i + 64)
        // oxlint-disable-next-line eslint/no-await-in-loop -- warm-up walks in 64-file batches: bounded concurrency that never floods the threadpool (and the batch boundary is where a sync scan that won the race drops our result).
        const proven = await Promise.all(chunk.map(async (name) => {
          try {
            const path = join(dir, name)
            const stamp = stampOf(await stat(path))
            return [name, { stamp, frozen: frozenOf(await readFile(path, 'utf8')) }] as const
          } catch {
            return undefined // transient miss: the sync scan owns this file
          }
        }))
        for (const row of proven) if (row !== undefined) built.set(row[0], row[1])
        if (rows !== undefined) return // a sync scan already landed; drop ours
      }
      if (rows !== undefined) return
      rows = built
      snapshot = { at: now(), set: assemble(names, built) }
    } catch {
      // Absent / unreadable directory: the sync path owns the fail-open answer.
    }
  }

  /** One sync revalidation: `readdir` + `stat`, reading only what moved. */
  const scanSync = (at: number): FrozenScan => {
    let names: string[]
    try {
      names = jsonNames(readdirSync(dir))
    } catch {
      // Whole authority unreadable → fail-open: nothing frozen (语义逐字不变).
      snapshot = { at, set: new Set<string>() }
      return snapshot.set
    }
    const previous = rows
    const proven = new Map<string, StampRow>()
    for (const name of names) {
      const path = join(dir, name)
      const known = previous?.get(name)
      let stamp: string
      try {
        stamp = stampOf(statSync(path))
      } catch {
        if (known !== undefined) proven.set(name, known) // vanished mid-scan: keep the last verdict
        continue
      }
      if (known !== undefined && known.stamp === stamp) {
        proven.set(name, known)
        continue
      }
      try {
        proven.set(name, { stamp, frozen: frozenOf(readFileSync(path, 'utf8')) })
      } catch {
        if (known !== undefined) proven.set(name, known)
        // else: never read → contributes nothing (未证冻 = 没冻着), retried next window
      }
    }
    rows = proven
    const set = assemble(names, proven)
    snapshot = { at, set }
    return set
  }

  // One background warm-up pass (never a cadence; see `prewarm`).
  void prewarm()

  return (): FrozenScan => {
    const at = now()
    const cached = snapshot
    if (cached !== undefined && at - cached.at < TTL_MS) return cached.set
    return scanSync(at)
  }
}
