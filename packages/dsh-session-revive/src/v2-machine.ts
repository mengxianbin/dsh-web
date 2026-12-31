/**
 * The revival v2 triage state machine (design
 * session-revival-v2-alert-inbox-1116, sections three, four, five and seven):
 * one pure, event-driven class that decides whether an attempt may run, what a
 * failure's actual form was, and when the archive-relay chain fires.
 *
 * The machine replaces nothing by deletion: the ruled account (quota, breaker,
 * wave, watermark, stagger - section six's connected column) stays untouched
 * and keeps deciding as before, while this machine gates the SEND and carries
 * the new counters. Every entry point takes explicit timestamps, every side
 * effect leaves as a record, and the only external calls (probe, chain) are
 * injected ports - so the transfer table is testable row by row with no host.
 *
 * Transfer table (section three, probe-gated):
 *   probe red            -> park: no attempt, no transcript events, re-probe 60-120s, no limit
 *   attempt -> 0 token   -> cooldown 10min, zeroCostStrikes++; 3 -> stop zero-cost-3strike
 *   attempt -> spend/no progress -> archive (structured reason) -> relay depth=1
 *                           (relay recidive -> keep scene, stop relay-recidive)
 *   attempt -> spend/progress -> cooldown 10min, one progress retry;
 *                           retry spends and fails -> stop progress-retry-failed
 *   success              -> every counter clears
 * Triage follows each failure's ACTUAL form, never the attempt count: a
 * granted progress retry that dies 0-token re-joins the zero-cost channel.
 * @module dsh-session-revive/v2-machine
 */

import type { AskPendingState } from './ask-pending.ts'
import { checkReleasePremise, type ReleasePremise } from './release-recheck.ts'
import type { TranscriptFirstGate } from './v2-transcript.ts'
import {
  PROBE_MIN_INTERVAL_MS,
  PROBE_RED_ALARM_MS,
  type ProbeAttribution,
  type ProbeResult,
  routeKey,
} from './v2-probe.ts'

// ── Ruled constants (design section eight, judged values) ──────────────────

/** Cooldown after any failed attempt: the next try waits this long. */
export const V2_COOLDOWN_MS = 10 * 60 * 1000
/** 0-token failures allowed before stopping with the false-green attribution. */
export const ZERO_COST_STRIKE_LIMIT = 3
/** Relay generations allowed; a recidive keeps the scene and stops. */
export const RELAY_DEPTH_LIMIT = 1
/** Spend-progress failures allowed before the granted retry must pay off. */
export const PROGRESS_RETRY_LIMIT = 1

// ── Contract vocabulary (section seven, literal - readers share these) ─────

/** Actual form of one failed attempt, by spend and progress (two-level boolean). */
export type V2FailureForm = 'zero-token' | 'spend-no-progress' | 'spend-progress'

/** Terminal stop reasons; a non-null value means "keep the scene, human now". */
export type V2Stopped = 'zero-cost-3strike' | 'relay-recidive' | 'progress-retry-failed'

/** Exported probe field: green = path open, red = path dead, parked = waiting on the probe. */
export type V2ProbeField = 'green' | 'red' | 'parked'

/** One session's section-seven export shape (bilateral contract, do not widen). */
export interface ReviveV2SessionExport {
  probe: V2ProbeField
  probeRedSince: number | null
  probeRedAlarmed: boolean
  zeroCostStrikes: number
  relayDepth: number
  progressRetry: number
  stopped: V2Stopped | null
  lastFailureAt: number | null
  lastFailureForm: V2FailureForm | null
  lastFailureTokens: number
  episodeSpentTokens: number
  relaySessionId: string | null
  lastSuccessAt: number | null
}

/** The whole state export written to `<dsh-home>/session-revive-v2-state.json`. */
export interface ReviveV2StateExport {
  at: number
  sessions: Record<string, ReviveV2SessionExport>
}

/**
 * One pending decision as the pending ledger persists it (design §4.2 rule
 * one, revive-restart-gap-1126): the complete `releaseDue` input surface —
 * planned time, channel, route evidence, cooldown deadline. Counters, stops,
 * attempt and relay state are deliberately absent (restart-cleared by ruling).
 */
export interface RevivePendingEntry {
  plannedAt: number
  code?: string
  channel: V2AttemptChannel
  route?: { provider: string; model?: string }
  cooldownUntil: number
}

/** The pending ledger document written to `<dsh-home>/session-revive-pending.json`. */
export interface RevivePendingExport {
  at: number
  sessions: Record<string, RevivePendingEntry>
}

// ── Records the machine emits (the shell logs and executes them) ───────────

/** Why a gate verdict refused or deferred an attempt. */
export type V2GateWhy =
  | 'ok'
  | 'probe-pending'
  | 'probe-red'
  | 'route-unknown'
  | 'cooldown'
  | 'frozen'
  | 'ask-pending'
  | 'ask-unknown'
  | 'stopped'
  | 'relay-chain'
  | 'attempt-in-flight'
  | 'halted'
  // ── revive-recheck-1211: 放行当刻三层重查的否决（全部 dispose，不 defer） ──
  /** 扫描层: turn open AND owner attached — someone is driving it. */
  | 'turn-running'
  /** policy 层: the breaker stopped this session. */
  | 'policy-tripped'
  /** policy 层: an unexpired wall suspension still holds it. */
  | 'policy-wall-suspended'
  /** policy 层: the folded watermark reached the 1M line. */
  | 'policy-context-limit'
  /** 第 16 条: the stall this decision was made on has cleared. */
  | 'stall-premise-lost'
  /** ④ stall-cleared: the parked decision is void (evidence line, no send). */
  | 'stall-cleared'
  /** ④ ask-settled: the human's answer is driving the session, the decision is void. */
  | 'ask-settled'
  /**
   * stale-askcard-park-1228: the workspace store proves the session archived —
   * out of revive scope, so the parked decision is disposed here instead of
   * re-parked every re-check (the loop this used to spin: 143–145 defer lines
   * per archived session per boot). Evidence line, no send, no card touched.
   */
  | 'archived'

/**
 * §6.3 frozen re-check cadence (freeze-reclaim-design-1127 Phase 1): a
 * frozen-deferred decision parks in 60s cycles — the mem-floor watcher's own
 * tick — so an E4 wake (a human unfreeze, or in the ask gate's case the
 * card's settlement) is picked up on the next cycle. revive-askcard-skip-1127
 * reuses this same cadence for an ask-deferred decision: the machine gets no
 * "card settled" event, so the re-check is what releases it.
 */
const FSM_RECHECK_MS = 60_000

/** Which channel opened this attempt (evidence for the log line). */
export type V2AttemptChannel = 'fresh' | 'zero-cost' | 'progress-retry'

/** Structured archive reason the chain writes into the archive ledger. */
export interface V2ArchiveReason {
  code: 'revive-failed-spend-no-progress'
  tokens: number
  from: number
  to: number
  form: V2FailureForm
}

export type V2Record =
  | { kind: 'v2-halt'; at: number; detail: string }
  | {
      kind: 'v2-probe'
      at: number
      provider: string
      ok: boolean
      status?: number
      ttfbMs?: number
      error?: string
      attribution?: ProbeAttribution
    }
  | { kind: 'v2-alarm'; at: number; sessionId: string; provider: string; redForMs: number }
  | {
      kind: 'v2-gate'
      at: number
      sessionId: string
      verdict: 'defer' | 'deny'
      why: Exclude<V2GateWhy, 'ok'>
      fireAt?: number
    }
  | { kind: 'v2-attempt'; at: number; sessionId: string; fireAt: number; code?: string; channel: V2AttemptChannel }
  | {
      kind: 'v2-failure'
      at: number
      sessionId: string
      form: V2FailureForm
      tokens: number
      zeroCostStrikes: number
      relayDepth: number
      progressRetry: number
      episodeSpentTokens: number
    }
  | { kind: 'v2-stop'; at: number; sessionId: string; stopped: V2Stopped; attribution?: string }
  | { kind: 'v2-archive-relay'; at: number; sessionId: string; reason: V2ArchiveReason }
  | { kind: 'v2-chain'; at: number; sessionId: string; ok: boolean; relaySessionId?: string; detail?: string }
  | { kind: 'v2-clear'; at: number; sessionId: string }

// ── Internal state ─────────────────────────────────────────────────────────

/** Spend and progress accumulated while one attempt is in flight. */
interface AttemptAccount {
  at: number
  spentTokens: number
  sawAssistant: boolean
  sawToolCall: boolean
  sawToolOk: boolean
  outputTokens: number
  refusal: boolean
}

interface PendingDecision {
  plannedAt: number
  code?: string
  channel: V2AttemptChannel
}

interface SessionState {
  route?: { provider: string; model?: string }
  // section-seven export fields
  probeRedSince: number | null
  probeRedAlarmed: boolean
  zeroCostStrikes: number
  relayDepth: number
  progressRetry: number
  stopped: V2Stopped | null
  lastFailureAt: number | null
  lastFailureForm: V2FailureForm | null
  lastFailureTokens: number
  episodeSpentTokens: number
  relaySessionId: string | null
  lastSuccessAt: number | null
  // machine internals (never exported)
  cooldownUntil: number
  nextChannel: V2AttemptChannel
  pending?: PendingDecision
  attempt?: AttemptAccount
  /** A granted progress retry: consumed by that attempt's outcome, whatever the form. */
  progressRetryAwaiting: boolean
  /** Archive-relay intent emitted or running: further attempts stay denied. */
  relaying: boolean
  episodeStartedAt: number | null
}

interface RouteState {
  ok: boolean
  at: number
  lastProbeAt: number
  redSince: number | null
}

/** One provider route the probe loop should visit. */
export interface ProbeTarget {
  provider: string
  model?: string
  baseURL?: string
  /** No cached result yet: the caller should probe immediately, not on interval. */
  immediate: boolean
}

/** Injected ports the machine needs from the host shell. */
export interface ReviveV2Options {
  /** Fail-closed first gate verdict, evaluated before any revival attempt exists. */
  gate: TranscriptFirstGate
  /** Resolve a route's provider baseURL; undefined means fail closed (park + alarm). */
  resolveBaseURL: (route: { provider: string; model?: string }) => string | undefined
  now?: () => number
  /**
   * §6.3 唤醒对账 (freeze-reclaim-design-1127 Phase 1): the shell's synchronous
   * view of the task FSM's frozen sessions — a frozen/locked session is never
   * auto-woken (the revive-vs-E7 conflict is the observed failure). Undefined
   * = no FSM authority injected = the gate is off (test and legacy callers).
   */
  frozenSet?: () => ReadonlySet<string>
  /**
   * revive-askcard-skip-1127: the shell's synchronous view of the tail's
   * unsettled ask card (the harness user-questions projection). A session
   * whose projection still holds an active card is never nudged — the nudge
   * would burn quota and break the waiting-on-human state; the decision parks
   * and releases on the frozen gate's re-check cadence once the card settles.
   * The reader is fail-closed by the rule's semantics (`unknown` parks like
   * `pending`). Undefined = no projection authority injected = the gate is off
   * (test and legacy callers).
   */
  askPending?: (sessionId: string) => AskPendingState
  /**
   * revive-recheck-1211 ② — **放行当刻三层重查**: the shell's synchronous
   * read of everything an outside actor can flip between the decision and
   * the send (扫描层 `scan.open && isAttached` / policy 层 tripped·wall·1M /
   * 第 16 条 stall premise). `releaseDue` consults it right before opening an
   * attempt and **disposes** the parked decision on any veto — a vetoed
   * decision is stale, not deferred (a later death or stall re-decides).
   * Undefined = no recheck authority injected = the gate is off (test and
   * legacy callers), the same opt-in shape as `frozenSet` / `askPending`.
   */
  releaseRecheck?: (sessionId: string, at: number, code?: string) => ReleasePremise
}

/**
 * The triage state machine. Pure and synchronous: probe rounds and the
 * archive-relay chain run outside it, feeding results back through
 * {@link ReviveV2Machine.onProbeResult} and {@link ReviveV2Machine.onChainResult}.
 */
export class ReviveV2Machine {
  private readonly gate: TranscriptFirstGate
  private readonly resolveBaseURL: ReviveV2Options['resolveBaseURL']
  private readonly now: () => number
  private readonly frozenSet?: () => ReadonlySet<string>
  private readonly askPending?: (sessionId: string) => AskPendingState
  private readonly releaseRecheck?: (sessionId: string, at: number, code?: string) => ReleasePremise
  private readonly sessions = new Map<string, SessionState>()
  private readonly routes = new Map<string, RouteState>()
  /** Relay generation seeds: a spawned relay carries depth 1 from its first state. */
  private readonly relaySeeds = new Map<string, number>()
  private currentRoute?: { provider: string; model?: string }

  constructor(options: ReviveV2Options) {
    this.gate = options.gate
    this.resolveBaseURL = options.resolveBaseURL
    this.now = options.now ?? (() => Date.now())
    this.frozenSet = options.frozenSet
    this.askPending = options.askPending
    this.releaseRecheck = options.releaseRecheck
  }

  // ── inputs ───────────────────────────────────────────────────────────────

  /** Durable route switch: the fallback route for sessions without a folded header. */
  setRoute(route: { provider: string; model?: string }): void {
    this.currentRoute = route
  }

  /**
   * Seed one session's route from durable evidence (the boot sweep folds the
   * stored log). A cold machine starts every session without a route and an
   * idle session never emits `model/selection` to fill one, so boot decisions
   * would otherwise park fail-closed on route-unknown forever. Never
   * overwrites evidence the machine already holds.
   * @param sessionId - the session the stored evidence belongs to.
   * @param route - the provider and model the next request would use.
   */
  seedRoute(sessionId: string, route: { provider: string; model?: string }): void {
    const state = this.stateOf(sessionId)
    if (state.route === undefined) state.route = route
  }

  /**
   * Idempotent replay of the persisted pending set (design §4.2 rule one,
   * revive-restart-gap-1126): re-enter each deferred decision exactly where
   * the dead process left it — planned time, channel, route evidence,
   * cooldown deadline — so the release chain (probe → wake → attempt) resumes
   * with no new decision, no new quota stamp and no new stagger (拍板⑪
   * restart-zero-quota: this executes the decision the previous process
   * already made). The replay is idempotent: a session that already holds a
   * pending decision (or an in-flight attempt) is skipped, never clobbered,
   * so replaying the same ledger twice in a row changes nothing. The shell
   * gates this behind the fail-closed first gate — while the gate is red no
   * writer exists either, so an un-replayed ledger is never clobbered.
   * @param entries - the validated entries from the single boot read.
   * @returns how many sessions received a pending decision.
   */
  restorePending(entries: Readonly<Record<string, RevivePendingEntry>>): number {
    if (!this.gate.ok) return 0
    let restored = 0
    for (const [sessionId, entry] of Object.entries(entries)) {
      const state = this.stateOf(sessionId)
      // Idempotent + live-wins: the first replay's pending guards the second;
      // an attempt already in flight consumed the revival — no second queue.
      if (state.pending !== undefined || state.attempt !== undefined) continue
      state.pending = {
        plannedAt: entry.plannedAt,
        ...(entry.code === undefined ? {} : { code: entry.code }),
        channel: entry.channel,
      }
      // pending.channel ≡ nextChannel for the pending's lifetime (the attempt
      // record reads nextChannel), so the replay restores both together.
      state.nextChannel = entry.channel
      if (entry.route !== undefined && state.route === undefined) state.route = { ...entry.route }
      state.cooldownUntil = Math.max(state.cooldownUntil, entry.cooldownUntil)
      restored += 1
    }
    return restored
  }

  /**
   * One `turn/end` error. First it triages the in-flight attempt by its ACTUAL
   * form (section three discipline), then it drops any deferred decision this
   * death supersedes. The gate for the NEXT attempt is answered when the ruled
   * account's revive decision arrives ({@link onReviveDecision}).
   * @returns records to log; the fail-closed halt comes back first when the gate failed.
   */
  onDeath(input: { sessionId: string; at: number; route?: { provider: string; model?: string } }): V2Record[] {
    if (!this.gate.ok) return [{ kind: 'v2-halt', at: input.at, detail: this.gate.detail }]
    const state = this.stateOf(input.sessionId)
    if (input.route !== undefined) state.route = input.route
    else if (state.route === undefined && this.currentRoute !== undefined) state.route = this.currentRoute
    const records: V2Record[] = []
    if (state.attempt !== undefined) {
      records.push(...this.triageFailure(state, input.at))
      state.attempt = undefined
    }
    // A deferred decision belongs to the death that produced it; this new one
    // supersedes it (the ruled account re-decides in the same tick).
    state.pending = undefined
    return records
  }

  /**
   * A revive decision from the ruled account: the v2 gate answers whether the
   * attempt may run - stopped and relay-chain scenes deny, a frozen or
   * unsettled-ask-card session defers to its re-check, a red or unprobed
   * route parks, a running cooldown defers to its deadline, otherwise the
   * attempt opens immediately (the shell sends it, live mode only).
   * @returns gate records plus at most one attempt record.
   */
  onReviveDecision(input: { sessionId: string; at: number; plannedAt: number; code?: string }): V2Record[] {
    if (!this.gate.ok) return [{ kind: 'v2-halt', at: input.at, detail: this.gate.detail }]
    const state = this.stateOf(input.sessionId)
    if (state.stopped !== null) {
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'deny', why: 'stopped' }]
    }
    if (state.relaying) {
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'deny', why: 'relay-chain' }]
    }
    if (state.attempt !== undefined) {
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'deny', why: 'attempt-in-flight' }]
    }
    // §6.3 唤醒对账 (freeze-reclaim-design-1127): a frozen/locked session is
    // never auto-woken — park the decision for a re-check (defer ≠ kill: the
    // E4 wake or a human unfreeze releases it through the normal chain).
    if (this.frozenSet?.().has(input.sessionId)) {
      state.pending = {
        plannedAt: input.plannedAt,
        channel: state.nextChannel,
        ...(input.code === undefined ? {} : { code: input.code }),
      }
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'defer', why: 'frozen' }]
    }
    // revive-askcard-skip-1127: a tail still holding an unsettled ask card is
    // never nudged (defer ≠ kill: the card's answer or explicit skip settles
    // it and the next re-check releases the parked decision). The reader is
    // fail-closed — an unreadable projection is not "no card" — so `unknown`
    // parks on the same evidence line as `pending`, with its own reason.
    const askState = this.askPending?.(input.sessionId)
    // stale-askcard-park-1228: an ARCHIVED session never parks a decision at
    // all — the sweep already keeps archived rows out of new entries, and
    // this deny is what stops a restored/legacy pending from spinning the
    // re-check loop forever (terminal, evidence line, no card touched).
    if (askState === 'archived') {
      state.pending = undefined
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'deny', why: 'archived' }]
    }
    if (askState !== undefined && askState !== 'clear') {
      state.pending = {
        plannedAt: input.plannedAt,
        channel: state.nextChannel,
        ...(input.code === undefined ? {} : { code: input.code }),
      }
      return [
        {
          kind: 'v2-gate',
          at: input.at,
          sessionId: input.sessionId,
          verdict: 'defer',
          why: askState === 'pending' ? 'ask-pending' : 'ask-unknown',
        },
      ]
    }
    const route = state.route ?? this.currentRoute
    if (route === undefined) {
      // No route yet: park fail-closed until a model/selection names one.
      state.pending = {
        plannedAt: input.plannedAt,
        channel: state.nextChannel,
        ...(input.code === undefined ? {} : { code: input.code }),
      }
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'defer', why: 'route-unknown' }]
    }
    state.route = route
    const cached = this.routes.get(routeKey(route.provider))
    if (cached === undefined || !cached.ok) {
      state.pending = {
        plannedAt: input.plannedAt,
        channel: state.nextChannel,
        ...(input.code === undefined ? {} : { code: input.code }),
      }
      if (cached !== undefined) this.markRed(state, input.at)
      return [
        {
          kind: 'v2-gate',
          at: input.at,
          sessionId: input.sessionId,
          verdict: 'defer',
          why: cached === undefined ? 'probe-pending' : 'probe-red',
        },
      ]
    }
    const fireAt = Math.max(input.plannedAt, state.cooldownUntil)
    if (input.at < fireAt) {
      state.pending = {
        plannedAt: input.plannedAt,
        channel: state.nextChannel,
        ...(input.code === undefined ? {} : { code: input.code }),
      }
      return [{ kind: 'v2-gate', at: input.at, sessionId: input.sessionId, verdict: 'defer', why: 'cooldown', fireAt }]
    }
    return this.openAttempt(state, input.at, fireAt, input.code)
  }

  /**
   * One assistant message: fold spend into the in-flight attempt and the
   * episode, and record the output-level half of the progress boolean. State
   * only - never creates an entry, so sessions outside revival keep no state.
   */
  onAssistant(
    sessionId: string,
    usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; refusal?: boolean } | undefined,
  ): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    const spent = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cacheReadTokens ?? 0)
    if (state.attempt !== undefined) {
      state.attempt.sawAssistant = true
      state.attempt.spentTokens += spent
      state.attempt.outputTokens += usage?.outputTokens ?? 0
      if (usage?.refusal === true) state.attempt.refusal = true
    }
    state.episodeSpentTokens += spent
  }

  /** One `tool/call` or successful `tool/result`: the activity halves of the progress boolean. */
  onActivity(sessionId: string, kind: 'tool-call' | 'tool-ok'): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined || state.attempt === undefined) return
    if (kind === 'tool-call') state.attempt.sawToolCall = true
    else state.attempt.sawToolOk = true
  }

  /**
   * A turn ended without an error (section three, last row): the session
   * demonstrably runs, so the whole per-session account clears. A session with
   * no entry stays without one - success creates no state, it only resets it.
   * @returns a clear record when there was anything to clear.
   */
  onSuccessTurn(sessionId: string, at: number): V2Record[] {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    state.probeRedSince = null
    state.probeRedAlarmed = false
    state.zeroCostStrikes = 0
    state.relayDepth = 0
    state.progressRetry = 0
    state.stopped = null
    state.lastFailureAt = null
    state.lastFailureForm = null
    state.lastFailureTokens = 0
    state.episodeSpentTokens = 0
    state.relaySessionId = null
    state.lastSuccessAt = at
    state.cooldownUntil = 0
    state.nextChannel = 'fresh'
    state.pending = undefined
    state.attempt = undefined
    state.progressRetryAwaiting = false
    state.relaying = false
    state.episodeStartedAt = null
    return [{ kind: 'v2-clear', at, sessionId }]
  }

  /** The session is gone: drop the in-flight attempt and any deferred decision, keep the account. */
  onDisposed(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    state.attempt = undefined
    state.pending = undefined
  }

  /**
   * The shell withheld or failed the send: no attempt ran, so no outcome will
   * ever arrive - clear the in-flight marker instead of letting it deny the
   * next decision forever.
   */
  onAttemptWithheld(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    state.attempt = undefined
  }

  /**
   * Read-only latch for the redispatch leg (fsm-e14-redispatch-1205 闸3):
   * an archive-relay intent is open or running for this session — the relay
   * is this death's successor, so the leg must hold and never fork a second
   * one. Never creates an entry (a miss is simply not relaying).
   */
  isRelaying(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.relaying === true
  }

  /**
   * One probe round result for a provider route: flips every session parked on
   * that route, releases the ones whose deadline already passed when the path
   * came back green, and raises the section-five false-red alarm when a red run
   * outlives {@link PROBE_RED_ALARM_MS}.
   * @returns probe records, possible alarm records, and released attempts.
   */
  onProbeResult(provider: string, result: ProbeResult): V2Record[] {
    const at = this.now()
    const key = routeKey(provider)
    const previous = this.routes.get(key)
    this.routes.set(key, {
      ok: result.ok,
      at,
      lastProbeAt: at,
      redSince: result.ok ? null : (previous?.redSince ?? at),
    })
    const records: V2Record[] = [
      {
        kind: 'v2-probe',
        at,
        provider,
        ok: result.ok,
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(result.ttfbMs === undefined ? {} : { ttfbMs: result.ttfbMs }),
        ...(result.error === undefined ? {} : { error: result.error }),
        ...(result.attribution === undefined ? {} : { attribution: result.attribution }),
      },
    ]
    if (result.ok) {
      // Green path: clear the red markers of the sessions parked on this
      // route, then release every deferred decision whose deadline passed;
      // the others stay deferred (still green) for the wake timer.
      for (const state of this.sessions.values()) {
        if (state.pending === undefined) continue
        const route = state.route ?? this.currentRoute
        if (route === undefined || routeKey(route.provider) !== key) continue
        state.probeRedSince = null
        state.probeRedAlarmed = false
      }
      records.push(...this.releaseDue(at))
      return records
    }
    for (const [sessionId, state] of this.sessions) {
      if (state.pending === undefined) continue
      const route = state.route ?? this.currentRoute
      if (route === undefined || routeKey(route.provider) !== key) continue
      this.markRed(state, at)
      if (state.probeRedSince !== null && at - state.probeRedSince > PROBE_RED_ALARM_MS && !state.probeRedAlarmed) {
        state.probeRedAlarmed = true
        records.push({ kind: 'v2-alarm', at, sessionId, provider, redForMs: at - state.probeRedSince })
      }
    }
    return records
  }

  /**
   * The archive-relay chain reported back: success stamps the relay link and
   * seeds the new generation's depth, failure re-opens the scene so a later
   * failure may retry the chain (the intent itself already denied attempts
   * while it was in flight).
   * @returns a chain record when the session is still known.
   */
  onChainResult(input: { sessionId: string; ok: boolean; relaySessionId?: string; detail?: string }): V2Record[] {
    const at = this.now()
    const state = this.sessions.get(input.sessionId)
    if (state === undefined) return []
    if (input.ok) {
      state.relaying = true
      if (input.relaySessionId !== undefined) {
        state.relayDepth = Math.max(state.relayDepth, RELAY_DEPTH_LIMIT)
        state.relaySessionId = input.relaySessionId
        this.relaySeeds.set(input.relaySessionId, RELAY_DEPTH_LIMIT)
      }
    } else {
      state.relaying = false
    }
    return [
      {
        kind: 'v2-chain',
        at,
        sessionId: input.sessionId,
        ok: input.ok,
        ...(input.relaySessionId === undefined ? {} : { relaySessionId: input.relaySessionId }),
        ...(input.detail === undefined ? {} : { detail: input.detail }),
      },
    ]
  }

  // ── scheduling (the shell owns the timers) ───────────────────────────────

  /**
   * Routes that need a probe round now: parked sessions' providers whose
   * cached result is absent (immediate, event driven by the death) or older
   * than the 60s floor of the 60-120s cadence. Zero parked sessions returns
   * zero routes - the probe loop goes silent by construction.
   */
  routesNeedingProbe(at: number): ProbeTarget[] {
    const providers = new Map<string, { model?: string }>()
    for (const state of this.sessions.values()) {
      if (state.pending === undefined) continue
      const route = state.route ?? this.currentRoute
      if (route === undefined) continue
      const key = routeKey(route.provider)
      if (!providers.has(key)) providers.set(key, { model: route.model })
    }
    const targets: ProbeTarget[] = []
    for (const [provider, info] of providers) {
      const cached = this.routes.get(provider)
      if (cached !== undefined && at - cached.lastProbeAt < PROBE_MIN_INTERVAL_MS) continue
      const baseURL = this.resolveBaseURL({ provider, ...(info.model === undefined ? {} : { model: info.model }) })
      targets.push({ provider, ...(info.model === undefined ? {} : { model: info.model }), baseURL, immediate: cached === undefined })
    }
    return targets
  }

  /** Earliest deferred deadline (stagger plan or cooldown), or null when nothing waits. */
  nextWakeAt(): number | null {
    let earliest: number | null = null
    for (const state of this.sessions.values()) {
      if (state.pending === undefined) continue
      const deadline = Math.max(state.pending.plannedAt, state.cooldownUntil)
      if (earliest === null || deadline < earliest) earliest = deadline
    }
    return earliest
  }

  /**
   * Release every deferred decision whose deadline passed on a green path;
   * red or unprobed routes keep their sessions parked (no attempt, no
   * transcript event), a frozen or unsettled-ask-card session re-parks
   * for one more re-check cycle, and an archived session's decision is
   * disposed outright (stale-askcard-park-1228 — out of revive scope).
   * Called by the shell's wake timer and after probe results.
   * @param at - the firing time.
   * @returns attempt records for due, probe-green sessions.
   */
  releaseDue(at: number): V2Record[] {
    const records: V2Record[] = []
    if (!this.gate.ok) return records
    for (const [sessionId, state] of this.sessions) {
      const pending = state.pending
      if (pending === undefined) continue
      // stale-askcard-park-1228: archived is terminal and reads FIRST — before
      // stopped/route/frozen — so no sub-branch can keep an out-of-scope
      // session spinning its re-check (a routeless or frozen archived entry
      // used to defer under ITS reason forever; now every one of them ends on
      // this single deny line). One reader call serves both this branch and
      // the ask gate further down.
      const askState = this.askPending?.(sessionId)
      if (askState === 'archived') {
        state.pending = undefined
        records.push({ kind: 'v2-gate', at, sessionId, verdict: 'deny', why: 'archived' })
        continue
      }
      if (state.stopped !== null || state.relaying || state.attempt !== undefined) continue
      const route = state.route ?? this.currentRoute
      if (route === undefined) {
        // quota-strand-restart-1222 (c): this skip used to be a silent
        // `continue` — the 2026-12-21 strand parked five routeless pendings
        // at 1Hz with zero evidence. Once the deadline is actually due it
        // now leaves the same defer line the sibling gates leave and pushes
        // the re-check one cycle (the frozen/ask-pending cadence), so a
        // never-changing decision cannot spin and an early pass never pulls
        // the staggered plannedAt forward: the pending stays parked until
        // the boot fold or the sweep's seedRoute fills the route, then
        // releases normally.
        if (at < Math.max(pending.plannedAt, state.cooldownUntil)) continue
        state.pending = { ...pending, plannedAt: at + FSM_RECHECK_MS }
        records.push({ kind: 'v2-gate', at, sessionId, verdict: 'defer', why: 'route-unknown' })
        continue
      }
      const cached = this.routes.get(routeKey(route.provider))
      if (cached === undefined || !cached.ok) continue
      const fireAt = Math.max(pending.plannedAt, state.cooldownUntil)
      if (at < fireAt) continue
      // §6.3 唤醒对账: never open an attempt for a frozen/locked session —
      // push the re-check out one cycle and leave the decision parked.
      if (this.frozenSet?.().has(sessionId)) {
        state.pending = { ...pending, plannedAt: at + FSM_RECHECK_MS }
        records.push({ kind: 'v2-gate', at, sessionId, verdict: 'defer', why: 'frozen' })
        continue
      }
      // revive-askcard-skip-1127: never open an attempt for a session whose
      // tail still holds an unsettled ask card — same one-cycle push, same
      // parked decision; the reader's fail-closed `unknown` parks with its own
      // reason so an unreadable projection is never mistaken for "no card".
      // (`askState` was read at the loop top for the archived short-circuit;
      // `archived` already continued there and never reaches this gate.)
      if (askState !== undefined && askState !== 'clear') {
        state.pending = { ...pending, plannedAt: at + FSM_RECHECK_MS }
        records.push({
          kind: 'v2-gate',
          at,
          sessionId,
          verdict: 'defer',
          why: askState === 'pending' ? 'ask-pending' : 'ask-unknown',
        })
        continue
      }
      // ── revive-recheck-1211 ②: 放行当刻三层重查 ─────────────────────────
      // Everything above answered "may this fire at all"; this answers "is
      // the premise it was decided on STILL TRUE right now". The 15 ruled
      // veto predicates were evaluated once, at decision time — by the time
      // the stagger + anti-herd queue lets the send land (measured +48s /
      // +46s / +6m22s on 2026-12-11, `session-f98411a5` 3/3) the session may
      // already have woken. A failed premise means the decision is STALE, so
      // it is disposed (pending cleared, zero attempt) rather than deferred:
      // a later death or stall re-decides through the normal chain. Nothing
      // here writes the ruled account (C 类零重放).
      const premise = this.releaseRecheck?.(sessionId, at, pending.code)
      if (premise !== undefined) {
        const verdict = checkReleasePremise(premise, at)
        if (!verdict.ok) {
          state.pending = undefined
          records.push({ kind: 'v2-gate', at, sessionId, verdict: 'deny', why: verdict.why })
          continue
        }
      }
      records.push(...this.openAttempt(state, at, fireAt, pending.code))
    }
    return records
  }

  /**
   * ④ (revive-recheck-1211): void a parked decision whose premise died —
   * `stall-cleared` (the session moved again) and ask-settlement (the human's
   * answer is driving it). Both used to be log-only lines while `releaseDue`
   * still fired the nudge at its planned time.
   * @param sessionId - the session holding the parked decision.
   * @param why - which premise died (rides the evidence line).
   * @returns the dispose line, or nothing when no decision was parked.
   */
  disposePending(sessionId: string, why: 'stall-cleared' | 'ask-settled'): V2Record[] {
    if (!this.gate.ok) return [{ kind: 'v2-halt', at: this.now(), detail: this.gate.detail }]
    const state = this.sessions.get(sessionId)
    if (state === undefined || state.pending === undefined) return []
    state.pending = undefined
    return [{ kind: 'v2-gate', at: this.now(), sessionId, verdict: 'deny', why }]
  }

  /** Whether a parked decision exists for this session (shell-side settle observation). */
  hasPending(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.pending !== undefined
  }

  // ── export (section seven contract) ──────────────────────────────────────

  /** The section-seven document; only sessions with real state appear. */
  stateSnapshot(): ReviveV2StateExport {
    const sessions: Record<string, ReviveV2SessionExport> = {}
    for (const [sessionId, state] of this.sessions) {
      sessions[sessionId] = {
        probe: this.probeField(state),
        probeRedSince: state.probeRedSince,
        probeRedAlarmed: state.probeRedAlarmed,
        zeroCostStrikes: state.zeroCostStrikes,
        relayDepth: state.relayDepth,
        progressRetry: state.progressRetry,
        stopped: state.stopped,
        lastFailureAt: state.lastFailureAt,
        lastFailureForm: state.lastFailureForm,
        lastFailureTokens: state.lastFailureTokens,
        episodeSpentTokens: state.episodeSpentTokens,
        relaySessionId: state.relaySessionId,
        lastSuccessAt: state.lastSuccessAt,
      }
    }
    return { at: this.now(), sessions }
  }

  /**
   * The pending-decision ledger (design §4.2 rule one): only sessions holding
   * a deferred decision appear, each with the complete `releaseDue` input set
   * — planned time, channel, route evidence (the session's route, else the
   * durable fallback the release itself would use), and the cooldown deadline.
   * The change-only writer persists this on every flip; a restart replays it
   * through {@link restorePending}.
   */
  pendingSnapshot(): RevivePendingExport {
    const sessions: Record<string, RevivePendingEntry> = {}
    for (const [sessionId, state] of this.sessions) {
      const pending = state.pending
      if (pending === undefined) continue
      const route = state.route ?? this.currentRoute
      sessions[sessionId] = {
        plannedAt: pending.plannedAt,
        ...(pending.code === undefined ? {} : { code: pending.code }),
        channel: pending.channel,
        ...(route === undefined ? {} : { route: { ...route } }),
        cooldownUntil: state.cooldownUntil,
      }
    }
    return { at: this.now(), sessions }
  }

  // ── internals ────────────────────────────────────────────────────────────

  /**
   * The exported probe field: `parked` while a deferred session waits on a
   * non-green path, otherwise the route's last probe result (green when the
   * session never needed one).
   */
  private probeField(state: SessionState): V2ProbeField {
    const route = state.route ?? this.currentRoute
    const cached = route === undefined ? undefined : this.routes.get(routeKey(route.provider))
    if (state.pending !== undefined && (cached === undefined || !cached.ok)) return 'parked'
    if (cached === undefined) return 'green'
    return cached.ok ? 'green' : 'red'
  }

  private markRed(state: SessionState, at: number): void {
    const route = state.route ?? this.currentRoute
    const cached = route === undefined ? undefined : this.routes.get(routeKey(route.provider))
    const redSince = cached?.redSince ?? at
    if (state.probeRedSince === null) state.probeRedSince = redSince
  }

  private openAttempt(state: SessionState, at: number, fireAt: number, code: string | undefined): V2Record[] {
    const sessionId = sessionIdOf(state, this.sessions)
    state.pending = undefined
    state.attempt = {
      at,
      spentTokens: 0,
      sawAssistant: false,
      sawToolCall: false,
      sawToolOk: false,
      outputTokens: 0,
      refusal: false,
    }
    return [
      {
        kind: 'v2-attempt',
        at,
        sessionId,
        fireAt,
        ...(code === undefined ? {} : { code }),
        channel: state.nextChannel,
      },
    ]
  }

  /**
   * One failed attempt triaged by its ACTUAL form (section three):
   * - zero token: strike plus cooldown, three strikes stop with the
   *   probe-false-green / classification-anomaly attribution;
   * - spend, no progress: the granted retry stops in place, a relay recidive
   *   keeps the scene, otherwise the archive-relay intent opens (no cooldown -
   *   the session is leaving);
   * - spend with progress: the one granted progress retry and its cooldown.
   * A form mismatch never blocks re-triage: a granted retry dying 0-token
   * re-joins the zero-cost channel (the discipline sentence).
   */
  private triageFailure(state: SessionState, at: number): V2Record[] {
    const attempt = state.attempt
    if (attempt === undefined) return []
    const form = classifyAttempt(attempt)
    const sessionId = sessionIdOf(state, this.sessions)
    state.lastFailureAt = at
    state.lastFailureForm = form
    state.lastFailureTokens = attempt.spentTokens
    if (state.episodeStartedAt === null) state.episodeStartedAt = at
    const wasAwaitingRetry = state.progressRetryAwaiting
    state.progressRetryAwaiting = false
    const tail: V2Record[] = []

    if (form === 'zero-token') {
      state.zeroCostStrikes += 1
      state.nextChannel = 'zero-cost'
      if (state.zeroCostStrikes >= ZERO_COST_STRIKE_LIMIT) {
        state.stopped = 'zero-cost-3strike'
        tail.push({
          kind: 'v2-stop',
          at,
          sessionId,
          stopped: 'zero-cost-3strike',
          attribution: 'probe-false-green-or-classification-anomaly',
        })
      } else {
        state.cooldownUntil = at + V2_COOLDOWN_MS
      }
    } else if (wasAwaitingRetry) {
      // The granted retry spent and failed: stop in place, never relay
      // (section three row four, the 1-chance clause).
      state.stopped = 'progress-retry-failed'
      tail.push({ kind: 'v2-stop', at, sessionId, stopped: 'progress-retry-failed' })
    } else if (form === 'spend-no-progress') {
      if (state.relayDepth >= RELAY_DEPTH_LIMIT) {
        state.stopped = 'relay-recidive'
        tail.push({ kind: 'v2-stop', at, sessionId, stopped: 'relay-recidive' })
      } else {
        state.relaying = true
        tail.push({
          kind: 'v2-archive-relay',
          at,
          sessionId,
          reason: {
            code: 'revive-failed-spend-no-progress',
            tokens: state.episodeSpentTokens,
            from: state.episodeStartedAt ?? at,
            to: at,
            form,
          },
        })
      }
    } else if (state.progressRetry < PROGRESS_RETRY_LIMIT) {
      // spend-progress: the one granted progress retry and its cooldown.
      state.progressRetry += 1
      state.progressRetryAwaiting = true
      state.nextChannel = 'progress-retry'
      state.cooldownUntil = at + V2_COOLDOWN_MS
    } else {
      state.stopped = 'progress-retry-failed'
      tail.push({ kind: 'v2-stop', at, sessionId, stopped: 'progress-retry-failed' })
    }

    // The failure record carries the POST-triage counters: what this failure
    // left behind, which is what the log line has to prove.
    const failure: V2Record = {
      kind: 'v2-failure',
      at,
      sessionId,
      form,
      tokens: attempt.spentTokens,
      zeroCostStrikes: state.zeroCostStrikes,
      relayDepth: state.relayDepth,
      progressRetry: state.progressRetry,
      episodeSpentTokens: state.episodeSpentTokens,
    }
    return [failure, ...tail]
  }

  /** Create-or-get one session entry; relay generations seed their depth here. */
  private stateOf(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = {
        probeRedSince: null,
        probeRedAlarmed: false,
        zeroCostStrikes: 0,
        relayDepth: this.relaySeeds.get(sessionId) ?? 0,
        progressRetry: 0,
        stopped: null,
        lastFailureAt: null,
        lastFailureForm: null,
        lastFailureTokens: 0,
        episodeSpentTokens: 0,
        relaySessionId: null,
        lastSuccessAt: null,
        cooldownUntil: 0,
        nextChannel: 'fresh',
        progressRetryAwaiting: false,
        relaying: false,
        episodeStartedAt: null,
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }
}

/**
 * Classify one failed attempt (section three progress boolean): zero tokens
 * first (no spend at all), then progress = L1 activity AND L2 effectiveness.
 * L1 = the model produced an output block or asked for a tool; L2 = a tool
 * result landed without error. Text output alone is NOT progress (burncell
 * 甲案, ruled 2026-12-31): a reply that dies with nothing landed is exactly
 * the spend-no-progress cell, so the outputTokens/refusal halves leave the
 * boolean and stay on the record only.
 */
export function classifyAttempt(attempt: {
  spentTokens: number
  sawAssistant: boolean
  sawToolCall: boolean
  sawToolOk: boolean
  outputTokens: number
  refusal: boolean
}): V2FailureForm {
  if (attempt.spentTokens <= 0) return 'zero-token'
  const l1 = attempt.sawAssistant || attempt.sawToolCall
  const l2 = attempt.sawToolOk
  return l1 && l2 ? 'spend-progress' : 'spend-no-progress'
}

/** Locate the session id that owns one state object (Map iteration pair). */
function sessionIdOf(state: SessionState, sessions: ReadonlyMap<string, SessionState>): string {
  for (const [id, candidate] of sessions) if (candidate === state) return id
  return 'unknown'
}
