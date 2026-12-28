/**
 * The boot-sweep confirm cache (乙 of boot-sweep-starve-1228): the
 * independent file `<dsh-home>/sweep-confirm-state.json` that remembers one
 * confirmed {@link SweepScan} per session under the transcript's PRE-read
 * revision (`size:mtimeMs`).
 *
 * Why it exists: a post-restart sweep re-reads every candidate transcript
 * from disk — the exact cost that starved boot (甲 removes the retention
 * multiplier, 乙 removes the repeat entirely on an untouched transcript:
 * restart #2 serves restart #1's confirm and the read loop runs at stat
 * speed for those sessions).
 *
 * Revision discipline (the stale-fold guard): `revision()` is captured
 * BEFORE the confirm read and `remember()` stamps exactly that value, so
 * bytes appended while the read was in flight make the next `lookup()`
 * mismatch and fall back to a fresh read — a cached scan can never be
 * older than the bytes it claims to fold.
 *
 * Fail-open by contract (the opposite of the pending ledger, deliberately):
 * a missing, corrupt or malformed cache entry degrades to a fresh read —
 * the worst case costs time, never correctness — while the READ itself
 * stays fail-closed in `sweep-read.ts`. A cache write fault is swallowed
 * the same way (`RevivePendingWriter`'s best-effort rule): the next boot
 * simply reads again.
 * @module dsh-session-revive/sweep-confirm
 */

import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome } from './dsh-home.ts'
import type { SweepConfirmCache, SweepScan } from './sweep.ts'
import { locateTranscript } from './v2-transcript.ts'

/** Ledger filename under the DSH home. */
export const SWEEP_CONFIRM_FILE = 'sweep-confirm-state.json'

/**
 * Entry bound: the file stays finite no matter how many sessions the sweep
 * has ever confirmed. Over the bound the oldest-inserted entries drop first
 * (a cache eviction costs one fresh read — never a wrong scan).
 */
export const SWEEP_CONFIRM_MAX_SESSIONS = 512

/** One remembered confirm: the scan plus the pre-read revision it was folded from. */
interface SweepConfirmRecord {
  readonly rev: string
  readonly scan: SweepScan
  readonly at: number
}

function atomicWrite(path: string, payload: string): void {
  const temp = `${path}.tmp`
  writeFileSync(temp, payload, 'utf8')
  renameSync(temp, path)
}

/**
 * Validate one cached scan field by field (the `parseEntry` house pattern):
 * anything malformed returns null and the ENTRY drops — never a guessed scan.
 * @param value - the raw `scan` field from the file.
 * @returns the scan, or null when any field is wrong.
 */
function parseScan(value: unknown): SweepScan | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.open !== 'boolean') return null
  const scan: SweepScan = { open: raw.open }
  if (raw.contextTokens !== undefined) {
    if (typeof raw.contextTokens !== 'number' || !Number.isFinite(raw.contextTokens)) return null
    scan.contextTokens = raw.contextTokens
  }
  if (raw.route !== undefined) {
    if (typeof raw.route !== 'object' || raw.route === null) return null
    const route = raw.route as Record<string, unknown>
    if (typeof route.provider !== 'string') return null
    if (route.model !== undefined && typeof route.model !== 'string') return null
    scan.route = { provider: route.provider, ...(route.model === undefined ? {} : { model: route.model }) }
  }
  if (raw.lastError !== undefined) {
    if (typeof raw.lastError !== 'object' || raw.lastError === null) return null
    const tail = raw.lastError as Record<string, unknown>
    if (typeof tail.code !== 'string' || typeof tail.message !== 'string') return null
    scan.lastError = { code: tail.code, message: tail.message }
  }
  if (raw.interruptedTail !== undefined) {
    if (raw.interruptedTail !== true) return null
    scan.interruptedTail = true
  }
  return scan
}

/**
 * The confirm cache face ({@link SweepConfirmCache}): lazy-loaded once per
 * process, last-wins per session, best-effort writes, corruption-tolerant
 * reads (any bad record drops that record only).
 */
export class SweepConfirmStore implements SweepConfirmCache {
  private readonly home: string
  private readonly path: string
  private readonly sessions = new Map<string, SweepConfirmRecord>()
  private loaded = false

  /**
   * @param options - `home` locates the transcripts and defaults to the
   *   resolved DSH home; `path` overrides the ledger file (tests).
   */
  constructor(options: { home?: string; path?: string } = {}) {
    this.home = options.home ?? dshHome()
    this.path = options.path ?? join(this.home, SWEEP_CONFIRM_FILE)
  }

  /** Load the ledger once; any unreadable/corrupt shape = an empty cache (fail-open). */
  private load(): void {
    if (this.loaded) return
    this.loaded = true
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      return // missing or unreadable: first boot, or degrade to fresh reads
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return // corrupt ledger: fresh reads, never a guessed scan
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const sessions = (parsed as { sessions?: unknown }).sessions
    if (typeof sessions !== 'object' || sessions === null || Array.isArray(sessions)) return
    for (const [sessionId, value] of Object.entries(sessions)) {
      const record = parseRecord(value)
      if (record !== null) this.sessions.set(sessionId, record)
    }
  }

  /** statSync best-effort: a missing/unreadable transcript is simply "no revision". */
  revision(sessionId: string): string | undefined {
    try {
      const file = locateTranscript(this.home, sessionId)
      if (file === undefined) return undefined
      const stat = statSync(file)
      return `${stat.size}:${stat.mtimeMs}`
    } catch {
      return undefined
    }
  }

  lookup(sessionId: string): SweepScan | undefined {
    this.load()
    const record = this.sessions.get(sessionId)
    if (record === undefined) return undefined
    const rev = this.revision(sessionId)
    if (rev === undefined || record.rev !== rev) return undefined
    return record.scan
  }

  remember(sessionId: string, revision: string, scan: SweepScan, at: number): void {
    this.load()
    try {
      this.sessions.set(sessionId, { rev: revision, scan, at })
      while (this.sessions.size > SWEEP_CONFIRM_MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value
        if (oldest === undefined || oldest === sessionId) break
        this.sessions.delete(oldest)
      }
      const sessions: Record<string, SweepConfirmRecord> = {}
      for (const [id, record] of this.sessions) sessions[id] = record
      atomicWrite(this.path, `${JSON.stringify({ version: 1, sessions })}\n`)
    } catch {
      // Best-effort (module doc): a write fault costs the next boot one
      // fresh read — it must never break the sweep that triggered it.
    }
  }
}

/** One entry's validation: any malformed field drops just that record. */
function parseRecord(value: unknown): SweepConfirmRecord | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.rev !== 'string' || raw.rev.length === 0) return null
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null
  const scan = parseScan(raw.scan)
  if (scan === null) return null
  return { rev: raw.rev, scan, at: raw.at }
}
