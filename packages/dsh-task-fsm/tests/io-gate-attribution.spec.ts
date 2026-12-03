/**
 * IO 归因透传 fixture (session-row-build-1202 面⑥, design §七): the
 * heavy-io-gate holder/waiter `sessionId` reads through
 * `readIoGateAttribution` and rides GET `/api/task-fsm/state` — the channel
 * the harness row renderer already polls (fsm-freeze.ts 30s 全量) — so 进闸
 * 持锁 (淡红) / 闸排队 (淡黄) 底色 attribution needs no per-row API and no
 * new poll (⛔ 不加逐行侧信道). Fail-open is the contract: an absent or
 * garbage gate state answers `{ waiters: [] }` and never fails the route
 * (底色缺位 = 无色不装懂).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeTaskFsmRoutes } from '../src/host/routes.ts'
import { FsmStore } from '../src/host/store.ts'
import { heavyIoLockDirectory, heavyIoQueueDirectory, readIoGateAttribution } from '../src/host/io-gate.ts'

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'fsm-io-gate-'))
}

function gateEnv(lock: string, queue?: string): NodeJS.ProcessEnv {
  return queue === undefined ? { DSH_HEAVY_IO_LOCK_DIR: lock } : { DSH_HEAVY_IO_LOCK_DIR: lock, DSH_HEAVY_IO_QUEUE_DIR: queue }
}

function seedGate(dir: string): { lock: string; queue: string } {
  const lock = join(dir, 'gate.lock')
  const queue = `${lock}.queue`
  mkdirSync(lock, { recursive: true })
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({
    pid: process.pid,
    startedAt: '2026-12-03T00:00:00.000Z',
    command: 'tsx scripts/build.ts',
    sessionId: 'session-holder',
  }))
  // Arrival order: seq 1 first — the reader must sort, not readdir-order.
  writeFileSync(join(queue, 'e2.json'), JSON.stringify({
    entryId: 'e2', streamId: 'stream-a', pid: process.pid, seq: 2,
    registeredAt: '2026-12-03T00:01:00.000Z', command: 'pnpm test', sessionId: 'session-wait-2',
  }))
  writeFileSync(join(queue, 'e1.json'), JSON.stringify({
    entryId: 'e1', streamId: 'stream-b', pid: process.pid, seq: 1,
    registeredAt: '2026-12-03T00:00:30.000Z', sessionId: 'session-wait-1',
  }))
  // Rotation bookkeeping — NOT a waiter (no pid+seq shape).
  writeFileSync(join(queue, 'streams.json'), JSON.stringify({ 'stream-a': 1796240745985 }))
  return { lock, queue }
}

interface FakeRes {
  status: number
  body: string
  writeHead(status: number, headers?: Record<string, string>): void
  end(body?: string | Buffer): void
}

function fakeRes(): FakeRes {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      if (body !== undefined) this.body = body.toString()
    },
  }
}

function get(url: string): IncomingMessage {
  return Object.assign(Readable.from([]), {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

type Route = ReturnType<typeof makeTaskFsmRoutes>[number]

function stateRoute(store: FsmStore, dshHome: string): Route {
  const routes = makeTaskFsmRoutes({ store, dshHome, maxRedisp: 3, freezeEnabled: true })
  const route = routes.find((candidate) => candidate.path === '/api/task-fsm/state')
  if (route === undefined) throw new Error('route missing: /api/task-fsm/state')
  return route
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('readIoGateAttribution (透传 holder/waiter sessionId)', () => {
  it('reads the live holder and the waiters in arrival order, carrying sessionId through', async () => {
    const dir = scratch()
    try {
      const { lock, queue } = seedGate(dir)
      const attribution = await readIoGateAttribution(gateEnv(lock, queue))
      expect(attribution.holder).toMatchObject({ pid: process.pid, sessionId: 'session-holder' })
      expect(attribution.holder?.startedAt).toBe('2026-12-03T00:00:00.000Z')
      expect(attribution.waiters.map((waiter) => waiter.sessionId)).toEqual(['session-wait-1', 'session-wait-2'])
      expect(attribution.waiters.map((waiter) => waiter.seq)).toEqual([1, 2])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fail-open: absent, garbage and sessionId-less state all degrade to empty/no attribution', async () => {
    const dir = scratch()
    try {
      // Absent lock + queue directories → nobody waiting, no holder.
      const absent = await readIoGateAttribution(gateEnv(join(dir, 'no-lock'), join(dir, 'no-queue')))
      expect(absent).toEqual({ waiters: [] })

      // Garbage owner + a waiter without pid/seq (e.g. bookkeeping) → empty.
      const lock = join(dir, 'garbage.lock')
      const queue = `${lock}.queue`
      mkdirSync(lock, { recursive: true })
      mkdirSync(queue, { recursive: true })
      writeFileSync(join(lock, 'owner.json'), 'not json{{')
      writeFileSync(join(queue, 'broken.json'), '{')
      writeFileSync(join(queue, 'shapeless.json'), JSON.stringify({ hello: 'world' }))
      const garbage = await readIoGateAttribution(gateEnv(lock, queue))
      expect(garbage).toEqual({ waiters: [] })

      // A live holder WITHOUT the 面③ sessionId still reports the hold
      // (attribution absent = no color, but the holder itself is real).
      writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: 't', command: 'build' }))
      const bare = await readIoGateAttribution(gateEnv(lock, queue))
      expect(bare.holder).toMatchObject({ pid: process.pid })
      expect(bare.holder?.sessionId).toBeUndefined()
      expect(bare.waiters).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('path resolution mirrors the gate: env override wins, defaults derive from it', () => {
    expect(heavyIoLockDirectory(gateEnv('X:/lock', 'X:/queue'))).toBe('X:/lock')
    expect(heavyIoQueueDirectory(gateEnv('X:/lock', 'X:/queue'))).toBe('X:/queue')
    // No queue override → sibling of the lock (heavy-io-queue 同规则).
    expect(heavyIoQueueDirectory(gateEnv('X:/lock', undefined))).toBe('X:/lock.queue')
  })
})

describe('GET /api/task-fsm/state carries ioGate (既有轮询通道, 零新增侧信道)', () => {
  it('answers file + ioGate attribution in one response', async () => {
    const dir = scratch()
    try {
      const { lock, queue } = seedGate(dir)
      vi.stubEnv('DSH_HEAVY_IO_LOCK_DIR', lock)
      vi.stubEnv('DSH_HEAVY_IO_QUEUE_DIR', queue)
      const store = new FsmStore(join(dir, 'task-fsm-state.json'))
      const res = fakeRes()
      await stateRoute(store, dir).handler(get('/api/task-fsm/state'), res as unknown as ServerResponse)
      const body = JSON.parse(res.body) as {
        ok?: boolean
        file?: { tasks?: Record<string, unknown> }
        ioGate?: { holder?: { sessionId?: string; pid?: number }; waiters?: { sessionId?: string }[] }
      }
      expect(res.status).toBe(200)
      expect(body.ok).toBe(true)
      expect(body.file?.tasks).toEqual({}) // the machine-authority face is unchanged
      expect(body.ioGate?.holder).toMatchObject({ pid: process.pid, sessionId: 'session-holder' })
      expect(body.ioGate?.waiters?.map((waiter) => waiter.sessionId)).toEqual(['session-wait-1', 'session-wait-2'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fail-open on the route too: unreadable gate state still answers 200 with an empty attribution', async () => {
    const dir = scratch()
    try {
      vi.stubEnv('DSH_HEAVY_IO_LOCK_DIR', join(dir, 'no-lock'))
      vi.stubEnv('DSH_HEAVY_IO_QUEUE_DIR', join(dir, 'no-queue'))
      const store = new FsmStore(join(dir, 'task-fsm-state.json'))
      const res = fakeRes()
      await stateRoute(store, dir).handler(get('/api/task-fsm/state'), res as unknown as ServerResponse)
      const body = JSON.parse(res.body) as { ok?: boolean; ioGate?: { waiters?: unknown[] } }
      expect(res.status).toBe(200)
      expect(body.ok).toBe(true)
      expect(body.ioGate).toEqual({ waiters: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
