/**
 * File store for `~/.dsh/task-fsm-state.json` (§2.6 机器权威, 回执
 * `state-file-name`: flat single file, taskbot-state 同构, never a directory).
 * Every write is a full-document atomic rename (temp + rename) — a torn file
 * must never be what the host table-checks against. Fail-closed on parse:
 * a corrupt file refuses new transitions loudly (可用性评估 ④) instead of
 * being silently rebuilt empty over the machine authority.
 *
 * The read path memoizes on byte identity (resolve-property-recursion-1202
 * 设计 §6): identical bytes ⇒ identical `parseFsmFile` result ⇒ the ~440 ms
 * schemastery walk is re-work. What is cached is the **normalized** document
 * (schema defaults filled, key order per schema) — `parseFsmFile` is not a pure
 * validator, and a hit hands every caller its own `structuredClone` so the
 * cache can never be mutated through a returned reference. Fail-closed is
 * untouched: a failed validation is never cached, so a corrupt ledger keeps
 * throwing on every read, and `save()`'s temp+rename always changes the
 * fingerprint.
 * @module @linxin666/dsh-task-fsm/host/store
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { emptyFsmFile, migrateSessionScopedControls, parseFsmFile, type FsmFile } from '../core/schema.ts'

/** The state file lives flat under the DSH home (回执 state-file-name). */
export function defaultFsmPath(dshHome: string): string {
  return join(dshHome, 'task-fsm-state.json')
}

/**
 * Byte identity of the ledger. Equal keys ⇒ equal bytes ⇒ `parseFsmFile`
 * would return exactly what it returned last time. `ino` + `birthtimeNs`
 * cover `save()`'s temp+rename (always a fresh file); `mtimeNs` + `size`
 * cover an in-place rewrite by another process.
 */
interface FileFingerprint {
  dev: bigint
  ino: bigint
  size: bigint
  mtimeNs: bigint
  birthtimeNs: bigint
}

function sameFile(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.birthtimeNs === b.birthtimeNs
}

export class FsmStore {
  readonly path: string

  /**
   * Machine-checkable memoization counters (机检钩子, 先例 = `profileCacheStats`
   * from `#usage-profile-cache-1201`). `miss` = full `parseFsmFile` runs,
   * `hit` = reads served from byte-identical bytes. Counters are observability
   * only: they never change what `load()` returns or throws.
   */
  readonly stats = { hit: 0, miss: 0 }

  /** Normalized document for the last fully validated read; never handed out. */
  private cachedFile: FsmFile | null = null
  private cachedKey: FileFingerprint | null = null

  constructor(path: string) {
    this.path = path
  }

  /** Best-effort stat; `null` means "no usable key", never "no file". */
  private fingerprint(): FileFingerprint | null {
    try {
      const st = statSync(this.path, { bigint: true })
      return {
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeNs: st.mtimeNs,
        birthtimeNs: st.birthtimeNs,
      }
    } catch {
      // A racing unlink/rename is not a decision: fall through to the read
      // path, which reproduces the pre-cache behaviour (throws or empty doc).
      return null
    }
  }

  private dropCache(): void {
    this.cachedFile = null
    this.cachedKey = null
  }

  /**
   * Load the file; an absent file yields an empty document (first run),
   * a present-but-corrupt file THROWS (fail-closed: never silently reset
   * the machine authority).
   */
  load(): FsmFile {
    if (!existsSync(this.path)) {
      this.dropCache()
      return emptyFsmFile()
    }
    const key = this.fingerprint()
    if (key !== null && this.cachedKey !== null && this.cachedFile !== null && sameFile(key, this.cachedKey)) {
      try {
        // Byte-identical ledger: re-running `parseFsmFile` cannot produce a
        // different answer, so the ~440 ms schemastery walk is skipped. The
        // copy is load-bearing — callers mutate what they are handed, and the
        // cached object must survive that untouched.
        const fresh = structuredClone(this.cachedFile)
        this.stats.hit += 1
        return fresh
      } catch {
        // Unreachable for plain JSON data. If it ever happens, drop the cache
        // and take the strict path rather than guess.
        this.dropCache()
      }
    }
    const raw = readFileSync(this.path, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`task-fsm-state.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`, { cause: error })
    }
    const file = parseFsmFile(parsed)
    // A案 cutover (freeze-gear-placement-1203): the first load after deploy
    // migrates record-level control state into the session-scoped map and
    // persists the cleanup —— 单源落定（记录侧字段必须停止存在，验收反例禁
    // 两本账）。A failed persist never breaks the read face: the in-memory
    // document is already migrated, and the next load retries the cleanup.
    let memoKey = key
    if (migrateSessionScopedControls(file).changed) {
      try {
        this.save(file)
        memoKey = this.fingerprint() // migration rewrote the file: re-key the memo
      } catch (error) {
        console.warn(`[task-fsm] session-control migration persist failed (retried next load): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Only a fully validated document may be memoized, and only as an
    // independent copy. A throw above leaves the cache empty, so a corrupt
    // ledger keeps failing loudly on every read.
    if (memoKey !== null) {
      try {
        this.cachedFile = structuredClone(file)
        this.cachedKey = memoKey
      } catch {
        this.dropCache()
      }
    }
    this.stats.miss += 1
    return file
  }

  /** Atomic full-document write (unique temp file + rename). */
  save(file: FsmFile): void {
    const dir = dirname(this.path)
    mkdirSync(dir, { recursive: true })
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, JSON.stringify(file, null, 1), 'utf8')
    renameSync(temp, this.path)
    // The rename replaced the file (new inode + birthtime), so the next
    // `load()` sees a different fingerprint and re-validates. Drop the stale
    // bytes anyway: keeping them would only ever be dead weight.
    this.dropCache()
  }

  /**
   * Load → mutate → save under one synchronous critical section (the host
   * event loop serializes route handlers, so read-modify-write is atomic
   * within a process).
   * @param mutate - receives the loaded file, returns the result to hand back.
   * @returns whatever `mutate` returned.
   */
  update<T>(mutate: (file: FsmFile) => T): T {
    const file = this.load()
    const result = mutate(file)
    this.save(file)
    return result
  }
}
