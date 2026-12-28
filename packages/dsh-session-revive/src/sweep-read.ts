/**
 * The lean boot-sweep confirm read (甲 of boot-sweep-starve-1228): balance
 * one session's stored transcript into a {@link SweepScan} WITHOUT
 * materialising the event list.
 *
 * The array path (`readStoredEvents` → `scanOpenTurn`) full-decodes the
 * transcript, validates it, and freezes every event into retained objects —
 * the retention is what starved a 22,406-frame / 118MB transcript to a
 * measured 894s single read on a sick boot (1.7GB free, disk queue 17),
 * while the same bytes fold in ~4s when retention is not in the picture.
 * This read walks the multi-frame zstd, parses each line for validation,
 * folds the five event types the sweep actually balances, and retains
 * NOTHING between frames.
 *
 * Exactness contract: for the same bytes this returns exactly what
 * `scanOpenTurn(events)` returns — both drive the SAME fold state machine
 * (`createSweepFold` / `foldSweepEvent` / `sweepFoldScan` in `sweep.ts`),
 * pinned by the exactness tests in `sweep-read.spec.ts`.
 *
 * Fail-closed: a missing transcript, an undecodable frame, a corrupt line,
 * or an unsupported session-header version all THROW — the sweep logs
 * `boot-sweep-failed` for that session and never nudges it blind. The one
 * tolerated defect is the crash-torn final line (the process died
 * mid-append): the harness recovers complete records only, and so does
 * this read.
 * @module dsh-session-revive/sweep-read
 */

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { SESSION_FORMAT_VERSION, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createSweepFold, foldSweepEvent, sweepFoldScan, type SweepScan } from './sweep.ts'
import { locateTranscript } from './v2-transcript.ts'

/** zstd magic 28 B5 2F FD — the frame-boundary marker of the multi-frame walk. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Read and fold one transcript into a sweep scan, retaining nothing.
 * @param home - resolved DSH home (injectable for tests).
 * @param sessionId - canonical `session-<uuid>` id.
 * @param signal - disposal cancellation, checked between frames.
 * @returns the fold of every stored event, byte-identical to
 *   `scanOpenTurn(events)` over the same transcript.
 * @throws `transcript-not-found` when no transcript exists,
 *   `transcript-corrupt` on an undecodable frame or a bad line (anything
 *   but the crash-torn final line), `transcript-unsupported` on a session
 *   header whose version differs from {@link SESSION_FORMAT_VERSION}, and
 *   an `AbortError`-named error when the signal aborts between frames.
 */
export async function readSweepScan(
  home: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SweepScan> {
  const file = locateTranscript(home, sessionId)
  if (file === undefined) throw new Error(`transcript-not-found: ${sessionId}`)
  const bytes = readFileSync(file)
  const state = createSweepFold()
  let at = bytes.indexOf(ZSTD_MAGIC)
  if (at === -1) throw new Error(`transcript-corrupt: no zstd frame (${sessionId})`)
  while (at !== -1) {
    if (signal?.aborted === true) {
      const abort = new Error('sweep read aborted')
      abort.name = 'AbortError'
      throw abort
    }
    const next = bytes.indexOf(ZSTD_MAGIC, at + ZSTD_MAGIC.length)
    const end = next === -1 ? bytes.length : next
    let text: string
    try {
      text = zstdDecompressSync(bytes.subarray(at, end)).toString('utf8')
    } catch (error) {
      throw new Error(`transcript-corrupt: undecodable frame (${String(error).slice(0, 120)})`)
    }
    const finalFrame = next === -1
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line.length === 0) continue
      let event: unknown
      try {
        event = JSON.parse(line)
      } catch (error) {
        // The crash-torn tail: the process died mid-append, so the file's
        // LAST line can be a partial record — the harness recovers complete
        // records only, and so does this read. Every other bad line is
        // corruption and fails closed.
        if (finalFrame && !text.endsWith('\n') && i === lines.length - 1) continue
        throw new Error(`transcript-corrupt: line ${i} of ${sessionId}: ${String(error).slice(0, 120)}`)
      }
      if (typeof event !== 'object' || event === null) {
        throw new Error(`transcript-corrupt: line ${i} of ${sessionId}: not an event object`)
      }
      const typed = event as { type?: unknown; version?: unknown }
      if (typed.type === 'session' && typed.version !== SESSION_FORMAT_VERSION) {
        // The filename globs `session.v*`, so a legacy transcript must fail
        // here exactly where the harness's version gate refuses it: no
        // confirm, no nudge, a loud line.
        throw new Error(
          `transcript-unsupported: session header version ${String(typed.version)} (want ${SESSION_FORMAT_VERSION})`,
        )
      }
      foldSweepEvent(state, event as SessionEvent)
    }
    at = next
  }
  return sweepFoldScan(state)
}
