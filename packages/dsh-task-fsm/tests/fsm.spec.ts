/**
 * Transition applier specs (§2.3/§2.5): happy paths per design row, guard
 * refusals, structured refusals for forbid/na cells, D-axis freeze effects,
 * counter bumps, E18/E19 ack sub-notes, and the E21 dynamic ruling target.
 */
import { describe, expect, it } from 'vitest'
import { applyTransition, type TransitionPayload } from '../src/core/fsm.ts'
import type { GuardDeps } from '../src/core/guards.ts'
import { deriveQueue } from '../src/core/queue.ts'
import type { TaskRecord, TaskRecordWithHistory } from '../src/core/schema.ts'
import type { EventId, State } from '../src/core/table.ts'

function deps(overrides: Partial<GuardDeps> = {}): GuardDeps {
  return {
    taskbookHasWorktreePlan: () => true,
    liveTaskSessions: () => 0,
    scopeRegistered: () => true,
    acceptanceReadings: () => [{ name: 'vitest', ok: true }],
    heartbeat: () => ({ stalled: false, redisp: 0, maxRedisp: 3 }),
    writer: () => 'acceptance-gate',
    ...overrides,
  }
}

function record(state: State, extra: Partial<TaskRecordWithHistory> = {}): TaskRecordWithHistory {
  return {
    version: 1,
    taskRef: 'content/tech/ai/dsh/tasks.md#demo',
    scope: 'content/tech/ai/dsh',
    state,
    history: [],
    ...extra,
  }
}

const at = '2026-11-23T12:00:00.000Z'
const payload: TransitionPayload = { at }

describe('E1 dispatch (预立行, §3.1)', () => {
  it('backlog → active binds the session id, born active with zero freeze side-effect (§6.5)', () => {
    const result = applyTransition(record('backlog'), 'E1', deps(), { ...payload, sessionId: 'session-abc' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('active')
    // §6.5 拆冻结副作用：E1 只做 id 绑定，不再写 frozen/排队位。
    expect(result.record.session).toEqual({ id: 'session-abc', mode: 'active', reason: '' })
    expect(JSON.stringify(result.record)).not.toContain('frozen')
    expect(result.record.history).toHaveLength(1)
  })

  it('refuses when G2 sees a live binding (409 防双跑)', () => {
    const result = applyTransition(record('backlog'), 'E1', deps({ liveTaskSessions: () => 2 }), payload)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('guard-refused')
    expect(result.guard).toBe('G2')
  })

  it('refuses when G1 sees no worktree 预案', () => {
    const result = applyTransition(record('backlog'), 'E1', deps({ taskbookHasWorktreePlan: () => false }), payload)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.guard).toBe('G1')
  })

  it('refuses when G3 scope is unregistered (开 scope 归人)', () => {
    const result = applyTransition(record('backlog'), 'E1', deps({ scopeRegistered: () => false }), payload)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.guard).toBe('G3')
  })
})

describe('active lifecycle rows', () => {
  it('E3 plan-missing rolls back to backlog with the mark cleared', () => {
    const started = record('active', { session: { id: 's1', mode: 'active', reason: '' } })
    const result = applyTransition(started, 'E3', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('backlog')
    expect(result.record.session).toEqual({ id: 's1', mode: 'active', reason: '' })
    expect(result.record.cause).toBe('plan-missing')
  })

  it('E4 步进 keeps state and marks the session active (quota-wait wake path)', () => {
    const queued = record('active', {
      session: { id: 's1', mode: 'frozen', reason: '等配额' }, cause: 'quota-wait',
    })
    const result = applyTransition(queued, 'E4', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('active')
    expect(result.record.session?.mode).toBe('active')
    expect(result.record.cause).toBe('quota-wait') // wake releases the mark, cause clears on next transition
  })

  it('E5 缺前置 freezes into deferred with the prereq cause (queue = yellow)', () => {
    const result = applyTransition(record('active', { session: { id: 's1', mode: 'active', reason: '' } }), 'E5', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('deferred')
    expect(result.record.session?.mode).toBe('frozen')
    expect(result.record.cause).toBe('prereq-unruled')
    expect(deriveQueue(result.record).tier).toBe('yellow')
  })

  it('E8 验收过 runs G4+G6 and lands done with queue none', () => {
    const ok = applyTransition(record('active'), 'E8', deps(), payload)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.record.state).toBe('done')
      expect(deriveQueue(ok.record).tier).toBe('none')
    }
    const red = applyTransition(record('active'), 'E8', deps({ acceptanceReadings: () => [{ name: 'oxlint', ok: false }] }), payload)
    expect(red.ok).toBe(false)
    const wrongWriter = applyTransition(record('active'), 'E8', deps({ writer: () => 'human' }), payload)
    expect(wrongWriter.ok).toBe(false)
  })

  it('E9 stays active (可修机检红 不入队；autofix 计数随 attempts 字段退场 — fsm-carrier-split-1214 S3)', () => {
    const result = applyTransition(record('active'), 'E9', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('active')
    expect(deriveQueue(result.record).tier).toBe('none')
  })

  it('E10 熔断 → blocked with red queue; E11 争议 → yellow; E12 不可逆 → red', () => {
    const e10 = applyTransition(record('active'), 'E10', deps(), payload)
    expect(e10.ok && deriveQueue(e10.record).tier).toBe('red')
    const e11 = applyTransition(record('active'), 'E11', deps(), payload)
    expect(e11.ok && deriveQueue(e11.record).tier).toBe('yellow')
    const e12 = applyTransition(record('active'), 'E12', deps(), payload)
    expect(e12.ok && deriveQueue(e12.record).tier).toBe('red')
  })

  it('E15 人中止 requires human writer and lands cancelled', () => {
    const asHuman = applyTransition(record('active'), 'E15', deps({ writer: () => 'human' }), payload)
    expect(asHuman.ok).toBe(true)
    if (asHuman.ok) expect(asHuman.record.state).toBe('cancelled')
    const asGate = applyTransition(record('active'), 'E15', deps({ writer: () => 'acceptance-gate' }), payload)
    expect(asGate.ok).toBe(false)
  })
})

describe('blocked / waiting rows', () => {
  it('E13 断链判死（stalled:true）→ blocked + 释放绑定；活链/熔断帽照拒（fsm-release-path-1205；redisp+1 计数随 attempts 字段退场 — S3）', () => {
    const dead = applyTransition(
      record('active', { session: { id: 'session-dead', mode: 'active', reason: '' } }),
      'E13',
      deps({ heartbeat: () => ({ stalled: true, redisp: 0, maxRedisp: 3 }) }),
      payload,
    )
    expect(dead.ok).toBe(true)
    if (dead.ok) {
      expect(dead.record.state).toBe('blocked')
      expect(dead.record.session?.id).toBe('') // 断链释放：死绑定不再占 409 闸
    }
    const alive = applyTransition(
      record('active', { session: { id: 'session-live', mode: 'active', reason: '' } }),
      'E13',
      deps(),
      payload,
    )
    expect(alive.ok).toBe(false) // 活链（stalled:false）照拒 = 正向不误放
    if (!alive.ok) expect(alive.guard).toBe('G5')
    const blown = applyTransition(record('active'), 'E13', deps({ heartbeat: () => ({ stalled: true, redisp: 3, maxRedisp: 3 }) }), payload)
    expect(blown.ok).toBe(false)
    if (!blown.ok) expect(blown.guard).toBe('G5')
  })

  it('E14 机械重派（断链证据在场）解阻认领新会话；熔断帽/409 双跑照拒（fsm-release-path-1205）', () => {
    const blocked = record('blocked', { cause: 'chain-dead' })
    const ok = applyTransition(
      blocked,
      'E14',
      deps({ heartbeat: () => ({ stalled: true, redisp: 0, maxRedisp: 3 }) }),
      { ...payload, sessionId: 'session-new' },
    )
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.record.state).toBe('active')
      expect(ok.record.cause).toBeUndefined()
      expect(ok.record.session?.id).toBe('session-new')
    }
    const cap = applyTransition(blocked, 'E14', deps({ heartbeat: () => ({ stalled: true, redisp: 3, maxRedisp: 3 }) }), payload)
    expect(cap.ok).toBe(false)
    if (!cap.ok) expect(cap.guard).toBe('G5')
    const dual = applyTransition(
      blocked,
      'E14',
      deps({ heartbeat: () => ({ stalled: true, redisp: 0, maxRedisp: 3 }), liveTaskSessions: () => 1 }),
      payload,
    )
    expect(dual.ok).toBe(false) // 旧绑定仍在 → G2 防双跑（释放 ≠ 放开双跑）
    if (!dual.ok) expect(dual.guard).toBe('G2')
  })

  it('E6 前置终态 releases the freeze back to active (wake trigger 1)', () => {
    const waiting = record('deferred', {
      cause: 'prereq-unruled', session: { id: 's1', mode: 'frozen', reason: '等前置' },
    })
    const result = applyTransition(waiting, 'E6', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('active')
    expect(result.record.session?.mode).toBe('active')
    expect(result.record.cause).toBeUndefined()
  })

  it('E20 等待开始 re-freezes deferred with no residency (不驻留)', () => {
    const result = applyTransition(record('deferred'), 'E20', deps(), { ...payload, reason: '等前置' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('deferred')
    expect(result.record.session?.mode).toBe('frozen')
  })

  it('E21 needs the ruling receipt and resolves the dynamic target', () => {
    // task-share-gate-impl-1212 N1：E21 增 claim-holder 前置——本用例补
    // sessionId=持有者（ruling-receipt 断言语义零改，claim-holder 三态见 claim-gate.spec.ts）。
    const blocked = record('blocked', { cause: 'criterion-dispute', session: { id: 'session-holder', mode: 'active', reason: '' } })
    const noReceipt = applyTransition(blocked, 'E21', deps(), payload)
    expect(noReceipt.ok).toBe(false)
    if (!noReceipt.ok) expect(noReceipt.kind).toBe('token-refused')
    const ruled = applyTransition(blocked, 'E21', deps(), { ...payload, rulingReceipt: true, to: 'active', sessionId: 'session-holder' })
    expect(ruled.ok).toBe(true)
    if (ruled.ok) {
      expect(ruled.record.state).toBe('active')
      expect(ruled.record.cause).toBeUndefined()
    }
    const missingTarget = applyTransition(blocked, 'E21', deps(), { ...payload, rulingReceipt: true, sessionId: 'session-holder' })
    expect(missingTarget.ok).toBe(false)
  })
})

describe('terminal rows (§5 终态通知 + §6.2 走闸)', () => {
  it('E18 marks pendingAck + yellow; E19 clears it only with a human receipt', () => {
    const done = record('done')
    const notify = applyTransition(done, 'E18', deps(), payload)
    expect(notify.ok).toBe(true)
    if (!notify.ok) return
    expect(notify.record.pendingAck).toBe(true)
    expect(deriveQueue(notify.record).tier).toBe('yellow')

    const early = applyTransition(notify.record, 'E19', deps(), payload) // ack token present but writer human — ok
    expect(early.ok).toBe(true)

    const noAck = applyTransition(done, 'E19', deps(), payload)
    expect(noAck.ok).toBe(false)
    if (!noAck.ok) expect(noAck.kind).toBe('token-refused')

    const wrongWriter = applyTransition(notify.record, 'E19', deps({ writer: () => 'other' }), payload)
    expect(wrongWriter.ok).toBe(false)
  })

  it('E17 save on a terminal row runs G6 and keeps the state', () => {
    const result = applyTransition(record('done'), 'E17', deps({ writer: () => 'human' }), payload)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.record.state).toBe('done')
    const denied = applyTransition(record('done'), 'E17', deps({ writer: () => 'other' }), payload)
    expect(denied.ok).toBe(false)
  })
})

describe('structured refusals (never silent)', () => {
  it('forbidden cell → kind forbidden with the table reason', () => {
    const result = applyTransition(record('active'), 'E1', deps(), payload)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.kind).toBe('forbidden')
      expect(result.detail).toContain('409')
    }
  })

  it('na cell → kind not-applicable', () => {
    const result: ReturnType<typeof applyTransition> = applyTransition(record('done'), 'E4', deps(), payload)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('not-applicable')
  })

  it('行级三灯 append、其余事件停写（S3 裁定丙），queue 派生照常', () => {
    const events: { state: State; event: EventId; lit: boolean }[] = [
      { state: 'backlog', event: 'E1', lit: true },
      { state: 'active', event: 'E10', lit: false },
      { state: 'blocked', event: 'E16', lit: false },
    ]
    for (const step of events) {
      // human writer: E16 runs G6 ([-] 恒人触发 §6.2); E1/G10 writers irrelevant.
      const result = applyTransition(record(step.state), step.event, deps({ writer: () => 'human' }), { ...payload, sessionId: 's', to: 'active', rulingReceipt: true })
      expect(result.ok, `${step.state} × ${step.event}`).toBe(true)
      if (result.ok) {
        if (step.lit) {
          const last = result.record.history[result.record.history.length - 1]
          expect(last).toMatchObject({ event: step.event, from: step.state, at })
        } else {
          // 裁定丙：非三灯事件状态照转、history 一字不动（过程账迁出）。
          expect(result.record.history, `${step.event} 应停写`).toHaveLength(0)
        }
        expect(['none', 'red', 'yellow']).toContain(deriveQueue(result.record).tier)
      }
    }
  })
})

/** History entries minus the `stage` carrier (module scope: captures nothing). */
const stripStage = (entries: TaskRecordWithHistory['history']) => entries.map((entry) => {
  const { stage: _stage, ...rest } = entry
  return rest
})

describe('stage evidence carrier (分期证据, legA-stage-overreach-1203)', () => {
  it('persists payload.stage into the appended history entry (append-only fact)', () => {
    const result = applyTransition(record('active'), 'E8', deps(), { ...payload, stage: { i: 2, n: '写码' } })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.history).toHaveLength(1)
    expect(result.record.history[0]).toMatchObject({
      event: 'E8', stage: { i: 2, n: '写码' },
    })
  })

  it('omits the stage key entirely when the payload carries none (old-entry shape)', () => {
    const result = applyTransition(record('active'), 'E8', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(Object.hasOwn(result.record.history[0]!, 'stage')).toBe(false)
  })

  it('stage is additive: guards, state, and history-minus-stage stay identical', () => {
    const withStage = applyTransition(record('active'), 'E8', deps(), { ...payload, stage: { i: 1, n: '立行落账' } })
    const without = applyTransition(record('active'), 'E8', deps(), payload)
    expect(withStage.ok).toBe(true)
    expect(without.ok).toBe(true)
    if (!withStage.ok || !without.ok) return
    expect(withStage.record.state).toBe(without.record.state)
    expect(stripStage(withStage.record.history)).toEqual(stripStage(without.record.history))
  })
})

describe('E22 记录复用（常设锚终态复用, record-reuse-1209）', () => {
  it('done → backlog：释放 session、清 pendingAck/cause（跨代继承 fail-safe；熔断计数随 attempts 字段退场 — S3）', () => {
    const done = record('done', {
      session: { id: 'session-old', mode: 'locked', reason: '' },
      pendingAck: true,
      cause: 'awaiting-ack',
    })
    const result = applyTransition(done, 'E22', deps(), payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.state).toBe('backlog')
    expect(result.record.session?.id).toBe('') // 释放旧 id（新会话由 E1 绑）
    expect(result.record.pendingAck).toBe(false)
    expect(result.record.cause).toBeUndefined()
    // E22 非三灯 → 停写（S3 裁定丙：过程账迁出，状态照转、history 一字不动）。
    expect(result.record.history).toHaveLength(0)
  })

  it('G2 防双跑纵深：活会话在场 → guard-refused G2（复用不开双跑口）', () => {
    const result = applyTransition(record('done'), 'E22', deps({ liveTaskSessions: () => 1 }), payload)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('guard-refused')
    expect(result.guard).toBe('G2')
  })

  it('非 done 不开：active → not-applicable、cancelled → forbidden（结构拒，逐字格）', () => {
    const active = applyTransition(record('active'), 'E22', deps(), payload)
    expect(active.ok).toBe(false)
    if (!active.ok) expect(active.kind).toBe('not-applicable')
    const cancelled = applyTransition(record('cancelled'), 'E22', deps(), payload)
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.kind).toBe('forbidden')
  })
})
