/**
 * Transition applier — the runtime half of design §2.3: look the (state,
 * event) cell up in the table, run its guards, apply its effects, append
 * history, re-derive the queue tier. Refusals are structured (never thrown
 * surprises): forbidden / not-applicable / guard-refused / token-refused.
 * Complete matrix coverage is a TEST-time assertion (§2.3), not runtime work.
 * @module @linxin666/dsh-task-fsm/core/fsm
 */

import { cellFor, type EventId, type State, type TransferCell } from './table.ts'
import { runGuard, type GuardDeps } from './guards.ts'
import type { TaskRecord } from './schema.ts'
import { deriveQueue } from './queue.ts'

/** Event payload the caller supplies (ruling target, freeze reason, clock). */
export interface TransitionPayload {
  /** ISO timestamp for the history entry (test seam; defaults to now). */
  at?: string
  /** E21 dynamic target state (按裁定转移). */
  to?: State
  /** Human freeze/wait reason mirrored into session.reason (hover 源 §3.1). */
  reason?: string
  /** E21 token: the ruling receipt landed on the board (设计行守卫列). */
  rulingReceipt?: boolean
  /** Session id to attach at pre-establish (E1 预立行, §3.1). */
  sessionId?: string
  /**
   * 分期证据（legA-stage-overreach-1203）：本转移为板行第 i 格（格名 n）作证，
   * 落进 history 成为事实（`HistoryEntry.stage`）。附加事实——不参与任何守卫判定，
   * E8 不可逆语义零改。
   */
  stage?: { i: number; n: string }
}

export type RefusalKind = 'no-cell' | 'forbidden' | 'not-applicable' | 'guard-refused' | 'token-refused'

export interface TransitionRefusal {
  ok: false
  kind: RefusalKind
  detail: string
  guard?: string
}

export interface TransitionSuccess {
  ok: true
  record: TaskRecord
  cell: TransferCell
}

export type TransitionResult = TransitionSuccess | TransitionRefusal

const refuse = (kind: RefusalKind, detail: string, guard?: string): TransitionRefusal => ({
  ok: false, kind, detail, ...(guard !== undefined ? { guard } : {}),
})

/**
 * Apply one event to one record.
 * @param record - current record (not mutated).
 * @param event - E1, E3–E22 (the former 开工核验过 event retired, freeze-reclaim-phase2-1127 分期4;
 *   E22 记录复用 record-reuse-1209).
 * @param deps - injected guard sources (fail-closed inside each guard).
 * @param payload - event payload (clock, ruling target, freeze reason).
 * @returns the new record or a structured refusal.
 */
export function applyTransition(
  record: TaskRecord,
  event: EventId,
  deps: GuardDeps,
  payload: TransitionPayload = {},
): TransitionResult {
  const cell = cellFor(record.state, event)
  if (cell === undefined) return refuse('no-cell', `completeness hole: ${record.state} × ${event} (test-time assertion broken)`)
  if (cell.kind === 'forbid') return refuse('forbidden', cell.why)
  if (cell.kind === 'na') return refuse('not-applicable', cell.why)

  // Guards, in table order: G1–G6 run against deps; the two cell-local
  // tokens (ack-pending / ruling-receipt) are record/payload preconditions.
  for (const guardId of cell.guards) {
    if (guardId === 'ack-pending') {
      if (record.pendingAck !== true) return refuse('token-refused', 'E19 需要待查收子注在场（E18 先行）', guardId)
      continue
    }
    if (guardId === 'ruling-receipt') {
      if (payload.rulingReceipt !== true) return refuse('token-refused', 'E21 需要裁定回执落板行随注（设计行守卫列）', guardId)
      continue
    }
    if (guardId === 'claim-holder') {
      // task-share-gate-impl-1212 N1（母档 §三 A2）：跟进者入口持有者断言。
      // claim = record.session.id（母档 §二零新账）；调用方必须自报 sessionId
      // 且与挂名一致——空 claim 也要先 attach 认领（空窗不代认领），非持有者
      // 走 takeover 接管（N2）或等重派。fail-closed：报文必带路（母档 §七）。
      const bound = record.session?.id ?? ''
      const want = payload.sessionId ?? ''
      if (want === '' || want !== bound) {
        return refuse(
          'token-refused',
          bound === ''
            ? 'claim-holder: 记录无主，须先 session/attach 认领再转移（空窗不代认领）'
            : `claim-holder: 调用方非 claim 持有者（挂名=${bound}）→ 先 POST /api/task-fsm/takeover 接管，或等 E14 重派`,
          guardId,
        )
      }
      continue
    }
    const result = runGuard(guardId, deps, { taskRef: record.taskRef, scope: record.scope, event })
    if (!result.ok) return refuse('guard-refused', result.detail, result.guard)
  }

  let to: State
  if (cell.to === 'dynamic') {
    if (payload.to === undefined) return refuse('token-refused', 'E21 按裁定转移：缺 payload.to（裁定目标态）', 'ruling-receipt')
    to = payload.to
  } else {
    to = cell.to
  }

  const effects = cell.effects
  const next: TaskRecord = {
    ...record,
    state: to,
    attempts: { ...record.attempts },
    // stage（分期证据，legA-stage-overreach-1203）：payload 带才落——附加事实随
    // 事件 append，不带则条目形如旧账（缺键 = schemastery 对象语义不报）。
    history: [...record.history, {
      event,
      from: record.state,
      to,
      at: payload.at ?? new Date().toISOString(),
      ...(payload.stage !== undefined ? { stage: payload.stage } : {}),
    }],
  }

  // D 机看态 (§2.2/§3.1): freeze mark, release, or clear.
  if (effects?.sessionMode !== undefined && effects.sessionMode !== 'cleared') {
    const sessionId = payload.sessionId ?? record.session?.id ?? ''
    if (effects.sessionMode === 'frozen') {
      next.session = {
        id: sessionId,
        mode: 'frozen',
        reason: payload.reason ?? effects.reason ?? record.session?.reason ?? '',
      }
    } else if (sessionId !== '' || record.session !== undefined) {
      next.session = { id: sessionId, mode: 'active', reason: '' }
    }
  } else if (effects?.sessionMode === 'cleared' && record.session !== undefined) {
    next.session = { id: record.session.id, mode: 'active', reason: '' }
  }

  // 断链释放（fsm-release-path-1205）：E13 判死 → session.id 清空（G2/闸① 活
  // 口径 = 非终态 ∧ id 非空，不清 id 死绑定永远占着派发 409、E14 的 G2 永拒）。
  // session 节点保留 {id:''} = dispatch attach 路认领的空洞形状（e1-burn-fix 同形）。
  if (effects?.releaseSession === true && record.session !== undefined) {
    next.session = { id: '', mode: 'active', reason: '' }
  }

  // B/C 轴 cause (derived-queue input).
  if (effects?.cause !== undefined) next.cause = effects.cause
  if (effects?.clearCause === true) delete next.cause

  // §2.6 attempts counters.
  for (const counter of effects?.counters ?? []) {
    next.attempts[counter] = (next.attempts[counter] ?? 0) + 1
  }

  // 熔断归人（fsm-e14-redispatch-1205 §4，ask `e14-blowout-writer-5` 裁 a）：
  // redisp 计数在本次写账达到 maxRedisp → cause 翻 `redisp-blowout` 进红 ——
  // queue.ts:52「重派到 N 次熔断时 cause 翻 redisp-blowout 才进红」的缺席写者
  // 就此补上（全仓原无任何生产写者）。转移 from/to/guards 与 G5 极性零改：翻因
  // 只发生在计数**落到帽上**的那次原子写里；到帽后再来的 E13/E14 仍先被 G5 拒
  // （409 拒且不写），红行保持等人。
  if ((effects?.counters ?? []).includes('redisp')) {
    const hb = deps.heartbeat()
    if ((next.attempts.redisp ?? 0) >= hb.maxRedisp) next.cause = 'redisp-blowout'
  }

  // §5 终态通知子注.
  if (effects?.pendingAck !== undefined) next.pendingAck = effects.pendingAck

  // C 轴 is derived (§2.2): recompute on every accepted transition.
  next.queue = deriveQueue(next).tier
  return { ok: true, record: next, cell }
}
