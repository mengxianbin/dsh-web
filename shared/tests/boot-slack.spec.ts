import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The grace window and process-start instant are computed at import time, so
 * every case loads a fresh module copy with its own environment.
 */
async function loadBootSlack(env: Record<string, string | undefined> = {}): Promise<typeof import('../host/boot-slack.ts')> {
  vi.resetModules()
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return import('../host/boot-slack.ts')
}

describe('boot-slack', () => {
  afterEach(() => {
    vi.useRealTimers()
    delete process.env.DSH_HOME
    delete process.env.DSH_BOOT_GRACE_MS
  })

  it('afterGrace runs the task immediately once the window is open', async () => {
    const { afterGrace } = await loadBootSlack({ DSH_BOOT_GRACE_MS: '0' })
    const order: string[] = []
    const result = await afterGrace(() => {
      order.push('task')
      return 42
    })
    expect(order).toEqual(['task'])
    expect(result).toBe(42)
  })

  it('afterGrace defers the task until the grace window closes', async () => {
    vi.useFakeTimers()
    // A one-hour window keeps the assertion independent of how long the test
    // process has already been alive (uptime is real and only grows).
    const { afterGrace, graceRemainingMs } = await loadBootSlack({ DSH_BOOT_GRACE_MS: '3600000' })
    const remaining = graceRemainingMs()
    expect(remaining).toBeGreaterThan(0)
    expect(remaining).toBeLessThanOrEqual(3_600_000)
    let ran = false
    const pending = afterGrace(() => {
      ran = true
    }).then(() => 'done')
    await vi.advanceTimersByTimeAsync(0)
    expect(ran).toBe(false)
    await vi.advanceTimersByTimeAsync(remaining)
    expect(await pending).toBe('done')
    expect(ran).toBe(true)
  })

  it('makeSliceClock stays silent inside the budget and gaps after it', async () => {
    vi.useFakeTimers()
    const { makeSliceClock } = await loadBootSlack({ DSH_BOOT_GRACE_MS: '0' })
    const tick = makeSliceClock(10, 30)
    // Fresh slice: the tick resolves without any timer.
    await tick()
    // Spend the budget, then expect the next tick to wait out a real gap.
    vi.advanceTimersByTime(11)
    let gapped = false
    const pending = tick().then(() => {
      gapped = true
      return gapped
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(gapped).toBe(false)
    await vi.advanceTimersByTimeAsync(30)
    expect(gapped).toBe(true)
    await pending
  })

  it('bootTrace appends one JSON line with label, duration and detail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boot-slack-'))
    process.env.DSH_HOME = dir
    try {
      const { bootTrace } = await loadBootSlack({ DSH_BOOT_GRACE_MS: '0', DSH_HOME: dir })
      const startedAt = Date.now() - 5
      bootTrace('unit-label', startedAt, { count: 3 })
      const line = JSON.parse(readFileSync(join(dir, 'boot-trace.jsonl'), 'utf8').trim()) as Record<string, unknown>
      expect(line.label).toBe('unit-label')
      expect(line.durMs).toBeGreaterThanOrEqual(0)
      expect(line.count).toBe(3)
      expect(typeof line.boot).toBe('string')
      expect(typeof line.at).toBe('number')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bootTrace never throws when the trace directory is unwritable', async () => {
    const { bootTrace } = await loadBootSlack({ DSH_BOOT_GRACE_MS: '0', DSH_HOME: join(tmpdir(), 'boot-slack-missing', 'nested') })
    expect(() => bootTrace('broken', Date.now())).not.toThrow()
  })
})
