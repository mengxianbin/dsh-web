/**
 * 闸① 409 防双跑 — native 换源 (fsm-retire L8b 批3a, 判据继承 fsm-rebind-1126).
 *
 * Replaces the FSM-state read (`fsmLiveGateOf(await seam.get(origin, 'state'))`)
 * with the native face `GET /api/session.query?meta.taskRef=<encoded>` — the
 * same dispatch judgment, from a source that dies with neither the FSM file
 * nor its routes:
 *
 *   · `live`      — a bound row still open or executing
 *                   (`archived !== true || running === true`) → 409 双跑拦.
 *                   This mirrors the old「记录非终态 ∧ session.id 非空」
 *                   session-presence semantics: an IDLE bound session still
 *                   gates (a `running`-only reading would let an idle binding
 *                   double-dispatch — the exact 20:48 burn the gate exists
 *                   for). `archived && !running` = durably gone → clear.
 *   · `clear`     — no row / every bound row durably archived → 放行.
 *   · `unreadable`— fetch failed, non-200, or a malformed envelope → the
 *                   route answers 503 fail-closed (fsm-state-readfail-1201's
 *                   contract, source swapped;⛔ never a silent pass).
 *
 * Contract notes:
 *   · `session.query` is a loopback-fenced `auth:'anonymous'` GET (harness
 *     `session-query/src/routes.ts:332`), so the host's self-call carries no
 *     cookie — same precedent as `archive-verdict.ts:1215` and revive
 *     `v2-chain.ts:244`. The dispatch seam's browser-auth cookie minting
 *     (`mintCookie`) left with the FSM routes it existed for.
 *   · `?meta.taskRef=` matches the session **extension area** only. Bindings
 *     that predate `extensions.taskRef` (extensions are create-once, no
 *     backfill path — session-ext-area-design-1217) are invisible here and
 *     ride the quick ledger's regression gate (`findAlive`) below this one —
 *     the two sources are complementary, not duplicated.
 *   · `?meta.<key>` values are capped at 500 chars
 *     (`SESSION_QUERY_META_VALUE_MAX = SESSION_EXTENSIONS_VALUE_MAX`); every
 *     real taskRef (`<board path>#<anchor>`, ≤ 2000 by dispatch validation)
 *     that exceeds it answers unreadable → 503 fail-closed, never a pass.
 * @module dsh-session-dispatch/host/native-live-gate
 */

/** 闸① verdict for one taskRef — same three arms the FSM gate answered. */
export type LiveGateVerdict =
  /** A bound row is open or executing → same taskRef already has a live session (409). */
  | { readonly kind: 'live'; readonly sessionId: string }
  /** No row / every bound row durably archived → 放行建会话. */
  | { readonly kind: 'clear' }
  /** fetch failed / non-200 / malformed body → fail-closed 503 (⛔ 不放行). */
  | { readonly kind: 'unreadable'; readonly detail: string }

/**
 * The composed gate face bound into `DispatchServices.liveGate` — structural
 * so tests inject verdict doubles and production binds {@link readNativeLiveGate}.
 */
export type DispatchLiveGate = (origin: string, taskRef: string) => Promise<LiveGateVerdict>

/** The `session.query` row columns this gate reads (structural subset). */
interface SessionQueryRow {
  readonly id?: unknown
  readonly archived?: unknown
  readonly running?: unknown
}

function isRow(value: unknown): value is SessionQueryRow {
  return typeof value === 'object' && value !== null
}

/**
 * Read the liveness verdict out of `session.query` rows — pure, so specs
 * drive the predicate matrix directly. Rows arrive including archived (the
 * meta mode never pre-excludes); the first open-or-executing row wins.
 * @param rows - the `rows` array of one `{ok:true, rows:[…]}` envelope.
 * @returns live (with the row's session id) / clear / unreadable (a live row
 *   with no usable id fails CLOSED — the gate never guesses an id).
 */
export function liveGateOfRows(rows: readonly unknown[]): LiveGateVerdict {
  for (const row of rows) {
    if (!isRow(row)) continue
    const open = row.archived !== true || row.running === true
    if (!open) continue
    if (typeof row.id !== 'string' || row.id === '') {
      return { kind: 'unreadable', detail: 'session.query live row carries no id' }
    }
    return { kind: 'live', sessionId: row.id }
  }
  return { kind: 'clear' }
}

/** Truncated error text for a verdict detail (mirrors the route layer's cap). */
function causeOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300)
}

/**
 * The production gate: query the native face for one taskRef's bound rows
 * and answer the 409 verdict. Never throws — every failure lands in
 * `unreadable` so the route's 503 fail-closed arm owns the wire shape.
 * @param origin - the dispatch request's own loopback origin (fence proved it).
 * @param taskRef - the dispatched task reference (URL-encoded into `?meta.taskRef=`).
 * @param options - test seams: `fetchImpl` double, `timeoutMs` budget.
 * @returns live / clear / unreadable.
 */
export async function readNativeLiveGate(
  origin: string,
  taskRef: string,
  options: { readonly fetchImpl?: typeof fetch; readonly timeoutMs?: number } = {},
): Promise<LiveGateVerdict> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 5_000
  let response: Response
  try {
    response = await fetchImpl(
      `${origin}/api/session.query?meta.taskRef=${encodeURIComponent(taskRef)}`,
      { signal: AbortSignal.timeout(timeoutMs) },
    )
  } catch (error) {
    return { kind: 'unreadable', detail: `session.query fetch failed: ${causeOf(error)}` }
  }
  if (!response.ok) return { kind: 'unreadable', detail: `session.query HTTP ${String(response.status)}` }
  const body = await response.json().catch(() => undefined) as { ok?: unknown; rows?: unknown } | undefined
  if (body === undefined || body.ok !== true || !Array.isArray(body.rows)) {
    return { kind: 'unreadable', detail: 'session.query malformed response (expected {ok:true, rows:[…]})' }
  }
  return liveGateOfRows(body.rows)
}
