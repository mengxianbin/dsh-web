/**
 * fsm-e14-redispatch-1205 — the E13/E14 emission leg (机械重派触发腿):
 * a ruled `turn-open-stall` death feeds POST E13 (断链释放) → POST E14 (解阻)
 * → POST /api/session-dispatch (新会话顶上), so a dead session's task gets a
 * live worker without a human in the loop. 施工图 = m-note
 * `content/tech/ai/dsh/fsm-e14-redispatch-1205.md` (四节对齐简报).
 *
 * Ruling boundaries baked into this module:
 * - **Q1 = B「救不活才动账」** (ask `e14-e13-timing`, 2026-12-06): the revive
 *   four-gate decision runs FIRST at the crossing; `skip` (breaker / wall /
 *   quota / context / evicted / stop — revive will not act) chains now,
 *   `revive`/`hold` registers a pending rescue with ZERO FSM writes — a
 *   rescued session keeps its binding (no 账外干活 window, no redisp burn);
 *   only a failed rescue (nudge-failed / unsendable / disposed / rescue
 *   window elapsed) starts the E13 chain. redisp counts real redispatches.
 * - **Q2 = a「core 翻因」** (ask `e14-blowout-writer-5`): the blowout cause
 *   flip lives in core `applyTransition`; this leg only stops loudly when G5
 *   refuses at the cap (`redispatch-blowout`).
 * - **单写者**: every FSM write goes through POST /api/task-fsm/transition
 *   (fenced loopback) — never the state file. Zero new timers: `tick` rides
 *   the existing stall sweep tick.
 * - **闸3 防双派**: a v2 archive-relay intent in flight means the relay is
 *   this death's successor — the leg holds (`relaying` latch from
 *   {@link V2Machine.isRelaying}).
 *
 * Preflight is fail-closed BEFORE the first FSM write: no bound record /
 * terminal state / unresolvable workspace / missing worktree 预案 → loud skip
 * with zero writes (redisp only ever counts a chain that can dispatch).
 * @module session-revive/redispatch
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from './dsh-home.ts'

/** One structured log line the leg emits (shell `kind:'log'` shape). */
export interface RedispatchLogRecord {
  kind: string
  at: number
  event?: string
  sessionId?: string
  detail?: Record<string, unknown>
}

/** The loose record shape {@link createRedispatchLeg} observes (policy / stall / log lines). */
export interface RedispatchObserved {
  kind: string
  at?: number
  event?: string
  sessionId?: string
  action?: string
  detail?: Record<string, unknown>
}

/** HTTP-shaped ports: injected in tests, loopback fetch in production. */
export interface RedispatchPorts {
  getJson(path: string): Promise<{ status: number; json: Record<string, unknown> }>
  postJson(path: string, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }>
}

export interface RedispatchOptions {
  /** Shadow mode (default) acts on nothing — same gate as the nudge sender. */
  enabled: boolean
  /** Rescue window: a pending revive older than this with no outcome chains (rides the sweep tick). */
  turnOpenMs: number
  log: (record: RedispatchLogRecord) => void
  dshHome?: string
  now?: () => number
}

export interface RedispatchLeg {
  /** Feed EVERY revived log/stall/policy record through here (single funnel). */
  observe(record: RedispatchObserved): Promise<void>
  /** The ruled stall death: read the same-tick decision, then hold or chain. */
  onStallDeath(input: {
    sessionId: string
    at: number
    records: readonly RedispatchObserved[]
    relaying: boolean
  }): Promise<void>
  /** Sweep-tick rescue-window recheck (existing timer, zero new timers). */
  tick(at: number): Promise<void>
}

/** HTTP timeout for one leg call (v2-chain constants同款量级). */
const LEG_TIMEOUT_MS = 8000

/** Loopback ports over the Host web server (v2-chain createLoopbackChainPorts 同款). */
export function createLoopbackRedispatchPorts(apiBase: string): RedispatchPorts {
  const get = async (path: string): Promise<{ status: number; json: Record<string, unknown> }> => {
    const response = await fetch(`${apiBase}${path}`, { signal: AbortSignal.timeout(LEG_TIMEOUT_MS) })
    return { status: response.status, json: (await response.json()) as Record<string, unknown> }
  }
  const post = async (path: string, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
    const response = await fetch(`${apiBase}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LEG_TIMEOUT_MS),
    })
    return { status: response.status, json: (await response.json()) as Record<string, unknown> }
  }
  return { getJson: get, postJson: post }
}

/** States a dead-bound record may chain from (E13 cells; terminal rows are na/forbid). */
const CHAINABLE_STATES = new Set(['active', 'deferred', 'blocked'])

/** Stall-cleared reasons that mean the SAME session came back (rescue succeeded). */
const RESCUED_REASONS = new Set(['activity', 'turn-end', 'turn-restart', 'heartbeat-fresh'])

/** `storages/workspace.json` row shape the leg reads (single read per chain, O(dead sessions)). */
interface WorkspaceDoc {
  tables?: { workspaces?: Record<string, { sessionIds?: unknown } | null> }
}

/** Reverse lookup: the dead session's workspaceId (快账写者已归零 → workspace.json 是活源). */
function workspaceIdOf(dshHome: string, sessionId: string): string | undefined {
  try {
    const doc = JSON.parse(readFileSync(join(dshHome, 'storages', 'workspace.json'), 'utf8')) as WorkspaceDoc
    const workspaces = doc.tables?.workspaces
    if (workspaces === undefined) return undefined
    for (const [workspaceId, row] of Object.entries(workspaces)) {
      const ids = row?.sessionIds
      if (Array.isArray(ids) && ids.includes(sessionId)) return workspaceId
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Build the successor prompt: task book pointer plus the record's own worktree
 * 预案 line — planSeam (G1, fail-closed) extracts the first line matching
 * PLAN_PATTERNS from this prompt, and `record.worktreePlan` is by construction
 * a line those very patterns extracted at dispatch time, so G1 passes without a
 * third copy of the regexes.
 */
function buildPrompt(input: { sessionId: string; taskRef: string; plan: string }): string {
  return [
    `机械重派顶上（fsm-e14-redispatch-1205 自动腿）：原会话 ${input.sessionId} 断链判死已释放（E13/E14），你顶上继续施工。`,
    `任务书 = ${input.taskRef}（板行权威：先读板行任务书与随注，再读 worktree 内进度）。`,
    input.plan,
  ].join('\n')
}

/**
 * Create the emission leg. Pure orchestration over injected ports — the FSM
 * stays the single writer and dispatch keeps every one of its gates.
 * @param ports - HTTP face (loopback in production, handler wiring in tests).
 * @param options - enable gate, rescue window, log sink, dsh home.
 * @returns the leg mounted at the stall seam.
 */
export function createRedispatchLeg(ports: RedispatchPorts, options: RedispatchOptions): RedispatchLeg {
  const now = options.now ?? Date.now
  const dshHome = options.dshHome ?? resolveDshHome()
  /** sessionId → rescue-window start (zero FSM write while present). */
  const pending = new Map<string, number>()
  /** sessionId → chain in flight (double-fire guard). */
  const chaining = new Set<string>()

  const emit = (event: string, sessionId: string | undefined, detail: Record<string, unknown>): void => {
    options.log({ kind: 'log', at: now(), event, ...(sessionId === undefined ? {} : { sessionId }), detail })
  }

  const chain = async (sessionId: string, at: number, why: string): Promise<void> => {
    if (chaining.has(sessionId)) return
    chaining.add(sessionId)
    pending.delete(sessionId)
    try {
      // ① FSM 单源反查：sessionId → taskRef（快账不作绑定权威，miss = 未挂单跳过）。
      const state = await ports.getJson('/api/task-fsm/state')
      const file = state.json.file as { tasks?: Record<string, Record<string, unknown>> } | undefined
      const tasks = file?.tasks ?? {}
      const entry = Object.entries(tasks).find(([, record]) => (record?.session as { id?: unknown } | undefined)?.id === sessionId)
      if (entry === undefined) {
        emit('redispatch-skip', sessionId, { why, reason: 'no-bound-record' })
        return
      }
      const [taskRef, record] = entry
      const stateName = String(record.state ?? '')
      if (!CHAINABLE_STATES.has(stateName)) {
        emit('redispatch-skip', sessionId, { why, reason: 'terminal-state', state: stateName })
        return
      }
      // ② workspace 反查 + ③ G1 预案在场 —— 都在第一笔 FSM 写之前（preflight
      // fail-closed：派不出去的链不烧 redisp，零写响亮报）。
      const workspaceId = workspaceIdOf(dshHome, sessionId)
      if (workspaceId === undefined) {
        emit('redispatch-skip', sessionId, { why, reason: 'no-workspace-row' })
        return
      }
      const plan = record.worktreePlan
      if (typeof plan !== 'string' || plan.trim() === '') {
        emit('redispatch-skip', sessionId, { why, reason: 'no-worktree-plan' })
        return
      }
      // ④ E13 断链释放（G5 stalled 证据 + 帽内；core 翻因在到帽那次写账生效）。
      const e13 = await ports.postJson('/api/task-fsm/transition', {
        taskRef,
        event: 'E13',
        evidence: { stalled: true },
      })
      if (e13.status !== 200) {
        const blown = e13.json.guard === 'G5' && String(e13.json.detail ?? '').includes('熔断')
        emit(blown ? 'redispatch-blowout' : 'redispatch-e13-refused', sessionId, {
          why,
          status: e13.status,
          kind: String(e13.json.kind ?? ''),
          guard: String(e13.json.guard ?? ''),
          detail: String(e13.json.detail ?? e13.json.error ?? ''),
        })
        return
      }
      // ⑤ E14 解阻（G2 双跑 + G5 帽；到帽 = core 已翻因进红，本腿停手归人）。
      const e14 = await ports.postJson('/api/task-fsm/transition', {
        taskRef,
        event: 'E14',
        evidence: { stalled: true },
      })
      if (e14.status !== 200) {
        const blown = e14.json.guard === 'G5' && String(e14.json.detail ?? '').includes('熔断')
        emit(blown ? 'redispatch-blowout' : 'redispatch-e14-refused', sessionId, {
          why,
          status: e14.status,
          kind: String(e14.json.kind ?? ''),
          guard: String(e14.json.guard ?? ''),
          detail: String(e14.json.detail ?? e14.json.error ?? ''),
        })
        return
      }
      // ⑥ 派新会话顶上（dispatch 全部门照走：TICKET/板行/planSeam G1/409/B案 attach）。
      const title = `机械重派·${String(record.title ?? taskRef).slice(0, 400)}`
      const dispatch = await ports.postJson('/api/session-dispatch', {
        workspaceId,
        prompt: buildPrompt({ sessionId, taskRef, plan }),
        title,
        taskRef,
        sessionClass: 'bot-worker',
        permission: 'danger-full-access',
      })
      if (dispatch.status >= 200 && dispatch.status < 300) {
        emit('redispatch-ok', sessionId, {
          why,
          taskRef,
          newSessionId: String(dispatch.json.sessionId ?? ''),
        })
        return
      }
      // 派发段失败 = 记录停 active 空挂（B案可恢复形状）+ 响亮报，不盲重试。
      emit('redispatch-dispatch-failed', sessionId, {
        why,
        taskRef,
        status: dispatch.status,
        detail: String(dispatch.json.error ?? ''),
      })
    } catch (error) {
      emit('redispatch-chain-error', sessionId, { why, error: String(error).slice(0, 300) })
    } finally {
      chaining.delete(sessionId)
    }
  }

  return {
    async observe(record: RedispatchObserved): Promise<void> {
      if (!options.enabled || record.sessionId === undefined) return
      const sessionId = record.sessionId
      if (record.kind === 'log' && record.event === 'stall-cleared') {
        if (!pending.has(sessionId)) return
        const reason = String((record.detail as { reason?: unknown } | undefined)?.reason ?? '')
        if (reason === 'disposed') {
          // 会话已被处置 = 救不活（Q1-B 结果分支），换新顶上。
          await chain(sessionId, record.at ?? now(), 'disposed')
          return
        }
        if (RESCUED_REASONS.has(reason)) {
          // 同会话复活 = 救活：挂起清零，binding 不动，零 redisp（Q1-B 零成本面）。
          pending.delete(sessionId)
          emit('redispatch-rescued', sessionId, { reason })
        }
        return
      }
      if (record.kind === 'log' && (record.event === 'nudge-failed' || record.event === 'stall-unsendable')) {
        if (!pending.has(sessionId)) return
        await chain(sessionId, record.at ?? now(), String(record.event))
        return
      }
      return undefined
    },

    async onStallDeath(input: {
      sessionId: string
      at: number
      records: readonly RedispatchObserved[]
      relaying: boolean
    }): Promise<void> {
      if (!options.enabled) return
      if (input.relaying) {
        // 闸3：archive-relay 意图在飞 → relay 是本死的后继，本腿让路防双派。
        emit('redispatch-hold', input.sessionId, { reason: 'relay-in-flight' })
        return
      }
      const decision = [...input.records].reverse().find(
        (record) => record.kind === 'decision' && record.sessionId === input.sessionId,
      )
      if (decision === undefined) return
      if (decision.action === 'skip') {
        // 救不活（四闸判 skip）→ E13→E14→派新一气呵成（Q1-B 主路）。
        await chain(input.sessionId, input.at, 'decision-skip')
        return
      }
      if (decision.action === 'revive' || decision.action === 'hold') {
        // 同会话救援在飞/排队 → 零 FSM 写挂起，等结果分支（Q1-B 挂起面）。
        pending.set(input.sessionId, input.at)
        emit('redispatch-hold', input.sessionId, { reason: `decision-${decision.action}` })
        return
      }
      emit('redispatch-hold', input.sessionId, { reason: 'unknown-action', action: String(decision.action ?? '') })
    },

    async tick(at: number): Promise<void> {
      if (!options.enabled || pending.size === 0) return
      const due: string[] = []
      for (const [sessionId, since] of pending) {
        if (at - since >= options.turnOpenMs) due.push(sessionId)
      }
      for (const sessionId of due) {
        // 救援窗口耗尽仍无结果（nudge 已发却毫无回音）→ 按救不活收口。
        await chain(sessionId, at, 'rescue-window-elapsed')
      }
    },
  }
}
