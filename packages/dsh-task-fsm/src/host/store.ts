/**
 * File store for `~/.dsh/task-fsm-state.json` (§2.6 机器权威, 回执
 * `state-file-name`: flat single file, taskbot-state 同构, never a directory).
 * Every write is a full-document atomic rename (temp + rename) — a torn file
 * must never be what the host table-checks against. Fail-closed on parse:
 * a corrupt file refuses new transitions loudly (可用性评估 ④) instead of
 * being silently rebuilt empty over the machine authority.
 *
 * The read path memoizes on byte identity (resolve-property-recursion-1202
 * 设计 §6): identical bytes ⇒ identical `parseFsmFile` result ⇒ the full
 * schemastery walk is re-work. What is cached is the **normalized** document
 * (schema defaults filled, key order per schema) — `parseFsmFile` is not a pure
 * validator, and a hit hands every caller its own `structuredClone` so the
 * cache can never be mutated through a returned reference.
 *
 * The write path keeps that invariant alive across `save()`'s temp+rename
 * (fsm-route-perf-1202): the rename always produces a fresh inode/birthtime,
 * so the old code dropped the cache after every write — in production (a
 * ledger rewritten on every FSM transition) the hit rate collapsed to zero
 * and every read re-paid the full walk (measured 3045 ms median on the
 * 965 kB / 283-task ledger, 2026-12-10). `save()` now validates the document
 * **once, before the bytes land**, then writes the new fingerprint back with
 * the normalized result, so the next `load()` hits. Fail-closed is untouched
 * and tightened: a failed validation never lands on disk (it used to land and
 * blow up on the next read), a corrupt ledger keeps throwing on every read,
 * and a hit always returns exactly what a cold re-validation of those bytes
 * would (`cachedFile === parseFsmFile(bytes)`).
 *
 * fsm-write-validate-1211: that write-time validation used to be a full
 * recursive walk too — 2983–3045 ms median on the production ledger
 * (2026-12-11, `.tmp/bench-write.ts`), long enough for the event-loop sampler
 * to dump it as a ≥2000 ms stall on every save. `save()` now runs the
 * **segmented** walk over a content-keyed per-record memo: unchanged segments
 * come back from the previous generation, only what actually changed re-runs
 * its schema, and anything the segmented walk cannot answer falls back to the
 * full `parseFsmFile`. ⛔ Not `ce7543517`'s inode/birthtime fingerprint — that
 * key was rewritten by `temp+rename` on every write and therefore never hit;
 * this memo keys on segment **content** and is fed by the write itself.
 * @module @linxin666/dsh-task-fsm/host/store
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createFsmSegmentMemo,
  emptyFsmFile,
  parseFsmFileSegmented,
  type FsmFile,
  type FsmSegmentMemo,
} from '../core/schema.ts'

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
   * from `#usage-profile-cache-1201`). `miss` = full `parseFsmFile` runs on the
   * read path, `hit` = reads served from byte-identical bytes. The write-path
   * validation inside `save()` is deliberately **not** counted here: these
   * counters answer "did this `load()` re-validate?", and `fsm-route-perf-1202`
   * 判据 2 pins the post-save read as a `hit`. Counters are observability
   * only: they never change what `load()` returns or throws.
   */
  readonly stats = { hit: 0, miss: 0 }

  /**
   * Write-path segmented-validation counters (fsm-write-validate-1211 机检钩子).
   *
   * `fast` = `save()` answered from the segment memo, `fallback` = it fell back
   * to the full `parseFsmFile` walk, `revalidated` = segments that actually ran
   * their schema (a single-record transition should read `fast` up, `fallback`
   * flat at 0, `revalidated` ≈ 1–2 per save). Observability only — exactly like
   * `stats`, these never change what `save()` returns or throws. Kept **off**
   * `stats` on purpose: `stats`'s `{hit, miss}` shape is pinned by
   * `store-cache.spec.ts` and is the read-path contract.
   */
  get writeStats(): FsmSegmentMemo['stats'] {
    return this.memo.stats
  }

  /**
   * Content-keyed per-record/scope validation memo that lets `save()` skip the
   * full-document walk for every segment that did not change. Owned by this
   * instance; read and rebuilt by `parseFsmFileSegmented`.
   * ⛔ Not `ce7543517`'s inode/birthtime fingerprint (that one never hit —
   * `temp+rename` changes them on every write); see `FsmSegmentMemo`.
   */
  private readonly memo: FsmSegmentMemo = createFsmSegmentMemo()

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
    // A cold read is also the write path's **memo seeding** step
    // (fsm-write-validate-1211): with an empty memo this costs exactly what
    // `parseFsmFile` cost, and it leaves every segment keyed and normalized —
    // without it the *first* `save()` after a restart would re-validate the
    // whole ledger again (~3.4 s) and the sampler would still dump it.
    const file = parseFsmFileSegmented(parsed, this.memo)
    // 分期 3：A案 load-time 搬迁（`migrateSessionScopedControls`）已退役 ——
    // 档位活值单源在会话侧，老账（顶层档位键 + 记录侧残值）由启动一次性迁移
    // `FreezeSide.migrateLegacyLedger` 处理（半败不半清，失败留文件下轮重试）。
    // 解析层对未知顶层键原样透传，老账的档位键因此照常读得到。
    const memoKey = key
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
    // `file`'s task/scope objects are memo owned (they are shared with the
    // write-path segment memo) — hand the caller its own copy, exactly as a
    // hit does, so a mutating read can never reach through into the memo.
    return structuredClone(file)
  }

  /**
   * Atomic full-document write (unique temp file + rename).
   *
   * The document is validated **once, here, before the bytes land**
   * (fsm-route-perf-1202): the write is what changes the ledger, so this is
   * the one unavoidable validation — paying it at the write is what lets the
   * next `load()` hit instead of re-validating (the old `dropCache()` after
   * rename made every write invalidate → production hit rate → 0). A failed
   * validation throws **before** `writeFileSync`, so a bad document never
   * lands on the machine authority (fail-closed, tighter than before: it
   * used to land and blow up on the next read).
   *
   * fsm-write-validate-1211: that validation is now the **segmented** walk —
   * only the task/scope segments whose content actually changed re-run their
   * schema, so a one-record transition stops paying for all ~283 of them
   * (full walk measured 2983–3045 ms median on the production ledger vs a
   * target of <1000 ms). Semantics are unchanged: `parseFsmFileSegmented`
   * falls back to the full `parseFsmFile` whenever it cannot answer, and the
   * invariant `cachedFile === parseFsmFile(bytes)` still holds (pinned by
   * `store-cache.spec.ts`).
   * @param file - the document to persist; callers hand in the document they
   *   just mutated out of `load()`/`update()`, i.e. a schema-valid baseline.
   * @throws when the document violates the schema or the semantic checks —
   *   loud, and the on-disk ledger stays exactly as it was.
   */
  save(file: FsmFile): void {
    const dir = dirname(this.path)
    mkdirSync(dir, { recursive: true })
    const str = JSON.stringify(file, null, 1)
    // Validate the very bytes about to be written, and keep the *normalized*
    // result: `cachedFile` must equal `parseFsmFile(bytes)` (the memoization
    // invariant), which is what a cold reader would get from these bytes.
    const normalized = parseFsmFileSegmented(JSON.parse(str), this.memo)
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, str, 'utf8')
    renameSync(temp, this.path)
    // The rename produced a fresh inode + birthtime — write the new
    // fingerprint back together with the just-validated document, so the next
    // `load()` sees byte-identical-by-our-own-hand bytes and hits. If the
    // post-rename stat is unavailable, drop the cache: the next read takes
    // the strict path rather than guess.
    const key = this.fingerprint()
    if (key === null) {
      this.dropCache()
      return
    }
    try {
      this.cachedFile = structuredClone(normalized)
      this.cachedKey = key
    } catch {
      this.dropCache()
    }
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
