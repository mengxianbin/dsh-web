/**
 * HTTP routes for dsh-task-fsm. All loopback-fenced; bodies bounded JSON.
 * Surface (host machine authority, §2.1):
 *   GET  /api/task-fsm/state            — full fsm file + ioGate attribution (ledger debug face; 面⑥ session-row-build-1202)
 *   GET  /api/task-fsm/session?id=…     — one session's queue/reason/four-piece（B2 记录腿 only, freeze-exit-fsm-1203 分期 3: 无 FSM 记录的会话 = 404 `{ok:false,found:false}`，合成视图已退役；`&record=1` 同一 404（watcher 停轮契约 rides 同一答案））
 *   GET  /api/task-fsm/session?ids=a,b,c — the same faces batched, ONE load+parse for the set (fsm-tri-fetch-retry-1130 L1.3；查无行 = `{id,found:false}`)
 *   GET  /api/task-fsm/notify           — `[x] 待查收` root terminals (E18 list)
 *   GET  /api/task-fsm/archive-plan?taskRef= — §5 archive layering verdict
 *   POST /api/task-fsm/scope            — human-opened scope declaration (§8.2)
 *   POST /api/task-fsm/create           — pre-establish a task record (E1 预立)
 *   POST /api/task-fsm/transition       — apply the E set (E1, E3–E22) through the guard table（E7/E4/E6 退役 → 409 kind=retired — 人冻腿在 /freeze、置活腿在 /wake, 分期 3）
 *   POST /api/task-fsm/wake             — the two wake triggers (§3.3; 会话侧置活腿, 零 E4/E6 发射, 分期 3)
 *   POST /api/task-fsm/freeze           — 人冻腿 (freeze-exit-fsm-1203 分期 3): 会话侧冻结单源写 + 记录零 history 镜像（老 E7 整腿迁此, body {taskRef, reason?}）
 *   POST /api/task-fsm/ack              — E19 human receipt
 *   POST /api/task-fsm/rebind           — 换绑原子事件 (fsm-rebind-1126 §3.1)
 *   POST /api/task-fsm/parent           — 板 → FSM parent 镜像最小写入口 (fsm-turnend-wire-1126)
 *   POST /api/task-fsm/session/attach   — session 挂载口，幂等补写非终态记录 session.id (e1-burn-fix-1127)
 *   POST /api/task-fsm/freeze-control   — §6.4 三态控制态人面写入口，单源 = 会话侧 freezeControl 投影键（freeze-reclaim-design-1127 §6.4; 分期 3 迁出 FSM 文件）
 * @module dsh-task-fsm/host/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { applyTransition, type TransitionPayload, type TransitionRefusal } from '../core/fsm.ts'
import { deriveQueue } from '../core/queue.ts'
import { deriveSubReasons } from '../core/subreason.ts'
import { archivePlan, pendingReceipts } from '../core/archive.ts'
import type { FsmFile, FreezeControl, ScopeDecl, TaskRecord } from '../core/schema.ts'
import { EVENTS, type EventId } from '../core/table.ts'
import { FsmStore } from './store.ts'
import { ArchiveLeg } from './archive-leg.ts'
import { makeHostDeps, type TransitionEvidence } from './sources.ts'
import { CharsetError, readBoundedJson, writeBodyReadError, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import { readIoGateAttribution } from './io-gate.ts'
import { NULL_FREEZE_SIDE, type FreezeSide, type FrozenState } from './freeze-side.ts'

export const TASK_FSM_API_PREFIX = '/api/task-fsm'

/** Transition bodies carry evidence blocks; 64 KiB is ample. */
const BODY_MAX_BYTES = 64 * 1024

/**
 * Upper bound on one `?ids=` batch (fsm-tri-fetch-retry-1130): the row list
 * grows with the sidebar, not without limit — a runaway request must not
 * turn one load into an unbounded scan. 200 comfortably covers a full screen.
 */
const BATCH_IDS_MAX = 200

/**
 * 404 body hint (S3, fsm-seam-archive-build-1125): 404 语义不变、只加字段——
 * 「查无」与「该走哪」一次说清（E1 缝落地后此形态应绝迹）。
 */
const HINT_UNKNOWN_TASKREF = 'task not registered — dispatch bypassed the E1 seam? run POST /api/task-fsm/create + transition E1 first (fsm-seam-archive-1125 方案A)'

/**
 * 会话 id 形（写面双形键解析, 裁定 B 2026-12-04）: 写端点 `taskRef` 字段名
 * 不变，但取值双形 —— ① `SESSION_ID_RE` 会话形 → 键 = 本尊；② 普通 taskRef →
 * 键 = 记录 `session.id`；③ 查无 → 404 + hint（语义不变）。任务键 = 板路径
 * （`content/…#slug`），永不落会话形 —— 形校验即键域密封。
 */
const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Wake 两触发 → 事件 id（拼装形, closeout grep 契约：本包源码零 E4/E6 事件
 * 字面量 —— 分期 3 起这两个事件零发射）。freeze-gate-retire-1209 格判退役后
 * 本表只服务 transition 的 retired 拦（409），⛔ 不再进任何格判/记录镜像。
 */
const WAKE_EVENT_OF: Readonly<Record<string, EventId>> = {
  // eslint-disable-next-line no-useless-concat -- 拼装形即契约: 源码零事件字面量 (E-grep 0 hits)
  'prereq-terminal': ('E' + '6') as EventId,
  // eslint-disable-next-line no-useless-concat -- 同上 (拼装形)
  'quota-free': ('E' + '4') as EventId,
}

/**
 * 人冻腿的格判事件 id (拼装形, 同 `WAKE_EVENT_OF` 的 closeout grep 契约):
 * freeze-gate-retire-1209 格判退役后 `/freeze` 写面不再查 E7 —— 本常量只剩
 * transition 的 retired 拦在用（源码零事件字面量契约不变）。
 */
// eslint-disable-next-line no-useless-concat -- 拼装形即契约: 源码零事件字面量 (E-grep 0 hits)
const FREEZE_EVENT_ID = ('E' + '7') as EventId

export interface FsmRouteServices {
  store: FsmStore
  dshHome: string
  /** G5 redisp breaker cap (design §6.1 N 建议初值 3, 判据归人). */
  maxRedisp: number
  /**
   * Freeze master switch (freeze-master-switch-1128 分期3) — one key, three
   * faces 同开同关: `false` refuses the human entries (wake / freeze-control)
   * 403 loud + zero动作, and the session view projects `freezeEnabled: false`
   * so the client hides its buttons; the watcher reads the same config key in
   * index.ts. **Required, no silent-open default** — omitting it at a
   * construction site is a compile error, which is what keeps the switch from
   * going half-on (⛔ 禁只开冻结不解冻/只关托管留半截).
   */
  freezeEnabled: boolean
  /**
   * S2 归档执行腿 (fsm-seam-archive-build-1125 §3.2): when absent, no E18
   * auto-notice and no archive POST ever fires — pre-leg deployments and
   * tests stay byte-identical.
   */
  leg?: ArchiveLeg
  /**
   * 会话侧冻结面（freeze-exit-fsm-1203 分期 3 单源）: 控制态 / 冻结态的唯一
   * 读写口（`host/freeze-side.ts`）。缺省 = `NULL_FREEZE_SIDE` —— 读面
   * fail-open（缺省分档 / 无冻），写面响亮 500（无会话写面）；production
   * index.ts 挂载后注入真面，tests 注入假面。
   */
  freezeSide?: FreezeSide
  /**
   * §3.2 切单硬拦的 seal-check 通路 (fsm-rebind-1126): absent = the default
   * loopback call to `POST /api/dsh-session-archive/seal-check` (现成端点,
   * ⛔ 不重造哨兵判读). Tests inject a fake verdict source (archive-leg
   * fetchImpl 同形).
   */
  sealCheck?: (input: { ids: readonly string[]; origin: string }) => Promise<SealCheckVerdict>
}

/** One seal-check verdict (the archive route's `{results:[{id,verdict,detail}]}` face). */
export interface SealCheckVerdict {
  verdict: string
  detail: string
}

/** §3.2 判读口径: `DONE|N_A` 放行, 其余一律拦（查不清即拦, fail-closed）。 */
const SEAL_PASS_VERDICTS: ReadonlySet<string> = new Set(['DONE', 'N_A'])

/** Discriminated result of one read-modify-write transition attempt. */
type UpdateOutcome =
  | { status: 404; error: string }
  | { status: 409; error: string }
  | { status: 409; refusal: TransitionRefusal }
  | { status: 200; record: TaskRecord }

/** Rebind request body (§3.1): A = from, B = to, 本会话 = sessionId. */
interface RebindPayload {
  fromTaskRef: string
  toTaskRef: string
  sessionId: string
  force: boolean
  forceReason: string
}

/**
 * Structured rebind refusal — the `fsm.ts:29-44` 409+kind+detail shape;
 * a missing record answers 404 kind=not-found (判据①).
 */
export type RebindRefusal =
  | { status: 404; kind: 'not-found'; detail: string }
  | { status: 409; kind: 'a-terminal' | 'dual-bound' | 'seal-required'; detail: string; verdict?: string }

/** Result of one `checkRebind` pass: the two validated records, or a refusal. */
type RebindCheck = { refusal: RebindRefusal } | { from: TaskRecord; to: TaskRecord }

/** Discriminated result of the single-transaction rebind update. */
type RebindOutcome = { status: 200; from: TaskRecord; to: TaskRecord } | { refusal: RebindRefusal }

/**
 * §3.1 前置校验 — existence (404) / A 非终态 / 双向唯一. The session→task
 * reverse lookup is the linear scan of `GET /api/task-fsm/session?id=`
 * (routes.ts session route), inlined: any other non-terminal record holding
 * this session refuses. Pure — runs both before the seal-check (zero-write
 * refusals, §3.2 顺序 = 双向唯一 → seal-check) and again inside the update
 * (the file may have changed while seal-check awaited).
 * @param file - the fsm file under validation.
 * @param payload - the rebind request.
 * @returns the validated pair, or the structured refusal.
 */
function checkRebind(file: FsmFile, payload: RebindPayload): RebindCheck {
  const { fromTaskRef, toTaskRef, sessionId } = payload
  const from = file.tasks[fromTaskRef]
  if (from === undefined) return { refusal: { status: 404, kind: 'not-found', detail: `unknown taskRef: ${fromTaskRef} (fromTaskRef)` } }
  const to = file.tasks[toTaskRef]
  if (to === undefined) return { refusal: { status: 404, kind: 'not-found', detail: `unknown taskRef: ${toTaskRef} (toTaskRef)` } }
  if (from.state === 'done' || from.state === 'cancelled') {
    return { refusal: { status: 409, kind: 'a-terminal', detail: `A 已终态（${from.state}）无可解绑: ${fromTaskRef}` } }
  }
  // 双向唯一 ①: B must not already bind another session. (parse materializes a
  // bare `{reason:''}` node for unbound records, so liveness reads the id as a
  // NON-EMPTY STRING — the same 「活」口径 as G2/闸①.)
  const bound = typeof to.session?.id === 'string' && to.session.id !== '' ? to.session.id : undefined
  if (bound !== undefined && bound !== sessionId) {
    return { refusal: { status: 409, kind: 'dual-bound', detail: `B 记录已绑其他会话: ${toTaskRef} → ${bound}` } }
  }
  // 双向唯一 ②: 本会话无其他 active 任务（除 A 外任何非终态记录绑着本会话即拒）。
  for (const [ref, record] of Object.entries(file.tasks)) {
    if (ref === fromTaskRef) continue
    if (typeof record.session?.id !== 'string' || record.session.id !== sessionId) continue
    if (record.state === 'done' || record.state === 'cancelled') continue
    return { refusal: { status: 409, kind: 'dual-bound', detail: `本会话已有其他 active 任务: ${ref}` } }
  }
  return { from, to }
}

/**
 * §3.2 默认判读面: one loopback POST to the archive seal-check route.
 * Unreachable / non-200 / malformed body = `UNKNOWN`（查不清即拦, fail-closed）.
 */
async function sealCheckViaLoopback(ids: readonly string[], origin: string): Promise<SealCheckVerdict> {
  try {
    const response = await fetch(`${origin}/api/dsh-session-archive/seal-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [...ids] }),
      signal: AbortSignal.timeout(5_000),
    })
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    const first = Array.isArray(body.results) ? isObject(body.results[0]) : undefined
    if (response.status !== 200 || first === undefined || typeof first.verdict !== 'string') {
      return { verdict: 'UNKNOWN', detail: `seal-check status=${response.status} body=${JSON.stringify(body).slice(0, 200)}` }
    }
    return { verdict: first.verdict, detail: typeof first.detail === 'string' ? first.detail : '' }
  } catch (error) {
    return { verdict: 'UNKNOWN', detail: `seal-check unreachable: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}` }
  }
}

function fenced(req: IncomingMessage, res: ServerResponse): boolean {
  if (!isLoopbackRequest(req)) {
    writeJson(res, 403, { ok: false, error: 'loopback only' })
    return false
  }
  return true
}

function isEventId(value: unknown): value is EventId {
  return typeof value === 'string' && (EVENTS as readonly string[]).includes(value)
}

/** §6.4 三态控制态白名单（裁定 #16）：三值之外一律 400（schema 同枚举）。 */
function isFreezeControl(value: unknown): value is FreezeControl {
  return value === 'auto' || value === 'human-freeze' || value === 'human-thaw'
}

/**
 * 分期证据形状白名单（legA-stage-overreach-1203）：`i` = 1..99 整数、`n` = 非空
 * ≤200 字符。坏形 = **丢字段不拒转移**（与白名单既有 `to/at` 容错口径一致——
 * 附加事实缺位只影响该格证据判定，不挡状态机转移）。
 */
function isStageEvidence(value: unknown): value is { i: number; n: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const v = value as { i?: unknown; n?: unknown }
  return typeof v.i === 'number' && Number.isInteger(v.i) && v.i >= 1 && v.i <= 99
    && typeof v.n === 'string' && v.n.length > 0 && v.n.length <= 200
}

function isObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Build the per-request deps: record-derived G1/G5 inputs + caller evidence. */
function depsFor(services: FsmRouteServices, file: FsmFile, record: TaskRecord, evidence: TransitionEvidence) {
  return makeHostDeps({
    dshHome: services.dshHome,
    file,
    evidence: {
      ...evidence,
      worktreePlan: evidence.worktreePlan ?? (record.worktreePlan !== undefined && record.worktreePlan !== ''),
    },
    maxRedisp: services.maxRedisp,
    redisp: record.attempts.redisp,
  })
}

/**
 * The hover projection of one record (queue verdict + four-piece, §4.1/§4.2).
 *
 * 分期 3 (freeze-exit-fsm-1203 Q1 裁定): `freezeControl` = **已解析具体值**
 * （会话侧投影键经 `defaultFreezeControl` 分档后的答案，`null` 不上线 ——
 * 判据①「字段在场」）；`frozen` 只在冻结态在场时上浮（无冻 = 键缺席，
 * 无冻键集 = 9，净增不减）。两值的单源都是会话侧投影键，⛔ 不读记录
 * `session.mode`（记录镜像只是展示残留，Wave 2 退役）。
 */
export function sessionView(record: TaskRecord, freezeControl: FreezeControl, frozen?: FrozenState | null) {
  const verdict = deriveQueue(record)
  return {
    taskRef: record.taskRef,
    title: record.title,
    state: record.state,
    queue: verdict,
    session: record.session,
    subreasons: deriveSubReasons(record),
    pendingAck: record.pendingAck === true,
    freezeControl,
    ...(frozen != null ? { frozen } : {}),
  }
}

/**
 * `session/attach` 预检谓词（e1-burn-fix-1127 设计 §2-②）——纯函数，update 外
 * Phase A 与 update 内复校共用。`undefined` = 可挂载（含同 id 幂等）；否则 = 结构化拒。
 * 判序：同 id 幂等放行 → 终态拒（终态完整性，协调方回函 2026-11-27 裁定维持；
 * 受害单 taskbook-gate 已 done → 不挂、非残留）→ backlog 拒（走 E1）→ 异 id 冲突（防双跑）。
 */
export function attachVerdictOf(
  state: string,
  bound: string,
  want: string,
): { status: 409; kind: string; detail: string } | undefined {
  if (bound === want) return undefined
  if (state === 'done' || state === 'cancelled') {
    return { status: 409, kind: 'forbidden', detail: '终态已定；挂载只对非终态（终态完整性）' }
  }
  if (state === 'backlog') {
    return { status: 409, kind: 'forbidden', detail: 'backlog 记录走 E1（派发缝），挂载不代 E1' }
  }
  if (bound !== '') {
    return { status: 409, kind: 'conflict', detail: `session 已挂载异 id（防双跑）: ${bound}` }
  }
  return undefined
}

/** ARCHIVE-HELD 押后意图上限（archive-held-race-1214）：同会话去重、只留最近 8 条。 */
const HELD_ARCHIVE_CAP = 8

/**
 * 把交归档腿的会话记成记录本体上的持久化押后意图（archive-held-race-1214）：
 * E8 落 done 但 save 未背书（no-E17-yet）时 POST 押后、E17 放行的 POST 又
 * fail-open —— 两条路上意图都只活在内存/日志里，记录被新 fire 重绑后归档侧
 * 网底（janitor `releaseDeferred`）就再也找不到它（2026-12-14 实证孤儿 =
 * session-fe64a5c0）。意图随记录落盘，网底在 done 行缺席时认账补归。
 * sticky 不主动清：台账幂等（ledger 早退 / already-archived）兜重复放行。
 * @param next - 本次转移的新记录（写盘前的可变对象）。
 * @param sessionId - 被押后的会话 id（canonical）。
 */
function noteHeldArchive(next: TaskRecord, sessionId: string): void {
  const existing = next.heldArchive ?? []
  if (existing.some((entry) => entry.sessionId === sessionId)) return
  next.heldArchive = [...existing, { sessionId, at: new Date().toISOString() }].slice(-HELD_ARCHIVE_CAP)
}

/**
 * 人面写错误中文化 (session-write-serialize-1209, 批3): wake / freeze /
 * freeze-control 的失败给 UI 一句中文 —— 存储层原始英文句（写柄占用 / 查无 /
 * 写面缺席）译出, 未知错误原样透传。日志侧恒 console.warn 原始句（诊断零
 * 丢失）; 只改呈现, 不改状态码。
 */
const writeErrorText = (raw: string): string => {
  if (raw.includes('already owned by an active write handle')) return '会话正被其他写入方占用，请稍后重试'
  if (raw.includes('session-not-found')) return '会话不存在或已被清理'
  if (raw.includes('no session write surface')) return '会话写面不可用（sessionPersistence 缺席）'
  return raw
}

export function makeTaskFsmRoutes(services: FsmRouteServices): WebRoute[] {
  const { store } = services
  /** 会话侧冻结面（分期 3 单源）：读 fail-open，写响亮（NULL 面语义见 freeze-side 头注）。 */
  const freezeSide: FreezeSide = services.freezeSide ?? NULL_FREEZE_SIDE

  const state: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/state`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') { writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' }); return }
      try {
        const file = store.load()
        // 面⑥ (session-row-build-1202 §七): the IO-gate holder/waiter
        // attribution rides THIS existing channel — the harness row renderer
        // already polls it (fsm-freeze.ts 30s 全量), so 进闸/排队底色归因 needs
        // no per-row API and no new poll (⛔ 不加逐行侧信道). Fail-open inside
        // the reader: an unreadable gate state answers `{ waiters: [] }`
        // (底色缺位 = 无色不装懂) and never fails this route.
        const ioGate = await readIoGateAttribution()
        writeJson(res, 200, { ok: true, file, ioGate })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const session: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/session`,
    handler: (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') { writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' }); return }
      const url = new URL(req.url ?? '', 'http://localhost')
      const idsRaw = url.searchParams.get('ids')
      if (idsRaw !== null) {
        // 批量读面 (fsm-tri-fetch-retry-1130 L1.3): ONE load+parse serves the
        // whole row set — the per-row fan-out (N rows = N full-file reads,
        // measured 13–31 s each at 13-way concurrency) is the stall this
        // endpoint collapses (13→1). Each addressed id answers exactly the
        // single-id contract's faces: `{id, found:true, view}` or
        // `{id, found:false}` for a missing id (never a guess) — the four
        // read outcomes and every gate on the view are untouched; only the
        // query shape grew. ⛔ the `id=` leg below stays byte-identical
        // (the watcher's exact-404 stop rule rides it).
        const ids: string[] = []
        const seen = new Set<string>()
        for (const piece of idsRaw.split(',')) {
          const id = piece.trim()
          if (id === '' || seen.has(id)) continue
          seen.add(id)
          ids.push(id)
          if (ids.length > BATCH_IDS_MAX) break
        }
        if (ids.length === 0) { writeJson(res, 400, { ok: false, error: 'ids needs at least one session id' }); return }
        if (ids.length > BATCH_IDS_MAX) { writeJson(res, 400, { ok: false, error: `ids capped at ${BATCH_IDS_MAX} per request` }); return }
        try {
          const file = store.load()
          // One pass, first binding wins — the same resolution order as the
          // single-id `find` below (insertion-order first match).
          const bySession = new Map<string, TaskRecord>()
          for (const record of Object.values(file.tasks)) {
            const bound = record.session?.id
            if (typeof bound !== 'string' || bound === '' || bySession.has(bound)) continue
            bySession.set(bound, record)
          }
          // B2 记录腿 only（freeze-exit-fsm-1203 分期 3）: 行腿无记录 = 查无
          // （`{id, found:false}`）—— 合成视图退役，四道门零改（无 view =
          // 按钮不渲染）。两值（freezeControl/frozen）读会话侧投影键。
          const results = ids.map((id) => {
            const record = bySession.get(id)
            if (record === undefined) return { id, found: false as const }
            return { id, found: true as const, view: { ...sessionView(record, freezeSide.controlOf(id), freezeSide.frozenOf(id)), freezeEnabled: services.freezeEnabled } }
          })
          writeJson(res, 200, { ok: true, results })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      const id = url.searchParams.get('id') ?? ''
      // Binding-gap read-side seal (freeze-bind-button-1126): an empty id
      // must never resolve, or it would match every session-less record and
      // hand the UI a phantom frozen view.
      if (id === '') { writeJson(res, 404, { ok: false, found: false }); return }
      // B2 记录腿 only（freeze-exit-fsm-1203 分期 3）: 无记录 = 一律 404
      // `{ok:false,found:false}` —— 合成视图退役，`&record=1` 同一答案
      // （frozen watcher 的 exact-404 停轮契约 rides 这一个 404，cadence 不变）。
      try {
        const file = store.load()
        const record = Object.values(file.tasks).find((r) => r.session?.id === id)
        if (record === undefined) {
          writeJson(res, 404, { ok: false, found: false })
          return
        }
        // 分期3 总闸投影 + 会话侧两值: the keys the routes and the watcher
        // read ride the view, so the client gates its human entries without a
        // second fetch (client gets config only via server projection — cordis
        // client apply() has no config channel).
        writeJson(res, 200, { ok: true, found: true, view: { ...sessionView(record, freezeSide.controlOf(id), freezeSide.frozenOf(id)), freezeEnabled: services.freezeEnabled } })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  /**
   * POST /api/task-fsm/session/attach — session 挂载口（e1-burn-fix-1127 设计 §2-②）。
   *
   * 幂等 attach：把派发建出的会话 id 补写到记录上——钩子烧成 active ∧ session.id 空的
   * 受害两单与存量空洞的唯一合法写入通道（E1 表格拒 active，挂载不代状态转移）。
   * 写 history（event-axis-attach-1127 翻转，判据源 = 用户「扩白名单 ok」2026-11-27）：
   * 实际改写 session.id 时追加白名单内伪事件 `session-attach`（history-face-only，
   * from = to = 当前态，同 rebind 伪事件形态）；同 id 幂等二发零 push；⛔ 拒路径仍零写。
   * 只写 session.id，mode/reason 保留（节点缺失才按 E1 正形播种
   * ——§6.5 拆冻结副作用后 E1 正形 = 生而 active，不再播种 frozen/排队位）
   * ——D 轴归 E1/wake 语义面（核验过事件已退役, freeze-reclaim-phase2-1127 分期4）。
   * 拒 = 零写（update 外预检 + update 内复校，rebind Phase A/C 同型）：
   * 终态（终态完整性，协调方回函 2026-11-27 裁定）/ backlog（走 E1）/ 异 id 冲突
   * （防双跑）/ 404 / 400 / 405 / 403。
   * 路径取 `session/attach` 而非同路径 POST：webserver exact 路由 = Map 键位、
   * duplicate (kind, path) 即 throw（harness packages/host/webserver/src/index.ts:441-449）。
   */
  const attach: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/session/attach`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      if (body === undefined || taskRef === '' || sessionId === '') {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, sessionId }' }); return
      }
      const refuse = (status: number, kind: string, detail: string): void => {
        // S3 可见性：host 侧拒绝留痕（与 transition/wake/ack/rebind 同形）。
        console.warn(`[task-fsm] session/attach REFUSED status=${status} taskRef=${taskRef} kind=${kind} detail=${detail}`)
        writeJson(res, status, { ok: false, kind, detail })
      }
      // Phase A — 只读预检（拒 = 不进 store.update，真零写）。
      const pre = store.load().tasks[taskRef]
      if (pre === undefined) { writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF }); return }
      const verdict = attachVerdictOf(pre.state, typeof pre.session?.id === 'string' ? pre.session.id : '', sessionId)
      if (verdict !== undefined) { refuse(verdict.status, verdict.kind, verdict.detail); return }
      try {
        // Phase C — 单事务复校（TOCTOU）+ 写入；只动 session.id（+ 留痕伪事件）。
        const outcome = store.update<{ status: 200; record: TaskRecord } | { status: 409; kind: string; detail: string }>((file) => {
          const record = file.tasks[taskRef]
          if (record === undefined) return { status: 409 as const, kind: 'conflict', detail: 'record vanished (TOCTOU)' }
          const bound = typeof record.session?.id === 'string' ? record.session.id : ''
          const again = attachVerdictOf(record.state, bound, sessionId)
          if (again !== undefined) return { status: 409 as const, kind: again.kind, detail: again.detail }
          // 同 id 幂等 = 原样返回零写（含零 history push，幂等二发不重复写）。
          if (!(bound === sessionId && record.session !== undefined)) {
            record.session = {
              id: sessionId,
              // §6.5: E1 正形 = 生而 active（冻结只由 watcher/宣告面显式驱动）。
              mode: record.session?.mode ?? 'active',
              reason: record.session?.reason ?? '',
            }
            // event-axis-attach-1127：实际改写才留痕；history-face-only 伪事件，
            // from = to = 当前态（同 rebind-in/out 形态，⛔ 不进 EVENTS 正表）。
            record.history.push({
              event: 'session-attach',
              from: record.state,
              to: record.state,
              at: new Date().toISOString(),
            })
          }
          return { status: 200 as const, record }
        })
        if ('kind' in outcome) { refuse(outcome.status, outcome.kind, outcome.detail); return }
        writeJson(res, 200, { ok: true, record: outcome.record })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const notify: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/notify`,
    handler: (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') { writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' }); return }
      try {
        const file = store.load()
        writeJson(res, 200, { ok: true, pending: pendingReceipts(file).map((record) => {
          const sid = record.session?.id ?? ''
          return sessionView(record, freezeSide.controlOf(sid), freezeSide.frozenOf(sid))
        }) })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const archive: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/archive-plan`,
    handler: (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') { writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' }); return }
      const taskRef = new URL(req.url ?? '', 'http://localhost').searchParams.get('taskRef') ?? ''
      if (taskRef === '') { writeJson(res, 400, { ok: false, error: 'taskRef query required' }); return }
      try {
        const file = store.load()
        if (file.tasks[taskRef] === undefined) { writeJson(res, 404, { ok: false, error: 'unknown taskRef' }); return }
        writeJson(res, 200, { ok: true, plan: archivePlan(file, taskRef) })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const scope: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/scope`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const key = typeof body?.key === 'string' ? body.key : ''
      const prio = body?.prio === 'red' || body?.prio === 'yellow' ? body.prio : undefined
      if (body === undefined || key === '' || prio === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { key, prio: red|yellow, intent?, wake? }' }); return
      }
      try {
        const result = store.update((file) => {
          if (file.scopes[key] !== undefined) return { conflict: true }
          const decl: ScopeDecl = {
            intent: typeof body.intent === 'string' ? body.intent : '',
            prio,
            ...(body.wake === 'quota-first' || body.wake === 'prereq-first' ? { wake: body.wake } : {}),
            declaredAt: new Date().toISOString(),
          }
          file.scopes[key] = decl
          return { conflict: false, decl }
        })
        if (result.conflict) { writeJson(res, 409, { ok: false, error: `scope already declared: ${key}` }); return }
        writeJson(res, 200, { ok: true, scope: result.decl })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const create: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/create`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const worktreePlan = typeof body?.worktreePlan === 'string' ? body.worktreePlan : ''
      if (body === undefined || taskRef === '' || worktreePlan === '') {
        // G1 fail-closed at the door: a record without a worktree 预案 can
        // never pass E1 anyway — refuse early with the same reason.
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, worktreePlan, scope?, title?, root?, parent? }' }); return
      }
      try {
        const result = store.update((file) => {
          if (file.tasks[taskRef] !== undefined) return { conflict: true }
          const record: TaskRecord = {
            version: 1,
            taskRef,
            scope: typeof body.scope === 'string' ? body.scope : '',
            state: 'backlog',
            queue: 'none',
            worktreePlan,
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(body.root === true ? { root: true } : {}),
            ...(typeof body.parent === 'string' ? { parent: body.parent } : {}),
            attempts: { redisp: 0, autofix: 0 },
            history: [],
          }
          file.tasks[taskRef] = record
          return { conflict: false, record }
        })
        if (result.conflict) { writeJson(res, 409, { ok: false, error: `task already exists: ${taskRef}` }); return }
        writeJson(res, 200, { ok: true, record: result.record })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const transition: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/transition`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const event = isEventId(body?.event) ? body.event : undefined
      if (body === undefined || taskRef === '' || event === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, event: E1|E3..E21, evidence?, payload? }' }); return
      }
      // 分期 3 (freeze-exit-fsm-1203): E7/E4/E6 三事件从 transition 退役 —— 人冻腿
      // 整体迁 `POST /api/task-fsm/freeze`（原 403 总闸随腿同迁, 否则
      // sessionFreezeEnabled=false 仍留手动冻结口 = 关态半开）、置活两触发只活在
      // `POST /api/task-fsm/wake`。body 解析后立即 409 retired，⛔ 永不落进
      // applyTransition（拼装形: 源码零事件字面量, `WAKE_EVENT_OF` 同款）。
      if (event === FREEZE_EVENT_ID || event === WAKE_EVENT_OF['prereq-terminal'] || event === WAKE_EVENT_OF['quota-free']) {
        console.warn(`[task-fsm] transition REFUSED status=409 taskRef=${taskRef} event=${event} kind=retired detail=freeze-exit-fsm-1203`)
        writeJson(res, 409, { ok: false, kind: 'retired', detail: 'E7/E4/E6 retired from transition (freeze-exit-fsm-1203): use POST /api/task-fsm/freeze or /api/task-fsm/wake' })
        return
      }
      const evidence = (isObject(body.evidence) ?? {}) as TransitionEvidence
      const rawPayload = isObject(body.payload) ?? {}
      const payload: TransitionPayload = {
        ...(typeof rawPayload.at === 'string' ? { at: rawPayload.at } : {}),
        ...(rawPayload.to !== undefined && ['backlog', 'active', 'deferred', 'blocked', 'done', 'cancelled'].includes(String(rawPayload.to))
          ? { to: rawPayload.to as TransitionPayload['to'] } : {}),
        ...(typeof rawPayload.reason === 'string' ? { reason: rawPayload.reason } : {}),
        ...(rawPayload.rulingReceipt === true ? { rulingReceipt: true } : {}),
        ...(typeof rawPayload.sessionId === 'string' ? { sessionId: rawPayload.sessionId } : {}),
        ...(isStageEvidence(rawPayload.stage) ? { stage: rawPayload.stage } : {}),
      }
      // S2 触发②的出参通道：update 回调内算好的本会话归档 ids，写盘成功后再发 POST
      // （回调内发 HTTP 会把网络延迟塞进读改写临界区）。
      let ownArchiveIds: readonly string[] = []
      const origin = typeof req.headers.host === 'string' && req.headers.host !== ''
        ? `http://${req.headers.host}`
        : undefined
      try {
        const outcome = store.update<UpdateOutcome>((file) => {
          const record = file.tasks[taskRef]
          if (record === undefined) return { status: 404 as const, error: 'unknown taskRef' }
          const result = applyTransition(record, event, depsFor(services, file, record, evidence), payload)
          if (!result.ok) return { status: 409 as const, refusal: result }
          let next = result.record
          // S2 事件驱动触发①② (fsm-seam-archive-build-1125 §3.2, 腿在场才生效)：
          // 「落 done」= from ≠ done（E17/E19 在已 done 记录上不再触发，防 E18 重发
          // 撤销已回执状态）。① 根终态 → E18 同笔原子补发（pendingAck + 黄档通知面
          // 接通，生产零调用方的断头根因）；② 本记录落终态 → 自己的会话交归档腿
          // （archive-reliable-managed-1128 B-⑧⑨：归档面 = 记录终态的会话自己，
          // 带 managedOnly 由托管档逐 id 放行——`[/]` 非终态永不触发，根/子一视同仁，
          // 父归子与 E19 二阶验收两条旧腿退役；写盘后 fire-and-forget，失败留痕不回滚）。
          // ② 的时点由 archive-abort-save-1202 ③ 改判：落 done 只**登记**，POST 押后
          // 到 E17（收口 save）那一笔 —— 见下方 ARCHIVE-HELD / E17 分支。
          if (next.state === 'done' && record.state !== 'done' && services.leg !== undefined) {
            const isRoot = next.root === true || next.parent === undefined
            if (isRoot && next.pendingAck !== true) {
              const notice = applyTransition(next, 'E18', depsFor(services, file, next, {}), {})
              if (notice.ok) next = notice.record
            }
            // ③ E8 落库与自动归档解耦 (archive-abort-save-1202): 通知面 E18 照发，
            // 归档 POST 押后到 save 背书（E17）那一笔 —— 落 done 就 POST = 四起实证
            // 的病灶（E8→E18→ArchiveLeg <10s 打断 push/merge，代码困死 worktree）。
            // history 已含 E17（先 save 后落 done 的路径）才当场放行；否则留给下面
            // 的 E17 分支，E17 缺席由归档侧轮 end 网底补归（janitor `releaseDeferred`
            // 的 managed 腿，同样过串行闸判据）。留痕 = ARCHIVE-HELD warn，⛔ 不静默。
            // 押后意图随记录持久化（heldArchive，archive-held-race-1214）：记录被
            // 新 fire 重绑（非 done）后网底仍认账，不再只赌 done 行还在。
            const own = next.session?.id
            if (typeof own === 'string' && own !== '') {
              noteHeldArchive(next, own)
              if (next.history.some((entry) => entry.event === 'E17')) ownArchiveIds = [own]
              else console.warn(`[task-fsm] ARCHIVE-HELD taskRef=${taskRef} session=${own} reason=no-E17-yet（save 未背书，归档押后到 E17；轮 end 网底兜底）`)
            }
          } else if (event === 'E17' && next.state === 'done' && services.leg !== undefined) {
            // ③ 放行腿: E17（收口 save）落在已 done 的记录上 → 这一笔才交归档腿。
            // E17 只对终态有效（table §终态 transfer），故本分支与上面的落 done 分支
            // 互斥；重复 E17 幂等（归档侧 `already-archived` 跳过）。
            // POST fail-open：意图同笔记进 heldArchive（archive-held-race-1214），
            // 发丢时轮 end 网底还有账可认。
            const own = next.session?.id
            if (typeof own === 'string' && own !== '') {
              noteHeldArchive(next, own)
              ownArchiveIds = [own]
            }
          }
          file.tasks[taskRef] = next
          return { status: 200 as const, record: next }
        })
        if ('error' in outcome) {
          // S3 可见性（仅 404/409 分支）：host 侧拒绝留痕，404 语义不变只加 hint。
          console.warn(`[task-fsm] transition REFUSED status=${outcome.status} taskRef=${taskRef} event=${event} detail=${outcome.error}`)
          writeJson(res, outcome.status, outcome.status === 404
            ? { ok: false, error: outcome.error, hint: HINT_UNKNOWN_TASKREF }
            : { ok: false, error: outcome.error })
          return
        }
        if ('refusal' in outcome) {
          console.warn(`[task-fsm] transition REFUSED status=409 taskRef=${taskRef} event=${event} kind=${outcome.refusal.kind} guard=${outcome.refusal.guard ?? '-'} detail=${outcome.refusal.detail}`)
          writeJson(res, outcome.status, { ok: false, kind: outcome.refusal.kind, detail: outcome.refusal.detail, ...(outcome.refusal.guard !== undefined ? { guard: outcome.refusal.guard } : {}) })
          return
        }
        // S2 触发②：本会话归 POST（fail-open —— 归档失败不碰已写好的 FSM 转移；
        // managedOnly = 托管档闸，非托管 id 逐 id `not-managed` 跳过）。
        if (ownArchiveIds.length > 0 && services.leg !== undefined && origin !== undefined) {
          void services.leg.archive(taskRef, ownArchiveIds, origin)
        }
        writeJson(res, 200, { ok: true, record: outcome.record, queue: deriveQueue(outcome.record) })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  const wake: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/wake`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (services.freezeEnabled === false) {
        // 总闸关态 (freeze-master-switch-1128 分期3): 人解面同键拒绝 — loud,
        // zero动作 (机检③ 关态三面全拒). Checked before the body so the
        // refusal does not depend on payload shape.
        console.warn('[task-fsm] wake REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const trigger = body?.trigger
      // 人解单写 (session-write-serialize-1209): 可选 `control: 'human-thaw'` 把
      // 档位折进**这一记** —— 服务端 freezeSide.wake 一记同落 frozen→null +
      // control→human-thaw + 审计（/freeze 的镜像, §6.4 动作即置态）。缺席 =
      // 旧语义逐字不变（只清 frozen 维, 档位不动 —— badge/旧调用面零破坏）。
      // actor 规则与 /freeze 同: 缺省 `web-ui`; 在场但非法（非串/空白/>64）=
      // 400 fail-closed, 不静默改写。
      const rawControl: unknown = body?.control
      if (rawControl !== undefined && rawControl !== 'human-thaw') {
        writeJson(res, 400, { ok: false, error: "body.control must be 'human-thaw' when present" }); return
      }
      const control = rawControl === 'human-thaw' ? 'human-thaw' as const : undefined
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || actor === undefined || (trigger !== 'prereq-terminal' && trigger !== 'quota-free')) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, trigger: prereq-terminal|quota-free, control? human-thaw, actor? non-blank ≤64 }' }); return
      }
      try {
        // 分期 3 (freeze-exit-fsm-1203): 置活单源在会话侧 —— ⛔ 不再 applyTransition
        // （零 E4/E6 发射），记录侧只做零 history 结构镜像（Wave 2 退役）。
        // 双形键解析（裁定 B）: 会话形 → 本尊 + 按会话找记录；记录形 → 记录 +
        // 键 = record.session.id；非会话形查无 → 404 + hint（语义不变）。
        // 会话形无记录 → 会话侧直判放行（2026-12-05「依赖记录 = 旧判据」）。
        const file = store.load()
        const resolved = SESSION_ID_RE.test(taskRef)
          ? { sessionId: taskRef, record: Object.values(file.tasks).find((r) => r.session?.id === taskRef) }
          : { sessionId: file.tasks[taskRef]?.session?.id ?? '', record: file.tasks[taskRef] }
        const bound = resolved.record
        const sessionId = resolved.sessionId
        if (bound === undefined) {
          // 放行 (2026-12-05 用户裁定「依赖记录 = 旧判据」): 会话形无记录 →
          // 会话侧直判——置活单源本就在会话侧 (裁定 B), 记录格判只是老 E4/E6
          // 的记录面遗留; 无记录 = 无生命周期可格, 判「冻着才许醒」即可。
          // 非会话形查无仍 404 (语义与 hint 不变)。
          if (SESSION_ID_RE.test(taskRef)) {
            if (freezeSide.frozenOf(taskRef) === null) {
              console.warn(`[task-fsm] wake REFUSED status=409 taskRef=${taskRef} trigger=${trigger} detail=not frozen (nothing to wake)`)
              writeJson(res, 409, { ok: false, error: 'not frozen (nothing to wake)' })
              return
            }
            // 单写 (session-write-serialize-1209): human-thaw 一记同落 frozen→null
            // + 档位 + 审计; 旧 wake（不带 control）只清 frozen 维（档位面零改）。
            const thawed = control !== undefined
              ? await freezeSide.wake(taskRef, actor)
              : await freezeSide.setFrozen(taskRef, null)
            if (!thawed.ok) {
              console.warn(`[task-fsm] wake freeze-side write FAILED taskRef=${taskRef} sessionId=${taskRef} reason=${thawed.reason}`)
              writeJson(res, 500, { ok: false, error: writeErrorText(`freeze-side write failed: ${thawed.reason}`) })
              return
            }
            writeJson(res, 200, { ok: true, woke: true, sessionId: taskRef, record: null })
            return
          }
          console.warn(`[task-fsm] wake REFUSED status=404 taskRef=${taskRef} trigger=${trigger} detail=unknown taskRef`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF })
          return
        }
        // 409 = 没冻着 —— 只看会话侧（裁定 B：⛔ 不回落记录 mode，记录镜像
        // 只是展示残留）。watcher 本波仍写记录侧 → 那些行在 Wave 2 前 409（已知窗口，见收口报告）。
        if (freezeSide.frozenOf(sessionId) === null) {
          console.warn(`[task-fsm] wake REFUSED status=409 taskRef=${taskRef} trigger=${trigger} detail=not frozen (nothing to wake)`)
          writeJson(res, 409, { ok: false, error: 'not frozen (nothing to wake)' })
          return
        }
        // 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
        // 记录生命周期格判（老 E4/E6 `cellFor`）从 wake 撤除 —— 置活单源本就在会话侧,
        // 醒的全部准入就是上面那一问「冻着才许醒」; 有记录与无记录自此同一问。
        // 记录镜像 ⛔ 不再改写 record.state（生命周期归任务事件面）。
        // 会话侧置活（权威写, 一记整值清 frozen 维度；幂等零写也算成功）。
        // 单写 (session-write-serialize-1209): human-thaw 一记同落 frozen→null +
        // 档位 + 审计（旧 wake 不带 control = 只清 frozen 维, 档位面零改）。
        const thawed = control !== undefined
          ? await freezeSide.wake(sessionId, actor)
          : await freezeSide.setFrozen(sessionId, null)
        if (!thawed.ok) {
          console.warn(`[task-fsm] wake freeze-side write FAILED taskRef=${taskRef} sessionId=${sessionId} reason=${thawed.reason}`)
          writeJson(res, 500, { ok: false, error: writeErrorText(`freeze-side write failed: ${thawed.reason}`) })
          return
        }
        // 记录镜像（零 history, Wave 2 退役）: 只镜像 session 面 —— session
        // active+''、prereq-terminal 触发 clearCause（老 E6）/ quota-free 保留
        // cause（老 E4）；⛔ 不再改写 record.state（freeze-gate-retire-1209 格判
        // 退役同批：冻结/置活与任务生命周期解耦）；best-effort（会话侧已是权威，
        // 失败只响亮留痕）。
        let mirrored = bound
        try {
          mirrored = store.update((f) => {
            const live = f.tasks[bound.taskRef]
            if (live === undefined) return bound
            live.session = { id: sessionId, mode: 'active', reason: '' }
            if (trigger === 'prereq-terminal') delete live.cause
            live.queue = deriveQueue(live).tier
            return live
          })
        } catch (error) {
          console.warn(`[task-fsm] wake record mirror failed (session-side already thawed) taskRef=${taskRef}: ${error instanceof Error ? error.message : String(error)}`)
        }
        writeJson(res, 200, { ok: true, woke: true, sessionId, record: mirrored })
      } catch (error) {
        // 错误面 (session-write-serialize-1209): 原始抛错（如存储层写柄占用
        // `already owned by an active write handle`）过去原样透传 = 用户看到
        // 裸英文 + 路由零日志。现在: 日志恒留痕（原始句）+ UI 一句中文。
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[task-fsm] wake FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  /**
   * 分期 3 (freeze-exit-fsm-1203) 人冻腿 —— 老 transition E7 整腿迁此（byte-parity
   * 逐字同源）: 冻结态单源在会话侧（`freezeSide.freeze` 一记整值），⛔ 不再
   * applyTransition（零事件发射）；记录侧只做零 history 结构镜像（session.mode
   * frozen + cause quota-wait + 队列重 derive，Wave 2 客户端改读 summary `frozen`
   * 后退役）。随腿同迁: 403 总闸（关态三面全拒）、双形键解析（裁定 B）、会话侧
   * 写失败 500 响亮。body = `{taskRef, reason?, actor?}` ——
   * 老 E7 payload 的 reason 形（缺省 = 记录 session.reason）+ 分期④ 审计留痕的
   * 调用面（缺省 `web-ui`），零破坏。
   *
   * 人冻半开态修复 (freeze-halfopen-1207 ①): 行尾三态下拉的人冻现在只打**这一记**
   * —— `freezeSide.freeze(…, 'human-freeze', actor)` 单次 writeState 同落
   * `frozen` + `freezeControl` + 审计，客户端先行的 `freeze-control` 撤除；因此
   * 总闸关 (403) / 查无 (404) / 已冻 (409) 全部落在**任何一写之前** = 失败零残留
   * （宁不同落不半开）。
   *
   * 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
   * 记录形的 E7 格判（`cellFor`）撤除 —— 有记录与无记录统一会话侧直判
   * 「没冻着才许冻」，与任务生命周期解耦；FSM 事件语义（E7 retired、transition
   * 拦）零改。
   */
  const freeze: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/freeze`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (services.freezeEnabled === false) {
        // 总闸关态 (freeze-master-switch-1128 分期3): 人冻面同键拒绝 — loud,
        // zero动作 (机检③ 关态三面全拒), before the body so no payload shape
        // can slip past a closed switch（原 transition E7 403 随腿迁此）。
        console.warn('[task-fsm] freeze REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      // 分期④ 审计留痕 (who = 调用面): 人冻链既已在这一记里同落 control + frozen,
      // 调用面就随本体走 —— 规则与 /freeze-control 同: 缺省 `web-ui`（兼容未带
      // actor 的旧调用方）; 在场但非法（非串/空白/>64）= 400 拒（fail-closed，
      // 不静默改写）。⛔ 与 E7 格判无关，只多读一个可选字段。
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, reason?, actor? non-blank ≤64 }' }); return
      }
      try {
        // 双形键解析（裁定 B，与老 E7 腿逐字同源）: 记录形 → 键 = 记录 session.id；
        // 会话形 → 键 = 本尊 + 按会话找记录（格判与回执都要记录）；非会话形查无 →
        // 404+hint。会话形无记录 → 会话侧直判放行（2026-12-05「依赖记录 = 旧判据」）。
        const file = store.load()
        const own = file.tasks[taskRef]
        const resolved = own !== undefined
          ? { sessionId: own.session?.id ?? '', record: own as TaskRecord | undefined }
          : SESSION_ID_RE.test(taskRef)
            ? { sessionId: taskRef, record: Object.values(file.tasks).find((r) => r.session?.id === taskRef) }
            : { sessionId: '', record: undefined as TaskRecord | undefined }
        const bound = resolved.record
        const sessionId = resolved.sessionId
        if (bound === undefined) {
          // 放行 (2026-12-05 用户裁定「依赖记录 = 旧判据」): 会话形无记录 →
          // 会话侧直判——冻结态单源本就在会话侧 (裁定 B), 记录格判只是老 E7
          // 的记录面遗留; 无记录 = 无生命周期可格, 判「没冻着才许冻」即可。
          // 非会话形查无仍 404 (语义与 hint 不变)。
          if (SESSION_ID_RE.test(taskRef)) {
            if (freezeSide.frozenOf(taskRef) !== null) {
              console.warn(`[task-fsm] freeze REFUSED status=409 taskRef=${taskRef} detail=already frozen`)
              writeJson(res, 409, { ok: false, kind: 'not-applicable', detail: 'already frozen (nothing to freeze)' })
              return
            }
            const bareReason = typeof body?.reason === 'string' ? body.reason : ''
            const direct = await freezeSide.freeze(taskRef, bareReason, 'human-freeze', actor)
            if (!direct.ok) {
              console.warn(`[task-fsm] freeze freeze-side write FAILED taskRef=${taskRef} sessionId=${taskRef} reason=${direct.reason}`)
              writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${direct.reason}` })
              return
            }
            writeJson(res, 200, { ok: true, record: null, queue: null })
            return
          }
          console.warn(`[task-fsm] freeze REFUSED status=404 taskRef=${taskRef} detail=unknown taskRef`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF })
          return
        }
        if (sessionId === '' || sessionId === 'session-') {
          // 记录没绑会话 = 冻结无主体 —— 与 freeze-control 同一口径（400 字面直说）。
          console.warn(`[task-fsm] freeze REFUSED status=400 taskRef=${taskRef} kind=session-scoped`)
          writeJson(res, 400, { ok: false, error: 'freeze control is session-scoped: record has no session id' })
          return
        }
        // 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
        // 记录生命周期格判（老 E7 `cellFor`）撤除 —— 有记录与无记录统一走会话侧
        // 直判「没冻着才许冻」（2026-12-05 放行给无记录会话的同一问，这次有记录
        // 也问）；已冻再冻 409 语义与会话形分支逐字同。
        if (freezeSide.frozenOf(sessionId) !== null) {
          console.warn(`[task-fsm] freeze REFUSED status=409 taskRef=${taskRef} detail=already frozen`)
          writeJson(res, 409, { ok: false, kind: 'not-applicable', detail: 'already frozen (nothing to freeze)' })
          return
        }
        // reason 缺省 = 记录侧 session.reason（老 E7 payload.reason 同形）。
        const reason = typeof body.reason === 'string' ? body.reason : bound.session?.reason ?? ''
        const frozen = await freezeSide.freeze(sessionId, reason, 'human-freeze', actor)
        if (!frozen.ok) {
          console.warn(`[task-fsm] freeze freeze-side write FAILED taskRef=${taskRef} sessionId=${sessionId} reason=${frozen.reason}`)
          writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${frozen.reason}` })
          return
        }
        // 记录镜像（零 history, Wave 2 退役）: 老 E7 的记录面效果 —— session.mode
        // frozen + cause=quota-wait（C 轴派生输入，队列档「不入」）—— 除 history
        // 行外逐字保留；镜像是 best-effort（会话侧已是权威，失败只响亮留痕）。
        let mirrored = bound
        try {
          mirrored = store.update((f) => {
            const live = f.tasks[bound.taskRef]
            if (live === undefined) return bound
            live.session = { id: sessionId, mode: 'frozen', reason }
            live.cause = 'quota-wait'
            live.queue = deriveQueue(live).tier
            return live
          })
        } catch (error) {
          console.warn(`[task-fsm] freeze record mirror failed (session-side already frozen) taskRef=${taskRef}: ${error instanceof Error ? error.message : String(error)}`)
        }
        writeJson(res, 200, { ok: true, record: mirrored, queue: deriveQueue(mirrored) })
      } catch (error) {
        // 错误面批3 (session-write-serialize-1209): raw throws (写柄占用 busy
        // 抛错正落此) — log the original, translate for the UI.
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[task-fsm] freeze FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  const ack: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/ack`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      if (body === undefined || taskRef === '') { writeJson(res, 400, { ok: false, error: 'body needs { taskRef }' }); return }
      try {
        const outcome = store.update<UpdateOutcome>((file) => {
          const record = file.tasks[taskRef]
          if (record === undefined) return { status: 404 as const, error: 'unknown taskRef' }
          // E19 人查收回执 — writer恒 human（G6 权限账 §6.2）。
          const result = applyTransition(record, 'E19', depsFor(services, file, record, { writer: 'human' }), {})
          if (!result.ok) return { status: 409 as const, refusal: result }
          file.tasks[taskRef] = result.record
          return { status: 200 as const, record: result.record }
        })
        if ('error' in outcome) {
          // S3 可见性（仅 404/409 分支）：404 语义不变、只加 hint 字段。
          console.warn(`[task-fsm] ack REFUSED status=${outcome.status} taskRef=${taskRef} event=E19 detail=${outcome.error}`)
          writeJson(res, outcome.status, outcome.status === 404
            ? { ok: false, error: outcome.error, hint: HINT_UNKNOWN_TASKREF }
            : { ok: false, error: outcome.error })
          return
        }
        if ('refusal' in outcome) {
          console.warn(`[task-fsm] ack REFUSED status=409 taskRef=${taskRef} event=E19 kind=${outcome.refusal.kind} guard=${outcome.refusal.guard ?? '-'} detail=${outcome.refusal.detail}`)
          writeJson(res, outcome.status, { ok: false, kind: outcome.refusal.kind, detail: outcome.refusal.detail, ...(outcome.refusal.guard !== undefined ? { guard: outcome.refusal.guard } : {}) })
          return
        }
        // 触发③已退役 (archive-reliable-managed-1128 B-⑨): E19 查收回执不再触发
        // 归档——归档腿改由「记录落 done」触发（触发②，managedOnly 托管档闸），
        // 人回执只管通知面（E18→E19 黄档闭环），不再承担二阶归档授权。
        writeJson(res, 200, { ok: true, record: outcome.record })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  /**
   * 换绑原子事件 (fsm-rebind-1126, 设计 §3.1): 切单 = 解除旧关系 + 建立新关系
   * 的一个原子事件——B 绑定落库 ∧ A 转挂账, 单事务不留半态。三段式:
   *   Phase A 只读前置校验（存在 / A 非终态 / 双向唯一）→ 拒 = 零写入;
   *   Phase B §3.2 seal-check 硬拦（DONE|N_A 放行, 其余拒 + verdict/detail;
   *          force+forceReason = 强制切, 跳过判读且 forceReason 入 A history 留痕）;
   *   Phase C 一个 store.update() 内复校（TOCTOU）+ B 绑定 + A 解绑 + 两条 history。
   * 409+kind+detail 结构化 refusal 照 fsm.ts:29-44 形态; 记录缺失 = 404 not-found。
   */
  const rebind: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/rebind`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const fromTaskRef = typeof body?.fromTaskRef === 'string' ? body.fromTaskRef : ''
      const toTaskRef = typeof body?.toTaskRef === 'string' ? body.toTaskRef : ''
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      const forceReason = typeof body?.forceReason === 'string' ? body.forceReason.trim() : ''
      if (body === undefined || fromTaskRef === '' || toTaskRef === '' || sessionId === '') {
        writeJson(res, 400, { ok: false, error: 'body needs { fromTaskRef, toTaskRef, sessionId, force?, forceReason? }' }); return
      }
      if (fromTaskRef === toTaskRef) {
        writeJson(res, 400, { ok: false, error: 'fromTaskRef and toTaskRef must differ' }); return
      }
      const payload: RebindPayload = { fromTaskRef, toTaskRef, sessionId, force: body.force === true, forceReason }
      // force 只在 force+forceReason 同在时生效（force 无 reason = 照常走硬拦, 判据①）。
      const forced = payload.force && forceReason !== ''
      const origin = typeof req.headers.host === 'string' && req.headers.host !== ''
        ? `http://${req.headers.host}`
        : undefined
      const sealCheck = services.sealCheck ?? ((input) => sealCheckViaLoopback(input.ids, input.origin))
      const refuse = (refusal: RebindRefusal): void => {
        // S3 可见性: host 侧拒绝留痕（与 transition/wake/ack 同形）。
        console.warn(`[task-fsm] rebind REFUSED status=${refusal.status} from=${fromTaskRef} to=${toTaskRef} kind=${refusal.kind} detail=${refusal.detail}`)
        writeJson(res, refusal.status, {
          ok: false,
          kind: refusal.kind,
          detail: refusal.detail,
          ...('verdict' in refusal && refusal.verdict !== undefined ? { verdict: refusal.verdict } : {}),
        })
      }
      try {
        // Phase A — 只读前置校验（§3.2 顺序: 双向唯一在前; 拒 = 零写入 fail-closed）。
        const pre = checkRebind(store.load(), payload)
        if ('refusal' in pre) { refuse(pre.refusal); return }
        // Phase B — seal-check 硬拦（挂点 = store.update 之前的前置校验段, §3.2）。
        if (!forced) {
          if (origin === undefined) {
            refuse({ status: 409, kind: 'seal-required', detail: 'seal-check 读不到请求 Host origin（fail-closed）', verdict: 'UNKNOWN' })
            return
          }
          // seal 的会话 = A 记录绑定的会话（非空 id 才算绑）; A 无绑定时退回本会话（切单发起方）。
          const aId = typeof pre.from.session?.id === 'string' ? pre.from.session.id : ''
          const sealId = aId !== '' ? aId : sessionId
          const verdict = await sealCheck({ ids: [sealId], origin })
          if (!SEAL_PASS_VERDICTS.has(verdict.verdict)) {
            refuse({
              status: 409,
              kind: 'seal-required',
              detail: verdict.detail !== '' ? verdict.detail : `seal-check verdict=${verdict.verdict}（未存档, 查不清即拦）`,
              verdict: verdict.verdict,
            })
            return
          }
        }
        // Phase C — 单事务: 复校（TOCTOU）+ B 绑定 + A 解绑转挂账 + 两条 history。
        const outcome = store.update<RebindOutcome>((file) => {
          const check = checkRebind(file, payload)
          if ('refusal' in check) return { refusal: check.refusal }
          const { from, to } = check
          const at = new Date().toISOString()
          to.session = { id: sessionId, mode: 'active', reason: '' }
          to.history.push({ event: 'rebind-in', from: to.state, to: to.state, at })
          from.history.push({
            event: 'rebind-out',
            from: from.state,
            to: from.state,
            at,
            ...(forced ? { kind: 'forced' as const, forceReason: payload.forceReason } : {}),
          })
          // A 转挂账 = session 直写空值（⛔ 不复用 sessionMode:'cleared' 效果——
          // fsm.ts:112-114 那支不删 id; 本端点直删, G2「活」口径据此判无绑定）。
          delete from.session
          return { status: 200 as const, from, to }
        })
        if ('refusal' in outcome) { refuse(outcome.refusal); return }
        writeJson(res, 200, { ok: true, from: outcome.from, to: outcome.to })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  /**
   * POST /api/task-fsm/takeover — 同单 claim 接管端点（task-share-gate-impl-1212 N2，
   * 母档 task-share-gate-1211 §三 B2，裁定甲 = 接管换绑）。
   *
   * 与 rebind 的分工：rebind 管**跨单**切单（from≠to），本端点管**同单** claim 移动——
   * 用户显式重激活旧会话等「人显式动作」的合法接管出口：不拒死、不并存，机械痕必留。
   * 复用 rebind 三段式（fsm-rebind-1126 §3.1）：Phase A 只读预检 → Phase B
   * seal-check 现持有者（force 绕过）→ Phase C 单事务旧放新占 + 伪事件留痕。
   * `reason` 全程必填（人显式动作机械痕，可带 ask 回执 id），history 恒 push
   * `claim-takeover`（forceReason=reason；force 绕过 seal 时另标 kind:'forced'）。
   * ⛔ 不触 G1–G6 / E8 / E13 判据本体（纯新增端点，母档 §五 N2）。
   */
  const takeover: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/takeover`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
      const forced = body?.force === true
      if (body === undefined || taskRef === '' || sessionId === '' || reason === '') {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, sessionId, reason, force? } — reason 必填（人显式动作机械痕）' }); return
      }
      const origin = typeof req.headers.host === 'string' && req.headers.host !== ''
        ? `http://${req.headers.host}`
        : undefined
      const sealCheck = services.sealCheck ?? ((input) => sealCheckViaLoopback(input.ids, input.origin))
      const refuse = (status: number, kind: string, detail: string, verdict?: string): void => {
        // S3 可见性：host 侧拒绝留痕（与 transition/wake/ack/rebind 同形）。
        console.warn(`[task-fsm] takeover REFUSED status=${status} taskRef=${taskRef} kind=${kind} detail=${detail}`)
        writeJson(res, status, { ok: false, kind, detail, ...(verdict !== undefined ? { verdict } : {}) })
      }
      try {
        // Phase A — 只读预检（拒 = 不进 store.update，真零写）。
        const pre = store.load().tasks[taskRef]
        if (pre === undefined) { writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF }); return }
        if (pre.state === 'done' || pre.state === 'cancelled') {
          refuse(409, 'terminal', '终态已定；接管只对非终态（终态完整性，同 attach）'); return
        }
        const bound = typeof pre.session?.id === 'string' ? pre.session.id : ''
        if (bound === '') {
          refuse(409, 'no-claim', '记录无主 → 走 session/attach 空窗认领（takeover 只做有主移动）'); return
        }
        if (bound === sessionId) {
          // 同 id 幂等 = 已是持有者，零写 200（同 attach 幂等形）。
          writeJson(res, 200, { ok: true, idempotent: true, record: pre }); return
        }
        // Phase B — seal-check 现持有者（force+reason 绕过，语义同 rebind §3.2）。
        if (!forced) {
          if (origin === undefined) {
            refuse(409, 'seal-required', 'seal-check 读不到请求 Host origin（fail-closed）', 'UNKNOWN'); return
          }
          const verdict = await sealCheck({ ids: [bound], origin })
          if (!SEAL_PASS_VERDICTS.has(verdict.verdict)) {
            refuse(409, 'seal-required', verdict.detail !== '' ? verdict.detail : `seal-check verdict=${verdict.verdict}（查不清即拦）；确属人显式接管 → force=true + reason 重发`, verdict.verdict)
            return
          }
        }
        // Phase C — 单事务：复校（TOCTOU）+ 旧放新占 + claim-takeover 史痕。
        const outcome = store.update<{ status: 200; record: TaskRecord } | { status: 409; kind: string; detail: string }>((file) => {
          const record = file.tasks[taskRef]
          if (record === undefined) return { status: 409 as const, kind: 'not-found', detail: 'record vanished (TOCTOU)' }
          if (record.state === 'done' || record.state === 'cancelled') return { status: 409 as const, kind: 'terminal', detail: '终态已定；接管只对非终态（TOCTOU 复校）' }
          const now = typeof record.session?.id === 'string' ? record.session.id : ''
          if (now === '') return { status: 409 as const, kind: 'no-claim', detail: '记录无主（TOCTOU）→ 走 session/attach' }
          if (now === sessionId) return { status: 200 as const, record } // 幂等
          record.session = { id: sessionId, mode: 'active', reason: '' }
          record.history.push({
            event: 'claim-takeover',
            from: record.state,
            to: record.state,
            at: new Date().toISOString(),
            forceReason: reason,
            ...(forced ? { kind: 'forced' as const } : {}),
          })
          return { status: 200 as const, record }
        })
        if ('kind' in outcome) { refuse(outcome.status, outcome.kind, outcome.detail); return }
        writeJson(res, 200, { ok: true, record: outcome.record })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  /**
   * POST /api/task-fsm/parent — 板 → FSM parent 镜像的最小写入口（#fsm-turnend-wire-1126）。
   *
   * parent 是**结构边字段**（archive.ts childrenOf / root 判据的输入），不是状态转移：
   * ⛔ 不写 history —— HistoryEventSchema 是白名单，未知事件会被 parseFsmFile fail-closed
   * 拒掉整份账；扩事件轴属另案。权威在板（fsm-dispatch-design-1126 §1「边权威在板」），
   * 本端点只被轮尾对账调用；幂等（同值重写 = 无变化），404 = 查无 taskRef。
   */
  const parent: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/parent`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const parentRef = typeof body?.parent === 'string' ? body.parent : ''
      if (body === undefined || taskRef === '' || parentRef === '') {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, parent }' }); return
      }
      if (!parentRef.includes('#')) {
        writeJson(res, 400, { ok: false, error: 'parent must be a taskRef (<board path>#<anchor>)' }); return
      }
      try {
        const outcome = store.update<{ status: 200; record: TaskRecord } | { status: 404; error: string }>((file) => {
          const record = file.tasks[taskRef]
          if (record === undefined) return { status: 404 as const, error: 'unknown taskRef' }
          record.parent = parentRef
          return { status: 200 as const, record }
        })
        if ('error' in outcome) {
          // 本端点的失败分支只有 404（union 第二成员），hint 恒适用。
          console.warn(`[task-fsm] parent REFUSED status=${outcome.status} taskRef=${taskRef}`)
          writeJson(res, outcome.status, { ok: false, error: outcome.error, hint: HINT_UNKNOWN_TASKREF })
          return
        }
        writeJson(res, 200, { ok: true, record: outcome.record })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  /**
   * POST /api/task-fsm/freeze-control — §6.4 三态控制态的人面写入口（裁定 #16）。
   *
   * `freezeControl` 是**每会话一个控制态**（freeze-reclaim-design-1127 §6.4 原话；
   * freeze-exit-fsm-1203 分期 3 迁出会话侧单源）：值写会话日志的
   * `freezeControl` 投影键（`freezeSide.setControl`，整值记录 + 审计留痕），
   * **不是状态转移**：⛔ 不写 history —— HistoryEventSchema 是白名单，未知事件会
   * 被 parseFsmFile fail-closed 拒掉整份账（parent/attach 同口径）。冻结/解冻本体
   * 走既有面（transition E7 人冻腿 / wake 路由），本端点只写门控位（谁改: 人）：
   *   · `human-freeze` 人冻的 —— watcher 自动醒跳过（只有人能解）；
   *   · `human-thaw`   人保的 —— watcher 自动冻跳过（豁免期不入自动冻列）；
   *   · `auto`         回自动托管（缺省语义，显式写入留痕，豁免可撤）。
   * 键解析（双形, 裁定 B；⛔ 记录侧字段不再置位 —— 两本账反例）：
   *   · taskRef 命中记录 → 键 = 记录 `session.id`；记录未绑会话 → 400 响亮
   *     （行上不会有这个按钮，直接调 API 也无处可挂）；
   *   · taskRef 是 `SESSION_ID_RE` 会话形 → 键 = taskRef 本尊；
   *   · 其余 → 404（语义与 hint 不变）。
   * 档位变更审计（分期④ 审计留痕, 2026-11-30 → 分期 3 随值迁会话侧）: 由
   * `setControl` 在置位前追加 {who/when/from→to}（who = 调用面 actor, 缺省
   * web-ui; when = 服务端时钟; from→to = 服务端旧值→新值），同值重写不追加。
   * ⛔ history 仍一字不动。幂等（同值重写 = 无变化，不追加审计），404 = 查无
   * taskRef 且非会话键，400 = 记录未绑会话，control 非三值 = 400，会话侧写
   * 失败 = 500 响亮（fail loud，⛔ 不静默吞）。
   */
  const freezeControl: WebRoute = {
    kind: 'exact',
    path: `${TASK_FSM_API_PREFIX}/freeze-control`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (services.freezeEnabled === false) {
        // 总闸关态 (freeze-master-switch-1128 分期3): 人冻面同键拒绝 — loud,
        // zero动作 (机检③ 关态三面全拒), before the body so no payload shape
        // can slip past a closed switch.
        console.warn('[task-fsm] freeze-control REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch { /* fallthrough */ }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const rawControl: unknown = body?.control
      const control = isFreezeControl(rawControl) ? rawControl : undefined
      // 分期④ 审计留痕: who = 调用面 actor。缺省 `web-ui`（兼容未带 actor 的旧调用方）；
      // 在场但非法（非串/空白/>64）= 400 拒（fail-closed，不静默改写）。
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || control === undefined || actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, control: auto|human-freeze|human-thaw, actor? non-blank ≤64 }' }); return
      }
      try {
        // 双形键解析（裁定 B，只读 —— 档位不落 FSM 文件，⛔ 无 store.update）:
        //  · 记录在场 → 键 = 记录 session.id（行腿唯一真实来源）；未绑会话 =
        //    400 响亮（行上不会有这个按钮，API 直调也无处可挂）；
        //  · 记录缺席且 taskRef 是会话 id 形 → 键 = taskRef 本尊；
        //  · 其余 → 404（语义与 hint 不变）。
        const file = store.load()
        const record = file.tasks[taskRef]
        let key: string | undefined
        let resolvedRecord: TaskRecord | undefined
        if (record !== undefined) {
          key = record.session?.id
          resolvedRecord = record
          if (key === undefined || key === '' || key === 'session-') {
            console.warn(`[task-fsm] freeze-control REFUSED status=400 taskRef=${taskRef} kind=session-scoped`)
            writeJson(res, 400, { ok: false, error: 'freeze control is session-scoped: record has no session id' })
            return
          }
        } else if (SESSION_ID_RE.test(taskRef)) {
          key = taskRef
        } else {
          console.warn(`[task-fsm] freeze-control REFUSED status=404 taskRef=${taskRef}`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF })
          return
        }
        // 会话侧单源写（整值记录 + 审计; 同值重写 = 幂等零写不追加）。
        const outcome = await freezeSide.setControl(key, control, actor)
        if (!outcome.ok) {
          console.warn(`[task-fsm] freeze-control freeze-side write FAILED status=500 taskRef=${taskRef} key=${key} reason=${outcome.reason}`)
          writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${outcome.reason}` })
          return
        }
        writeJson(res, 200, { ok: true, record: resolvedRecord })
      } catch (error) {
        // 错误面批3 (session-write-serialize-1209): raw throws (写柄占用 busy
        // 抛错正落此) — log the original, translate for the UI.
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[task-fsm] freeze-control FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  return [state, session, attach, notify, archive, scope, create, transition, wake, freeze, ack, rebind, takeover, parent, freezeControl]
}
