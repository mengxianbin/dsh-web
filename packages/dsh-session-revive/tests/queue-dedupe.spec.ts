/**
 * revive-recheck-1211 ③ — 发前三态 + nudge 队列去重.
 *
 * The 2026-12-11 accident: a second revive "继续" was appended while one
 * already sat in `next-turn`; `Inbox.claim` takes every `next-step` plus only
 * the `next-turn` **head**, so while turn 21 stayed open for six hours both
 * rows were structurally unclaimable (1h38m / 40m, deleted by hand,
 * `outcome:"canceled"` ×2). These fixtures pin the ruling: 发前不发（不是发完
 * 删）, 在跑一律不发, 队列已有就 steer 那条零追加, 内容不设限.
 *
 * test-standards-allow: pure planner fixtures — no fiction, just the two
 * inputs the send leg reads.
 */
import { describe, expect, it } from 'vitest'
import { REVIVE_REQUEST_PREFIX, planNudgeDelivery, reviveQueuedIds, reviveRowId } from '../src/queue-dedupe.ts'

/** One queued user message exactly as the durable inbox folds it. */
function queued(id: string, rpcId: string): { id: string; source: { kind: 'user'; rpcId: string } } {
  return { id, source: { kind: 'user', rpcId } }
}

describe('planNudgeDelivery — 三态写死（在跑先判，其次队列）', () => {
  it('在跑 → 一律不发，哪怕队列里躺着 revive 行也不 steer', () => {
    expect(planNudgeDelivery({ running: true, queuedReviveIds: [] })).toEqual({ action: 'skip', why: 'running' })
    expect(planNudgeDelivery({ running: true, queuedReviveIds: ['m-1', 'm-2'] })).toEqual({
      action: 'skip',
      why: 'running',
    })
  })

  it('空闲 + 队列空 → 照发（现状路径，逐字保留）', () => {
    expect(planNudgeDelivery({ running: false, queuedReviveIds: [] })).toEqual({ action: 'send' })
  })

  it('空闲 + 队列已有 revive 行 → steer 那条、零追加', () => {
    // The plan carries NO append action at all: the only two non-skip
    // outcomes are "send" (queue empty) and "steer" (queue has ours), so a
    // duplicate row cannot be produced by construction — 发前不发, not 发完删.
    const plan = planNudgeDelivery({ running: false, queuedReviveIds: ['m-1', 'm-2'] })
    expect(plan).toEqual({ action: 'steer', itemId: 'm-1' })
    expect(plan.action).not.toBe('send')
  })
})

describe('reviveRowId / reviveQueuedIds — 只认 session-revive- 前缀的行', () => {
  it('认得出本插件自己排的行（requestId 前缀 = source.rpcId）', () => {
    expect(reviveRowId(queued('m-1', `${REVIVE_REQUEST_PREFIX}1111-2222`))).toBe('m-1')
    expect(reviveQueuedIds([queued('m-1', `${REVIVE_REQUEST_PREFIX}a`), queued('m-2', `${REVIVE_REQUEST_PREFIX}b`)])).toEqual([
      'm-1',
      'm-2',
    ])
  })

  it('别人的行（用户手打 / 其它 RPC）一律不算，绝不 steer 他方消息', () => {
    expect(reviveRowId(queued('m-1', 'session-send-1111'))).toBeUndefined()
    expect(reviveRowId(queued('m-1', 'plain-user-text'))).toBeUndefined()
    expect(reviveQueuedIds([queued('m-1', 'session-send-x'), queued('m-2', `${REVIVE_REQUEST_PREFIX}y`)])).toEqual([
      'm-2',
    ])
  })

  it('形状漂移（缺 id / 缺 source / 非 user 来源）读不出就放弃，不猜', () => {
    expect(reviveRowId({ source: { kind: 'user', rpcId: `${REVIVE_REQUEST_PREFIX}z` } })).toBeUndefined()
    expect(reviveRowId({ id: 'm-1' })).toBeUndefined()
    expect(reviveRowId({ id: 'm-1', source: { kind: 'tool', rpcId: `${REVIVE_REQUEST_PREFIX}z` } })).toBeUndefined()
    expect(reviveRowId(undefined)).toBeUndefined()
    expect(reviveRowId('m-1')).toBeUndefined()
  })

  it('队列面读不到时按空队列处理（退化为照发，不静默吞掉救活）', () => {
    // The shell feeds `[]` when the host exposes no inbox face — same plan
    // as an empty queue, so a missing seam degrades to today's behaviour.
    expect(planNudgeDelivery({ running: false, queuedReviveIds: reviveQueuedIds([]) })).toEqual({ action: 'send' })
  })
})
