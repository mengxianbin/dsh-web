/**
 * Off-loop transcript taskRef grep (archive-stall-fix-1209 ②): the isolation
 * cell for the archive-verdict third source, leg 1 — same form as the
 * seal-compute-worker (seal-light-host-state-1109 实施护栏 ②): a
 * `worker_threads` script whose whole job is running the CPU-heavy part of
 * `transcriptTaskRef` OUTSIDE the Host's event loop: `readFileSync` +
 * multi-frame zstd `decodeBuffer` + concatenating the 7–24MB text (measured
 * 0.3–0.7s; the event-loop dump frame `decodeBuffer → transcriptTaskRef` is
 * the evidence this cell exists for).
 *
 * WHY A NEW FILE instead of reusing `seal-compute-worker` (both are the same
 * shape, but the seams differ): that cell's request is `{ id, dir, recheck }`
 * and its answer a full `SealCheckResult` produced by `analyzeSeal` — which
 * also runs the git probe面. The third source needs only decode + regex over
 * ONE already-resolved transcript file and answers `TaskRefEvidence | null`;
 * both in- and out-shapes differ, so sharing the cell would couple this gate
 * leg to the seal analysis. Same discipline as the precedent: one request per
 * spawned worker in production, a message-driven handler, and the handler
 * ALWAYS answers so the parent never waits on a silent worker.
 *
 * Protocol (structured clone both ways): parent posts `{ file: string }`,
 * this worker answers `{ result: TaskRefEvidence | null, saveHashes:
 * readonly string[] | null }` — `result: null` = the file could not be read
 * or decoded (fail-closed: the parent folds it to the third source's `null`
 * = unreadable → UNKNOWN), `saveHashes: null` = the decoded text carries no
 * usable `SAVE_STATUS=DONE` declaration ({@link declaredBatchOf}, the axis
 * primary source of seal-axis-marker-absorb-1216) — one decode answers both
 * legs so the four-tuple never pays the 0.3–0.7s zstd build twice. The
 * `TASK_REF_RE` 口径 is imported from archive-verdict so both third-source
 * legs grep with one byte-identical pattern (never a copy).
 * @module @linxin666/dsh-session-archive/host/transcript-taskref-worker
 */

import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { declaredBatchOf, TASK_REF_RE, type TaskRefEvidence } from './archive-verdict.ts'
import { decodeBuffer } from './seal.ts'

/** One request frame from the spawning parent. */
interface TranscriptTaskRefRequest {
  readonly file?: unknown
}

const port = parentPort

if (port !== null) {
  port.on('message', (raw: unknown) => {
    const request = (raw ?? {}) as TranscriptTaskRefRequest
    // Every exit answers: a missing/garbled file reads `null` (fail-closed,
    // verbatim with the old sync `readFileSync` catch), a clean read without
    // a hit reads `{ kind: 'none' }`, a hit reads `{ kind: 'found', taskRef }`.
    let result: TaskRefEvidence | null = null
    let saveHashes: readonly string[] | null = null
    if (typeof request.file === 'string') {
      try {
        const text = decodeBuffer(request.file, readFileSync(request.file))
        const hit = TASK_REF_RE.exec(text)
        result = hit === null ? { kind: 'none' } : { kind: 'found', taskRef: hit[0] }
        saveHashes = declaredBatchOf(text)
      } catch {
        result = null
      }
    }
    port.postMessage({ result, saveHashes })
  })
}
