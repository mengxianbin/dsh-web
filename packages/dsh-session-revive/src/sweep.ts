/**
 * Boot sweep (拍板账⑪): at plugin activation the plugin actively scans for
 * orphan turns — sessions whose stored log ends in a `turn/start` that never
 * met a `turn/end` — judges 中断归因 = 重启, and wakes each confirmed orphan
 * through the ruled staggered nudge with zero quota consumption. The scan
 * cannot wait for events: the `interrupted` closer is only written when the
 * session is next resumed (design §4.2 条3), so an idle killed session emits
 * nothing at all.
 *
 * Attribution is structural, not heuristic: every in-process stop commits a
 * `turn/end` (human abort → `aborted`, goal block → `blocked`, fork →
 * `forked`, failures → `error`, resume → `interrupted`), so a cold session
 * whose raw log ends inside a turn can only have been left that way by the
 * process dying mid-turn — a restart. No time window is needed, and none is
 * introduced (参数零改).
 *
 * Detection runs on existing seams only (zero harness changes), in two tiers
 * over `sessionController.list()` rows:
 * - tier 1 — the harness-maintained `turnBoundary` projection: a numeric
 *   `openTurnStartSeq` means the final `turn/start` never met a `turn/end`
 *   as of the last checkpoint flush (the same signal the summary row uses to
 *   read "interrupted mid-turn" without opening the Session).
 * - tier 2 — rows without a usable `turnBoundary` value (a session with no
 *   projection-cache record yet) carry no checkpoint to trust, so the raw
 *   read decides for them.
 * Every candidate is then CONFIRMED by a raw, unbalanced log read through
 * `sessionPersistence` before any nudge: the checkpoint lags the log by the
 * write-behind window (`writeIntervalMs` / `writeEveryEvents`; mandatory
 * only at creation, `turn/end`, and disposal), so the screen may over-call,
 * and only the raw stream distinguishes an open turn from a committed
 * `interrupted` closer. Residual, documented: a hard-kill restart landing
 * inside the write-behind window of the orphan's `turn/start` leaves the
 * checkpoint reading "closed" and that sub-window orphan is not screened; a
 * graceful restart flushes at session disposal and is caught.
 *
 * Design §4.2 rule two (revive-restart-gap-1126) widens the SCREEN, not the
 * structure: a row whose checkpoint proves the last turn closed but whose
 * `lastTurnOutcome` projection reads `kind: 'error'` also enters the
 * candidate face — an error-closed session's event-driven detect never
 * replays after a restart, so without this the closed half of a revive
 * decision slept until a manual continue (the 2026-11-26 incident). The raw
 * confirm still owns the verdict: the tail's last `turn/end` must be an
 * `error` AND the failure must still classify as revivable (the policy's one
 * effective classification, bound as `reviveClass`) before `decide` may run.
 *
 * The restart-killed leg (restart-killed-no-revive-1130) widens the same
 * screen + confirm by ONE closer: `kind: 'interrupted'`. That marker is the
 * crash closer `interruptedTurnClosers` commits over a turn the process left
 * open (design §4.2 条3), and the loop never emits it live — a human stop
 * lands as `aborted` — so a closed + `interrupted` tail is structurally a
 * machine-death orphan that a graceful restart already closed on disk, while
 * a human-interrupted session stays `aborted` and stays closed. The confirm
 * admits the `interrupted` tail to the SAME zero-quota `decide` face as an
 * open orphan (breaker / wall / watermark / stagger unchanged, then the
 * frozen / ask-card / cooldown v2 gates downstream — no gate is exempted).
 * Every other closed turn (completed/aborted/blocked/max-tokens/forked), a
 * missing outcome projection or an unbound error classifier stays
 * `confirmedClosed` — 宁漏不误复活. The expansion rides the existing
 * channel; no parameter moves (参数零改).
 *
 * Every failure lands as a loud `boot-sweep-failed` line and stops that
 * path (fail closed — an unconfirmed session is never nudged).
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { LogRecord, PolicyRecord } from './policy.ts'
import { bootTrace, makeSliceClock } from './host/boot-slack.ts'

/** One `SessionSummary` row as the sweep reads it (structural cast, same style as `ReviveSessionApi`). */
export interface SweepRow {
  readonly sessionId: string
  readonly running: boolean
  readonly agentAvailable: boolean
  /** Summary-header projection: present on subagent children (design 件1 child index). */
  readonly origin?: 'subagent'
  /** Summary-header projection: direct parent of a subagent child. */
  readonly parentSessionId?: string
  readonly projections?: { readonly values: Readonly<Record<string, unknown>> }
}

/**
 * Structural view of the session controller's list face: rows arrive inside
 * the `SessionListValue` envelope the Host's `list` returns (`{ items }`),
 * never as a bare array. Declaring the envelope honestly is the point — a
 * view that promises a bare array compiles against the structural cast and
 * dies at runtime on `for...of` before a single row is read.
 */
export interface SweepListApi {
  list(
    request: { includeArchived: boolean; includeSubagents: boolean; trimHeavyProjections: boolean },
    signal?: AbortSignal,
  ): Promise<{ readonly items: readonly SweepRow[] }>
}

/**
 * Build the sweep's `listRows` dependency over the Host session controller.
 * The controller answers `SessionListValue` (`{ items }`) while the screen
 * consumes a bare row array, so the unwrap lives here — in the one place the
 * tests exercise — because passing the envelope through fails closed at the
 * first `for...of` (`rows is not iterable`, observed on the 2026-11-08 boot)
 * and the sweep screens nothing.
 *
 * `includeSubagents: true` (design revive-child-rescue-1124 件2 / gap 2):
 * the harness list defaults to filtering `origin=subagent` rows (registry
 * pre-exclusion + header predicate), so without the flag neither the boot
 * sweep nor the mount-time stall seeding — both bound to this one
 * `listRows` source — ever sees a child session. Children ride the same
 * confirm chain and the same four gates; no quota exemption is introduced.
 *
 * `onRow` (件1 child index): every listed row is noticed here — the one
 * choke point both consumers share — so the send dispatch can later route a
 * child nudge through the parent-authorized delivery seam.
 * @param controller - structural list face of the session controller.
 * @param onRow - optional per-row notice (header capture for child routing).
 * @returns the ruled row-scope listing (archived excluded, subagent rows
 *   restored, heavy projections trimmed) with the envelope unwrapped into rows.
 */
export function makeListRows(
  controller: SweepListApi,
  onRow?: (row: SweepRow) => void,
): (signal: AbortSignal) => Promise<readonly SweepRow[]> {
  return async (signal) => {
    const listed = await controller.list(
      { includeArchived: false, includeSubagents: true, trimHeavyProjections: true },
      signal,
    )
    if (onRow !== undefined) for (const row of listed.items) onRow(row)
    return listed.items
  }
}

/** How the list-side screen classifies one row before any log read. */
export type SweepClass = 'live' | 'closed' | 'candidate' | 'unknown'

/** Wire shape of the `turnBoundary` projection value the screen reads. */
interface TurnBoundaryValue {
  readonly openTurnStartSeq?: number | null
}

/** Wire shape of the `openBgJobs` projection value the screen reads (the pending-receipt signal). */
interface OpenBgJobsValue {
  readonly open?: unknown
}

/**
 * Read the unsettled-background-job signal off one list row
 * (bgjob-receipt-wake-1216): `projections.values.openBgJobs.open` carries the
 * ids of registered, undelivered background jobs — a host restart kills those
 * jobs and the tool-jobs plugin re-delivers the broken-link receipt the next
 * time the session resumes, so a row carrying one has a machine wake-up
 * pending that no event path can deliver on its own (the 11-minute post-thaw
 * gap this cause exists for).
 *
 * The key may be absent (no signal) and any unexpected shape reads as no
 * signal: 无信号 = 不改变现状 — the helper never widens the screen by itself,
 * it only reports ids when the pinned contract `{ open: string[] }` is exactly
 * there (fail-closed, 不劣化).
 * @param row - summary row from `sessionController.list`.
 * @returns the open job ids, or `[]` when the signal is absent or malformed.
 */
export function openBgJobsOpen(row: SweepRow): readonly string[] {
  const value = row.projections?.values.openBgJobs as OpenBgJobsValue | undefined
  const open = value?.open
  if (!Array.isArray(open)) return []
  const ids: readonly unknown[] = open
  if (ids.some((id) => typeof id !== 'string')) return []
  return ids as readonly string[]
}

/**
 * Classify one list row for the sweep.
 * @param row - summary row from `sessionController.list`.
 * @returns `live` when a live Agent owns the row (running or attached — not
 *   an orphan), `candidate` when the checkpoint says a turn is open OR its
 *   `lastTurnOutcome` projection reads `error` (design §4.2 rule two) OR
 *   `interrupted` (restart-killed leg: the crash closer a graceful restart
 *   already committed — the raw confirm still owns the verdict) OR the row
 *   carries unsettled background jobs (回执待投, bgjob-receipt-wake-1216),
 *   `closed` when the checkpoint proves another non-error turn ended and no
 *   pending-receipt signal exists (宁漏: no signal, no sweep), `unknown` when
 *   no usable checkpoint exists (the raw read decides).
 */
export function classifySweepRow(row: SweepRow): SweepClass {
  if (row.running || row.agentAvailable) return 'live'
  const values = row.projections?.values
  const boundary = values?.turnBoundary as TurnBoundaryValue | undefined
  const open = boundary?.openTurnStartSeq
  if (typeof open === 'number') return 'candidate'
  if (open === null) {
    // Screen: an `error` outcome (rule two) or the crash `interrupted`
    // closer (restart-killed leg) re-opens a closed row; every other closer
    // (completed/aborted/blocked/max-tokens/forked — a human stop lands as
    // `aborted`) and a missing projection keep it closed. A row whose
    // `openBgJobs.open` is non-empty (回执待投, bgjob-receipt-wake-1216) is
    // a candidate too — the receipt can only ride the next resume, so
    // 宁漏不误 must not park it: 任一命中即 candidate.
    const outcome = values?.lastTurnOutcome as { kind?: string } | null | undefined
    if (outcome?.kind === 'error' || outcome?.kind === 'interrupted') return 'candidate'
    if (openBgJobsOpen(row).length > 0) return 'candidate'
    return 'closed'
  }
  return 'unknown'
}

/** Result of balancing one raw stored log. */
export interface SweepScan {
  /** Whether the log's tail sits inside a turn (`turn/start` with no later `turn/end`). */
  open: boolean
  /** Latest folded usage (inputTokens + cacheReadTokens — the live folding's context definition), when observed. */
  contextTokens?: number
  /**
   * The route the next request would use, when the log records one: the latest
   * `model/selection` not yet retired by a request header, else the last
   * `request/header`'s config (the same fold as the harness's modelSelection
   * projection). Boot decisions seed this into the machine — an idle session
   * never emits `model/selection` live, so the stored log is the only route
   * evidence a restart leaves behind.
   */
  route?: { readonly provider: string; readonly model?: string }
  /**
   * The tail's failure identity when the log's LAST `turn/end` was an
   * `error` (design §4.2 rule two): the closed-error confirm reads the raw
   * code/message off it and asks the policy's classification. Absent for any
   * other closer (completed/aborted/blocked/interrupted/max-tokens/forked)
   * or when no turn ever ended — a non-error tail never re-enters the decide
   * face, whatever the checkpoint screen projected.
   */
  lastError?: { readonly code: string; readonly message: string }
  /**
   * Set (exactly `true`) when the log's LAST `turn/end` carried the crash
   * `interrupted` closer — the restart-killed leg's raw confirm. The marker
   * is committed only over a turn the process left open (design §4.2 条3,
   * `interruptedTurnClosers` at resume), and the loop never emits it live —
   * a human stop lands as `aborted` — so a tail carrying it is structurally
   * a machine-death orphan however graceful the restart that closed it.
   * Absent for every other closer (including a later one overwriting an
   * interrupted one: the LAST turn/end always wins) and for an open tail.
   */
  interruptedTail?: true
}

/**
 * The fold state behind {@link scanOpenTurn}, extracted as a state machine so
 * the array path and the lean confirm reader (`sweep-read.ts`, 甲 of
 * boot-sweep-starve-1228) share ONE implementation: the exactness tests pin
 * the lean reader's fold identical to `scanOpenTurn` over the same events, so
 * the two confirm paths can never drift apart.
 */
export interface SweepFold {
  /** Whether a `turn/start` is still open (last-wins against `turn/end`). */
  open: boolean
  /** Latest folded usage (inputTokens + cacheReadTokens), when observed. */
  contextTokens?: number
  /** The latest `model/selection` not yet retired by a request header. */
  pending?: { provider: string; model?: string }
  /** The last `request/header`'s config (the fold's pending-clearing witness). */
  lastUsed?: { provider: string; model?: string }
  /** The tail's error identity, set only by an error `turn/end` (last-wins). */
  lastError?: { code: string; message: string }
  /** Whether the LAST `turn/end` was the crash `interrupted` marker (last-wins). */
  interruptedTail: boolean
}

/** A fresh fold over an empty log: closed tail, nothing observed. */
export function createSweepFold(): SweepFold {
  return { open: false, interruptedTail: false }
}

/**
 * Fold one stored event into the state — the per-event rules of the original
 * `scanOpenTurn` loop, moved verbatim (the structural-read comments below
 * carry the rulings; they are the contract).
 * @param state - fold state, evolved in event order (seq order).
 * @param event - one stored event exactly as the persistence seam returns it.
 */
export function foldSweepEvent(state: SweepFold, event: SessionEvent): void {
  if (event.type === 'turn/start') state.open = true
  else if (event.type === 'turn/end') {
    state.open = false
    // Structural read (the wire type promises a reason; fixtures may omit
    // it): only an explicit error closer stamps the tail identity rule
    // two's closed-error confirm reads — any other closer clears it, so
    // the LAST turn/end always wins. The restart-killed flag follows the
    // same last-wins rule: a later non-interrupted closer clears it.
    const reason = (event.data as { reason?: { kind?: string; error?: { code: string; message: string } } }).reason
    state.lastError =
      reason?.kind === 'error' && reason.error !== undefined
        ? { code: reason.error.code, message: reason.error.message }
        : undefined
    state.interruptedTail = reason?.kind === 'interrupted'
  } else if (event.type === 'assistant/message') {
    const usage = event.data.usage
    if (usage !== undefined) state.contextTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0)
  } else if (event.type === 'model/selection') {
    state.pending = { provider: event.data.provider, model: event.data.model }
  } else if (event.type === 'request/header') {
    const config = event.data.header.config
    state.lastUsed = { provider: config.provider, model: config.model }
    if (
      state.pending !== undefined &&
      state.pending.provider === state.lastUsed.provider &&
      state.pending.model === state.lastUsed.model
    ) {
      state.pending = undefined
    }
  }
}

/**
 * Project a fold state to the scan result: `route = pending ?? lastUsed` (the
 * selection pending over the request header), optional fields omitted when
 * unobserved — the exact shape `scanOpenTurn` always returned.
 * @param state - a fold (after folding every stored event in order).
 * @returns the balanced tail state.
 */
export function sweepFoldScan(state: SweepFold): SweepScan {
  const route = state.pending ?? state.lastUsed
  return {
    open: state.open,
    ...(state.contextTokens === undefined ? {} : { contextTokens: state.contextTokens }),
    ...(route === undefined ? {} : { route }),
    ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
    ...(state.interruptedTail ? { interruptedTail: true as const } : {}),
  }
}

/**
 * Balance a raw (unbalanced) stored event list and report its tail state.
 * @param events - events in seq order exactly as `SessionPersistence` returns
 *   them (no synthetic closers — that is what distinguishes an orphan from a
 *   session already resumed after an interruption).
 * @returns whether the log ends inside a turn, the last observed context
 *   size for the 1M watermark gate, the route the log proves (see
 *   {@link SweepScan.route}), the tail's error identity when the last
 *   `turn/end` was an `error` (see {@link SweepScan.lastError}), and whether
 *   the tail closer was the crash `interrupted` marker (see
 *   {@link SweepScan.interruptedTail}).
 */
export function scanOpenTurn(events: readonly SessionEvent[]): SweepScan {
  const state = createSweepFold()
  for (const event of events) foldSweepEvent(state, event)
  return sweepFoldScan(state)
}

/**
 * The confirm-cache face the sweep drives (乙 of boot-sweep-starve-1228): a
 * scan remembered under the transcript's PRE-read revision, served only while
 * the revision still matches. Implemented by `sweep-confirm.ts` (a
 * `<dsh-home>` file); declared here as a structural face so the module graph
 * stays one-way — sweep-confirm imports this file, never the reverse.
 */
export interface SweepConfirmCache {
  /**
   * The transcript's current revision (`size:mtimeMs`), captured BEFORE the
   * confirm read: `remember` stamps exactly this value, so bytes appended
   * during the read invalidate the record on the next boot instead of
   * serving a scan computed from older bytes.
   * @param sessionId - the session whose transcript to stat.
   * @returns the revision key, or `undefined` when the transcript is gone.
   */
  revision(sessionId: string): string | undefined
  /**
   * A cached scan while the transcript's revision still matches; any miss
   * (never seen / grown / shrunk / gone / corrupt record) = fresh read.
   * @param sessionId - the session to serve.
   * @returns the remembered scan, or `undefined` to read.
   */
  lookup(sessionId: string): SweepScan | undefined
  /**
   * Remember a confirm under its pre-read revision (best-effort: a cache
   * write fault must never break the sweep — the next boot just reads fresh).
   * @param sessionId - the confirmed session.
   * @param revision - the pre-read revision key from {@link revision}.
   * @param scan - the fold result to serve next time.
   * @param at - wall clock of the confirm (evidence only).
   */
  remember(sessionId: string, revision: string, scan: SweepScan, at: number): void
}

/** Boot-sweep collaboration surface; the plugin shell binds it to the live host services. */
export interface BootSweepDeps {
  /** Visible list rows (archived excluded). Rejections are retried — boot readiness races. */
  listRows: (signal: AbortSignal) => Promise<readonly SweepRow[]>
  /** Raw stored events for one session; `undefined` when the persistence seam is missing (fail closed). */
  readEvents: ((sessionId: string, signal: AbortSignal) => Promise<readonly SessionEvent[]>) | undefined
  /**
   * Lean confirm read (甲 of boot-sweep-starve-1228): balance ONE session's
   * stored transcript straight into a {@link SweepScan} — walk the multi-frame
   * zstd, parse and fold, retain NOTHING. The array path's full event
   * materialisation (decode + vocabulary validate + freeze; the retention
   * behind a measured 894s single read on a 22k-frame transcript at 1.7GB
   * free memory) is what starved the post-restart boot sweep. Present in the
   * plugin shell; absent in older bindings, which keep the `readEvents` path
   * (the lean read wins whenever both are bound).
   */
  readScan?: (sessionId: string, signal: AbortSignal) => Promise<SweepScan>
  /**
   * Confirm cache (乙 of boot-sweep-starve-1228): hits replace the read, so a
   * second restart re-serves the first restart's confirm while the transcript
   * is untouched. Fail-open by contract (miss/corruption = fresh read, never
   * a wrong scan): a cache fault can only cost time, never widen what the
   * sweep decides.
   */
  confirmStore?: SweepConfirmCache
  /** Whether a live Agent owns the session right now (re-checked after the raw read, before deciding). */
  isAttached: (sessionId: string) => boolean
  /** Fold the confirmed orphan's usage into the watermark gate, then run the ruled gates (zero quota). */
  decide: (sessionId: string, at: number, contextTokens: number | undefined) => PolicyRecord[]
  /**
   * Seed the machine's per-session route from the stored log before deciding.
   * Optional so older bindings keep compiling; without it a boot decision
   * gates `route-unknown` and parks fail-closed until a `model/selection`
   * that an idle session never emits (the 2026-11-18 boot deadlock).
   */
  seedRoute?: (sessionId: string, route: { readonly provider: string; readonly model?: string }) => void
  /**
   * Whether a closed tail's failure would enter the revival flow (design
   * §4.2 rule two): the policy's ONE effective classification — the raw
   * `refineFailureCode` first, then the ruled/config lists with the
   * learner's admission/eviction — so the sweep's screen-confirm and the
   * live error path can never classify a code differently. Optional so
   * older bindings keep compiling; WITHOUT it a closed-error candidate
   * fails closed (confirmed-closed, never decided).
   */
  reviveClass?: (code: string, message: string) => boolean
  /**
   * Whether an unexpired wall suspension holds this session right now
   * (quota-strand-restart-1222): the confirm step admits a QUOTA tail back
   * into decide only while NO wall is held — the policy wall map is
   * in-memory, so a restart clears every hold and the confirm face must not
   * keep parking that row as confirmed-closed (2026-12-21 five-session
   * strand). Optional so older bindings keep compiling; absent reads as "no
   * wall held", but the admission also requires a QUOTA tail, so a missing
   * binding never widens any other class.
   */
  wallActive?: (sessionId: string, at: number) => boolean
  /** Log every record and queue the nudge for revive decisions (the existing applyRecords path). */
  apply: (records: PolicyRecord[]) => void
  /** Sweep-scoped structured evidence line. */
  log: (record: LogRecord) => void
  /** Clock (the host supplies `Date.now`). */
  now: () => number
  /** Disposal cancellation: the sweep stops between sessions and lists quietly. */
  signal: AbortSignal
  /** Delay between list attempts (boot plumbing; tests shrink it). */
  retryMs?: number
}

/** List attempts before the sweep gives up with a loud line (boot readiness races). */
const LIST_ATTEMPTS = 6
/** Default delay between list attempts. */
const LIST_RETRY_MS = 1000

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

function hasTurnBoundary(row: SweepRow): boolean {
  return row.projections?.values.turnBoundary !== undefined
}

function isRevive(record: PolicyRecord): boolean {
  return record.kind === 'decision' && record.action === 'revive'
}

/**
 * List rows once the host projection faces answer; a rejection (services still
 * coming up) or a listing that carries no `turnBoundary` anywhere (projection
 * units still registering) waits and retries within the attempt budget.
 * @param deps - bound sweep surface.
 * @returns the rows, or `undefined` when the sweep must stop (logged or aborted).
 */
async function listRowsWhenReady(deps: BootSweepDeps): Promise<readonly SweepRow[] | undefined> {
  let lastError: unknown
  for (let attempt = 0; attempt < LIST_ATTEMPTS; attempt++) {
    if (attempt > 0) await wait(deps.retryMs ?? LIST_RETRY_MS, deps.signal)
    if (deps.signal.aborted) return undefined
    try {
      const rows = await deps.listRows(deps.signal)
      // No row carries turnBoundary: either the projection units are still
      // registering mid-boot (retry) or this deployment has no projection
      // cache at all (the last attempt falls through to raw reads).
      if (rows.length > 0 && attempt + 1 < LIST_ATTEMPTS && !rows.some(hasTurnBoundary)) continue
      return rows
    } catch (error) {
      lastError = error
    }
  }
  deps.log({
    kind: 'log',
    at: deps.now(),
    event: 'boot-sweep-failed',
    detail: { stage: 'list', error: String(lastError).slice(0, 300) },
  })
  return undefined
}

/**
 * Run one boot sweep: list → screen → raw confirm → decided nudges.
 * Never throws: every failure lands as a `boot-sweep-failed` line, and an
 * unconfirmed session is never nudged (fail closed).
 * @param deps - bound host services (see {@link BootSweepDeps}).
 */
export async function runBootSweep(deps: BootSweepDeps): Promise<void> {
  const startedAt = Date.now()
  try {
    const rows = await listRowsWhenReady(deps)
    if (rows === undefined) return
    const candidates: SweepRow[] = []
    let live = 0
    let closed = 0
    let unknown = 0
    for (const row of rows) {
      const cls = classifySweepRow(row)
      if (cls === 'live') live += 1
      else if (cls === 'closed') closed += 1
      else {
        candidates.push(row)
        if (cls === 'unknown') unknown += 1
      }
    }
    const readEvents = deps.readEvents
    const readScan = deps.readScan
    if (candidates.length > 0 && readEvents === undefined && readScan === undefined) {
      deps.log({
        kind: 'log',
        at: deps.now(),
        event: 'boot-sweep-failed',
        detail: { stage: 'read', error: 'sessionPersistence unavailable — candidates cannot be confirmed' },
      })
      return
    }
    let reads = 0
    // 乙: confirms served from the confirm cache instead of a transcript read
    // (reads still counts them — candidates == reads means "every candidate
    // confirmed exactly once", hit or fresh).
    let cacheHits = 0
    let maxReadMs = 0
    let maxReadId: string | undefined
    let revived = 0
    let parked = 0
    let confirmedClosed = 0
    // Rows skipped because a live Owner is attached AND actually driving a
    // turn (raw tail open). An attach alone never lands here — see the guard
    // below (revive-attach-sweep-1206).
    let attached = 0
    if (readEvents !== undefined || readScan !== undefined) {
      const tick = makeSliceClock()
      for (const row of candidates) {
        if (deps.signal.aborted) break
        // restart-frame-lag A案: a REAL timer gap between candidate reads once
        // the slice budget is spent — the loop never yielded before.
        // oxlint-disable-next-line no-await-in-loop -- the awaited gap IS the boot trickle (restart-frame-lag A案), per-iteration by design
        await tick()
        let scan: SweepScan
        try {
          const store = deps.confirmStore
          const cached = store?.lookup(row.sessionId)
          if (cached !== undefined) {
            // 乙: the transcript is byte-identical to a previous confirm, so
            // the remembered fold IS this read — a restart re-confirm is free.
            scan = cached
            cacheHits += 1
            reads += 1
          } else {
            // Revision BEFORE the read: bytes appended while the confirm reads
            // must invalidate the record on the next boot (stale-fold guard).
            const revision = store?.revision(row.sessionId)
            const readStart = deps.now()
            if (readScan !== undefined) {
              // 甲: the lean read — walk, parse, fold, retain nothing.
              scan = await readScan(row.sessionId, deps.signal)
            } else if (readEvents !== undefined) {
              scan = scanOpenTurn(await readEvents(row.sessionId, deps.signal))
            } else {
              // Unreachable: the seam guard above returns when both are absent.
              throw new Error('confirm seam missing')
            }
            const readMs = deps.now() - readStart
            if (readMs > maxReadMs) {
              maxReadMs = readMs
              maxReadId = row.sessionId
            }
            reads += 1
            if (revision !== undefined) store?.remember(row.sessionId, revision, scan, deps.now())
          }
        } catch (error) {
          deps.log({
            kind: 'log',
            at: deps.now(),
            event: 'boot-sweep-failed',
            sessionId: row.sessionId,
            detail: { stage: 'read', error: String(error).slice(0, 300) },
          })
          continue
        }
        if (!scan.open) {
          // Design §4.2 rule two + the restart-killed leg
          // (restart-killed-no-revive-1130): a closed tail re-enters the
          // decide face when its last `turn/end` was an `error` the policy
          // still classifies as revivable (raw log beats the projection
          // screen), OR when that closer is the crash `interrupted` marker —
          // machine death closed on disk (the loop never emits it live, so a
          // human stop `aborted` never lands here). Any other closer — and
          // any wall/other-class or evicted code, or an unbound classifier —
          // stays confirmed-closed (宁漏不误复活), UNLESS the row carries an
          // unsettled background job (回执待投): the receipt only rides the
          // next resume and no event path wakes the session for it, so that
          // third admission rides the decide chain too —
          // taskRef content/tech/ai/dsh/tasks.md#bgjob-receipt-wake-1216.
          // The admitted tail rides the SAME zero-quota decide chain:
          // breaker/wall/watermark/stagger in `onBootSweep`, then the
          // frozen/ask-card/cooldown v2 gates — no gate is exempted.
          const tail = scan.lastError
          const errorRevivable =
            tail !== undefined && deps.reviveClass !== undefined && deps.reviveClass(tail.code, tail.message)
          if (!errorRevivable && scan.interruptedTail !== true && openBgJobsOpen(row).length === 0) {
            // quota-strand-restart-1222: a QUOTA tail with NO wall held in
            // memory (the wall map is in-memory — a restart clears it) drops
            // the confirmed-closed park and rides the SAME decide chain
            // below: breaker/wall/watermark/stagger, then the frozen/
            // ask-card/cooldown/probe gates — no gate exempted, and QUOTA
            // stays ruled wall-class (reviveClass never widens). A held
            // wall — or any other wall code — keeps the 宁漏不误 park, the
            // zero-burn counterexample the fixtures pin.
            const quotaTail = tail !== undefined && tail.code === 'QUOTA'
            const wallHeld = deps.wallActive?.(row.sessionId, deps.now()) ?? false
            if (!(quotaTail && !wallHeld)) {
              confirmedClosed += 1
              continue
            }
          }
        }
        // The row may have been attached between list and read — but an
        // attach alone only resumes the Agent, it does NOT open a turn
        // (browser auto re-attach at boot pulls the Agent up idle: measured
        // 2026-12-06 13:09 — session-d22d85fc attached 13:09:24, its next
        // `turn/start` only at 13:33:44). So the skip needs BOTH: a live
        // Owner attached AND the raw tail proving a turn is really open.
        // Attached-idle (no open turn) keeps riding the decide chain below —
        // it is not someone's live work, and parking it there was the
        // revive-attach-sweep-1206 red-light hang. Never double-drive a
        // session whose turn is actually running.
        if (scan.open && deps.isAttached(row.sessionId)) {
          attached += 1
          continue
        }
        // Route evidence lands before the decision: the v2 gate reads the
        // machine's per-session route, and a boot decision with none parks
        // fail-closed (route-unknown) until a model/selection that an idle
        // session never emits.
        if (scan.route !== undefined) deps.seedRoute?.(row.sessionId, scan.route)
        const records = deps.decide(row.sessionId, deps.now(), scan.contextTokens)
        deps.apply(records)
        if (records.some(isRevive)) revived += 1
        else parked += 1
      }
    }
    if (deps.signal.aborted && reads < candidates.length) {
      // 甲/乙 acceptance evidence: a sweep cut between candidates says so
      // LOUDLY with its processed/remaining counts — the summary line alone
      // cannot distinguish "every candidate confirmed" from "abandoned
      // half-way" (the post-restart starvation signature).
      deps.log({
        kind: 'log',
        at: deps.now(),
        event: 'boot-sweep-interrupted',
        detail: { processed: reads, remaining: candidates.length - reads, candidates: candidates.length },
      })
    }
    deps.log({
      kind: 'log',
      at: deps.now(),
      event: 'boot-sweep',
      detail: {
        rows: rows.length,
        live,
        closed,
        candidates: candidates.length,
        unknown,
        reads,
        cacheHits,
        revived,
        parked,
        confirmedClosed,
        attached,
      },
    })
    bootTrace('boot-sweep', startedAt, {
      rows: rows.length,
      candidates: candidates.length,
      reads,
      cacheHits,
      maxReadMs,
      maxReadId,
    })
  } catch (error) {
    try {
      deps.log({
        kind: 'log',
        at: deps.now(),
        event: 'boot-sweep-failed',
        detail: { stage: 'sweep', error: String(error).slice(0, 300) },
      })
    } catch {
      // A failing logger during shutdown must not become an unhandled rejection.
    }
  }
}
