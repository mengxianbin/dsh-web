/**
 * Same-origin HTTP client for the dsh-task-fsm host routes. One cached
 * lookup per page per session (hover mounts read the cache); an unreachable
 * endpoint or a 404 renders quiet absence (never a banner).
 *
 * Two extra seams serve the frozen-open face (frozen-open-1123):
 * `peekFsmView` is the synchronous cache read the shell's wiring uses when
 * catching up, `refreshFsmView` forces a fresh fetch (the watcher's poll),
 * and `subscribeFsmViews` fires on every RESOLVED success so the publish
 * wiring reacts to freeze transitions. Cache hits do not notify (a hit is
 * not a change); a failed fetch never notifies either — the last known state
 * stays authoritative until a success replaces it (fail-safe: a transient
 * error cannot thaw a frozen takeover).
 *
 * fsm-tri-fetch-retry-1130 (2026-11-30) rewires the read leg around the
 * measured failure: 13 rows each fired their own GET, each answer taking
 * 13–31 s against this module's 5 s budget, so every first read aborted —
 * and the timed-out catch then cached that failure as `null`, a poisoned
 * page cache that hid a row's button until a full reload. The rewire:
 * lookups coalesce into ONE answer per mount wave (≥2 cold ids → a single
 * `?ids=` batch request, 1 id keeps the old `?id=` shape so the watcher's
 * 404 stop rule is untouched), a failure is never cached (fail-safe: the
 * last known state stays authoritative), transient lookup/action-refresh
 * failures enter one bounded backoff cycle (1 s → 2 s → 4 s, then it stops —
 * at most 1 attempt + 3 retries; the frozen watcher opts out: its fixed 5 s
 * cadence is its retry owner, see FsmRefreshPolicy), and cache entries age
 * out after a TTL so an aged mount revalidates in the background
 * (stale-while-revalidate: the known value paints at once, the refresh
 * heals it) instead of trusting an hour-old view or blanking the row.
 *
 * `refreshFsmViewOutcome` is the same forced fetch carrying the HTTP verdict
 * (fsm-poll-404-1124): exactly 404 means the session has no FSM record, which
 * is the watcher's stop-polling signal; 5xx / network / timeout resolve with
 * `notFound: false` so a transient failure never silences a live watcher.
 *
 * The two human actions (freeze-master-switch-1128 分期2) invert the quiet
 * rule on purpose: `wakeFsmSession` / `setFsmFreezeControl` are POSTs whose
 * refusal must be loud — a `console.warn` on every failure path plus the
 * error text returned for the card's alert line. Quiet absence is for
 * lookups; it never extends to a human's click that did not happen.
 * @module @linxin666/dsh-task-fsm/client/api
 */

/** Verdict of one forced refresh (the watcher's 404-stop seam). */
export interface FsmRefreshOutcome {
  /** Fresh view on a resolved success; null when absent or unreachable. */
  readonly view: FsmSessionView | null
  /** Exactly HTTP 404 — no FSM record for this session (stop-polling signal). */
  readonly notFound: boolean
}

/** Queue verdict projection served by GET /api/task-fsm/session. */
export interface FsmQueueView {
  tier: 'none' | 'red' | 'yellow'
  reason: string
  label: '红' | '黄' | '不入' | '—' // i18n-allow: type-level mirror of host core/queue.ts design-row terms (runtime copy owned by the host half)
  example: string
}

/** Four-piece hover answers (§4.2). */
export interface FsmSubReasons {
  what: string
  why: string
  who: '人' | 'worker' | 'host' | '—' // i18n-allow: type-level mirror of host-served owner vocabulary (zh-first package, locales fall back to zh)
  next: string
}

/** The hover projection of one session row. */
export interface FsmSessionView {
  taskRef: string
  title?: string
  state: string
  queue: FsmQueueView
  session?: { id: string; mode: 'active' | 'frozen' | 'locked'; reason: string }
  subreasons: FsmSubReasons
  pendingAck: boolean
  /**
   * Freeze master switch as projected by GET /api/task-fsm/session
   * (freeze-master-switch-1128 分期3): false = the human freeze/thaw entries
   * on the frozen card are gated off — same config key as the host routes and
   * the watcher (one switch, three faces 同开同关). Optional with absent =
   * open, mirroring the config schema's default(true): only an explicit false
   * closes it, and the routes enforce server-side either way.
   */
  freezeEnabled?: boolean
  /**
   * §6.4 three-state control as projected by GET /api/task-fsm/session
   * (freeze-master-switch-1128 返工·行尾三态下拉): absent = 自动托管 (the
   * schema's `freezeControl?` default). Drives the row-end dropdown's
   * current-state icon and the「我改过谁」lamp.
   */
  freezeControl?: 'auto' | 'human-freeze' | 'human-thaw'
}

/** One cache entry carries its age (fsm-tri-fetch-retry-1130 TTL). */
interface FsmCacheEntry {
  readonly view: FsmSessionView | null
  readonly at: number
}

/**
 * Page-cache TTL: an entry older than this is served stale AND revalidated
 * in the background (stale-while-revalidate) — bounded staleness, bounded
 * memory (entries only exist for ids this page has actually seen).
 */
const FSM_CACHE_TTL_MS = 60_000

/** Per-attempt fetch ceiling: a stalled endpoint must not hold a row hostage. */
const FSM_FETCH_TIMEOUT_MS = 5_000

/**
 * Bounded backoff after the 1st…3rd failed read (fsm-tri-fetch-retry-1130
 * L2): 1 s → 2 s → 4 s and then the cycle STOPS — at most 1 attempt + 3
 * retries per cycle, so a dead endpoint is never hammered (a new cycle only
 * starts on a later read attempt), while a recovered endpoint heals the row
 * without a page reload. Index = retries failed so far; `undefined` = exhausted.
 */
const FSM_RETRY_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000]

const cache = new Map<string, FsmCacheEntry>()
/**
 * Forced-refresh dedup (watcher + action path): one in-flight single-id leg
 * per id. `wantsRetry` is the retry POLICY of the leg: participants opt in
 * (default — the bounded backoff, L2) or out (the watcher's fixed 5 s cadence
 * IS its retry; stacking a second loop would double its request rate — one
 * retry owner per failure source), and any opted-in participant upgrades the
 * shared leg on a transient failure.
 */
interface FsmSingleLeg {
  readonly promise: Promise<FsmRefreshOutcome>
  wantsRetry: boolean
}
const inflight = new Map<string, FsmSingleLeg>()
/**
 * Lookup cycles (fsm-tri-fetch-retry-1130): one per session id, joinable by
 * concurrent lookups — this is the single-flight dedup. The cycle resolves on
 * the first settled answer (success or failure), never later than the read.
 */
const cycles = new Map<string, { promise: Promise<FsmRefreshOutcome>; resolve: (outcome: FsmRefreshOutcome) => void }>()
/** Ids queued for the next coalesced flush (the batch fan-out collapse, 13→1). */
const flushQueue = new Set<string>()
/** Active bounded-retry state per id; absent = no retry cycle. */
const retries = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> | undefined }>()
let flushTimer: ReturnType<typeof setTimeout> | undefined
const subscribers = new Set<(sessionId: string, view: FsmSessionView | null) => void>()

/** Test seam: drop the page cache, in-flight legs, retry timers and every subscriber between cases. */
export function resetFsmLookup(): void {
  cache.clear()
  inflight.clear()
  cycles.clear()
  flushQueue.clear()
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
  for (const state of retries.values()) {
    if (state.timer !== undefined) clearTimeout(state.timer)
  }
  retries.clear()
  subscribers.clear()
}

/**
 * Subscribe to every RESOLVED view fetch (first fetch or forced refresh).
 * @param listener - called with the session id and its view (null = no record).
 * @returns the unsubscribe function.
 */
export function subscribeFsmViews(
  listener: (sessionId: string, view: FsmSessionView | null) => void,
): () => void {
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
  }
}

function notifyFsmViews(sessionId: string, view: FsmSessionView | null): void {
  // Set iteration is well-defined under mutation: a listener unsubscribed
  // mid-notify is simply not visited again, a newly added one is.
  for (const listener of subscribers) {
    try {
      listener(sessionId, view)
    } catch {
      // One bad listener never blocks the rest (seat-occupant isolation).
    }
  }
}

/**
 * Synchronous cache peek (no fetch, no side effect). A stale entry is still
 * handed back — the catch-up seam wants the KNOWN value; freshness (TTL)
 * only gates network lookups in {@link lookupFsmView}.
 * @param sessionId - the row's session id.
 * @returns the cached view, null when cached as "no record", undefined when
 *   nothing has been fetched for this session yet.
 */
export function peekFsmView(sessionId: string): FsmSessionView | null | undefined {
  const entry = cache.get(sessionId)
  return entry === undefined ? undefined : entry.view
}

/**
 * Session ids currently warm in the page cache — the catch-up seam for
 * wiring that mounted after fetches already resolved (test seams, reloads).
 * @returns the warm session ids.
 */
export function fsmCachedSessionIds(): string[] {
  return [...cache.keys()]
}

/** One joinable cycle gate (promise + its resolve), per session id. */
function createOutcomeGate(): { promise: Promise<FsmRefreshOutcome>; resolve: (outcome: FsmRefreshOutcome) => void } {
  // The executor runs synchronously, so `resolve` is assigned before anyone
  // can call it; the definite-assignment assertion keeps a placeholder fn out
  // (oxlint unicorn/consistent-function-scoping flagged the inline noop).
  let resolve!: (outcome: FsmRefreshOutcome) => void
  const promise = new Promise<FsmRefreshOutcome>((done) => { resolve = done })
  return { promise, resolve }
}

/** Resolve and forget a lookup cycle's gate, if one is open (idempotent). */
function resolveCycle(sessionId: string, outcome: FsmRefreshOutcome): void {
  const cycle = cycles.get(sessionId)
  if (cycle === undefined) return
  cycles.delete(sessionId)
  cycle.resolve(outcome)
}

/**
 * A settled ANSWER: joins the cache, ends the id's bounded-retry cycle
 * (the service answered — the row stops asking), resolves its lookup cycle
 * and notifies subscribers. Never called for a failure (fail-safe above).
 * @param sessionId - the answered session id.
 * @param view - its view, or null for a settled quiet absence (found:false).
 */
function answerFsmView(sessionId: string, view: FsmSessionView | null): void {
  cache.set(sessionId, { view, at: Date.now() })
  retries.delete(sessionId)
  resolveCycle(sessionId, { view, notFound: false })
  notifyFsmViews(sessionId, view)
}

/**
 * Schedule the next leg of one id's bounded backoff cycle (fsm-tri-fetch-
 * retry-1130 L2): 1 s → 2 s → 4 s after 1st…3rd retry, then it stops with a
 * loud console line. One timer per id — concurrent failures of the same id
 * share one leg (single-flight on the retry side too).
 * @param sessionId - the failed session id.
 */
function scheduleFsmRetry(sessionId: string): void {
  const state = retries.get(sessionId) ?? { attempts: 0, timer: undefined }
  retries.set(sessionId, state)
  if (state.timer !== undefined) return // one leg at a time per id
  const delay = FSM_RETRY_BACKOFF_MS[state.attempts]
  if (delay === undefined) {
    retries.delete(sessionId)
    console.warn(`[task-fsm] read retry exhausted for ${sessionId} (1s/2s/4s bounded, fsm-tri-fetch-retry-1130)`)
    return
  }
  state.timer = setTimeout(() => {
    state.timer = undefined
    state.attempts += 1
    flushQueue.add(sessionId)
    scheduleFsmFlush()
  }, delay)
}

/** A batch/first read failed: resolve its cycle fail-open (NO cache, NO notify) and enter the backoff. */
function failFsmBatch(ids: readonly string[]): void {
  for (const sessionId of ids) {
    scheduleFsmRetry(sessionId)
    resolveCycle(sessionId, { view: null, notFound: false })
  }
}

/**
 * One single-id GET (`?id=` — byte-identical URL, watcher 404 stop rule
 * preserved). Shared by forced refreshes and single-id lookup legs through
 * {@link ensureSingleFetch}; a transient failure enters the bounded backoff
 * only when the leg's participants opted in (`leg.wantsRetry`).
 * @param sessionId - the session to read.
 * @param leg - the shared in-flight leg carrying the retry policy.
 * @returns the HTTP verdict. Never rejects.
 */
async function fetchFsmSingle(sessionId: string, leg: FsmSingleLeg): Promise<FsmRefreshOutcome> {
  try {
    const response = await fetch(`/api/task-fsm/session?id=${encodeURIComponent(sessionId)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FSM_FETCH_TIMEOUT_MS),
    })
    if (response.ok) {
      const body = await response.json() as { ok?: boolean; found?: boolean; view?: FsmSessionView }
      const view = body.ok === true && body.found === true && body.view !== undefined ? body.view : null
      answerFsmView(sessionId, view)
      return { view, notFound: false }
    }
    // A non-2xx answer is NOT cached and does NOT notify (last known state
    // stays). Exactly 404 = no FSM record (the watcher's stop signal — a
    // DEFINITIVE answer, so no retry); every other status is transient and
    // enters the bounded backoff when the leg opted in, still failing open
    // (it never claims "no record", so a 5xx can never stop the watcher's
    // poll — the watcher's own cadence carries it otherwise).
    const notFound = response.status === 404
    if (notFound) retries.delete(sessionId)
    else if (leg.wantsRetry) scheduleFsmRetry(sessionId)
    const outcome: FsmRefreshOutcome = { view: null, notFound }
    resolveCycle(sessionId, outcome)
    return outcome
  } catch {
    // Timeout / network failure: fail-open WITHOUT poisoning the cache —
    // this catch used to `cache.set(sessionId, null)`, which is exactly why
    // one timed-out first read hid the row's button until a reload
    // (fsm-tri-fetch-retry-1130 P1: failure is not a value).
    if (leg.wantsRetry) scheduleFsmRetry(sessionId)
    const outcome: FsmRefreshOutcome = { view: null, notFound: false }
    resolveCycle(sessionId, outcome)
    return outcome
  } finally {
    inflight.delete(sessionId)
  }
}

/**
 * Dedup wrapper: one in-flight single-id read per id (refresh + single
 * lookup legs share it; a later participant may upgrade the leg to retry).
 * @param sessionId - the session to read.
 * @param wantsRetry - whether a transient failure should enter the bounded backoff.
 * @returns the shared leg's promise.
 */
function ensureSingleFetch(sessionId: string, wantsRetry: boolean): Promise<FsmRefreshOutcome> {
  const pending = inflight.get(sessionId)
  if (pending !== undefined) {
    if (wantsRetry) pending.wantsRetry = true
    return pending.promise
  }
  const gate = createOutcomeGate()
  const leg: FsmSingleLeg = { promise: gate.promise, wantsRetry }
  inflight.set(sessionId, leg)
  void fetchFsmSingle(sessionId, leg).then(gate.resolve)
  return gate.promise
}

/**
 * One batched GET (`?ids=a,b,c` — fsm-tri-fetch-retry-1130 L1.3: the whole
 * mount wave collapses to ONE request / ONE server load+parse, 13→1). Every
 * addressed id comes back as its own `{id, found, view?}` row (missing id →
 * found:false — the single-id quiet-absence face, no semantics change); a
 * row this answer did not carry fails THAT id alone.
 * @param ids - the coalesced id set (≥2).
 * @returns nothing; each id's cycle resolves through answer/fail. Never rejects.
 */
async function fetchFsmBatch(ids: readonly string[]): Promise<void> {
  try {
    const response = await fetch(`/api/task-fsm/session?ids=${ids.map((id) => encodeURIComponent(id)).join(',')}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FSM_FETCH_TIMEOUT_MS),
    })
    if (!response.ok) { failFsmBatch(ids); return }
    const body = await response.json() as { ok?: boolean; results?: unknown }
    if (body.ok !== true || !Array.isArray(body.results)) { failFsmBatch(ids); return }
    const rows = new Map<string, FsmSessionView | null>()
    for (const raw of body.results) {
      if (typeof raw !== 'object' || raw === null) continue
      const row = raw as { id?: unknown; found?: unknown; view?: FsmSessionView }
      if (typeof row.id !== 'string') continue
      rows.set(row.id, row.found === true && row.view !== undefined ? row.view : null)
    }
    for (const sessionId of ids) {
      if (!rows.has(sessionId)) { failFsmBatch([sessionId]); continue }
      answerFsmView(sessionId, rows.get(sessionId) ?? null)
    }
  } catch {
    failFsmBatch(ids)
  }
}

/** Arm the coalescing flush: one macrotask window so a whole mount wave lands in one request. */
function scheduleFsmFlush(): void {
  if (flushTimer !== undefined) return
  flushTimer = setTimeout(() => {
    flushTimer = undefined
    void flushFsmLookups()
  }, 0)
}

/** Drain the queue: 1 id → the old single leg, ≥2 ids → one batch request. */
async function flushFsmLookups(): Promise<void> {
  if (flushQueue.size === 0) return
  const ids = [...flushQueue]
  flushQueue.clear()
  const [only] = ids
  if (ids.length === 1 && only !== undefined) {
    await ensureSingleFetch(only, true) // lookup legs always want the bounded backoff
    return
  }
  await fetchFsmBatch(ids)
}

/**
 * Look up one session's FSM view (cached per page, TTL-bounded).
 *
 * fsm-tri-fetch-retry-1130 read path: a fresh entry answers at once; an
 * in-flight cycle is JOINED (single-flight dedup — concurrent rows of the
 * same id share one read); while an id's bounded retry cycle is healing, a
 * lookup answers with the known value (stale beats blank) or quiet absence
 * and lets the retry's notify land later; otherwise a new cycle opens,
 * queued for the next coalesced flush — a stale entry is still returned at
 * once (stale-while-revalidate, the background refresh paints the update).
 * @param sessionId - the row's session id.
 * @returns the view, or null when absent/unreachable (quiet absence).
 */
export function lookupFsmView(sessionId: string): Promise<FsmSessionView | null> {
  const entry = cache.get(sessionId)
  if (entry !== undefined && Date.now() - entry.at < FSM_CACHE_TTL_MS) return Promise.resolve(entry.view)
  const cycle = cycles.get(sessionId)
  if (cycle !== undefined) return cycle.promise.then((outcome) => outcome.view)
  if (retries.has(sessionId)) return Promise.resolve(entry !== undefined ? entry.view : null)
  const gate = createOutcomeGate()
  cycles.set(sessionId, gate)
  flushQueue.add(sessionId)
  scheduleFsmFlush()
  if (entry !== undefined) return Promise.resolve(entry.view)
  return gate.promise.then((outcome) => outcome.view)
}

/**
 * Force a fresh fetch that bypasses the page cache (the frozen-open
 * watcher's poll and any explicit invalidation); shares an in-flight
 * request instead of stacking duplicates. Subscribers are notified on the
 * resolved success only — see the module header's fail-safe note.
 * @param sessionId - the row's session id.
 * @returns the freshly fetched view, or null when absent/unreachable.
 */
export function refreshFsmView(sessionId: string): Promise<FsmSessionView | null> {
  return refreshFsmViewOutcome(sessionId).then((outcome) => outcome.view)
}

/**
 * Retry policy for one forced refresh (fsm-tri-fetch-retry-1130 L2 —
 * 订阅刷新同带重试).
 */
export interface FsmRefreshPolicy {
  /**
   * Enter the bounded backoff (1 s → 2 s → 4 s, 3-retry cap) on a transient
   * failure? Default true: a one-shot refresh (an action chain's re-read)
   * has no other retry owner, so it carries the backoff. The frozen watcher
   * passes `false`: its fixed 5 s cadence IS its retry (fsm-poll-404-1124 —
   * 404 stops it, every other failure keeps it), and stacking a second loop
   * on top would double its request rate during an outage — one retry owner
   * per failure source.
   */
  readonly retry?: boolean
}

/**
 * Force a fresh fetch and carry the HTTP verdict alongside the view — the
 * frozen watcher's poll seam (fsm-poll-404-1124) and any explicit
 * invalidation. Same fetch, cache and in-flight sharing as before; only the
 * 404 distinction (stop-polling) and the retry policy above are added.
 * @param sessionId - the row's session id.
 * @param options - retry policy (default: bounded backoff on failure).
 * @returns the fresh view plus the exact-404 stop-polling signal.
 */
export function refreshFsmViewOutcome(
  sessionId: string,
  options: FsmRefreshPolicy = {},
): Promise<FsmRefreshOutcome> {
  // Same single-id GET + inflight dedup as before; transient failures enter
  // the bounded backoff for legs that opted in (订阅刷新同带重试, L2) — the
  // watcher's own 5 s cadence and its 404 stop rule are untouched.
  return ensureSingleFetch(sessionId, options.retry !== false)
}

/** Verdict of one human write action (wake / freeze-control): loud by contract. */
export interface FsmActionResult {
  /** True only on a 2xx answer whose body said `ok: true`. */
  readonly ok: boolean
  /** HTTP status when the server answered; absent on network failure. */
  readonly status?: number
  /** Server's `error` (or `detail`) text — surfaced verbatim in the card. */
  readonly error?: string
}

/**
 * POST one human freeze/wake action. Every failure path is loud (task book
 * 分期2: 失败必须响亮): a `console.warn` plus the server's own text returned
 * to the caller, which renders it in the frozen card's alert line. Nothing
 * here ever resolves to quiet absence.
 * @param path - `/api/task-fsm/wake` or `/api/task-fsm/freeze-control`.
 * @param body - JSON body for the route.
 * @param label - log prefix (`wake` / `freeze-control`).
 * @returns the structured verdict.
 */
async function postFsmAction(path: string, body: unknown, label: string): Promise<FsmActionResult> {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    })
    const payload = await response.json().catch(() => undefined) as { ok?: boolean; error?: string; detail?: string } | undefined
    if (!response.ok || payload?.ok !== true) {
      const error = payload?.detail ?? payload?.error ?? `HTTP ${response.status}`
      console.warn(`[task-fsm] ${label} REFUSED status=${response.status}: ${error}`)
      return { ok: false, status: response.status, error }
    }
    return { ok: true, status: response.status }
  } catch (cause) {
    // Network failure / timeout / non-JSON body: still loud, never silent.
    const error = cause instanceof Error ? cause.message : String(cause)
    console.warn(`[task-fsm] ${label} FAILED: ${error}`)
    return { ok: false, error }
  }
}

/**
 * 人解入口 (freeze-master-switch-1128 分期2): release a frozen/locked
 * session through the wake route — the state transition itself (E6 for
 * `prereq-terminal`, E4 for `quota-free`; the host 409s a trigger that does
 * not fit the record's state, and that refusal comes back loud here).
 * @param taskRef - the record to wake.
 * @param trigger - which of the two §3.3 wake triggers to fire.
 * @returns the action verdict (ok / loud error).
 */
export function wakeFsmSession(taskRef: string, trigger: 'prereq-terminal' | 'quota-free'): Promise<FsmActionResult> {
  return postFsmAction('/api/task-fsm/wake', { taskRef, trigger }, 'wake')
}

/**
 * 人冻/人解门位 (freeze-master-switch-1128 分期2): write a record's
 * `freezeControl` gate (`human-freeze` = machine must not auto-wake,
 * `human-thaw` = machine must not auto-freeze, `auto` = back to托管).
 * Idempotent by contract; only 404 fails, and it fails loud.
 * 分期④ 审计留痕 (2026-11-30): body 带 `actor` = 调用面（who），服务端据此落
 * `controlAudit` {who/when/from→to}；缺省值 = 行尾三态下拉这一面。
 * @param taskRef - the record whose gate to set.
 * @param control - the §6.4 three-state control value.
 * @param actor - the calling face recorded in the audit trail (default row menu).
 * @returns the action verdict (ok / loud error).
 */
export function setFreezeControl(
  taskRef: string,
  control: 'auto' | 'human-freeze' | 'human-thaw',
  actor = 'row-menu',
): Promise<FsmActionResult> {
  return postFsmAction('/api/task-fsm/freeze-control', { taskRef, control, actor }, 'freeze-control')
}

/**
 * 人冻动作腿 (返工·动作即置态): fire one FSM transition through the existing
 * transition route. The row menu's 人冻 chains `freeze-control human-freeze`
 * (bit first — the machine never auto-wakes mid-chain) and then this E7
 * (the freeze 本体, active state only; the table refuses other states with a
 * 409 that comes back loud here). The host refuses E7 while the master
 * switch is off (403, same gate as wake/freeze-control).
 * @param taskRef - the record to transition.
 * @param event - the event id (E7 for the human freeze).
 * @param payload - optional transition payload (`reason` lands in session.reason).
 * @returns the action verdict (ok / loud error).
 */
export function transitionFsmSession(
  taskRef: string,
  event: string,
  payload?: { reason?: string },
): Promise<FsmActionResult> {
  return postFsmAction(
    '/api/task-fsm/transition',
    { taskRef, event, ...(payload !== undefined ? { payload } : {}) },
    'transition',
  )
}
