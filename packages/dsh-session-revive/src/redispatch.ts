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
import { verifyTranscriptReadable } from './v2-transcript.ts'
import type { AskPendingState } from './ask-pending.ts'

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
  /** decision records carry their skip reason at top level (policy.skipRecord). */
  reason?: string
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
  /**
   * redispatch-liveness-criteria-1211 §3.2 等待否决闸读面 —— 与 nudge 面**同源同实例**
   * （`makeAskPendingReader` / `makeFrozenSetReader`），零新读面。缺省不注入 = 该闸不检
   * （老夹具零扰动）；生产挂载必注入。
   */
  askPending?: (sessionId: string) => AskPendingState
  frozenSet?: () => ReadonlySet<string>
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

/**
 * redispatch-liveness-criteria-1211 §3.3 —— 换代类 skip（**非**救不活）：
 * `context-limit` 要的是换代（另立单走「换代」事件），不是 E13 断链。
 */
const GENERATION_SKIP_REASONS = new Set(['context-limit'])

/** §3.3 配额/墙/政策不救：禁止靠换新会话洗配额（chainId 不随 sessionId 洗白）。 */
const POLICY_SKIP_REASONS = new Set(['quota-exhausted', 'wall-suspended', 'evicted'])

/**
 * §3.2 等待类 FSM cause —— 命中即**永不** chain，无论救援窗多久。词表实读
 * `dsh-task-fsm/src/core/subreason.ts`（原稿「quota/wall/wave-hold」系口记）。
 * `chain-dead` 刻意不入表：它就是「等重派」本信号，入表 = 永不重派；
 * `scope-cancelled` / `human-abort` 不入表：由 {@link CHAINABLE_STATES} 终态闸拦。
 */
const WAITING_CAUSES = new Set([
  'quota-wait',
  'prereq-unruled',
  'awaiting-ack',
  'criterion-dispute',
  'irreversible',
  'autofix-blowout',
  'redisp-blowout',
  'plan-missing',
])

/**
 * §3.1 软证据 N：救援窗内 ≥N 次 `nudge-sent` ∧ 零事件才认「软死」；0–1 次 =
 * 计时器单独 → **不判死**（验收判据③反态）。改 N = 改判据（T2 归人）。
 */
const MIN_NUDGES_WITHOUT_EVENT = 2

/** `storages/workspace.json` row shape the leg reads (single read per chain, O(dead sessions)). */
interface WorkspaceDoc {
  tables?: { workspaces?: Record<string, { sessionIds?: unknown } | null> }
}

/** Reverse lookup: the dead session's workspaceId (快账写者已归零 → workspace.json 是活源).
 *  Shared with `v2-chain.resolveSpawnTarget` since #bindings-retire-consumers-1202
 *  migrated that leg off the dispatch-bindings row (native face has no workspaceId). */
export function workspaceIdOf(dshHome: string, sessionId: string): string | undefined {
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

  /** §3.1 软证据计数：sessionId → 窗口内已发 nudge 次数（救活/链走后清零）。 */
  const nudges = new Map<string, number>()
  /** §3.2 挂起闩：sessionId → 挂起原因 key（原因变了才出信号，防每 tick 刷屏）。 */
  const held = new Map<string, string>()
  /** §3.2 闸③：goal-blocked 挂起闩（`stop-parked cause=goal-blocked` 置位、goal-complete 清）。 */
  const goalBlocked = new Set<string>()

  /** §3.2 等待否决闸（fail-closed：读不到 = 当作在等）。返回命中闸名，undefined = 放行。 */
  const waitingGate = (sessionId: string): string | undefined => {
    if (options.frozenSet?.().has(sessionId)) return 'frozen'
    const ask = options.askPending?.(sessionId)
    if (ask !== undefined && ask !== 'clear') return 'ask-pending'
    if (goalBlocked.has(sessionId)) return 'goal-blocked'
    return undefined
  }

  /** 进入/变更挂起：只在 key 变化时出一次 `redispatch-hold`（可见信号、零写）。 */
  const setHold = (sessionId: string, key: string, detail: Record<string, unknown>): void => {
    if (held.get(sessionId) === key) return
    held.set(sessionId, key)
    emit('redispatch-hold', sessionId, detail)
  }

  /** 挂起：**保持 pending 不清**（窗口起点 = 首次挂起）+ 可见信号（闩）。 */
  const holdWaiting = (sessionId: string, gate: string, trigger: string): void => {
    if (!pending.has(sessionId)) pending.set(sessionId, now())
    setHold(sessionId, `waiting-not-dead:${gate}`, { why: 'waiting-not-dead', gate, trigger })
  }

  /** 放行：解除挂起闩（闸全过后才调），出一次可见信号。 */
  const releaseHold = (sessionId: string, trigger: string): void => {
    if (!held.delete(sessionId)) return
    emit('redispatch-release', sessionId, { trigger })
  }

  /**
   * §3.1 真死白名单（计时器路径的证据面）：转录**真 decode 失败** = 强证据；
   * 救援窗内 ≥N 次 nudge 零事件 = 软证据。两者皆无 = 计时器单独 → **不判死**。
   */
  const deathEvidence = (sessionId: string): string | undefined => {
    try {
      const verdict = verifyTranscriptReadable(sessionId, dshHome)
      // not-found = 未知、不算证据（不把「没落盘」误判成死）；unreadable 才是强证据。
      if (!verdict.ok && verdict.detail.startsWith('transcript-unreadable')) return 'transcript-undecodable'
    } catch {
      // 读面异常 = 不当证据（证据侧 fail-open；等待闸侧仍 fail-closed，见 waitingGate）。
    }
    if ((nudges.get(sessionId) ?? 0) >= MIN_NUDGES_WITHOUT_EVENT) return 'nudges-zero-event'
    return undefined
  }

  const chain = async (sessionId: string, at: number, why: string): Promise<void> => {
    if (chaining.has(sessionId)) return
    chaining.add(sessionId)
    try {
      // ①' §3.2 等待否决闸（单点：四条触发全走这里）——命中 = 保持挂起 + 可见信号，
      // 不删 pending、零 FSM 写、零派发；等待结束由既有事件自然释放。
      const gate = waitingGate(sessionId)
      if (gate !== undefined) {
        holdWaiting(sessionId, gate, why)
        return
      }
      // ① FSM 单源反查：sessionId → taskRef（快账不作绑定权威，miss = 未挂单跳过）。
      const state = await ports.getJson('/api/task-fsm/state')
      const file = state.json.file as { tasks?: Record<string, Record<string, unknown>> } | undefined
      const tasks = file?.tasks ?? {}
      const entry = Object.entries(tasks).find(([, record]) => (record?.session as { id?: unknown } | undefined)?.id === sessionId)
      if (entry === undefined) {
        // 无绑定记录 = 无单可顶（原语义：窗口清账放弃，不每 tick 反复报）。
        pending.delete(sessionId)
        emit('redispatch-skip', sessionId, { why, reason: 'no-bound-record' })
        return
      }
      const [taskRef, record] = entry
      const stateName = String(record.state ?? '')
      if (!CHAINABLE_STATES.has(stateName)) {
        emit('redispatch-skip', sessionId, { why, reason: 'terminal-state', state: stateName })
        return
      }
      // ①'' §3.2 闸④：FSM 等待类 cause（等配额/等前置/等人裁…）→ 永不 chain。
      const cause = String(record.cause ?? '')
      if (WAITING_CAUSES.has(cause)) {
        holdWaiting(sessionId, `fsm-cause:${cause}`, why)
        return
      }
      // 闸全过 → 解挂起闩 + 清窗口与软证据计数，按真死收口（原 chain 首行清账移到此）。
      releaseHold(sessionId, why)
      pending.delete(sessionId)
      nudges.delete(sessionId)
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
          // §3.1/§3.2：救活 = 软证据计数与挂起闩一并作废（下次从零计）。
          nudges.delete(sessionId)
          held.delete(sessionId)
          goalBlocked.delete(sessionId)
          emit('redispatch-rescued', sessionId, { reason })
        }
        return
      }
      // §3.1 软证据计数：窗口内每次 nudge 已发 +1（零事件 = 计数只增不减）。
      if (record.kind === 'log' && record.event === 'nudge-sent') {
        nudges.set(sessionId, (nudges.get(sessionId) ?? 0) + 1)
        return
      }
      // §3.2 闸③：goal-blocked 挂起闩（block 置位、complete 解闩）。
      if (record.kind === 'log' && record.event === 'stop-parked') {
        const cause = String((record.detail as { cause?: unknown } | undefined)?.cause ?? '')
        if (cause === 'goal-blocked') goalBlocked.add(sessionId)
        else if (cause === 'goal-complete') goalBlocked.delete(sessionId)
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
        const reason = String(decision.reason ?? '')
        // §3.3 换代类单列：context-limit 要的是换代（另立单），不是 E13 断链。
        if (GENERATION_SKIP_REASONS.has(reason)) {
          emit('redispatch-hold', input.sessionId, { why: 'generation-not-death', reason })
          return
        }
        // §3.3 配额/墙/政策不救：禁止靠换新会话洗配额。
        if (POLICY_SKIP_REASONS.has(reason)) {
          emit('redispatch-hold', input.sessionId, { why: 'policy-not-death', reason })
          return
        }
        // 救不活（四闸判 skip，breaker 等保留 Q1-B 主路）→ 链；§3.2 否决闸在 chain 单点把守。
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
        // §3.1：计时器本身**不是**活性判据 —— 必须命中真死白名单之一才收口；
        // 无证据 = 保持挂起 + 可见信号（闩，不刷屏），零 FSM 写、零派发。
        const evidence = deathEvidence(sessionId)
        if (evidence === undefined) {
          setHold(sessionId, 'no-death-evidence', {
            why: 'no-death-evidence',
            nudges: nudges.get(sessionId) ?? 0,
            windowMs: options.turnOpenMs,
          })
          continue
        }
        await chain(sessionId, at, `rescue-window-elapsed:${evidence}`)
      }
    },
  }
}
