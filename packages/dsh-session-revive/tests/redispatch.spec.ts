/**
 * fsm-e14-redispatch-1205 发射腿单元夹具（Q1=B「救不活才动账」行为面；
 * L8b 批3c 新合同 = native 反查 → 归档释放 → 派发，零 FSM 写）：
 * ① decision=skip → 反查→归档释放→派新一气呵成（顺序 + actor + taskRef 断言）；
 * ② decision=revive → 零写挂起，救活（stall-cleared activity）零成本；
 * ③ 挂起的失败分支（nudge-failed / disposed / 救援窗口耗尽）才走链；
 * ④ 闸3 relay 在飞 = 让路零写；preflight 两拒（无绑定行 / 无 workspace 行）
 *    = 零写响亮报；⑤ 释放两败（seal-required 跳过 / HTTP 挂）+
 *    already-archived 幂等放行；⑥ shadow（enabled:false）零动作。
 *
 * test-standards-allow: unit fixture over injected ports; titles state the contract
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRedispatchLeg,
  type RedispatchLeg,
  type RedispatchLogRecord,
  type RedispatchObserved,
  type RedispatchPorts,
} from '../src/redispatch.ts'

const TASK = 'content/tech/ai/dsh/tasks.md#redispatch-unit-fixture'
const DEAD = 'session-dead-unit'
const WORKSPACE = 'workspace-unit'
const TURN_OPEN_MS = 30 * 60 * 1000

interface Script {
  /** Native `session.query?ids=` row for the dead session; `null` = no row. */
  row?: { id: string; extensions?: Record<string, unknown> } | null
  release?: { status: number; json: Record<string, unknown> }
  dispatch?: { status: number; json: Record<string, unknown> }
}

interface Harness {
  leg: RedispatchLeg
  calls: Array<{ method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }>
  logs: RedispatchLogRecord[]
  /** fixture dsh home (transcript / ask-projection fixtures land here). */
  dir: string
  dispose: () => void
}

const defaultRow = (): { id: string; extensions: Record<string, unknown> } => ({
  id: DEAD,
  extensions: { taskRef: TASK },
})

function makeHarness(
  script: Script = {},
  options: {
    workspace?: boolean
    enabled?: boolean
    /** §3.2 否决闸读面夹具（缺省不注入 = 该闸不检，老夹具零扰动）。 */
    askPending?: (sessionId: string) => 'pending' | 'clear' | 'unknown' | 'archived'
    frozenSet?: () => ReadonlySet<string>
  } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'redispatch-unit-'))
  mkdirSync(join(dir, 'storages'), { recursive: true })
  if (options.workspace !== false) {
    writeFileSync(
      join(dir, 'storages', 'workspace.json'),
      JSON.stringify({ tables: { workspaces: { [WORKSPACE]: { sessionIds: [DEAD] } } } }),
    )
  }
  const calls: Harness['calls'] = []
  const logs: RedispatchLogRecord[] = []
  const ports: RedispatchPorts = {
    getJson: async (path) => {
      calls.push({ method: 'GET', path })
      if (path.startsWith('/api/session.query?ids=')) {
        const row = script.row === null ? undefined : (script.row ?? defaultRow())
        return { status: 200, json: { ok: true, rows: row === undefined ? [] : [row] } }
      }
      return { status: 404, json: { ok: false, error: `unexpected path: ${path}` } }
    },
    postJson: async (path, body) => {
      calls.push({ method: 'POST', path, body })
      if (path === '/api/dsh-session-archive/archive') {
        return script.release ?? { status: 200, json: { ok: true, results: [{ id: DEAD, status: 'ok' }] } }
      }
      if (path === '/api/session-dispatch') {
        return script.dispatch ?? { status: 200, json: { ok: true, sessionId: 'session-new-unit' } }
      }
      return { status: 404, json: { ok: false, error: `unexpected path: ${path}` } }
    },
  }
  const leg = createRedispatchLeg(ports, {
    enabled: options.enabled ?? true,
    turnOpenMs: TURN_OPEN_MS,
    dshHome: dir,
    ...(options.askPending === undefined ? {} : { askPending: options.askPending }),
    ...(options.frozenSet === undefined ? {} : { frozenSet: options.frozenSet }),
    log: (record) => logs.push(record),
  })
  return { leg, calls, logs, dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

const decision = (action: string, at = 1_000): RedispatchObserved[] =>
  [{ kind: 'decision', at, sessionId: DEAD, action, ...(action === 'revive' ? { plannedAt: at + 60_000 } : { reason: 'breaker-trip' }) } as RedispatchObserved]

const posts = (h: Harness): Harness['calls'] => h.calls.filter((call) => call.method === 'POST')

const disposers: Array<() => void> = []
afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.()
})
const harness = (script?: Script, options?: Parameters<typeof makeHarness>[1]): Harness => {
  const h = makeHarness(script, options)
  disposers.push(h.dispose)
  return h
}

describe('redispatch 发射腿（fsm-e14-redispatch-1205，Q1=B）', () => {
  it('① decision=skip → 一气 反查→归档释放→派新：顺序、actor、taskRef、prompt 全在', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(h.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/session.query?ids=session-dead-unit',
      'POST /api/dsh-session-archive/archive',
      'POST /api/session-dispatch',
    ])
    const [release, dispatch] = posts(h)
    expect(release.body).toEqual({ ids: [DEAD], actor: 'revive-host', managedOnly: true }) // 渠道名 actor、⛔ 无 force（L8b 批3c 定案 2）
    expect(dispatch.body).toMatchObject({
      workspaceId: WORKSPACE,
      taskRef: TASK,
      sessionClass: 'bot-worker',
      permission: 'danger-full-access',
    })
    expect(String(dispatch.body?.title)).toBe(`机械重派·${TASK}`) // record.title 权威随 FSM 死 → taskRef 回退同构
    expect(String(dispatch.body?.prompt)).toContain(TASK)
    expect(String(dispatch.body?.prompt)).toContain('断链判死已释放')
    expect(String(dispatch.body?.prompt)).not.toContain('E13') // 事件名随腿死
    expect(String(dispatch.body?.prompt)).not.toContain('开 worktree') // 预案行撤案（定案 5：板行+施工指针为活权威）
    expect(h.logs.map((line) => line.event)).toContain('redispatch-ok')
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-ok', sessionId: DEAD })
  })

  it('② decision=revive → 零写挂起；同会话救活（activity）→ 挂起清零零成本', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    expect(posts(h)).toHaveLength(0) // Q1-B：救援在飞 = 一笔写都没有
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { reason: 'decision-revive' } })
    await h.leg.observe({
      kind: 'log',
      at: 2_000,
      event: 'stall-cleared',
      sessionId: DEAD,
      detail: { cause: 'turn-open-stall', reason: 'activity' },
    })
    expect(h.logs.map((line) => line.event)).toContain('redispatch-rescued')
    await h.leg.tick(9_999_999) // 挂起已清 → 窗口耗尽也不再发
    expect(posts(h)).toHaveLength(0)
  })

  it('③a 挂起 + nudge-failed → 救不活走链', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.observe({ kind: 'log', at: 2_000, event: 'nudge-failed', sessionId: DEAD, detail: { error: 'E_SEND' } })
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-ok' })
  })

  it('③b 挂起 + 会话已处置（disposed）→ 救不活走链', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.observe({
      kind: 'log',
      at: 2_000,
      event: 'stall-cleared',
      sessionId: DEAD,
      detail: { cause: 'turn-open-stall', reason: 'disposed' },
    })
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.calls[0]?.path).toBe('/api/session.query?ids=session-dead-unit')
  })

  it('③c 挂起 + 窗口内 ≥N 次 nudge 零事件（§3.1 软证据）→ 救不活走链', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.tick(1_000 + TURN_OPEN_MS - 1) // 窗口内不发
    expect(posts(h)).toHaveLength(0)
    // §3.1：计时器单独不判死（反态 = ③d）——这里补上软证据：窗口内 nudge 已发 ≥N 且零事件。
    await h.leg.observe({ kind: 'log', at: 1_500, event: 'nudge-sent', sessionId: DEAD })
    await h.leg.observe({ kind: 'log', at: 2_500, event: 'nudge-sent', sessionId: DEAD })
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.logs.some((line) => line.event === 'redispatch-ok')).toBe(true)
  })

  it('③d 计时器单独（无白名单证据、无否决闸命中）→ **不判死**：保持挂起零写', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
    await h.leg.observe({ kind: 'log', at: 1_500, event: 'nudge-sent', sessionId: DEAD }) // 0 < N=2
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({
      event: 'redispatch-hold',
      detail: { why: 'no-death-evidence', nudges: 1 },
    })
    await h.leg.tick(1_000 + TURN_OPEN_MS * 2) // 闩：同原因不重复刷信号
    expect(posts(h)).toHaveLength(0)
    const evidenceHolds = h.logs.filter(
      (line) => line.event === 'redispatch-hold' && line.detail?.why === 'no-death-evidence',
    )
    expect(evidenceHolds).toHaveLength(1)
  })

  it('④ 闸3：relay 意图在飞 → 让路零写（防双派）', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: true })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { reason: 'relay-in-flight' } })
  })

  it('⑤a preflight：native 反查无行 → 零写跳过（第一笔写之前）', async () => {
    const h = harness({ row: null })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(h.calls.map((call) => call.path)).toEqual(['/api/session.query?ids=session-dead-unit'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-skip', detail: { reason: 'no-bound-record' } })
  })

  it('⑤a′ preflight：行在但无 extensions.taskRef（存量会话，定案 1）→ 零写跳过', async () => {
    const h = harness({ row: { id: DEAD, extensions: {} } })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-skip', detail: { reason: 'no-bound-record' } })
  })

  it('⑤b preflight：workspace.json 无该会话行 → 零写跳过（响亮）', async () => {
    const h = harness({}, { workspace: false })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-skip', detail: { reason: 'no-workspace-row' } })
  })

  it('⑥ 释放被归档服务跳过（seal-required，⛔ 无 force）→ redispatch-release-failed 响亮停手（不派）', async () => {
    const h = harness({
      release: { status: 200, json: { ok: true, results: [{ id: DEAD, status: 'skipped', reason: 'seal-required', seal: 'red' }] } },
    })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-release-failed', detail: { reason: 'seal-required', status: 200 } })
  })

  it('⑥b 释放回 already-archived → 照旧放行派发（归档幂等，定案 2）', async () => {
    const h = harness({
      release: { status: 200, json: { ok: true, results: [{ id: DEAD, status: 'skipped', reason: 'already-archived' }] } },
    })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-ok' })
  })

  it('⑦ 释放 HTTP 挂（500）→ redispatch-release-failed 响亮停手，派发不发', async () => {
    const h = harness({ release: { status: 500, json: { ok: false, error: 'archive down' } } })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive'])
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-release-failed', detail: { status: 500 } })
  })

  it('⑧ shadow（enabled:false）零动作 —— 与发 nudge 同门', async () => {
    const h = harness(undefined, { enabled: false })
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('skip'), relaying: false })
    await h.leg.tick(9_999_999)
    expect(h.calls).toHaveLength(0)
    expect(h.logs).toHaveLength(0)
  })
})


describe('「救不活」判据（redispatch-liveness-criteria-1211 §3.1/§3.2/§3.3）', () => {
  const skipDecision = (reason: string): RedispatchObserved[] =>
    [{ kind: 'decision', at: 1_000, sessionId: DEAD, action: 'skip', reason } as RedispatchObserved]

  /** 预置：挂起（revive 决策 = 零写挂起）。 */
  const armPending = async (h: Harness): Promise<void> => {
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: decision('revive'), relaying: false })
  }

  /** 预置：挂起 + 窗口内 ≥N 次 nudge（软证据），使 tick 进入 due 分支。 */
  const armSoftEvidence = async (h: Harness): Promise<void> => {
    await armPending(h)
    await h.leg.observe({ kind: 'log', at: 1_500, event: 'nudge-sent', sessionId: DEAD })
    await h.leg.observe({ kind: 'log', at: 2_500, event: 'nudge-sent', sessionId: DEAD })
  }

  // ── §3.2 等待否决闸（命中即永不 chain，无论计时器多久）────────────────────
  for (const state of ['pending', 'unknown'] as const) {
    it(`①a ask 闸读作 ${state}（fail-closed）→ tick 零发射 + waiting-not-dead`, async () => {
      const h = harness({}, { askPending: () => state })
      await armSoftEvidence(h)
      await h.leg.tick(1_000 + TURN_OPEN_MS)
      expect(posts(h)).toHaveLength(0)
      expect(h.logs.at(-1)).toMatchObject({
        event: 'redispatch-hold',
        detail: { why: 'waiting-not-dead', gate: 'ask-pending' },
      })
    })
  }

  // stale-askcard-park-1228: archived holds with its own gate name — terminal,
  // never the `ask-pending` mislabel (dispatch's 409 活行闸 blocks downstream anyway).
  it('①a′ ask 闸读作 archived（归档出 revive 面）→ tick 零发射 + waiting-not-dead gate=archived', async () => {
    const h = harness({}, { askPending: () => 'archived' })
    await armSoftEvidence(h)
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({
      event: 'redispatch-hold',
      detail: { why: 'waiting-not-dead', gate: 'archived' },
    })
  })

  it('①b frozen 闸命中 → tick 零发射 + waiting-not-dead', async () => {
    const h = harness({}, { frozenSet: () => new Set([DEAD]) })
    await armSoftEvidence(h)
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({
      event: 'redispatch-hold',
      detail: { why: 'waiting-not-dead', gate: 'frozen' },
    })
  })

  it('①c goal-blocked 挂起闩（stop-parked 置位）→ tick 零发射；goal-complete 解闩后放行', async () => {
    const h = harness()
    await armSoftEvidence(h)
    await h.leg.observe({ kind: 'log', at: 3_000, event: 'stop-parked', sessionId: DEAD, detail: { cause: 'goal-blocked' } })
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({
      event: 'redispatch-hold',
      detail: { why: 'waiting-not-dead', gate: 'goal-blocked' },
    })
    await h.leg.observe({ kind: 'log', at: 3_500, event: 'stop-parked', sessionId: DEAD, detail: { cause: 'goal-complete' } })
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.logs.some((line) => line.event === 'redispatch-release')).toBe(true)
  })

  it('①e 等待结束（答卡 → clear）→ 放行出 redispatch-release 并走链', async () => {
    let askState: 'pending' | 'clear' = 'pending'
    const h = harness({}, { askPending: () => askState })
    await armSoftEvidence(h)
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h)).toHaveLength(0)
    askState = 'clear'
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.logs.filter((line) => line.event === 'redispatch-release')).toHaveLength(1)
  })

  // ── §3.1 真死白名单（计时器路径必须有证据）──────────────────────────────
  it('② 转录真 decode 失败 = 强证据：无 nudge 计数也走链（not-found 不算证据）', async () => {
    const h = harness()
    const dir = join(h.dir, 'sessions', 'proj', DEAD)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v1.jsonl.zstd'), Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('x', 'utf8')]))
    await armPending(h)
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h).map((call) => call.path)).toEqual(['/api/dsh-session-archive/archive', '/api/session-dispatch'])
    expect(h.logs.some((line) => line.event === 'redispatch-ok' && String(line.detail?.why ?? '').includes('transcript-undecodable'))).toBe(true)
  })

  it('②b 转录「没落盘」（not-found）≠ 死：证据只剩软证据，nudge 不足 N → 不判死', async () => {
    const h = harness()
    await armPending(h)
    await h.leg.observe({ kind: 'log', at: 1_500, event: 'nudge-sent', sessionId: DEAD })
    await h.leg.tick(1_000 + TURN_OPEN_MS)
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { why: 'no-death-evidence' } })
  })

  // ── §3.3 换代/配额单列（不属救不活 → 不链、不派、不入 pending）──────────
  it('③g1 context-limit → generation-not-death 单列（零写、不入挂起窗）', async () => {
    const h = harness()
    await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: skipDecision('context-limit'), relaying: false })
    expect(posts(h)).toHaveLength(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { why: 'generation-not-death' } })
    await h.leg.tick(1_000 + TURN_OPEN_MS * 2) // 不入 pending → 窗口无从谈起
    expect(posts(h)).toHaveLength(0)
  })

  for (const reason of ['quota-exhausted', 'wall-suspended', 'evicted'] as const) {
    it(`③g2 ${reason} → policy-not-death 单列（禁止靠换新会话洗配额）`, async () => {
      const h = harness()
      await h.leg.onStallDeath({ sessionId: DEAD, at: 1_000, records: skipDecision(reason), relaying: false })
      expect(posts(h)).toHaveLength(0)
      expect(h.logs.at(-1)).toMatchObject({ event: 'redispatch-hold', detail: { why: 'policy-not-death', reason } })
    })
  }
})
