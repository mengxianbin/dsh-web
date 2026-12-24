/**
 * Boot slack: the startup grace window, the slice clock, and the boot-trace
 * append — the three levers restart-frame-lag pulls to keep the event loop
 * responsive during a restart's cold-read storm.
 *
 * - Grace window: background boot passes (class backfill chain, revive
 *   seeding, boot sweep) start only after `DSH_BOOT_GRACE_MS` (default 8000)
 *   from process start, so the port, first paint, and user-facing queries are
 *   served before the storm begins. The deadline derives from process uptime,
 *   so every bundle copy of this module computes the SAME instant without
 *   shared state.
 * - Slice clock: a loop of per-session units calls the tick before each unit;
 *   once the slice budget (10ms) is spent the tick hands the loop a REAL
 *   timer gap (30ms) — not setImmediate, which never drops elu — so frames and
 *   I/O get the loop back between units. Units themselves are untouched: zero
 *   contract change, the pass just interleaves with gaps.
 * - bootTrace: one JSON line per labelled boot span into
 *   `$DSH_HOME/boot-trace.jsonl` — the post-restart attribution read that
 *   says which reader cost what, including the single biggest unit (the
 *   metric that decides whether the B批 intra-unit slicing is needed).
 *   Tracing is observational: a write failure is swallowed.
 *
 * @module dsh-web-shared/host/boot-slack
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Slice budget: milliseconds of continuous unit work before a real gap. */
export const SLICE_BUDGET_MS = 10

/** Slice gap: milliseconds of timer gap handed to the loop between slices. */
export const SLICE_GAP_MS = 30

/** Grace window length after process start; 0 opens immediately. */
const GRACE_MS = (() => {
  const raw = Number(process.env.DSH_BOOT_GRACE_MS ?? '')
  return Number.isFinite(raw) && raw >= 0 ? raw : 8000
})()

/** Process start instant (wall clock), derived from uptime once per copy. */
const BOOT_AT = Date.now() - Math.round(process.uptime() * 1000)

/** Milliseconds left in the grace window (0 once the window has opened). */
export function graceRemainingMs(): number {
  return Math.max(0, BOOT_AT + GRACE_MS - Date.now())
}

/**
 * Run `task` after the grace window opens; the result passes through.
 * @param task - deferred work. Background boot passes only — a user-facing
 *   query path stays immediate and is traced, never delayed.
 */
export async function afterGrace<T>(task: () => Promise<T> | T): Promise<T> {
  const wait = graceRemainingMs()
  if (wait > 0) await new Promise<void>(resolve => { setTimeout(resolve, wait) })
  return task()
}

/**
 * One slice clock for a unit loop: call `tick()` before each unit; once the
 * slice budget is spent the tick yields a REAL timer gap and restarts the
 * slice. Fast loops never gap; a heavy unit is followed by a gap on the next
 * tick. `continue`-style early returns are safe: the tick sits at the top of
 * the loop and runs on every iteration.
 * @param budgetMs - continuous work budget before a gap.
 * @param gapMs - length of the timer gap.
 * @returns the tick to await before each unit.
 */
export function makeSliceClock(budgetMs: number = SLICE_BUDGET_MS, gapMs: number = SLICE_GAP_MS): () => Promise<void> {
  let sliceStart = Date.now()
  return async function tick(): Promise<void> {
    if (Date.now() - sliceStart < budgetMs) return
    await new Promise<void>(resolve => { setTimeout(resolve, gapMs) })
    sliceStart = Date.now()
  }
}

/**
 * Resolve the trace file: `DSH_HOME` wins, platform home follows. Inlined on
 * purpose — the module must resolve identically in `shared/host/` and in every
 * generated package copy, so it carries no relative import (the family's
 * `resolveDshHome` minus `~` expansion, which the host's absolute env form
 * never uses).
 * @returns absolute path of the boot-trace JSONL file.
 */
function traceFile(): string {
  const raw = process.env.DSH_HOME
  const home = raw !== undefined && raw.trim() !== '' ? raw.trim() : join(homedir(), '.dsh')
  return join(home, 'boot-trace.jsonl')
}

/**
 * Append one boot-trace line for a labelled span.
 * @param label - reader label (`backfill-pass`, `revive-seed`, …).
 * @param startedAt - `Date.now()` at span start.
 * @param detail - extra counters (unit counts, biggest-unit duration, …).
 */
export function bootTrace(label: string, startedAt: number, detail?: Record<string, unknown>): void {
  try {
    const line = JSON.stringify({
      at: Date.now(),
      boot: new Date(BOOT_AT).toISOString(),
      label,
      durMs: Date.now() - startedAt,
      ...detail,
    })
    appendFileSync(traceFile(), `${line}\n`)
  } catch {
    // Tracing is observational; a write failure must never fail a boot path.
  }
}
