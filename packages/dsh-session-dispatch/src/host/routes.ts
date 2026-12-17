/**
 * HTTP routes for dsh-session-dispatch. Every route is loopback-fenced (the
 * plugin creates real Host sessions; tunnels and LAN clients get 403), the
 * mutating route additionally requires POST, and the body is a bounded JSON
 * object whose fields are validated before any Host service is touched.
 * @module dsh-session-dispatch/host/routes
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { checkWorkerBoardRow } from './board-gate.ts'
import { decideBossGate, type BossGateDecision, type DispatchBossGate } from './boss-gate.ts'
import {
  fsmLiveGateOf,
  planSeam,
  recordBriefOf,
  type DispatchFsmSeam,
} from './fsm-seam.ts'
import { readBoundedJson, writeBodyReadError, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'

export const DISPATCH_API_PREFIX = '/api/session-dispatch'

/** Top-level send endpoint: delivery to an existing Session (not under the dispatch prefix). */
export const SESSION_SEND_API_PREFIX = '/api/session-send'

/**
 * Inline receipt line the send route adds when the target Session's unsettled
 * ask card parks the message in the durable inbox (session-send-park-visibility-1201):
 * the sender sees "queued but held" instead of a bare ok — the condition clears
 * when the card settles and the parked message is claimed, so the field is a
 * per-send reading, never a stored indicator.
 */
export const SESSION_SEND_PARK_HINT = '已入队，待 ask 结清'

/** Top-level stop endpoint: cancel a Session's active turn (not under the dispatch prefix). */
export const SESSION_STOP_API_PREFIX = '/api/session-stop'

/** Dispatch prompts are prose task books; 1 MiB covers very long ones with margin. */
const BODY_MAX_BYTES = 1_000_000

/** Prompt prose cap shared by the dispatch and send routes (900,000 characters). */
const PROMPT_MAX_CHARS = 900_000

/** Permission presets composed by the web profile's permission row. */
export const DISPATCH_PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access'] as const

/**
 * The attention class of a dispatched Session (triclass, user ruling
 * 2026-10-29): `human` sessions take the default pin (human-dispatched
 * work), `bot-boss` sessions take it as well (bot duty: rotation shifts,
 * watchdog takeovers), and `bot-worker` sessions stay unpinned
 * (bot-dispatched task work). Absent on the wire means `human` — a caller
 * that forgets the field fails toward attention, not toward burying the
 * session. The pre-triclass value `bot` is still accepted on the wire and
 * normalizes to `bot-worker`, so in-flight callers dispatching under the
 * old two-value SKILL text keep working across the restart window.
 */
export type SessionClass = 'human' | 'bot-boss' | 'bot-worker'

/** Every accepted wire spelling, including the legacy `bot` alias. */
const SESSION_CLASS_WIRE = ['human', 'bot-boss', 'bot-worker', 'bot'] as const

/** Narrow a raw wire value to the accepted sessionClass spellings. */
function isWireSessionClass(value: unknown): value is SessionClass | 'bot' {
  return (SESSION_CLASS_WIRE as readonly unknown[]).includes(value)
}

/** One validated dispatch request. */
export interface DispatchRequest {
  readonly workspaceId: string
  readonly prompt: string
  readonly title?: string
  readonly mode?: string
  readonly permission?: string
  readonly taskRef?: string
  readonly sessionClass?: SessionClass
  /**
   * 记录复用显式标志（record-reuse-1209）：true = 当 FSM 记录停在 `done` 时
   * 允许经 E22 开回 backlog 续派（常设锚二代新失败）。缺省/ false = 终态门
   * 行为逐字不变（默认拒）。
   */
  readonly reuse?: boolean
}

/**
 * One task-to-session binding in the quick ledger. `taskRef` is an opaque
 * caller-chosen reference (recommended shape `<board path>#<item anchor>`),
 * `createdAt` an ISO-8601 timestamp minted at record time.
 */
export interface DispatchBinding {
  readonly taskRef: string
  readonly sessionId: string
  readonly workspaceId: string
  readonly title?: string
  readonly createdAt: string
}

/** One binding as served by GET /api/session-dispatch/bindings, with live aliveness. */
export interface DispatchBindingView extends DispatchBinding {
  readonly alive: boolean
}

/** Quick-ledger surface consumed by the dispatch and bindings routes. */
export interface DispatchBindingStore {
  /** The newest still-alive binding for a taskRef, or undefined (dead bindings do not gate). */
  findAlive(taskRef: string): Promise<DispatchBinding | undefined>
  /**
   * Durably append one binding (atomic temp-file + rename). The dispatch route
   * stopped calling it (bindings-writer-drop-1203): the store now only serves
   * the read faces — findAlive for the re-dispatch gate, list for
   * GET /bindings append-only history.
   */
  record(binding: DispatchBinding): Promise<void>
  /** All bindings ever recorded, each annotated with live aliveness. */
  list(): Promise<DispatchBindingView[]>
}

/**
 * Neutral session surface the dispatch route consumes. Structural, so the
 * plugin stays decoupled from the session-controller package's version.
 */
export interface DispatchSessionApi {
  create(request: { workspaceId?: string; agentPreset?: string; extensions?: Readonly<Record<string, string>> }): Promise<{ sessionId: string }>
  rename(request: { sessionId: string; title: string }): Promise<unknown>
  prompt(
    request: { requestId: string; sessionId: string; mode: 'queue' | 'steer'; content: readonly { type: 'text'; text: string }[] },
    signal: AbortSignal,
  ): Promise<{ accepted: true; parked?: 'user-question' }>
  /**
   * Cancel the Session's active turn while keeping its pending inbox, so a
   * stopped Session can be woken again through POST /api/session-send.
   * Structural: the Host controller's cancel also takes an optional `entry`
   * (the R2 stop-entry record); this surface never sends one, so the durable
   * cause stays entry-less until the stop-entry ruling opens a new spelling.
   */
  cancel(request: { sessionId: string }): unknown
}

/** Neutral workspace lookup the dispatch route consumes. */
export interface DispatchWorkspaceRegistry {
  /**
   * `path` (workspace root) is optional on the surface so a bare `{ id }`
   * registry still type-checks; the production registry returns the full
   * Workspace, which always carries it. The worker board-row gate needs the
   * root to read the board file (no-ticket-scan-1203 ②).
   */
  get(id: string): { readonly id: string; readonly path?: string } | undefined
}

/** Neutral agent lookup consumed by the optional permission pin. */
export interface DispatchAgentRegistry {
  get(sessionId: string): unknown
}

/** Neutral attention-classification surface consumed by the dispatch route. */
export interface DispatchAttentionApi {
  /**
   * Record the declared class for a freshly created Session and apply its
   * default pin state; a rejection is reported as `attentionRecorded: false`
   * and never fails the dispatch itself.
   * @param sessionId - id returned by the session create call.
   * @param sessionClass - declared class (wire default applied by the route).
   */
  declare(sessionId: string, sessionClass: SessionClass): Promise<void>
  /**
   * Read face for `GET /api/session-dispatch/attention` (hover-sessionclass-1121):
   * canonical session id → class for every recorded Session, straight from the
   * same ledger `declare` writes. Read-only — it never touches pin state, and
   * the attention route is mounted only while this face is composed.
   */
  classes(): Promise<Record<string, SessionClass>>
}

/** Neutral slash-command executor consumed by the optional permission pin. */
export interface DispatchCommandExecutor {
  execute(agent: unknown, line: string, attachments: readonly never[], signal: AbortSignal): Promise<{ result?: { kind?: string; text?: string } } | undefined>
}

/** Host services bound into the route factories. */
export interface DispatchServices {
  readonly sessions: DispatchSessionApi
  readonly workspaces: DispatchWorkspaceRegistry
  readonly agents?: DispatchAgentRegistry
  readonly commands?: DispatchCommandExecutor
  /**
   * Quick-ledger binding store; when absent, taskRef dispatches record
   * nothing. The 409 gate no longer reads it (fsm-rebind-1126: it reads the
   * FSM seam below) — the ledger is history until `#bindings-retire-1126`.
   */
  readonly bindings?: DispatchBindingStore
  /** Attention ledger; when absent, dispatches record no class and apply no pin default. */
  readonly attention?: DispatchAttentionApi
  /**
   * Boss-presence gate + halt wake (dispatch-gate-halt-wake-1121). When
   * absent, dispatches are never gated and no wake runs — the optional shape
   * keeps pre-gate deployments and tests byte-identical.
   */
  readonly bossGate?: DispatchBossGate
  /**
   * E1 task-fsm seam (fsm-seam-archive-build-1125 S1, 方案 A): the loopback
   * client that registers the task and fires E1 before session work. When
   * absent the seam is off entirely — pre-seam deployments and tests stay
   * byte-identical (no FSM call is ever attempted).
   */
  readonly fsm?: DispatchFsmSeam
}

/** Body-parse verdict. */
export type DispatchBodyResult = { readonly ok: true; readonly value: DispatchRequest } | { readonly ok: false; readonly error: string }

/**
 * Validate one raw dispatch body. Pure — every rejection names the offending
 * field so a script caller can fix the request without reading plugin code.
 * @param body - parsed JSON body (unknown from the wire).
 * @returns the validated request, or the first field error.
 */
export function parseDispatchBody(body: unknown): DispatchBodyResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' }
  }
  const record = body as Record<string, unknown>
  const { workspaceId, prompt, title, mode, permission, taskRef, sessionClass, reuse } = record
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
    return { ok: false, error: 'workspaceId must be a non-empty string' }
  }
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    return { ok: false, error: 'prompt must be a non-empty string' }
  }
  if (prompt.length > PROMPT_MAX_CHARS) {
    return { ok: false, error: 'prompt exceeds the 900000-character dispatch limit' }
  }
  if (title !== undefined && (typeof title !== 'string' || title.trim() === '' || title.length > 500)) {
    return { ok: false, error: 'title must be a non-empty string of at most 500 characters' }
  }
  if (mode !== undefined && (typeof mode !== 'string' || mode.trim() === '')) {
    return { ok: false, error: 'mode must be a non-empty agent-preset id' }
  }
  if (permission !== undefined) {
    if (typeof permission !== 'string' || !(DISPATCH_PERMISSIONS as readonly string[]).includes(permission)) {
      return { ok: false, error: `permission must be one of ${DISPATCH_PERMISSIONS.join(' | ')}` }
    }
  }
  if (taskRef !== undefined) {
    if (typeof taskRef !== 'string' || taskRef.trim() === '' || taskRef.length > 2000) {
      return { ok: false, error: 'taskRef must be a non-empty string of at most 2000 characters' }
    }
  }
  if (sessionClass !== undefined && !isWireSessionClass(sessionClass)) {
    return { ok: false, error: `sessionClass must be one of ${SESSION_CLASS_WIRE.slice(0, 3).join(' | ')}` }
  }
  if (reuse !== undefined && typeof reuse !== 'boolean') {
    return { ok: false, error: 'reuse must be a boolean when present (record-reuse-1209)' }
  }
  return {
    ok: true,
    value: {
      workspaceId: workspaceId.trim(),
      prompt,
      ...(title === undefined ? {} : { title: title.trim() }),
      ...(mode === undefined ? {} : { mode: mode.trim() }),
      ...(permission === undefined ? {} : { permission }),
      ...(taskRef === undefined ? {} : { taskRef: taskRef.trim() }),
      // Legacy `bot` collapses to `bot-worker` so the ledger only ever holds
      // triclass values; `sessionClass ?? 'human'` below is the wire default.
      ...(sessionClass === undefined ? {} : { sessionClass: sessionClass === 'bot' ? 'bot-worker' : sessionClass }),
      ...(reuse === undefined ? {} : { reuse }),
    },
  }
}

function fenced(req: IncomingMessage, res: ServerResponse): boolean {
  if (!isLoopbackRequest(req)) {
    writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    return false
  }
  return true
}

/** Map a Host rejection to an HTTP status: known request/workspace codes stay 4xx, everything else is 500. */
function statusForError(error: unknown): number {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return 500
  if (code === 'workspace/not-found') return 404
  if (code.startsWith('gateway/bad-request') || code.startsWith('session/')) return 400
  return 500
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
}

/**
 * In-process FIFO keyed by taskRef. The 409 gate is check-then-act: its window
 * spans the FSM state read through session create and the ledger append, so
 * without a queue two concurrent dispatches of one taskRef can both pass the
 * check and fork the work. Running that whole section one request at a time
 * per taskRef makes the loser's FSM read observe the winner's E1 landing and
 * answer 409. Scope is deliberately process-local: a single Host process owns
 * these routes, so no file lock or cross-process protocol is involved.
 * Rejected sections do not poison the chain; an idle taskRef key is dropped
 * again.
 */
function createGateQueue(): <T>(taskRef: string, run: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>()
  return <T>(taskRef: string, run: () => Promise<T>): Promise<T> => {
    const result = (tails.get(taskRef) ?? Promise.resolve()).then(run)
    const settled: Promise<void> = result.then(() => undefined, () => undefined)
    tails.set(taskRef, settled)
    void settled.then(() => {
      if (tails.get(taskRef) === settled) tails.delete(taskRef)
      return undefined // fire-and-forget; explicit return keeps promise/always-return green
    })
    return result
  }
}

/** POST /api/session-dispatch — create a workspace-pinned session and queue its first prompt. */
export function makeDispatchRoute(services: DispatchServices): WebRoute {
  const runQueued = createGateQueue()
  return {
    kind: 'exact',
    path: `${DISPATCH_API_PREFIX}`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' })
        return
      }
      let body: unknown
      try {
        body = await readBoundedJson(req, BODY_MAX_BYTES)
      } catch (error) {
        writeBodyReadError(res, error)
        return
      }
      const parsed = parseDispatchBody(body)
      if (!parsed.ok) {
        writeJson(res, 400, { ok: false, error: parsed.error })
        return
      }
      const { workspaceId, prompt, title, mode, permission, taskRef, sessionClass, reuse } = parsed.value
      const workspace = services.workspaces.get(workspaceId)
      if (workspace === undefined) {
        writeJson(res, 404, { ok: false, error: `workspace not found: ${workspaceId}` })
        return
      }
      // Boss gate + halt wake (dispatch-gate-halt-wake-1121): one checkpoint
      // snapshot decides both halves, in this exact order — the verdict MUST
      // be computed from the pre-wake snapshot, because clearing halt first
      // would void the halt conjunct and let the very first wedge dispatch
      // through. The wake then fires on any halt snapshot, rejected or not:
      // the refused dispatch is itself the "new work arrived" event that
      // unlocks the existing self-heal chain (guard-check → watchdog →
      // dispatchTakeover opens the next boss). Never throws: the gate is a
      // reader, not an owner of the dispatch path.
      let gate: BossGateDecision | undefined
      let haltCleared = false
      if (services.bossGate !== undefined) {
        const reading = await services.bossGate.check()
        gate = decideBossGate(reading, sessionClass, Date.now())
        if (gate.halt) {
          haltCleared = await services.bossGate.wakeIfHalted()
          if (haltCleared) {
            console.warn(`[dispatch-gate] stopFlag=halt cleared (wake) — self-heal chain re-arms; class=${sessionClass ?? 'human'} taskRef=${taskRef ?? '-'}`)
          }
        }
        if (gate.verdict === 'reject') {
          console.warn(`[dispatch-gate] reject reason=${gate.reason} class=${sessionClass ?? 'human'} taskRef=${taskRef ?? '-'}`)
          writeJson(res, 428, {
            ok: false,
            error: `boss gate: no boss in position (${gate.reason}). Open a boss first (单任务施工入口分支一: POST /api/session-dispatch with sessionClass=bot-boss) or retry once the halt wake has re-armed the self-heal chain; human-class dispatches are never gated.`,
            bossGate: { verdict: gate.verdict, reason: gate.reason, haltCleared },
          })
          return
        }
        if (gate.verdict === 'degraded') {
          console.warn(`[dispatch-gate] degraded reason=${gate.reason} — allowing dispatch without a boss verdict (fail-open with trace)`)
        } else {
          console.log(`[dispatch-gate] allow reason=${gate.reason} class=${sessionClass ?? 'human'} taskRef=${taskRef ?? '-'}`)
        }
      }
      // worker 有单底线 (no-ticket-scan-1203 ②, AGENTS #15 无单线 / worker SKILL
      // 撞车核「板行行存在」查表面): bot-worker 派发必须带 taskRef; 带锚时板行
      // 必须存在 —— fail-closed 拒派 400 响亮带因, 不静默放行 (反例 ③ 夹具 =
      // 不带 taskRef 派发被拒)。挂点 = boss 闸之后 (428/wake 语义原样: 被拒派发
      // 仍算「新工作到达」)、S1 封缝之前 (零副作用段, 此刻还没建会话/写 FSM)。
      // human / bot-boss 豁免 (人派发与 boss 轮换不受 worker 底线约束); legacy
      // `bot` 已在 parseDispatchBody 折叠为 bot-worker, 此处一并拦。
      if ((sessionClass ?? 'human') === 'bot-worker') {
        if (taskRef === undefined) {
          console.warn('[dispatch-gate] worker ticket REFUSED status=400 (no taskRef) class=bot-worker')
          writeJson(res, 400, {
            ok: false,
            error: 'TICKET_REQUIRED bot-worker 派发必须带 taskRef（worker 有单底线：无板行不得开工；no-ticket-scan-1203②）',
          })
          return
        }
        if (workspace.path === undefined) {
          // 可选面口径 (与 bindings 未组成 = 跳过同向): 裸 { id } 注册表无从读板,
          // 跳过板行核并响亮留痕; 生产 Workspace.path 恒在, 该分支只活在夹具里。
          console.warn(`[dispatch-gate] worker board check SKIPPED (workspace registry exposes no path) taskRef=${taskRef}`)
        } else {
          const verdict = checkWorkerBoardRow(workspace.path, taskRef)
          if (!verdict.ok) {
            console.warn(`[dispatch-gate] worker board REFUSED status=400 taskRef=${taskRef} detail=${verdict.error}`)
            writeJson(res, 400, { ok: false, error: `BOARD_ROW_BLOCKED ${verdict.error}`, taskRef })
            return
          }
        }
      }
      // S1 封缝 (fsm-seam-archive-build-1125 方案 A, 挂点 = allow 之后): E1 段的
      // 零副作用前段 —— 豁免（taskRef 无 '#' 合成锚 / sessionClass=bot-boss）直接
      // 跳过不入 FSM；带锚派发先抽 scope 键 + G1 任务书 worktree 预案，缺 = 400
      // 拒派 fail-closed（此刻还没建会话、没写 FSM，零孤儿）。create/E1 本体在
      // proceed() 内（409 活会话闸之后），语义与 scripts/dsh/dispatch-send.mjs 同源。
      const fsmSeam = services.fsm
      const origin = typeof req.headers.host === 'string' && req.headers.host !== ''
        ? `http://${req.headers.host}`
        : undefined
      let seam: { scope: string; worktreePlan: string } | undefined
      if (taskRef !== undefined && fsmSeam !== undefined) {
        const planned = planSeam({ taskRef, sessionClass: sessionClass ?? 'human', prompt })
        if (planned.kind === 'refuse') {
          console.warn(`[dispatch-fsm-e1] REFUSED status=400 taskRef=${taskRef} detail=${planned.error}`)
          writeJson(res, 400, { ok: false, error: `E1_BLOCKED ${planned.error}` })
          return
        }
        if (planned.kind === 'run') seam = { scope: planned.scope, worktreePlan: planned.worktreePlan }
      }
      // One critical section per taskRef: 409 gate -> session create -> ledger append.
      const proceed = async (): Promise<void> => {
        // 闸① 409 防双跑 (fsm-rebind-1126): 改读 FSM state —— 「活」= state 非终态 ∧
        // session.id 非空（与 E1 G2 同口径, 设计 §1P2）, 读面 = GET /state (fsm-seam 通路)。
        // 方向反转: 原快账 findAlive 读失败 = fail-open 放行 → 现 FSM 读失败 = 503 拒
        // (可用性四问拍定 fail-closed); 无记录 / 非活 → 放行建会话。快账写者已摘
        // (bindings-writer-drop-1203: 本路由不再写快账, 写者归零、文件不再长; 快账只余
        // 读口 findAlive 回归门与 GET /bindings append-only 历史读面)。409 响应体形状不变。
        if (seam !== undefined && taskRef !== undefined && fsmSeam !== undefined && origin !== undefined) {
          const verdict = fsmLiveGateOf(await fsmSeam.get(origin, 'state'), taskRef)
          if (verdict.kind === 'unreadable') {
            console.warn(`[dispatch-gate] 409 gate REFUSED status=503 taskRef=${taskRef} source=fsm detail=${verdict.detail} (fail-closed)`)
            writeJson(res, 503, { ok: false, error: `fsm state unreadable (fail-closed): ${verdict.detail}`, taskRef })
            return
          }
          if (verdict.kind === 'live') {
            console.warn(`[dispatch-gate] 409 taskRef=${taskRef} source=fsm sessionId=${verdict.sessionId}`)
            writeJson(res, 409, {
              ok: false,
              error: `taskRef already has a live session: ${verdict.sessionId}`,
              taskRef,
              sessionId: verdict.sessionId,
            })
            return
          }
          // 回归门（e1-burn-fix-1127 设计 §2-④，20:48 双跑事故的反向门）：FSM 判
          // clear（无记录 / 终态 / 非终态但 session.id 空）∧ 快账有**活绑定** → 该
          // taskRef 已有真会话在跑，重派必须 409（钩子烧空的记录对 G2 盲，活绑定不盲）。
          // 快账只读复用 findAlive（#bindings-retire-1126 面 = 写入退役，读口复用零改）；
          // 读失败 = 503 fail-closed（与 FSM 读同向）；bindings 未组成 = 跳过（既有可选形）。
          if (verdict.kind === 'clear' && taskRef !== undefined && services.bindings !== undefined) {
            let alive: DispatchBinding | undefined
            try {
              alive = await services.bindings.findAlive(taskRef)
            } catch (error) {
              console.warn(`[dispatch-gate] 409 gate REFUSED status=503 taskRef=${taskRef} source=bindings detail=${errorDetail(error)} (fail-closed)`)
              writeJson(res, 503, { ok: false, error: `bindings unreadable (fail-closed): ${errorDetail(error)}`, taskRef })
              return
            }
            if (alive !== undefined) {
              console.warn(`[dispatch-gate] 409 taskRef=${taskRef} source=bindings sessionId=${alive.sessionId}`)
              writeJson(res, 409, {
                ok: false,
                error: `taskRef already has a live session: ${alive.sessionId}`,
                taskRef,
                sessionId: alive.sessionId,
              })
              return
            }
          }
        }
        // S1: FSM 注册（G1 在 create 门 fail-closed；create 409 = 按 state 分流幂等
        // —— active 走 B 案兜底 / backlog 续 E1 / 终态·冻结拒派，同 dispatch-send.mjs）。
        // 排在 409 活会话闸之后：被 409 拒的派发不落 backlog 记录（零残留）。
        let needE1 = seam !== undefined
        let needAttach = false // B 案兜底（e1-burn-fix-1127 §2-③a）：active ∧ session.id 空 → 建会话后补挂
        if (seam !== undefined && taskRef !== undefined && fsmSeam !== undefined && origin !== undefined) {
          const created = await fsmSeam.post(origin, 'create', {
            taskRef,
            worktreePlan: seam.worktreePlan,
            scope: seam.scope,
            ...(title === undefined ? {} : { title }),
          })
          if (created.status === 409) {
            const brief = recordBriefOf(await fsmSeam.get(origin, 'state'), taskRef)
            if (brief.state === 'active') {
              if (brief.sessionId === '') {
                // 钩子烧成的空洞记录（E1 前置期历史残留）：本次会话建出后经
                // session/attach 补挂——取代原「不回补（前瞻账）」决定，变更记录
                // = content/tech/ai/dsh/e1-burn-fix-design-1127.md §3。
                needE1 = false
                needAttach = true
              } else {
                // 分流读与闸①读之间记录被挂上 id（外部写入）= 迟到的活会话 → 防双跑。
                console.warn(`[dispatch-gate] 409 taskRef=${taskRef} source=fsm sessionId=${brief.sessionId} (gate re-read)`)
                writeJson(res, 409, {
                  ok: false,
                  error: `taskRef already has a live session: ${brief.sessionId}`,
                  taskRef,
                  sessionId: brief.sessionId,
                })
                return
              }
            } else if (brief.state !== 'backlog') {
              // 记录复用（record-reuse-1209，ask 回执「立单，并原地施工」2026-12-09）：
              // 显式 reuse=true ∧ state=done → 内部 loopback POST E22 开回队列续跑
              // （needE1 照发 E1；G2 在 E1 侧再验一次 = 防双跑纵深）。默认行为零改：
              // 未带标志 / 非 done / 开回被拒 → 逐字原 409 fail-closed，⛔ 不静默开终态。
              let reused = false
              if (brief.state === 'done' && reuse === true) {
                const reopened = await fsmSeam.post(origin, 'transition', {
                  taskRef,
                  event: 'E22',
                  payload: { reason: 'record-reuse-1209 常设锚复用续派' },
                })
                reused = reopened.status === 200
                if (reused) {
                  console.warn(`[dispatch-fsm-e1] REUSED taskRef=${taskRef} event=E22 done→backlog（record-reuse-1209）`)
                } else {
                  const detail = typeof reopened.json.detail === 'string' ? reopened.json.detail
                    : typeof reopened.json.error === 'string' ? reopened.json.error : JSON.stringify(reopened.json)
                  console.warn(`[dispatch-fsm-e1] reuse REFUSED taskRef=${taskRef} event=E22 status=${reopened.status} detail=${detail} — 回落原 409`)
                }
              }
              if (!reused) {
                console.warn(`[dispatch-fsm-e1] REFUSED status=409 taskRef=${taskRef} detail=记录态=${brief.state ?? '查无'} 非 backlog/active（终态/冻结拒派）`)
                writeJson(res, 409, { ok: false, error: `E1_BLOCKED 记录态=${brief.state ?? '查无'} 非 backlog/active（终态/冻结拒派）`, taskRef })
                return
              }
            }
          } else if (created.status !== 200) {
            const status = created.status >= 400 ? created.status : 503
            const detail = typeof created.json.error === 'string' ? created.json.error : JSON.stringify(created.json)
            console.warn(`[dispatch-fsm-e1] REFUSED status=${status} taskRef=${taskRef} detail=create status=${created.status} ${detail}`)
            writeJson(res, status, { ok: false, error: `E1_BLOCKED create=${created.status} ${detail}` })
            return
          }
        }
        const signal = new AbortController().signal
        let sessionId: string
        let attentionError: string | undefined
        try {
          const created = await services.sessions.create({
            workspaceId,
            ...(mode === undefined ? {} : { agentPreset: mode }),
            // Business layer owns the key name: the binding rides the new
            // Session's extension area, never a protocol field (ext-area-1217).
            ...(taskRef === undefined ? {} : { extensions: { taskRef } }),
          })
          sessionId = created.sessionId
          // S1: transition E1 带 payload.sessionId —— fsm.ts:102 的既有 sessionId
          // 合并语义就是 session id 回写（schema 零改，§3.2 决定⑤）：记录落
          // {id, mode:'active'} 生而 active（§6.5 拆冻结副作用，分期2：E1 不再写
          // frozen/排队位，冻结改由 watcher（E7）/ 宣告面显式驱动）。
          // kind 字面修正（e1-burn-fix-1127 §4 施工发现）：fsm.ts wire 上的 refusal
          // kind = 'forbidden'（旧判 'forbid' 恒 false，幂等跳过从未生效）。
          // forbidden 分流：session.id 空 → B 案兜底补挂（§2-③b）；非空 → 迟到活会话 409。
          // E1 拒（G2/G3 等）= 拒派 + orphanSession 留痕（会话已建未投递，warn 带 id
          // 供清理；fail-closed 不放行）。
          if (seam !== undefined && needE1 && taskRef !== undefined && fsmSeam !== undefined && origin !== undefined) {
            const e1 = await fsmSeam.post(origin, 'transition', { taskRef, event: 'E1', payload: { sessionId } })
            const forbidden = e1.status === 409 && e1.json.kind === 'forbidden'
            if (forbidden) {
              const brief = recordBriefOf(await fsmSeam.get(origin, 'state'), taskRef)
              if (brief.sessionId === '') {
                needAttach = true
              } else {
                console.warn(`[dispatch-fsm-e1] REFUSED status=409 taskRef=${taskRef} event=E1 kind=forbidden detail=已有活会话 ${brief.sessionId} orphanSession=${sessionId}`)
                writeJson(res, 409, {
                  ok: false,
                  error: `taskRef already has a live session: ${brief.sessionId}`,
                  taskRef,
                  sessionId: brief.sessionId,
                })
                return
              }
            } else if (e1.status !== 200) {
              // 幂等续投 (dispatch-timeout-halfstate-1207 修法 a): status 0 = loopback
              // fetch 被 `AbortSignal.timeout(5_000)` 掐掉 (fsm-seam fsmFetch)，只是
              // 客户端等待被放弃——服务端 transition 可能已完成落盘 (E1.at 在 abort 前
              // 1–4s 落，三例日志实读)。本地复读 FSM (seat C 直读、零 loopback、无 5s
              // 竞速) 确认 session.id 已回写本次 sessionId → E1 已受理，跳过拒派继续
              // 入队 prompt 回 200 (语义 = 「没入队就续投」，半态不再产生)；不匹配 /
              // 复读不到 → 原 503 fail-closed 一字不改 (诚实失败，5c 判据面零碰)。
              let landed = false
              if (e1.status === 0 && taskRef !== undefined && fsmSeam !== undefined && origin !== undefined) {
                const reread = await fsmSeam.get(origin, 'state')
                landed = reread.status === 200 && recordBriefOf(reread, taskRef).sessionId === sessionId
                if (!landed) {
                  // 未落也要响亮留痕（可用性四问④：修后半态再现必须可查，不许静默）。
                  const why = reread.status === 200
                    ? `session.id 不匹配（复读=${recordBriefOf(reread, taskRef).sessionId || '空'}）`
                    : `复读失败 status=${reread.status}`
                  console.warn(`[dispatch-fsm-e1] timeout but E1 NOT landed — fail-closed 503 (dispatch-timeout-halfstate-1207) taskRef=${taskRef} sessionId=${sessionId} ${why}`)
                }
              }
              if (landed) {
                console.warn(`[dispatch-fsm-e1] timeout but E1 landed — idempotent continuation (dispatch-timeout-halfstate-1207) taskRef=${taskRef} sessionId=${sessionId}`)
              } else {
                const guard = typeof e1.json.guard === 'string' ? e1.json.guard : undefined
                const detail = typeof e1.json.detail === 'string' ? e1.json.detail
                  : typeof e1.json.error === 'string' ? e1.json.error : JSON.stringify(e1.json)
                const hint = guard === 'G3'
                  ? `；hint=开 scope 归人：POST /api/task-fsm/scope {key:"${seam.scope}",prio:"red|yellow",intent}`
                  : guard === 'G2' ? '；hint=同 taskRef FSM 已有 active 会话（409 防双跑）' : ''
                console.warn(`[dispatch-fsm-e1] REFUSED status=${e1.status} taskRef=${taskRef} event=E1 guard=${guard ?? '-'} detail=${detail} orphanSession=${sessionId}${hint}`)
                writeJson(res, e1.status >= 400 ? e1.status : 503, {
                  ok: false,
                  error: `E1_BLOCKED E1=${e1.status} ${detail}${hint}`,
                  ...(guard === undefined ? {} : { guard }),
                  taskRef,
                })
                return
              }
            }
          }
          // B 案兜底挂载（§2-③）：会话已建，把 id 补写到空洞记录。失败 = 留痕继续
          // 派发（可用性四问④：兜底失败不累派发本体；记录仍空洞归轮尾对账）。
          if (needAttach && taskRef !== undefined && fsmSeam !== undefined && origin !== undefined) {
            const attached = await fsmSeam.post(origin, 'session/attach', { taskRef, sessionId })
            if (attached.status !== 200) {
              const detail = typeof attached.json.detail === 'string' ? attached.json.detail
                : typeof attached.json.error === 'string' ? attached.json.error : JSON.stringify(attached.json)
              console.warn(`[dispatch-fsm-e1] attach fallback FAILED status=${attached.status} taskRef=${taskRef} sessionId=${sessionId} detail=${detail} — 留痕继续派发（记录仍空洞，归轮尾对账）`)
            }
          }
          if (services.attention !== undefined) {
            try {
              await services.attention.declare(sessionId, sessionClass ?? 'human')
            } catch (error) {
              // Attention is a classification side effect: a ledger failure is
              // reported alongside the binding's, never as a dispatch failure.
              attentionError = errorDetail(error)
            }
          }
          if (title !== undefined) {
            await services.sessions.rename({ sessionId, title })
          }
          if (permission !== undefined) {
            if (services.agents === undefined || services.commands === undefined) {
              throw new Error('permission pinning is unavailable: commands registry is not composed')
            }
            const agent = services.agents.get(sessionId)
            if (agent === undefined) throw new Error(`session ${sessionId} has no agent for the permission pin`)
            const execution = await services.commands.execute(agent, `/permission ${permission}`, [], signal)
            const result = execution?.result
            if (result === undefined || (result.kind !== undefined && result.kind !== 'success')) {
              // A rejected pin is a caller-fixable request error, not a Host fault.
              const failure = new Error(`permission pin failed: ${result?.text ?? 'command produced no result'}`) as Error & { code: string }
              failure.code = 'gateway/bad-request'
              throw failure
            }
          }
          await services.sessions.prompt({
            requestId: `session-dispatch-${randomUUID()}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: prompt }],
          }, signal)
        } catch (error) {
          writeJson(res, statusForError(error), { ok: false, error: errorDetail(error) })
          return
        }
        // Quick-ledger writer removed (bindings-writer-drop-1203): the dispatch
        // no longer appends to the ledger, so the `bindingRecorded` /
        // `bindingError` fields and their failure branch leave with it — a
        // dispatch answers one 200 shape whether or not a ledger exists.
        writeJson(res, 200, {
          ok: true,
          sessionId,
          ...(attentionError === undefined ? {} : { attentionRecorded: false, attentionError }),
          ...(gate === undefined ? {} : { bossGate: { verdict: gate.verdict, reason: gate.reason, ...(haltCleared ? { haltCleared: true } : {}) } }),
        }, { 'cache-control': 'no-store' })
      }
      // The queue serializes the gate check-then-act window whenever either
      // occupancy source is composed (FSM seam since fsm-rebind-1126, quick
      // ledger before it).
      if (taskRef !== undefined && (services.bindings !== undefined || services.fsm !== undefined)) {
        await runQueued(taskRef, proceed)
      } else {
        await proceed()
      }
    },
  }
}

/** GET /api/session-dispatch/health — liveness probe for restart verification. */
export function makeHealthRoute(): WebRoute {
  return {
    kind: 'exact',
    path: `${DISPATCH_API_PREFIX}/health`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' })
        return
      }
      writeJson(res, 200, { ok: true, service: 'dsh-session-dispatch' }, { 'cache-control': 'no-store' })
    },
  }
}

/** GET /api/session-dispatch/bindings — the quick ledger: every binding with live aliveness. */
export function makeBindingsRoute(bindings: DispatchBindingStore): WebRoute {
  return {
    kind: 'exact',
    path: `${DISPATCH_API_PREFIX}/bindings`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' })
        return
      }
      try {
        const list = await bindings.list()
        writeJson(res, 200, { ok: true, bindings: list }, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/**
 * GET /api/session-dispatch/attention — read-only attention ledger surface:
 * the canonical session id → class map the hover card's session-origin line
 * reads (hover-sessionclass-1121). Loopback-fenced like every route here;
 * a ledger failure answers 500 with the error detail, never a partial map.
 */
export function makeAttentionRoute(attention: DispatchAttentionApi): WebRoute {
  return {
    kind: 'exact',
    path: `${DISPATCH_API_PREFIX}/attention`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' })
        return
      }
      try {
        const classes = await attention.classes()
        writeJson(res, 200, { ok: true, classes }, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/** Delivery modes the send wire accepts; the default when absent is `queue`. */
export type SessionSendMode = 'queue' | 'steer'

/** One validated session-send request. `mode` defaults to `queue` so a caller that predates the field keeps the queue semantic exactly. */
export interface SessionSendRequest {
  readonly sessionId: string
  readonly prompt: string
  readonly mode: SessionSendMode
}

/** Body-parse verdict for the send route. */
export type SessionSendBodyResult = { readonly ok: true; readonly value: SessionSendRequest } | { readonly ok: false; readonly error: string }

/**
 * Validate one raw session-send body. Pure. The `mode` field is optional and
 * must be exactly `queue` or `steer` when present; an absent field defaults
 * to `queue`, so the pre-mode wire keeps its queue-only behavior. Every
 * rejection names the offending field.
 * @param body - parsed JSON body (unknown from the wire).
 * @returns the validated request, or the first field error.
 */
export function parseSessionSendBody(body: unknown): SessionSendBodyResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' }
  }
  const record = body as Record<string, unknown>
  const { sessionId, prompt, mode } = record
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    return { ok: false, error: 'sessionId must be a non-empty string' }
  }
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    return { ok: false, error: 'prompt must be a non-empty string' }
  }
  if (prompt.length > PROMPT_MAX_CHARS) {
    return { ok: false, error: 'prompt exceeds the 900000-character send limit' }
  }
  if (mode !== undefined && mode !== 'queue' && mode !== 'steer') {
    return { ok: false, error: 'mode must be "queue" or "steer"' }
  }
  return { ok: true, value: { sessionId: sessionId.trim(), prompt, mode: mode ?? 'queue' } }
}

/** Session service surface the send route consumes (the prompt half of the dispatch surface). */
export interface SessionSendServices {
  readonly sessions: Pick<DispatchSessionApi, 'prompt'>
}

/**
 * Optional ACK sink the send route notifies after a `steer` delivery is
 * accepted, carrying the delivery timestamp so the sink can pair it with the
 * model's first response. Fail-open: the route never waits on it and never
 * fails a delivery because of it.
 */
export interface SteerAckSink {
  delivered(sessionId: string, requestId: string, deliveredAt: number): void
}

/** Route options: the ACK sink is optional so queue-only wiring stays a one-liner. */
export interface SessionSendRouteOptions {
  readonly steerAck?: SteerAckSink
}

/**
 * POST /api/session-send — deliver one prompt onto an existing Session, the
 * REST mirror of typing into a live session's composer. Two delivery modes:
 * `queue` (the default, and the only behavior the pre-mode wire had) makes a
 * busy Session consume the prompt as a fresh turn after the current one and
 * an idle Session start a turn at once; `steer` injects the prompt at the
 * current turn's next step boundary (busy Session reads it inside the turn
 * it is already running), falling back to the wake-turn path when the
 * Session is idle or stopped.
 */
export function makeSessionSendRoute(services: SessionSendServices, options: SessionSendRouteOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: `${SESSION_SEND_API_PREFIX}`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' })
        return
      }
      let body: unknown
      try {
        body = await readBoundedJson(req, BODY_MAX_BYTES)
      } catch (error) {
        writeBodyReadError(res, error)
        return
      }
      const parsed = parseSessionSendBody(body)
      if (!parsed.ok) {
        writeJson(res, 400, { ok: false, error: parsed.error })
        return
      }
      const { sessionId, prompt, mode } = parsed.value
      const requestId = `session-send-${randomUUID()}`
      const signal = new AbortController().signal
      let accepted: { accepted: true; parked?: 'user-question' }
      try {
        accepted = await services.sessions.prompt({
          requestId,
          sessionId,
          mode,
          content: [{ type: 'text', text: prompt }],
        }, signal)
      } catch (error) {
        writeJson(res, statusForError(error), { ok: false, error: errorDetail(error) })
        return
      }
      if (mode === 'steer') {
        try {
          options.steerAck?.delivered(sessionId, requestId, Date.now())
        } catch {
          // ACK bookkeeping is observational: never fail the delivery over it.
        }
      }
      // session-send-park-visibility-1201: pass the admission pre-check through
      // — parked + the inline hint only when the ask card holds this message,
      // absent otherwise so the historical body stays byte-identical.
      writeJson(res, 200, {
        ok: true,
        sessionId,
        ...(accepted.parked === undefined
          ? {}
          : { parked: accepted.parked, hint: SESSION_SEND_PARK_HINT }),
      }, { 'cache-control': 'no-store' })
    },
  }
}

/** One validated session-stop request. */
export interface SessionStopRequest {
  readonly sessionId: string
  readonly actor?: string
}

/** Body-parse verdict for the stop route. */
export type SessionStopBodyResult = { readonly ok: true; readonly value: SessionStopRequest } | { readonly ok: false; readonly error: string }

/**
 * Validate one raw session-stop body. Pure — the optional `actor` is only
 * carried through for the route's audit line; it never steers the cancel
 * call, and every rejection names the offending field.
 * @param body - parsed JSON body (unknown from the wire).
 * @returns the validated request, or the first field error.
 */
export function parseSessionStopBody(body: unknown): SessionStopBodyResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' }
  }
  const record = body as Record<string, unknown>
  const { sessionId, actor } = record
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    return { ok: false, error: 'sessionId must be a non-empty string' }
  }
  if (actor !== undefined && typeof actor !== 'string') {
    return { ok: false, error: 'actor must be a string' }
  }
  return { ok: true, value: { sessionId: sessionId.trim(), ...(actor === undefined ? {} : { actor }) } }
}

/** Session cancel surface the stop route consumes (the turn-abort half of the controller). */
export interface SessionStopServices {
  readonly sessions: Pick<DispatchSessionApi, 'cancel'>
}

/**
 * POST /api/session-stop — cancel a Session's active turn: the REST mirror
 * of the Stop button for programmatic callers (a successor waking a stuck
 * predecessor, a watchdog unwedging a session before the save/archive hop).
 * The Host cancel aborts the live turn cooperatively and keeps the pending
 * inbox, so the Session can be woken again through POST /api/session-send.
 * Host rejections (session/not-found for a detached target, the subagent
 * ownership refusal) are passed through as 4xx with the Host's own text —
 * never swallowed. The optional `actor` is audit-only: it is logged as one
 * structured line and never reaches the cancel call.
 */
export function makeSessionStopRoute(services: SessionStopServices): WebRoute {
  return {
    kind: 'exact',
    path: `${SESSION_STOP_API_PREFIX}`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' })
        return
      }
      let body: unknown
      try {
        body = await readBoundedJson(req, BODY_MAX_BYTES)
      } catch (error) {
        writeBodyReadError(res, error)
        return
      }
      const parsed = parseSessionStopBody(body)
      if (!parsed.ok) {
        writeJson(res, 400, { ok: false, error: parsed.error })
        return
      }
      const { sessionId, actor } = parsed.value
      try {
        await services.sessions.cancel({ sessionId })
      } catch (error) {
        writeJson(res, statusForError(error), { ok: false, error: errorDetail(error) })
        return
      }
      // Audit line only: the actor is recorded, never acted on.
      console.log(`[session-stop] actor=${actor ?? '-'} target=${sessionId}`)
      writeJson(res, 200, { ok: true, accepted: true }, { 'cache-control': 'no-store' })
    },
  }
}

/** All dispatch routes: the POST endpoint, its liveness probe, the bindings ledger, and the attention read face. */
export function makeDispatchRoutes(services: DispatchServices): WebRoute[] {
  const routes = [makeDispatchRoute(services), makeHealthRoute()]
  if (services.bindings !== undefined) routes.push(makeBindingsRoute(services.bindings))
  if (services.attention !== undefined) routes.push(makeAttentionRoute(services.attention))
  return routes
}
