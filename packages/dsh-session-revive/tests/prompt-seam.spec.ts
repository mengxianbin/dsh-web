/**
 * Child nudge seam fixtures (task #subagent-nudge-seam-1206): the delivery
 * closure rides `SubagentRuntime.prompt()` instead of the removed
 * `Symbol.for('dsh.subagent.deliverPrompt')` key (harness deleted it in
 * `f67ca5b866`, shipped without a shim since `dsh-v0.2.2-rc.2`).
 *
 * - **positive** = a child nudge delivers through the real seam end to end —
 *   the `nudge-sent` family reading (no `nudge-failed` TypeError);
 * - **negative** = a host without `prompt()` fails loud with 「版本偏斜」,
 *   never a bare `TypeError: … is not a function`.
 */
import { describe, expect, it } from 'vitest'
import { deliverChildPrompt, dispatchNudge, type NudgeDeliveryDeps } from '../src/delivery.ts'

interface Sinks {
  sent: string[]
  failed: unknown[]
  unsendable: string[]
}

function sinks(): Sinks {
  return { sent: [], failed: [], unsendable: [] }
}

function depsWith(
  runtime: unknown,
  s: Sinks,
  deliver: (parent: unknown, childId: string, text: string) => Promise<void>,
): NudgeDeliveryDeps {
  return {
    header: () => ({ origin: 'subagent', parentSession: 'parent-1' }),
    liveParent: () => ({ id: 'parent-1' }),
    runtime: () => runtime,
    prompt: async () => {
      throw new Error('top-level prompt must never carry a child nudge')
    },
    deliver,
    sent: (sessionId) => s.sent.push(sessionId),
    failed: (_sessionId, error) => s.failed.push(error),
    unsendable: (sessionId, reason) => s.unsendable.push(`${sessionId}:${reason}`),
  }
}

describe('deliverChildPrompt — host prompt() seam', () => {
  it('rides prompt() with the dual-cohort superset request', async () => {
    const seen: { request: unknown; signalAborted: boolean }[] = []
    const runtime = {
      prompt: async (request: unknown, signal: AbortSignal) => {
        seen.push({ request, signalAborted: signal.aborted })
        return { messageId: 'm-1' }
      },
    }
    await deliverChildPrompt(runtime, { id: 'parent-1' }, 'child-1', 'continue', new AbortController().signal)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({
      request: {
        requestId: expect.stringMatching(/^session-revive-[0-9a-f-]{36}$/),
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        mode: 'continuable',
        delivery: 'queue',
        content: [{ type: 'text', text: 'continue' }],
      },
      signalAborted: false,
    })
  })

  it('child nudge delivers end to end and lands in the sent family (nudge-sent)', async () => {
    const prompts: unknown[] = []
    const runtime = {
      prompt: async (request: unknown) => {
        prompts.push(request)
        return { messageId: 'm-1' }
      },
    }
    const s = sinks()
    await dispatchNudge(
      'child-1',
      'continue',
      depsWith(runtime, s, (parent, childId, text) =>
        deliverChildPrompt(runtime, parent, childId, text, new AbortController().signal)),
    )
    expect(s.failed).toEqual([])
    expect(s.unsendable).toEqual([])
    expect(s.sent).toEqual(['child-1'])
    expect(prompts).toHaveLength(1)
    expect((prompts[0] as { childSessionId: string }).childSessionId).toBe('child-1')
  })

  it('a host without prompt() fails loud with 版本偏斜, not a bare TypeError', async () => {
    const s = sinks()
    const hostWithoutSeam = {}
    await dispatchNudge(
      'child-1',
      'continue',
      depsWith(hostWithoutSeam, s, (parent, childId, text) =>
        deliverChildPrompt(hostWithoutSeam, parent, childId, text, new AbortController().signal)),
    )
    expect(s.sent).toEqual([])
    expect(s.unsendable).toEqual([])
    expect(s.failed).toHaveLength(1)
    const message = String(s.failed[0])
    expect(message).toContain('版本偏斜')
    expect(message).toContain('prompt()')
    expect(message).toContain('#subagent-nudge-seam-1206')
    expect(message).not.toContain('is not a function')
  })

  it('an absent runtime still fails with the unavailable message', async () => {
    await expect(
      deliverChildPrompt(undefined, { id: 'parent-1' }, 'child-1', 'continue', new AbortController().signal),
    ).rejects.toThrow('subagents runtime unavailable')
  })
})
