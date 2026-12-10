/**
 * E1 dispatch seam — 方案 A (fsm-host-archive-1125 §2.2, fsm-seam-archive-build-1125 S1):
 * the dispatch route registers the task in the task FSM and fires E1 through
 * loopback HTTP self-calls BEFORE any session work happens, so every dispatch
 * channel (raw POST, dispatch-send, ad-hoc scripts) walks the same G1/G2/G3
 * gate `scripts/dsh/dispatch-send.mjs` implements — one choke point, same
 * semantics, zero cross-plugin import coupling (the loopback fence already
 * admits the self-call).
 *
 * Placement inside the route (施工取舍, §2.2 挂点的最小副作用形):
 *   planLine/scope 抽取 = proceed() 之前（纯函数、零副作用，缺 = 400 拒派）
 *   FSM create          = proceed() 内 409 活会话闸之后、session create 之前
 *                         （409 拒派不落 backlog 记录；G1 在 create 门 fail-closed）
 *   transition E1       = session create 之后（E1 payload 带 sessionId —— §3.2 决定⑤
 *                         的 session id 回写就走这条既有合并语义，schema 零改；
 *                         E1 后记录 = {id, mode:'active'} 生而 active——§6.5 拆冻结
 *                         副作用（freeze-reclaim-phase2-1127 分期2），冻结改由
 *                         watcher（E7）/ 宣告面显式驱动）
 * 豁免（boss 合成锚）：taskRef 无 '#' 锚（taskbot-takeover-* 等）或
 * sessionClass=bot-boss → 不入 FSM（防 boss 轮换被 G1/G3 误拦，§2.3.2）。
 * 失败形态：任何一段失败 = 拒派 4xx 响亮（fail-closed，不回静默放行）；
 * task-fsm 路由不可达（fetch 失败 = status 0）同样拒派并写明 error。
 * @module dsh-session-dispatch/host/fsm-seam
 */
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from '../dsh-home.ts'

/** One loopback response from the task-fsm API (`status 0` = fetch failed). */
export interface FsmSeamResponse {
  readonly status: number
  readonly json: Record<string, unknown>
}

/**
 * Loopback HTTP face the seam calls (injectable so tests can point the
 * origin at a scratch server; production uses `makeLoopbackFsmSeam`).
 */
export interface DispatchFsmSeam {
  post(origin: string, path: string, body: unknown): Promise<FsmSeamResponse>
  get(origin: string, path: string): Promise<FsmSeamResponse>
}

/**
 * G1 worktree 预案 detectors — 同源 `scripts/dsh/dispatch-send.mjs` 的
 * PLAN_PATTERNS（两处字面必须保持一致；m-note 脚本与本包跨仓无法共享 import，
 * 改一处须同步另一处）。
 */
export const PLAN_PATTERNS: readonly RegExp[] = [
  /worktree\s*预案/,
  /开\s*worktree/,
  /EnterWorktree/,
  /\.wt\//,
  /worktree\.py\s+create/,
]

/**
 * First non-empty trimmed prompt line carrying a worktree 预案 (G1 input).
 * @param prompt - the dispatch prompt prose (in hand at the route).
 * @returns the line, or undefined when the task book has no 预案.
 */
export function extractPlanLine(prompt: string): string | undefined {
  return prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '' && PLAN_PATTERNS.some((pattern) => pattern.test(line)))
}

/**
 * Scope key of one taskRef — taskRef 前缀（去锚去文件名，§8.1 结构闭集），
 * 与 `dispatch-send.mjs` 的 scopeKey 计算同式。
 * @param taskRef - `<board path>#<anchor>` reference.
 * @returns the scope key (may be empty for anchor-only references).
 */
export function scopeKeyOf(taskRef: string): string {
  return taskRef.split('#')[0].replace(/\/[^/]*$/, '')
}

/** The seam verdict for one dispatch request (exemption first, then G1 input). */
export type SeamPlan =
  /** Exempt: no '#' anchor (synthetic/boss taskRefs) or bot-boss class → never enters the FSM. */
  | { readonly kind: 'skip' }
  /** Fail-closed before any side effect: 400-refusable G1/scope problems. */
  | { readonly kind: 'refuse'; readonly error: string }
  /** Registered path: scope + worktree 预案 in hand, create/E1 still to run. */
  | { readonly kind: 'run'; readonly scope: string; readonly worktreePlan: string }

/**
 * Decide what the E1 seam does for one dispatch — pure, zero side effects,
 * so the route can refuse before creating anything.
 * @param input - the validated dispatch fields (taskRef already trimmed).
 * @returns skip / refuse / run.
 */
export function planSeam(input: { taskRef: string; sessionClass: string; prompt: string }): SeamPlan {
  // Boss 合成锚豁免（§2.3.2）：无 '#' 锚（taskbot-takeover-* 等合成引用）
  // 与 bot-boss 轮换/接管班都不入 FSM —— 豁免在前，连 planLine 都不抽。
  if (!input.taskRef.includes('#')) return { kind: 'skip' }
  if (input.sessionClass === 'bot-boss') return { kind: 'skip' }
  const scope = scopeKeyOf(input.taskRef)
  if (scope === '') {
    return { kind: 'refuse', error: `taskRef 无目录前缀 → scope 键空（${input.taskRef}）` }
  }
  const planLine = extractPlanLine(input.prompt)
  if (planLine === undefined) {
    return { kind: 'refuse', error: 'guard=G1 任务书缺 worktree 预案（E1 拒派 fail-closed）' }
  }
  return { kind: 'run', scope, worktreePlan: planLine.slice(0, 500) }
}

/** b64url without padding (cookie codec, same as m-note dispatch-send.mjs). */
const b64url = (buf: Buffer): string =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/**
 * Browser-session secret out of `$DSH_HOME/.credentials.yaml`, record
 * `client-connection/browser-session` — the very secret the webserver's
 * `browser-auth` validates cookies with (recipe mirrors m-note
 * `scripts/dsh/dispatch-send.mjs` / `f5-restore-probe.mjs`, keep in step).
 * @returns the raw 32-byte secret.
 * @throws when the record/secret is missing or not 32 bytes (mint fails loud).
 */
function readSessionSecret(): Buffer {
  const raw = readFileSync(join(resolveDshHome(), '.credentials.yaml'), 'utf8')
  const at = raw.indexOf('client-connection/browser-session')
  if (at < 0) throw new Error('credential record not found: client-connection/browser-session')
  const section = raw.slice(at, at + 600)
  const match = section.match(/secret:\s*"?([A-Za-z0-9_-]+)"?/)
  if (!match) throw new Error('secret not found in record section')
  const secret = Buffer.from(match[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (secret.length !== 32) throw new Error(`secret length ${secret.length} != 32`)
  return secret
}

/**
 * Mint a browser-auth v1 cookie for one loopback origin (harness
 * 0.2.3-alpha.2 flipped the route-auth default to `required`, so a bare
 * internal fetch is answered 401 — the seam now authenticates itself).
 * The authority is derived from the target origin, because the server
 * validates the cookie name/value against the request's Host header.
 * @param origin - loopback origin, e.g. `http://127.0.0.1:3080`.
 * @returns the `dsh-auth-…=v1.<body>.<sig>` cookie pair.
 */
export function mintCookie(origin: string): string {
  const authority = new URL(origin).host
  const secret = readSessionSecret()
  const issuedAt = Date.now()
  const payload = { version: 1, authority, issuedAt, expiresAt: issuedAt + 3600 * 1000 }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  return `${name}=v1.${body}.${sig}`
}

/**
 * Cookie header for one loopback call — mint failure must stay loud but
 * non-fatal: warn once with the reason, send the request unauthenticated,
 * and let the server's 401 surface through the existing fail-closed gates
 * (`fsm state unreadable (fail-closed): … status=401`).
 * @param origin - loopback origin being called.
 * @returns the cookie header value, or undefined when minting failed.
 */
function cookieHeaderFor(origin: string): string | undefined {
  try {
    return mintCookie(origin)
  } catch (error) {
    console.warn(
      `[dsh-session-dispatch] loopback cookie mint failed (request goes unauthenticated, gate stays fail-closed): `
      + `${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

/**
 * One loopback call against `/api/task-fsm/<path>` — module-scoped so the
 * factory below stays a pure binding; `status 0` = fetch failed. Carries a
 * self-minted browser-auth cookie (leg② dispatch-auth-401-1129): the host's
 * own internal self-calls are ordinary requests to `auth: 'required'` routes.
 */
async function fsmFetch(origin: string, path: string, init: RequestInit): Promise<FsmSeamResponse> {
  try {
    const headers = new Headers(init.headers)
    const cookie = cookieHeaderFor(origin)
    if (cookie !== undefined) headers.set('cookie', cookie)
    const response = await fetch(`${origin}/api/task-fsm/${path}`, {
      ...init,
      headers,
      // 写面 5 s 预算定档（fsm-route-perf-1202 按实测定档, 2026-12-10 实测）:
      // store 修后写路由 = load 命中 + save 写前校验，生产账本副本
      // (965,989 B / 283 tasks) update 全链 median **3382 ms**（3 次
      // 3382/3356/3680；冷首读 2827 ms 单列不进中位）→ 5000 ms 余量 ~1.6 s，
      // 预算维持不动。超时后仍走 status 0 → 拒派（fail-closed 不变）。
      signal: AbortSignal.timeout(5_000),
    })
    return { status: response.status, json: await response.json().catch(() => ({})) as Record<string, unknown> }
  } catch (error) {
    return { status: 0, json: { error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300) } }
  }
}

/**
 * Loopback self-call client for `/api/task-fsm/*` — the origin comes from
 * the dispatch request's own Host header (fence already proved it loopback),
 * so the seam talks to the very server hosting it. `status 0` = fetch failed;
 * callers treat it as a refusal (fail-closed, 不静默放行).
 *
 * `state` is the exception (seat C, fsm-state-readfail-1201): it no longer
 * crosses the loopback at all — see {@link readFsmStateLocal}. Every write
 * (`create` / `transition` / `session/attach`) still goes over HTTP, because
 * those run the FSM's guards server-side.
 * @returns the seam client bound into `DispatchServices.fsm`.
 */
export function makeLoopbackFsmSeam(): DispatchFsmSeam {
  return {
    post: (origin, path, body) => fsmFetch(origin, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    get: (origin, path) => (path === 'state'
      ? readFsmStateLocal()
      : fsmFetch(origin, path, { method: 'GET' })),
  }
}

/** Machine-authority path the FSM store writes (`dsh-task-fsm` §2.6 单文件契约). */
export function fsmStatePath(dshHome: string = resolveDshHome()): string {
  return join(dshHome, 'task-fsm-state.json')
}

/**
 * Seat A budget: how many local read attempts one request may spend, and the
 * gap between them. Both stay inside the request (no resident timer, no poll)
 * — 3 × 50 ms worst case before the gate falls back to its fail-closed verdict.
 */
export const FSM_STATE_READ_ATTEMPTS = 3
export const FSM_STATE_READ_BACKOFF_MS = 50

/** Injectable byte reader (specs drive transient-failure doubles); default = sync file read. */
export type FsmStateFileReader = (path: string) => string

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read `$DSH_HOME/task-fsm-state.json` directly (seat C, fsm-state-readfail-1201).
 *
 * Why the loopback `GET /state` was retired for this caller: the host answers
 * that endpoint in seconds (measured p50 ≈ 2.3 s, spikes past 5 s), while the
 * seam aborts at `AbortSignal.timeout(5_000)` — so a stalled read came back as
 * `status 200` with a body that never finished (→ `body carries no file`) or as
 * `status 0` (nothing arrived before the deadline), and the gate refused the
 * dispatch fail-closed on a file that was perfectly healthy. The store itself
 * has no cache: `FsmStore.load()` re-reads this very file on every call, so the
 * bytes are identical — only the hop (and its 5 s race) is gone.
 *
 * Semantics mirror `FsmStore.load()` exactly: an absent file is a first run
 * (`{version:1, scopes:{}, tasks:{}}`, not a failure); a present-but-unreadable
 * or malformed document is retried {@link FSM_STATE_READ_ATTEMPTS} times and
 * then reported as `status 0` — callers keep their fail-closed verdict.
 * @param options - path / attempt budget / reader, all overridable for specs.
 * @returns a `GET /state`-shaped response (`200` + `file`, or `0` + `error`).
 */
export async function readFsmStateLocal(
  options: {
    readonly path?: string
    readonly attempts?: number
    readonly backoffMs?: number
    readonly read?: FsmStateFileReader
  } = {},
): Promise<FsmSeamResponse> {
  const path = options.path ?? fsmStatePath()
  const attempts = Math.max(1, options.attempts ?? FSM_STATE_READ_ATTEMPTS)
  const backoffMs = Math.max(0, options.backoffMs ?? FSM_STATE_READ_BACKOFF_MS)
  const read = options.read ?? ((target: string) => readFileSync(target, 'utf8'))
  // One attempt per level (recursion, not a loop) so the backoff `await` stays
  // lint-clean — the budget is still `attempts` tries, all inside this request.
  const runAttempt = async (attempt: number): Promise<FsmSeamResponse> => {
    try {
      const parsed: unknown = JSON.parse(read(path))
      if (!isObject(parsed)) throw new Error('document must be an object')
      if (parsed.tasks !== undefined && !isObject(parsed.tasks)) throw new Error('tasks must be an object')
      return { status: 200, json: { ok: true, file: parsed } }
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error)
      // Absent file = first run, exactly what the store's own load() answers.
      if (isMissingFile(error)) return { status: 200, json: { ok: true, file: { version: 1, scopes: {}, tasks: {} } } }
      if (attempt >= attempts) {
        return { status: 0, json: { error: `local state read failed after ${attempts} attempt(s): ${cause.slice(0, 300)}` } }
      }
      if (backoffMs > 0) await new Promise((resolve) => { setTimeout(resolve, backoffMs) })
      return runAttempt(attempt + 1)
    }
  }
  return runAttempt(1)
}

/** Shape of `GET /api/task-fsm/state` (the 409 分流 read + 闸① live read). */
interface FsmStateBody {
  file?: { tasks?: Record<string, { state?: unknown; session?: { id?: unknown } }> }
}

/**
 * The six states, mirrored as literals — the task-fsm package is consumed
 * over loopback only (zero cross-plugin import, 同 PLAN_PATTERNS 两处字面
 * 必须保持一致口径): a state outside this list reads as unreadable so the
 * gate fails CLOSED, exactly like G2's NaN.
 */
const FSM_STATES: ReadonlySet<string> = new Set(['backlog', 'active', 'deferred', 'blocked', 'done', 'cancelled'])

/** 闸① verdict for one taskRef (fsm-rebind-1126): live session / clear / unreadable. */
export type FsmLiveGateVerdict =
  /** state 非终态 ∧ session.id 非空 → 同 taskRef 已有活会话 (409). */
  | { readonly kind: 'live'; readonly sessionId: string }
  /** 无记录 / 终态 / session.id 空 → 放行建会话. */
  | { readonly kind: 'clear' }
  /** fetch failed / non-200 / malformed body → fail-closed 503 (⛔ 不放行). */
  | { readonly kind: 'unreadable'; readonly detail: string }

/**
 * Read the 闸① liveness verdict out of a `GET state` response — the same
 * 「活」definition as E1's G2 (设计 §1P2 纯 FSM, fsm-rebind-1126):
 * `state ∉ {done, cancelled}` ∧ `session.id 非空`.
 * @param response - the seam's loopback response (`status 0` = fetch failed).
 * @param taskRef - the dispatched task reference.
 * @returns live / clear / unreadable (unreadable = refuse, fail-closed).
 */
export function fsmLiveGateOf(response: FsmSeamResponse, taskRef: string): FsmLiveGateVerdict {
  if (response.status !== 200) {
    // Carry the reader's own cause when it sent one (the local read reports
    // `local state read failed after N attempt(s): …`), so the gate's 503 line
    // names the real failure instead of a bare status.
    const cause = typeof response.json?.error === 'string' ? `: ${response.json.error}` : ''
    return { kind: 'unreadable', detail: `state read status=${response.status}${cause}` }
  }
  const body = response.json as FsmStateBody
  if (body.file === undefined || body.file === null || typeof body.file !== 'object') {
    return { kind: 'unreadable', detail: 'GET state body carries no file' }
  }
  const record = body.file.tasks?.[taskRef]
  if (record === undefined) return { kind: 'clear' }
  const state = record.state
  if (typeof state !== 'string' || !FSM_STATES.has(state)) {
    return { kind: 'unreadable', detail: `record state unreadable: ${taskRef} (${JSON.stringify(state)})` }
  }
  if (state === 'done' || state === 'cancelled') return { kind: 'clear' }
  const id = record.session?.id
  return typeof id === 'string' && id !== '' ? { kind: 'live', sessionId: id } : { kind: 'clear' }
}

/** Read one record's state out of a `GET state` response (absent = undefined). */
export function recordStateOf(response: FsmSeamResponse, taskRef: string): string | undefined {
  const body = response.json as FsmStateBody
  const state = body.file?.tasks?.[taskRef]?.state
  return typeof state === 'string' ? state : undefined
}

/**
 * Read one record's `{state, sessionId}` brief out of a `GET state` response
 * (e1-burn-fix-1127 §2-③): the create-409 分流 and the E1-forbidden 兜底 both
 * need the bound session id, not just the state (absent record = `{}`).
 */
export function recordBriefOf(
  response: FsmSeamResponse,
  taskRef: string,
): { state?: string; sessionId?: string } {
  const body = response.json as FsmStateBody
  const record = body.file?.tasks?.[taskRef]
  if (record === undefined) return {}
  const state = typeof record.state === 'string' ? record.state : undefined
  const id = record.session?.id
  return {
    ...(state === undefined ? {} : { state }),
    ...(typeof id === 'string' ? { sessionId: id } : {}),
  }
}
