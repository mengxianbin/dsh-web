/**
 * heavy-io-gate attribution reader (session-row-build-1202 面⑥, design §七
 * 「透传 holder/waiter sessionId → 行底色映射」): the machine-wide IO gate
 * (deepseek-harness `scripts/heavy-io-gate.ts`) persists its holder as
 * `<lockDir>/owner.json` and its waiters as one `<entryId>.json` per queue
 * registration in `<lockDir>.queue/`; the harness side stamps `sessionId` on
 * both (面③), and this reader PASSES that attribution through so the row
 * renderer can paint 进闸持锁 (淡红) / 闸排队 (淡黄) by session — consumed
 * through the existing FSM state route, ⛔ never a per-row API or poll.
 *
 * Path resolution MIRRORS the gate's own (env override first, then the
 * user-level default): dsh-web cannot import the harness script, so this is a
 * documented path mirror only — no queue semantics, no judgement, no判据 is
 * copied (the gate keeps those single-sourced; this module only reads).
 *
 * Fail-open by construction (可用性四问 ④): a missing lock/queue directory, a
 * half-written file or a garbage entry all degrade to "no attribution" —
 * 底色缺位 = 无色不装懂; the FSM state route must never fail on gate state.
 * Dead pids are pruned the way the queue itself prunes crashed registrations,
 * so a stale file can never paint a live-looking holder/waiter.
 * @module dsh-task-fsm/host/io-gate
 */
import { readFile, readdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/** Current holder of the gate lock, when one is alive and attributable. */
export interface IoGateHolder {
  readonly pid: number
  /** ISO instant the hold started (hover card 「已持 Ns」 input). */
  readonly startedAt?: string
  readonly command?: string
  /** 面③ stamps this on owner.json; absent = the hold carried no session context. */
  readonly sessionId?: string
}

/** One queued waiter (arrival order = `seq`). */
export interface IoGateWaiter {
  readonly pid: number
  /** Monotonic arrival stamp the fair queue orders by. */
  readonly seq: number
  readonly registeredAt?: string
  readonly command?: string
  /** 面③ stamps this on queue entries; absent = the wait carried no session context. */
  readonly sessionId?: string
}

/** Attribution answer for one read: the live holder (if any) + live waiters by arrival. */
export interface IoGateAttribution {
  readonly holder?: IoGateHolder
  readonly waiters: readonly IoGateWaiter[]
}

/**
 * The gate's lock directory — mirror of heavy-io-gate `defaultLockDirectory`
 * plus its `DSH_HEAVY_IO_LOCK_DIR` override (stable across shells: sandboxed
 * TEMP must not split the machine-wide gate).
 * @param env - environment supplying the override.
 * @returns the lock directory path.
 */
export function heavyIoLockDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DSH_HEAVY_IO_LOCK_DIR !== undefined && env.DSH_HEAVY_IO_LOCK_DIR !== '') return env.DSH_HEAVY_IO_LOCK_DIR
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? tmpdir(), 'dsh-heavy-io-gate.lock')
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'dsh-heavy-io-gate.lock')
}

/**
 * The fair-queue directory — mirror of heavy-io-queue `queueDirectory`
 * (sibling of the lock by default so it survives lock removal).
 * @param env - environment supplying the override.
 * @returns the queue directory path.
 */
export function heavyIoQueueDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HEAVY_IO_QUEUE_DIR ?? `${heavyIoLockDirectory(env)}.queue`
}

/** Same probe as the gate/queue: the process exists; permission errors count as alive. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Pick the pass-through fields off one parsed record (面③'s `sessionId` included). */
function attributionOf(parsed: Record<string, unknown>): { readonly sessionId?: string; readonly command?: string } {
  return {
    ...(typeof parsed.command === 'string' && parsed.command !== '' ? { command: parsed.command } : {}),
    ...(typeof parsed.sessionId === 'string' && parsed.sessionId !== '' ? { sessionId: parsed.sessionId } : {}),
  }
}

/** The live lock holder, or undefined (absent / unreadable / dead pid = stale). */
async function readHolder(env: NodeJS.ProcessEnv): Promise<IoGateHolder | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(heavyIoLockDirectory(env), 'owner.json'), 'utf8')) as Record<string, unknown>
    const pid = typeof parsed.pid === 'number' ? parsed.pid : undefined
    if (pid === undefined || !isProcessAlive(pid)) return undefined
    return {
      pid,
      ...(typeof parsed.startedAt === 'string' ? { startedAt: parsed.startedAt } : {}),
      ...attributionOf(parsed),
    }
  } catch {
    return undefined
  }
}

/** Live queue entries sorted by arrival seq; one garbage entry never poisons the rest. */
async function readWaiters(env: NodeJS.ProcessEnv): Promise<IoGateWaiter[]> {
  try {
    const dir = heavyIoQueueDirectory(env)
    const names = await readdir(dir)
    const waiters: IoGateWaiter[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential queue scan is this file's own IO-budget pacing; parallel reads would defeat it.
        const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>
        const pid = typeof parsed.pid === 'number' ? parsed.pid : undefined
        const seq = typeof parsed.seq === 'number' ? parsed.seq : undefined
        // `streams.json` bookkeeping and malformed entries carry no pid+seq.
        if (pid === undefined || seq === undefined) continue
        // Crashed waiter: the queue prunes dead registrations the same way.
        if (!isProcessAlive(pid)) continue
        waiters.push({
          pid,
          seq,
          ...(typeof parsed.registeredAt === 'string' ? { registeredAt: parsed.registeredAt } : {}),
          ...attributionOf(parsed),
        })
      } catch {
        // Skip the broken entry; the rest of the queue still attributes.
      }
    }
    waiters.sort((left, right) => left.seq - right.seq)
    return waiters
  } catch {
    return [] // absent queue directory = nobody waiting (or the gate is off)
  }
}

/**
 * One attribution read — never throws (fail-open): the live holder plus the
 * live waiters, each carrying `sessionId` when the harness side stamped it.
 * @param env - environment supplying the gate path overrides (fixture seam).
 * @returns the attribution; `{ waiters: [] }` when nothing can be read.
 */
export async function readIoGateAttribution(env: NodeJS.ProcessEnv = process.env): Promise<IoGateAttribution> {
  const [holder, waiters] = await Promise.all([readHolder(env), readWaiters(env)])
  return { ...(holder === undefined ? {} : { holder }), waiters }
}
