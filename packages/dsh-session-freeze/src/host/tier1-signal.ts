/**
 * 档1 黄档信号（C 案回执 id=`yellow-landing-4` custom「C」, date 2026-12-02;
 * freeze-reclaim-design-1127 §6.6.6「<1600M 30s → 档1 禁止交互：黄 = 闸级段边界
 * 协作停（下一段不放行）」+ §6.6.7 施工序 step 5).
 *
 * The signal is a single existence-flagged file the watcher reconciles and
 * the harness gate reads at every stage boundary (`waitForHeavyIoLock`, one
 * hook covering admission AND each staged group — both ride that function):
 *
 *   · below-1600 sustained ≥ time axis → write (`on: true`, since/freeMb audit);
 *   · ≥1600 sustained ≥ time axis      → delete (档1 解除);
 *   · either side held < axis          → unchanged (hysteresis both ways —
 *     the tick's existing zone/zoneSince carries the axis, zero new state);
 *   · any fs failure                   → unchanged (fail-open; a missing
 *     signal never blocks the tick, a stale one only over-holds the gate
 *     until the next successful reconcile).
 *
 * This file is tier-1's **sanctioned persistent artifact** (the C 档 ruling
 * asked for a dedicated signal precisely so the判据 is the design's own
 * sustained line, not the gate's instant floor). It is deliberately NOT the
 * 400M deep valve's state: the valve stays one pure comparison in the tick
 * (D5 零状态 — the watcher source itself keeps zero writes, machine-checked
 * by the D5/D9 grep in the watcher spec).
 *
 * Seat: `DSH_HEAVY_IO_TIER1` env override, else beside the gate history at
 * `%LOCALAPPDATA%/dsh-heavy-io-gate/tier1-hold` — the gate's own directory,
 * so the harness reader needs no new path config either.
 * @module dsh-session-freeze/host/tier1-signal
 */
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Signal file name (gate + watcher share this one spelling). */
export const TIER1_SIGNAL_NAME = 'tier1-hold'

/** Zone vocabulary the reconciler accepts (structurally = the watcher's MemFloorZone). */
export type Tier1Zone = 'below-enter' | 'mid-band' | 'above-wake'

/** Reconcile verdict — observability for tests and the tick's audit line. */
export type Tier1Verdict = 'on' | 'off' | 'unchanged'

/**
 * Resolve the signal path: explicit env wins, else the gate's history
 * directory; a machine with no LOCALAPPDATA answers null (signal disabled —
 * fail-open, the gate then never sees a signal either).
 * @param env - environment supplying the overrides (default `process.env`).
 * @returns the path, or null when unresolvable.
 */
export function tier1SignalPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DSH_HEAVY_IO_TIER1
  if (explicit !== undefined && explicit !== '') return explicit
  const appData = env.LOCALAPPDATA
  if (appData === undefined || appData === '') return null
  return join(appData, 'dsh-heavy-io-gate', TIER1_SIGNAL_NAME)
}

/** Inputs for one reconcile pass (all read off the tick's existing face). */
export interface Tier1ReconcileDeps {
  /** Signal file path (`tier1SignalPath()` or a fixture override). */
  readonly path: string
  /** This tick's zone (below/mid = soft floor territory, above-wake = recovered). */
  readonly zone: Tier1Zone
  /** How long the reading has held this zone (the existing axis input). */
  readonly zoneHeldMs: number
  /** Time axis ms (design keeps 30s, D2). */
  readonly timeAxisMs: number
  /** Clock for the audit payload (default `Date.now()`). */
  readonly now?: number
  /** Free reading in MB for the audit payload. */
  readonly freeMb?: number
}

/**
 * Bring the signal file in line with the tick's sustained reading.
 * Pure hysteresis over the existing axis — this module owns no timers and
 * no memory of its own beyond the file itself.
 * @param deps - zone / held / axis plus the path and audit readings.
 * @returns what changed (`on` / `off` / `unchanged`); never throws.
 */
export function reconcileTier1Signal(deps: Tier1ReconcileDeps): Tier1Verdict {
  try {
    if (deps.zoneHeldMs < deps.timeAxisMs) return 'unchanged' // 未满轴：两向都保持（滞回）
    const wantsSignal = deps.zone !== 'above-wake'
    const exists = existsSync(deps.path)
    if (wantsSignal && !exists) {
      mkdirSync(dirname(deps.path), { recursive: true })
      writeFileSync(
        deps.path,
        `${JSON.stringify({
          on: true,
          since: new Date(deps.now ?? Date.now()).toISOString(),
          zone: deps.zone,
          ...(deps.freeMb === undefined ? {} : { freeMb: deps.freeMb }),
        })}\n`,
        'utf8',
      )
      return 'on'
    }
    if (!wantsSignal && exists) {
      unlinkSync(deps.path)
      return 'off'
    }
    return 'unchanged'
  } catch {
    return 'unchanged' // fail-open: fs trouble never steers the tick
  }
}
