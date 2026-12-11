/**
 * 发前三态 + nudge 队列去重 (revive-recheck-1211 ③) — decide, **before
 * anything is emitted**, whether this revive nudge is sent, steered from the
 * queue, or withheld entirely.
 *
 * The two 2026-12-11 accidents this answers:
 *
 * - **「发了没人管」**: a revive "继续" was appended while another one already
 *   sat in `next-turn`. `Inbox.claim` takes every `next-step` plus only the
 *   `next-turn` **head** (`harness packages/core/agent-loop/src/inbox.ts:124`),
 *   and while a turn is open the queued `next-turn` row is structurally
 *   unclaimable — turn 21 stayed open six hours, two "继续" rows lay there
 *   1h38m / 40m and the user deleted both by hand (`outcome:"canceled"` ×2).
 * - **「已救活还照发」**: the session had already woken; the extra row was pure
 *   noise on top of an already-running turn.
 *
 * Ruling (ask 回执 `revive-recheck-disposition`): **救活 = 让队列里那条被领走
 * 并驱动一轮，任何消息都能救活** — so an existing revive row is *steered out*
 * rather than duplicated, and its content is not constrained. The primitive is
 * the harness's own queue action (`commands.ts:676` =
 * `inbox.remove(itemId)` + `agent.steer(message)`), read-only referenced here;
 * `inbox.claim` 取件语义 is never touched.
 *
 * Three states, written dead (task book ③):
 *
 * | state | action |
 * |---|---|
 * | 空闲 + 队列空 | 发一发（现状） |
 * | 空闲 + 队列已有 revive 行 | **零追加**，把那条 steer 出去 |
 * | 在跑 | **一律不发** |
 *
 * @module dsh-session-revive/queue-dedupe
 */

/** `requestId` prefix every revive nudge already carries (`index.ts sendNudge`). */
export const REVIVE_REQUEST_PREFIX = 'session-revive-'

/** One pending `next-turn` row as the planner sees it. */
export interface QueuedRow {
  readonly id: string
}

/** What the pre-send step decides to do with one nudge. */
export type NudgePlan =
  /** Queue holds no revive row: append exactly as before. */
  | { readonly action: 'send' }
  /** Queue already holds a revive row: steer THAT one out, append nothing. */
  | { readonly action: 'steer'; readonly itemId: string }
  /** The session is running: emit nothing at all. */
  | { readonly action: 'skip'; readonly why: 'running' }

/**
 * Read one queued message's id when — and only when — it is a revive row.
 * Shape-tolerant on purpose: the durable `UserMessage` carries
 * `source: { kind: 'user', rpcId }` where `rpcId` is the `requestId` the
 * prompt went in with, but a fixture (or a future source shape) may omit it,
 * and "cannot prove it is ours" must never steer someone else's message.
 * @param message - one pending inbox message (structural read, no import of harness types).
 * @returns the message id when it is a `session-revive-` row, else undefined.
 */
export function reviveRowId(message: unknown): string | undefined {
  const candidate = message as { id?: unknown; source?: { kind?: unknown; rpcId?: unknown } }
  if (typeof candidate?.id !== 'string') return undefined
  const source = candidate.source
  if (source === undefined || source.kind !== 'user' || typeof source.rpcId !== 'string') return undefined
  return source.rpcId.startsWith(REVIVE_REQUEST_PREFIX) ? candidate.id : undefined
}

/**
 * Pick the revive rows out of a pending `next-turn` list (queue order).
 * @param messages - the session's pending `next-turn` messages.
 * @returns their ids, in queue order.
 */
export function reviveQueuedIds(messages: readonly unknown[]): string[] {
  const ids: string[] = []
  for (const message of messages) {
    const id = reviveRowId(message)
    if (id !== undefined) ids.push(id)
  }
  return ids
}

/**
 * The pre-send decision (三态写死, checked in this order: 在跑 first, so a
 * running session never even looks at the queue).
 * @param input - live running state and the revive rows already queued.
 * @returns the plan the send leg executes.
 */
export function planNudgeDelivery(input: { running: boolean; queuedReviveIds: readonly string[] }): NudgePlan {
  if (input.running) return { action: 'skip', why: 'running' }
  const first = input.queuedReviveIds[0]
  if (first !== undefined) return { action: 'steer', itemId: first }
  return { action: 'send' }
}
