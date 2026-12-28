/**
 * 放行当刻三层重查 (revive-recheck-1211) — the pure predicate that answers
 * "is the premise this decision was made on **still true right now**?" at the
 * moment a parked revive decision is about to fire.
 *
 * Why this exists (2026-12-11 evidence, `session-f98411a5` 3/3 zero
 * counter-examples): the 15 ruled veto predicates are evaluated **once**, when
 * the decision is made (boot-sweep screen 2 + policy 4 + v2 9), while the send
 * lands 48s / 46s / 6m22s later — by then the session had already woken up
 * (`stall-cleared(activity)` + `redispatch-rescued` were logged in the same
 * second, the nudge still went out). The stagger only decides **when we look**;
 * the look itself must re-read everything an outside actor can flip.
 *
 * Three classes of predicate (the design note
 * `session-auto-revival-design-1102.md` §4.2 「2026-12-11 追加随注」):
 *
 * - **A — externally flippable, replayed with LIVE values**: the scan layer
 *   (`scan.open && isAttached`) and the policy layer's read-only vetoes
 *   (`tripped` / unexpired `suspendedUntil` / `contextTokens ≥ 1M`).
 * - **B — reads a side effect this very decision wrote**: `breaker-10min`
 *   reads `lastRevivalAt`, which the decision stamps at approval
 *   (`policy.ts:603` / `:902`). Replaying the window comparison at release
 *   reads back your own write → `40s < 10min` → `tripped` → the breaker
 *   kills the session it was meant to protect. The window is therefore
 *   judged **once, at decision time** (the decision-time snapshot); release
 *   re-reads only its durable residue, `tripped`. See
 *   `RevivalPolicy.releaseVeto`.
 * - **C — accounting side effects, NEVER replayed**: `lastRevivalAt=`,
 *   `lastPlannedAt=`, `stamps.push`, `counters.*`, `selfLearn.markRevived`.
 *   This module is read-only by construction: it takes premises and returns
 *   a verdict, it owns no state and writes nothing.
 *
 * @module dsh-session-revive/release-recheck
 */
import { CONTEXT_LIMIT_TOKENS } from './config.ts'
import type { AskPendingState } from './ask-pending.ts'

/** Why a release-time recheck refused to fire (recorded on the `v2-gate` line). */
export type ReleaseVetoWhy =
  /** 扫描层: a turn is open AND an owner is attached — someone is driving it. */
  | 'turn-running'
  /** policy 层: the breaker stopped this session for good. */
  | 'policy-tripped'
  /** policy 层: an unexpired wall suspension still holds the session. */
  | 'policy-wall-suspended'
  /** policy 层: the folded watermark reached the 1M line. */
  | 'policy-context-limit'
  /** 第 16 条: the stall this decision was made on has since cleared. */
  | 'stall-premise-lost'
  /** 第 16 条 (send leg): an ask card is unsettled / unreadable. */
  | 'ask-pending'
  | 'ask-unknown'
  /** stale-askcard-park-1228 (send leg): the session archived — out of scope. */
  | 'archived'

/** Verdict of one release-time recheck. */
export type ReleaseVerdict = { readonly ok: true } | { readonly ok: false; readonly why: ReleaseVetoWhy }

/**
 * 扫描层 premise: the release-time mirror of the boot sweep's
 * `scan.open && isAttached` guard (`sweep.ts:453`).
 */
export interface ScanPremise {
  /** A turn is really open (raw-log tail at the send leg, in-process turn view at release). */
  readonly open: boolean
  /** A live Owner is attached to the session right now. */
  readonly attached: boolean
}

/** policy 层 premise: `RevivalPolicy.releaseVeto`'s read-only slice (A 类 live values). */
export interface PolicyPremise {
  readonly tripped: boolean
  /** Wall suspension deadline; only meaningful while unexpired (`Infinity` = hold until success). */
  readonly suspendedUntil?: number
  /** Latest folded watermark (inputTokens + cacheReadTokens). */
  readonly contextTokens?: number
}

/** 第 16 条 premise: has the stall this decision was made on been cleared? */
export interface StallPremise {
  /**
   * `StallTracker.isStallCleared` — a `stall-cleared` was recorded for the
   * session's current episode (activity arrived, the turn closed, or the turn
   * restarted). Absent evidence of a clear = the premise stands.
   */
  readonly cleared: boolean
}

/**
 * Everything the recheck reads, one layer per field. Every field is optional:
 * a layer the caller cannot read is simply not asserted there (the shell binds
 * all three; tests and legacy callers bind what they exercise).
 */
export interface ReleasePremise {
  readonly scan?: ScanPremise
  readonly policy?: PolicyPremise
  readonly stall?: StallPremise
  /** Send leg only: the ask gate already owns its own branch inside `releaseDue`. */
  readonly ask?: AskPendingState
}

/**
 * Evaluate one release-time premise. Pure, read-only, allocation-light.
 * @param premise - the three layers the caller could read.
 * @param at - the firing time (bounds the wall suspension).
 * @returns `ok`, or the first veto that refuses the fire (scan → policy → stall → ask).
 */
export function checkReleasePremise(premise: ReleasePremise, at: number): ReleaseVerdict {
  const { scan, policy, stall, ask } = premise
  // 扫描层: never double-drive a session whose turn is actually running —
  // the same BOTH-sides guard the sweep applies, re-read at fire time.
  if (scan !== undefined && scan.open && scan.attached) return { ok: false, why: 'turn-running' }
  if (policy !== undefined) {
    if (policy.tripped) return { ok: false, why: 'policy-tripped' }
    if (policy.suspendedUntil !== undefined && at < policy.suspendedUntil) {
      return { ok: false, why: 'policy-wall-suspended' }
    }
    if (policy.contextTokens !== undefined && policy.contextTokens >= CONTEXT_LIMIT_TOKENS) {
      return { ok: false, why: 'policy-context-limit' }
    }
  }
  // 第 16 条: the stall premise (only asserted for stall-originated decisions).
  if (stall !== undefined && stall.cleared) return { ok: false, why: 'stall-premise-lost' }
  // stale-askcard-park-1228: archived is a positive proof and a terminal
  // veto (its own why, never mislabelled as ask-unknown).
  if (ask === 'archived') return { ok: false, why: 'archived' }
  if (ask !== undefined && ask !== 'clear') return { ok: false, why: ask === 'pending' ? 'ask-pending' : 'ask-unknown' }
  return { ok: true }
}
