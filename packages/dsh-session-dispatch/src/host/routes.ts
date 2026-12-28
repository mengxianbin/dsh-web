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
import { readBoundedJson, writeBodyReadError, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import { type DispatchLiveGate, type LiveGateVerdict } from './native-live-gate.ts'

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
 * 2026-10-29): `human` sessions record human-dispatched work, `bot-boss`
 * sessions record bot duty (rotation shifts, watchdog takeovers), and
 * `bot-worker` sessions record bot-dispatched task work. Absent on the wire
 * means `human` — a caller that forgets the field fails toward attention,
 * not toward burying the session. The pre-triclass value `bot` is still
 * accepted on the wire and normalizes to `bot-worker`, so in-flight callers
 * dispatching under the old two-value SKILL text keep working across the
 * restart window. The class persists as the Session's own
 * `extensions.attention` record (session-attention-ext-1228); the
 * device-level default-pin leg retired with the old account (user ruling
 * 2026-12-28, "UI pin 已废").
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

/** Quick-ledger surface consumed by the dispatch route's regression gate. */
export interface DispatchBindingStore {
  /** The newest still-alive binding for a taskRef, or undefined (dead bindings do not gate). */
  findAlive(taskRef: string): Promise<DispatchBinding | undefined>
  /**
   * Durably append one binding (atomic temp-file + rename). The dispatch route
   * stopped calling it (bindings-writer-drop-1203): the store only serves
   * findAlive for the re-dispatch gate — the `GET /bindings` read face and
   * its `list()` accessor were removed by bindings-retire-consumers-1202.
   */
  record(binding: DispatchBinding): Promise<void>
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
   * Record the declared class for a freshly created Session (persisted into
   * the Session's `extensions.attention` area); a rejection is reported as
   * `attentionRecorded: false` and never fails the dispatch itself.
   * @param sessionId - id returned by the session create call.
   * @param sessionClass - declared class (wire default applied by the route).
   */
  declare(sessionId: string, sessionClass: SessionClass): Promise<void>
  /**
   * Read face for `GET /api/session-dispatch/attention` (hover-sessionclass-1121):
   * canonical session id → class for every recorded Session, straight from the
   * same records `declare` writes. Read-only — the attention route is mounted
   * only while this face is composed.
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
   * nothing. The ledger serves the 409 gate's regression leg (findAlive) —
   * history since bindings-writer-drop-1203, read face kept.
   */
  readonly bindings?: DispatchBindingStore
  /** Attention records; when absent, dispatches record no class. */
  readonly attention?: DispatchAttentionApi
  /**
   * Boss-presence gate + halt wake (dispatch-gate-halt-wake-1121). When
   * absent, dispatches are never gated and no wake runs — the optional shape
   * keeps pre-gate deployments and tests byte-identical.
   */
  readonly bossGate?: DispatchBossGate
  /**
   * 闸① 409 防双跑的活行读源 (fsm-retire L8b 批3a 换源): native
   * `GET /api/session.query?meta.taskRef=` 活行判定 — 判据继承
   * fsm-rebind-1126「会话在场」语义, 读源从 FSM state 换原生面. When absent
   * the gate is off entirely — pre-gate deployments and tests stay
   * byte-identical (no live query is ever attempted). Production binds
   * `readNativeLiveGate`; specs inject verdict doubles.
   */
  readonly liveGate?: DispatchLiveGate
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
  const { workspaceId, prompt, title, mode, permission, taskRef, sessionClass } = record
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
 * spans the native live-row read through session create and the ledger append, so
 * without a queue two concurrent dispatches of one taskRef can both pass the
 * check and fork the work. Running that whole section one request at a time
 * per taskRef makes the loser's gate query observe the winner's created row
 * (extensions.taskRef lands with the session create) and answer 409. Scope is
 * deliberately process-local: a single Host process owns these routes, so no
 * file lock or cross-process protocol is involved.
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
      const { workspaceId, prompt, title, mode, permission, taskRef, sessionClass } = parsed.value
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
      // 仍算「新工作到达」)、闸① 之前 (零副作用段, 此刻还没建会话)。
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
      // S1 封缝退役 (fsm-retire L8b 批3a): E1 段的零副作用前段整体摘除 ——
      // planSeam 的 G1 预案拒 / scope 空拒 / 豁免判定随 FSM 记录死 (G1 外部
      // 镜像 = m-note dispatch-send.mjs 自带 PLAN_PATTERNS 照旧; 可派性权威
      // = 板行闸四值, S3 既定). 豁免语义 (无 '#' 合成锚 / bot-boss 不进闸)
      // 由下方闸① 的 exempt 判定原样继承 —— boss 轮换不被双跑拦。
      const origin = typeof req.headers.host === 'string' && req.headers.host !== ''
        ? `http://${req.headers.host}`
        : undefined
      // One critical section per taskRef: 409 gate -> session create -> ledger append.
      const proceed = async (): Promise<void> => {
        // 闸① 409 防双跑 (fsm-rebind-1126 判据, fsm-retire L8b 批3a 换源):
        // 读 native 活行 (GET /api/session.query?meta.taskRef=) —— 「活」= 行
        // 开着或在跑 (archived≠true ∨ running), 与旧「记录非终态 ∧ session.id
        // 非空」的会话在场语义对齐: 空闲但未归档的绑定会话照样拦 (只看 running
        // 会漏拦空闲绑定 = 20:48 双跑复燃). 读失败 = 503 fail-closed (与旧 FSM
        // 读同向, fsm-state-readfail-1201 合同源换). 豁免形不变: 无 '#' 合成锚
        // / bot-boss 不进闸. 409 响应体形状不变。
        const exempt = taskRef === undefined || !taskRef.includes('#')
          || (sessionClass ?? 'human') === 'bot-boss'
        if (!exempt && taskRef !== undefined && services.liveGate !== undefined && origin !== undefined) {
          let verdict: LiveGateVerdict
          try {
            verdict = await services.liveGate(origin, taskRef)
          } catch (error) {
            // A gate that throws fails CLOSED — never a silent pass.
            verdict = { kind: 'unreadable', detail: errorDetail(error) }
          }
          if (verdict.kind === 'unreadable') {
            console.warn(`[dispatch-gate] 409 gate REFUSED status=503 taskRef=${taskRef} source=native detail=${verdict.detail} (fail-closed)`)
            writeJson(res, 503, { ok: false, error: `session query unreadable (fail-closed): ${verdict.detail}`, taskRef })
            return
          }
          if (verdict.kind === 'live') {
            console.warn(`[dispatch-gate] 409 taskRef=${taskRef} source=native sessionId=${verdict.sessionId}`)
            writeJson(res, 409, {
              ok: false,
              error: `taskRef already has a live session: ${verdict.sessionId}`,
              taskRef,
              sessionId: verdict.sessionId,
            })
            return
          }
          // 回归门（e1-burn-fix-1127 设计 §2-④，20:48 双跑事故的反向门）：native 判
          // clear（无行 / 行全归档）∧ 快账有**活绑定** → 该 taskRef 已有真会话在跑，
          // 重派必须 409（extensions 前存量会话无 taskRef 行、对 native 盲，活绑定不盲）。
          // 快账只读复用 findAlive（#bindings-retire-1126 面 = 写入退役，读口复用零改）；
          // 读失败 = 503 fail-closed（与 native 读同向）；bindings 未组成 = 跳过（既有可选形）。
          if (taskRef !== undefined && services.bindings !== undefined) {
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
        // FSM记录面随包死 (fsm-retire L8b 批3a): create/E22 复用/E1 注册/session
        // attach 五腿整体摘除 —— 可派性由板行闸（board-gate 四值，
        // dispatch-gate-add-1216）在前裁决，活会话由闸① + 快账回归门裁决；
        // 终态门（reuse 记录复用）随记录死 = human 派发 done 单放行（板行可见，
        // 可派性权威归板行，S3「读者只认板行」既定延伸）。排在 409 活会话闸之后：
        // 被 409 拒的派发不建会话（零孤儿）。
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
      // occupancy source is composed (native live gate since fsm-retire L8b
      // 批3a, quick ledger regression gate before it).
      if (taskRef !== undefined && (services.bindings !== undefined || services.liveGate !== undefined)) {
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

/** All dispatch routes: the POST endpoint, its liveness probe, and the attention read face (the bindings endpoint was removed by bindings-retire-consumers-1202). */
export function makeDispatchRoutes(services: DispatchServices): WebRoute[] {
  const routes = [makeDispatchRoute(services), makeHealthRoute()]
  if (services.attention !== undefined) routes.push(makeAttentionRoute(services.attention))
  return routes
}
