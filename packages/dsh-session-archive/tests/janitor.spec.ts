// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveService, BusyError, PlanMismatchError, type ArchiveServiceOptions } from '../src/host/janitor.ts'
import { writeJsonAtomic } from '../src/host/ledger.ts'
import { fakeContext, fixtureSources, greenHandoffReader, redHandoffReader, writeProjcache, writeProjcacheSessionFile, type FakeHost } from './fixtures.ts'
import { createFakeHost } from './fixtures.ts'

function makeService(host: FakeHost, config: Record<string, unknown> = {}, options: ArchiveServiceOptions = {}): ArchiveService {
  // handoffReader 在 spread 之前：丙裁定下归档腿必读交接两层判据（archive-abort-save-1202），
  // 夹具给 GREEN 让非交接主题的用例照旧走通；单测要覆盖非 GREEN 分支时显式覆盖它。
  const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home, handoffReader: greenHandoffReader, ...options })
  service.applyConfig({ enabled: true, ...config })
  return service
}

function writeSessionDir(host: FakeHost, id: string, size = 64): string {
  const project = join(host.home, 'sessions', '--Users-demo--')
  mkdirSync(project, { recursive: true })
  const dir = join(project, id.startsWith('session-') ? id.slice('session-'.length) : id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.jsonl.zstd'), Buffer.alloc(size, 5))
  return dir
}

/** Seed the on-disk ledger BEFORE the service starts (it loads once). */
async function seedLedger(host: FakeHost, entries: Record<string, { archivedAt: number; source: 'manual' | 'auto' }>): Promise<void> {
  await writeJsonAtomic(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), { version: 1, entries })
}

async function settledService(host: FakeHost, config?: Record<string, unknown>, options?: ArchiveServiceOptions): Promise<ArchiveService> {
  const service = makeService(host, config, options)
  await service.start()
  return service
}

describe('archive / unarchive ledger', () => {
  it('records a reliable archive time and is idempotent on re-archive', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const service = await settledService(host)
    const first = await service.archive(['session-a'], 'manual', undefined, 'manual-test')
    expect(first.results).toEqual([{ id: 'session-a', status: 'ok' }])
    const at1 = service.ledgerSnapshot().entries['session-a']?.archivedAt
    expect(at1).toBeGreaterThan(0)

    const second = await service.archive(['session-a'], 'manual', undefined, 'manual-test')
    expect(second.results).toEqual([{ id: 'session-a', status: 'skipped', reason: 'already-archived' }])
    expect(service.ledgerSnapshot().entries['session-a']?.archivedAt).toBe(at1)
    expect(host.registry.archivedSessionIds).toEqual(['session-a'])
  })

  it('drops the ledger entry on unarchive, so a re-archive restarts the clock', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const service = await settledService(host)
    await service.archive(['session-a'], 'auto', undefined, 'manual-test')
    expect(service.ledgerSnapshot().entries['session-a']).toBeDefined()

    const response = await service.unarchive(['session-a'])
    expect(response.results).toEqual([{ id: 'session-a', status: 'ok' }])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(service.ledgerSnapshot().entries['session-a']).toBeUndefined()

    const again = await service.archive(['session-a'], 'manual', undefined, 'manual-test')
    expect(again.results).toEqual([{ id: 'session-a', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-a']?.archivedAt).toBeGreaterThanOrEqual(0)
  })

  it('skips unarchive for sessions not archived', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }] })
    const service = await settledService(host)
    const response = await service.unarchive(['session-a'])
    expect(response.results).toEqual([{ id: 'session-a', status: 'skipped', reason: 'not-archived' }])
  })

  it('hands the host the feed spelling when the directory disagrees, and the directory spelling only when no feed row exists', async () => {
    // Given a session whose transcript directory carries the legacy bare
    // layout (the fixture strips the prefix production keeps) while the
    // feed — and with it the host — knows the prefixed spelling
    const fed = createFakeHost({
      feedItems: [{ sessionId: 'session-green', updatedAt: 1 }],
      persistedIds: ['session-green'],
      dirs: ['session-green'],
    })
    const fedService = await settledService(fed)

    // When it is archived
    const response = await fedService.archive(['session-green'], 'manual', undefined, 'manual-test')

    // Then the host received the feed's spelling — a full pass harvested
    // native ids from the feed first, and the directory never overrules it
    expect(response.results).toEqual([{ id: 'session-green', status: 'ok' }])
    expect(fed.registry.archivedSessionIds).toEqual(['session-green'])

    // And a session no feed row lists still resolves to its directory
    // spelling (the stored header id `sessionKnown` keys on) — the backstop
    // for a dir-only session, which a full pass could not spell either
    const dirOnly = createFakeHost({ persistedIds: ['bare-uuid'], dirs: ['bare-uuid'] })
    const dirService = await settledService(dirOnly)
    const backstop = await dirService.archive(['session-bare-uuid'], 'manual', undefined, 'manual-test')
    expect(backstop.results).toEqual([{ id: 'session-bare-uuid', status: 'ok' }])
    expect(dirOnly.registry.archivedSessionIds).toEqual(['bare-uuid'])
  })
})

describe('identity gate (triclass decision table)', () => {
  function writeIdentity(host: FakeHost, sessions: Record<string, string>): void {
    writeFileSync(
      join(host.home, 'session-attention.json'),
      JSON.stringify({
        version: 1,
        sessions: Object.fromEntries(Object.entries(sessions).map(([id, cls]) => [id, { class: cls, defaultApplied: true, source: 'dispatch', updatedAt: 't' }])),
      }),
      'utf8',
    )
  }

  it('applies the decision table per id and stamps the actor into the ledger', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-worker', updatedAt: 1 }, { sessionId: 'session-human', updatedAt: 2 }],
      persistedIds: ['session-worker', 'session-human'],
    })
    writeIdentity(host, {
      'session-boss': 'bot-boss',
      'session-worker': 'bot-worker',
      'session-human': 'human',
    })
    const service = await settledService(host)

    // worker -> boss rules: a bot-boss archives its worker and the actor lands in the ledger.
    const allowed = await service.archive(['session-worker'], 'manual', undefined, 'session-boss')
    expect(allowed.results).toEqual([{ id: 'session-worker', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-worker']?.actor).toBe('session-boss')

    // The same boss is refused on a human target — the 13:53 incident shape.
    const denied = await service.archive(['session-human'], 'manual', undefined, 'session-boss')
    expect(denied.results).toEqual([
      { id: 'session-human', status: 'skipped', reason: 'identity-denied', detail: expect.stringContaining('bot-boss cannot archive human') },
    ])
    expect(host.registry.archivedSessionIds).toContain('session-worker')
    expect(host.registry.archivedSessionIds).not.toContain('session-human')
  })

  it('denies an unclassified session actor while a channel actor archives as human', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-w2', updatedAt: 1 }], persistedIds: ['session-w2'] })
    const service = await settledService(host)

    const denied = await service.archive(['session-w2'], 'manual', undefined, 'session-unknown')
    expect(denied.results[0]).toMatchObject({
      status: 'skipped',
      reason: 'identity-denied',
      detail: expect.stringContaining('unclassified'),
    })

    const allowed = await service.archive(['session-w2'], 'manual', undefined, 'manual')
    expect(allowed.results).toEqual([{ id: 'session-w2', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-w2']?.actor).toBe('manual')
  })

  it('operator archives a duty-flagged human target for a boss (scoped exemption, duty-flag-guard-1121 2026-12-14)', async () => {
    // Given a boss actor, a human-class target, and the target's duty flag set,
    // When the batch archive runs the identity gate,
    // Then the duty exemption lets the boss archive the target.
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-human', updatedAt: 1 }],
      persistedIds: ['session-human'],
    })
    writeIdentity(host, {
      'session-boss': 'bot-boss',
      'session-human': 'human',
    })
    writeFileSync(
      join(host.home, 'duty-flags.json'),
      JSON.stringify({ version: 1, flags: { 'session-human': { duty: true, setAt: 't', setBy: 'human' } } }),
      'utf8',
    )
    const service = await settledService(host)

    const allowed = await service.archive(['session-human'], 'manual', undefined, 'session-boss')
    expect(allowed.results).toEqual([{ id: 'session-human', status: 'ok' }])
    expect(host.registry.archivedSessionIds).toContain('session-human')
  })

  it('operator keeps denying an unflagged human target for the same boss', async () => {
    // Given the same boss and human target with no duty flag in the ledger,
    // When the batch archive runs the identity gate,
    // Then the original decision table still denies the archive.
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-human', updatedAt: 1 }],
      persistedIds: ['session-human'],
    })
    writeIdentity(host, {
      'session-boss': 'bot-boss',
      'session-human': 'human',
    })
    const service = await settledService(host)

    const denied = await service.archive(['session-human'], 'manual', undefined, 'session-boss')
    expect(denied.results[0]).toMatchObject({ status: 'skipped', reason: 'identity-denied' })
    expect(host.registry.archivedSessionIds).not.toContain('session-human')
  })
})

describe('physical delete', () => {
  it('removes the directory, archive marker, workspace row, projcache entry, and ledger entry', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-del', updatedAt: 10, cwd: '/Users/demo' }],
      workspaces: [{ id: 'ws-1', path: '/Users/demo', title: 'Demo', sessionIds: ['session-del'] }],
      archivedSessionIds: ['session-del'],
      persistedIds: ['session-del'],
    })
    const dir = writeSessionDir(host, 'session-del')
    writeProjcache(host.home, { 'session-del': { title: 'Doomed', createdAt: 5 } })
    await seedLedger(host, { 'session-del': { archivedAt: 123, source: 'manual' } })
    const service = await settledService(host)

    const response = await service.deleteSessions(['session-del'], { expectedTotal: 1 })
    expect(response.results).toEqual([{ id: 'session-del', status: 'ok' }])
    expect(response.freedBytes).toBe(64)
    expect(existsSync(dir)).toBe(false)
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
    const projcache = JSON.parse((await import('node:fs')).readFileSync(join(host.home, 'storages', 'session_projcache.json'), 'utf8'))
    expect(projcache.tables.sessions['session-del']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-del']).toBeUndefined()
  })

  it('deletes the whole family when the parent is targeted, cascading to sub-sessions', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p' },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    const parentDir = writeSessionDir(host, 'session-p')
    const childDir = writeSessionDir(host, 'session-c')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-p'])
    expect(response.results.map((entry) => entry.id).sort()).toEqual(['session-c', 'session-p'])
    expect(existsSync(parentDir)).toBe(false)
    expect(existsSync(childDir)).toBe(false)
  })

  it('skips running sessions with a reason', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-run', updatedAt: 10, running: true }, { sessionId: 'session-ok', updatedAt: 9 }],
      persistedIds: ['session-run', 'session-ok'],
    })
    writeSessionDir(host, 'session-run')
    const dirOk = writeSessionDir(host, 'session-ok')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-run', 'session-ok'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))
    expect(byId.get('session-run')?.status).toBe('skipped')
    expect(byId.get('session-run')?.reason).toBe('running')
    expect(byId.get('session-ok')?.status).toBe('ok')
    expect(existsSync(dirOk)).toBe(false)
  })

  it('protects the client-declared current session', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-cur', updatedAt: 10 }], persistedIds: ['session-cur'] })
    writeSessionDir(host, 'session-cur')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-cur'], { currentSessionId: 'session-cur' })
    expect(response.results).toEqual([{ id: 'session-cur', status: 'skipped', reason: 'current' }])
  })

  it('protects live (in-use) sessions even when the feed shows them idle', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-live', updatedAt: 10, running: false }],
      persistedIds: ['session-live'],
      liveIds: ['session-live'],
    })
    writeSessionDir(host, 'session-live')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-live'])
    expect(response.results[0]?.status).toBe('skipped')
    expect(response.results[0]?.reason).toBe('attached')
  })

  it('skips the entire family when a descendant is running (no half-deleted families)', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p', running: true },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    const parentDir = writeSessionDir(host, 'session-p')
    const childDir = writeSessionDir(host, 'session-c')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-p'])
    for (const entry of response.results) {
      expect(entry.status).toBe('skipped')
      expect(entry.reason).toBe('family-protected')
    }
    expect(existsSync(parentDir)).toBe(true)
    expect(existsSync(childDir)).toBe(true)
  })

  it('aborts with a plan mismatch when the confirmed total disagrees', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p' },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    writeSessionDir(host, 'session-p')
    writeSessionDir(host, 'session-c')
    const service = await settledService(host)
    await expect(service.deleteSessions(['session-p'], { expectedTotal: 1 })).rejects.toBeInstanceOf(PlanMismatchError)
    // Nothing was deleted.
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('keeps succeeded entries successful when a sibling fails (partial failure)', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 10 }, { sessionId: 'session-b', updatedAt: 9 }],
      persistedIds: ['session-a', 'session-b'],
    })
    writeSessionDir(host, 'session-a')
    const dirB = writeSessionDir(host, 'session-b')
    // Make b's dir undeletable: replace it with a file that fails rm -rf of a dir? Instead make b's storage a symlink escape.
    const { symlinkSync, rmSync } = await import('node:fs')
    rmSync(dirB, { recursive: true })
    const outside = mkdtempSync(join(tmpdir(), 'dsh-session-archive-outside-'))
    symlinkSync(outside, dirB)

    const service = await settledService(host)
    const response = await service.deleteSessions(['session-a', 'session-b'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))
    expect(byId.get('session-a')?.status).toBe('ok')
    expect(byId.get('session-b')?.status).toBe('failed')
    expect(existsSync(join(host.home, 'sessions'))).toBe(true)
  })
})

describe('operation lock', () => {
  it('rejects concurrent mutating operations with BusyError', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 1 }, { sessionId: 'session-b', updatedAt: 2 }],
      persistedIds: ['session-a', 'session-b'],
    })
    const service = await settledService(host)
    // withLock takes the flag synchronously, so the second call fails fast
    // while the first is still in flight.
    const first = service.archive(['session-a'], 'manual', undefined, 'manual-test')
    await expect(service.archive(['session-b'], 'manual', undefined, 'manual-test')).rejects.toBeInstanceOf(BusyError)
    await first
    // After the first completes, the lock is free again.
    const second = await service.archive(['session-b'], 'manual', undefined, 'manual-test')
    expect(second.results).toEqual([{ id: 'session-b', status: 'ok' }])
  })
})

describe('automatic cycles', () => {
  const DAY = 86_400_000

  it('user auto-archives mixed native IDs without touching protected sessions or resetting archive times', async () => {
    // Given: stale sessions use both harness ID spellings, with protected peers.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-03T04:00:00Z'))
    const bare = '550e8400-e29b-41d4-a716-446655440000'
    const canonical = `session-${bare}`
    const host = createFakeHost({
      feedItems: [
        { sessionId: bare, updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-running', updatedAt: Date.now() - 40 * DAY, running: true },
        { sessionId: 'session-current', updatedAt: Date.now() - 40 * DAY },
      ],
      persistedIds: [bare, 'session-stale', 'session-running', 'session-current'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 }, { verdictSources: fixtureSources() })
    try {
      // When: the user runs automatic archiving twice.
      const first = await service.runAutoCycle('archive', 'session-current')
      const archivedAt = service.ledgerSnapshot().entries[canonical]?.archivedAt
      vi.setSystemTime(new Date('2026-10-04T04:00:00Z'))
      const second = await service.runAutoCycle('archive', 'session-current')

      // Then: native IDs are archived, canonical ledger keys remain stable, and protected peers survive.
      expect(first).toMatchObject({ total: 2, ok: 2, skipped: 0, failed: 0 })
      expect(first.entries).toEqual([])
      expect(host.registry.archivedSessionIds.sort()).toEqual([bare, 'session-stale'].sort())
      expect(service.ledgerSnapshot().entries[canonical]).toEqual({ archivedAt, source: 'auto' })
      expect(archivedAt).toBe(new Date('2026-10-03T04:00:00Z').getTime())
      expect(service.ledgerSnapshot().entries[bare]).toBeUndefined()
      expect(second).toMatchObject({ total: 0, ok: 0, failed: 0 })
    } finally {
      service.stop()
      vi.useRealTimers()
    }
  })

  it('auto-archives by last activity and skips running/current sessions', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-run', updatedAt: Date.now() - 40 * DAY, running: true },
        { sessionId: 'session-fresh', updatedAt: Date.now() - 1 * DAY },
      ],
      persistedIds: ['session-stale', 'session-run', 'session-fresh'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 30 }, { verdictSources: fixtureSources() })
    const stats = await service.runAutoCycle('archive', 'session-fresh')
    expect(stats.ok).toBe(1)
    expect(host.registry.archivedSessionIds).toEqual(['session-stale'])
    expect(service.ledgerSnapshot().entries['session-stale']?.source).toBe('auto')
  })

  it('the sweep runs the archive gate too: a red four-tuple id refuses as seal-required (§九③ 补门接口化)', async () => {
    // session-row-build-1202: janitor sweep (source 'auto') now passes the
    // SAME ArchiveGate the manual/managed legs pass — no force, red refuses
    // per id (批内不连坐), green archives exactly as before.
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-red', updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-green', updatedAt: Date.now() - 40 * DAY },
      ],
      persistedIds: ['session-red', 'session-green'],
    })
    const REF = 'content/tech/ai/dsh/tasks.md#sweep-gate-fixture'
    const service = await settledService(
      host,
      { autoArchiveEnabled: true, autoArchiveDays: 7 },
      {
        verdictSources: fixtureSources({
          bindings: { 'session-red': { taskRef: REF, workspaceId: 'ws-1' } }, // session-green: no record → non-task → green
          fsm: { [REF]: { state: 'active', history: [] } }, // E8 red → 4t-red-e8
        }),
      },
    )
    try {
      const stats = await service.runAutoCycle('archive', undefined)
      expect(stats.ok).toBe(1)
      expect(stats.skipped).toBe(1)
      const red = stats.entries.find((entry) => entry.id === 'session-red')
      expect(red).toMatchObject({
        status: 'skipped',
        reason: 'seal-required',
        seal: expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }),
      })
      expect(host.registry.archivedSessionIds).toEqual(['session-green'])
      expect(service.ledgerSnapshot().entries['session-green']?.source).toBe('auto')
      expect(service.ledgerSnapshot().entries['session-red']).toBeUndefined()
    } finally {
      service.stop()
    }
  })

  it('sweep auto 腿同过串行闸（archive-abort-save-1202 ① 丙）：交接非 GREEN → deferred 跳过 + SERIAL-DEFER 留痕', async () => {
    // 验收②「save 未完成 → 自动归档跳过且留痕」的 auto 面：archiveInternal 也读
    // 交接两层判据；非 GREEN = 押后到轮 end 重算（⛔ 不是 seal-required 拒收、
    // 不落台账、registry 零归档），且 console.warn 必出 SERIAL-DEFER 留痕。
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY }],
      persistedIds: ['session-stale'],
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const service = await settledService(
      host,
      { autoArchiveEnabled: true, autoArchiveDays: 7 },
      // 四元组先给绿（无绑定 = 非任务 → 绿），红只来自交接两层判据：
      // 这样 deferred 才是串行闸的读数，而不是四元组 seal gate 的回执。
      { handoffReader: redHandoffReader, verdictSources: fixtureSources({ bindings: {}, fsm: {} }) },
    )
    try {
      const stats = await service.runAutoCycle('archive', undefined)
      expect(stats.ok).toBe(0)
      expect(stats.skipped).toBe(1)
      expect(stats.entries.find((entry) => entry.id === 'session-stale')).toMatchObject({
        status: 'skipped',
        reason: 'deferred',
        detail: expect.stringContaining('handoff-RED'),
      })
      expect(host.registry.archivedSessionIds).toEqual([])
      expect(service.ledgerSnapshot().entries['session-stale']).toBeUndefined()
      const deferLogs = warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('SERIAL-DEFER'))
      expect(deferLogs).toEqual([
        expect.stringContaining('id=session-stale source=auto handoff-RED（交接两层判据非 GREEN：排到轮 end 重算）'),
      ])
    } finally {
      warn.mockRestore()
      service.stop()
    }
  })

  it('auto-deletes only expired known-time archives and never a session archived in the same cycle', async () => {
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-expired', updatedAt: now - 10 * DAY },
        { sessionId: 'session-justarchived', updatedAt: now - 10 * DAY },
        { sessionId: 'session-unknown', updatedAt: now - 10 * DAY },
      ],
      persistedIds: ['session-expired', 'session-justarchived', 'session-unknown'],
      archivedSessionIds: ['session-expired', 'session-justarchived', 'session-unknown'],
    })
    const dir = writeSessionDir(host, 'session-expired')
    writeSessionDir(host, 'session-justarchived')
    // Seed BEFORE the service starts: the ledger loads once at boot.
    await seedLedger(host, {
      'session-expired': { archivedAt: now - 10 * DAY, source: 'manual' },
      'session-justarchived': { archivedAt: now, source: 'auto' },
    })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7 })
    // session-unknown has NO ledger entry (historical, unknown archive time).

    const stats = await service.runAutoCycle('delete')
    expect(stats.ok).toBe(1)
    expect(existsSync(dir)).toBe(false)
    // Unknown archive time survives auto-delete.
    expect(host.registry.archivedSessionIds.sort()).toEqual(['session-justarchived', 'session-unknown'])
  })

  it('preview counts candidates without modifying anything', async () => {
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale', updatedAt: now - 40 * DAY }],
      persistedIds: ['session-stale'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 30, autoDeleteEnabled: true })
    const preview = await service.autoPreview()
    expect(preview.archiveCandidates.map((entry) => entry.id)).toEqual(['session-stale'])
    expect(preview.deleteCandidates).toEqual([])
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('auto-delete honors family protection', async () => {
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: now - 10 * DAY },
        { sessionId: 'session-c', updatedAt: now - 10 * DAY, parentSessionId: 'session-p', running: true },
      ],
      persistedIds: ['session-p', 'session-c'],
      archivedSessionIds: ['session-p'],
    })
    writeSessionDir(host, 'session-p')
    await seedLedger(host, { 'session-p': { archivedAt: now - 10 * DAY, source: 'manual' } })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7 })
    const stats = await service.runAutoCycle('delete')
    expect(stats.ok).toBe(0)
    expect(stats.skipped).toBeGreaterThanOrEqual(2)
  })
})

describe('preview', () => {
  it('returns basic info plus a tolerant message excerpt and survives inspect failures', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 777, cwd: '/x' }, { sessionId: 'session-broken', updatedAt: 1 }],
      persistedIds: ['session-a', 'session-broken'],
      brokenIds: ['session-broken'],
    })
    writeSessionDir(host, 'session-a', 256)
    const service = await settledService(host)
    const preview = await service.preview('session-a')
    expect(preview.id).toBe('session-a')
    expect(preview.messageCount).toBe(2)
    expect(preview.excerpt).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'world' },
    ])
    const broken = await service.preview('session-broken')
    expect(broken.messageCount).toBe(0)
    await expect(service.preview('session-missing')).rejects.toThrow('session not found')
  })
})
describe('host-stamped archive times (archive-at-host-time-1114)', () => {
  it('operator sees the retention countdown run from the host stamp with no ledger write', async () => {
    // Given a sidebar-archived session the host stamped eight days ago (no ledger entry)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-09T04:00:00Z'))
    try {
      const host = createFakeHost({
        feedItems: [{ sessionId: 'session-sidebar', updatedAt: 1 }],
        persistedIds: ['session-sidebar'],
        archivedSessionIds: ['session-sidebar'],
        archivedAtById: { 'session-sidebar': new Date('2026-10-01T04:00:00Z').getTime() },
      })
      const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7 })

      // When the operator previews the delete policy
      const preview = await service.autoPreview()

      // Then the host-stamped age (8 days > 7-day retention) puts it in the delete set…
      expect(preview.deleteCandidates.map((entry) => entry.id)).toContain('session-sidebar')
      // …and no observed entry was ever invented for it
      expect(service.ledgerSnapshot().entries['session-sidebar']).toBeUndefined()
      service.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator sees an unknown-time archive stay outside auto-delete when neither host nor ledger knows the time', async () => {
    // Given an archived session with neither a host stamp nor a ledger entry
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-unknown', updatedAt: 1 }],
      persistedIds: ['session-unknown'],
      archivedSessionIds: ['session-unknown'],
    })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7 })

    // Then the preview plans nothing and writes nothing — fail-open, never fabricated
    const preview = await service.autoPreview()
    expect(preview.deleteCandidates).toEqual([])
    expect(service.ledgerSnapshot().entries['session-unknown']).toBeUndefined()
    service.stop()
  })
})

describe('title memo invalidation (archive-title-memo-1116 扩面判据)', () => {
  it('operator sees a late-landing title after the invalidation notification, never before', async () => {
    // Given a listed session whose per-session projcache file carries no title yet
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-late', updatedAt: 10 }],
      dirs: ['session-late'],
    })
    writeProjcacheSessionFile(host.home, 'session-late', { createdAt: 1 })
    const service = await settledService(host)
    const first = await service.inventory()
    expect(first.rows.find(row => row.id === 'session-late')?.title).toBeUndefined()
    expect(first.rows.find(row => row.id === 'session-late')?.issues).toContain('no-title')

    // When the title lands on disk
    writeProjcacheSessionFile(host.home, 'session-late', { title: '迟到的标题', createdAt: 1 })

    // Then a pass that was never told to invalidate still answers from the
    // file memo — this pins the bug itself, so the final assertion cannot
    // pass on a memo that never cached anything.
    const stillStale = await service.inventory()
    expect(stillStale.rows.find(row => row.id === 'session-late')?.title).toBeUndefined()

    // When the invalidation notification fires — a locked operation releasing
    // rides the same channel (方向③ 复用 SWR 失效通知); archiving an unknown
    // id is a pure no-op that still trips it
    const noop = await service.archive(['session-ghost'], 'manual')
    expect(noop.results).toEqual([{ id: 'session-ghost', status: 'skipped', reason: 'not-found' }])

    // Then the next pass re-reads the file and shows the landed title
    const second = await service.inventory()
    expect(second.rows.find(row => row.id === 'session-late')?.title).toBe('迟到的标题')
    expect(second.rows.find(row => row.id === 'session-late')?.issues).not.toContain('no-title')
  })
})

describe('turn-end net-bottom honors persisted ARCHIVE-HELD intents (archive-held-race-1214)', () => {
  /** 轮 end 放行是私有腿（seal-state 订阅的回调）；单测直调该腿，订阅接线归 seal-state.spec。 */
  function releaseTurnEnd(service: ArchiveService, id: string): Promise<void> {
    return (service as unknown as { releaseDeferred(id: string): Promise<void> }).releaseDeferred(id)
  }

  /** 一条被重绑的记录（非 done），可带/不带持久化押后意图。 */
  function writeReboundFsm(host: FakeHost, held: unknown[]): void {
    const taskRef = 'content/tech/ai/dsh/tasks.md#archive-held-race-1214'
    writeFileSync(join(host.home, 'task-fsm-state.json'), JSON.stringify({
      version: 1,
      scopes: {},
      tasks: {
        [taskRef]: {
          version: 1,
          taskRef,
          scope: 'content/tech/ai/dsh',
          state: 'active',
          queue: 'none',
          title: 'held-race',
          attempts: { redisp: 0, autofix: 0 },
          history: [{ event: 'E1', from: 'backlog', to: 'active', at: '2026-12-14T00:00:00.000Z' }],
          session: { id: 'session-other', mode: 'active', reason: '' },
          ...(held.length > 0 ? { heldArchive: held } : {}),
        },
      },
    }))
  }

  /** bot-worker 默认托管（defaultManagedMode 类别兜底）；无此行 = 查无记录按 human → non-managed 跳过。 */
  function writeBotAttention(host: FakeHost): void {
    writeFileSync(join(host.home, 'session-attention.json'), JSON.stringify({ sessions: { 'session-held': { class: 'bot-worker' } } }))
  }

  it('operator turn-end backfill archives a rebound record from its persisted held intent (archive-held-race-1214)', async () => {
    // Given a rebound (non-done) FSM record whose persisted hold intent names session-held,
    // When the turn-end backfill runs for that session,
    // Then the session lands in the archive set with a via=held net receipt.
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-held', updatedAt: Date.now() },
        { sessionId: 'session-plain', updatedAt: Date.now() },
      ],
      persistedIds: ['session-held', 'session-plain'],
    })
    writeBotAttention(host)
    writeReboundFsm(host, [{ sessionId: 'session-held', at: '2026-12-14T00:00:01.000Z' }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) // test-standards-allow: SERIAL-NET 留痕即被测域状态，控制台是唯一观测面
    // 四元组注入空表：session-held 未绑 → non-task → green（真读面在 FakeHome 必
    // 4t-unreadable-contract，夹具走 fixtureSources 同 ③ 补门接口化测口径）。
    const service = await settledService(host, {}, { verdictSources: fixtureSources({ bindings: {}, fsm: {} }) })
    try {
      await releaseTurnEnd(service, 'session-held')
      expect(host.registry.archivedSessionIds).toContain('session-held')
      expect(service.ledgerSnapshot().entries['session-held']?.archivedAt).toBeGreaterThan(0)
      const net = warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('SERIAL-NET'))
      expect(net).toEqual([expect.stringContaining('id=session-held via=held')])

      // 反例：无 done 行、无意图的会话在轮 end 不被动（网底不越权扩面）。
      await releaseTurnEnd(service, 'session-plain')
      expect(host.registry.archivedSessionIds).not.toContain('session-plain')
    } finally {
      warn.mockRestore()
      service.stop()
    }
  })

  it('operator turn-end backfill short-circuits a held intent already settled in the ledger (archive-held-race-1214)', async () => {
    // Given a held intent whose session already sits in the archive ledger,
    // When the turn-end backfill runs for that session,
    // Then no net receipt is written and the ledger entry stays untouched.
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-held', updatedAt: Date.now() }],
      persistedIds: ['session-held'],
    })
    await seedLedger(host, { 'session-held': { archivedAt: Date.now(), source: 'manual' } })
    writeBotAttention(host)
    writeReboundFsm(host, [{ sessionId: 'session-held', at: '2026-12-14T00:00:01.000Z' }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) // test-standards-allow: SERIAL-NET 留痕即被测域状态，控制台是唯一观测面
    const service = await settledService(host)
    try {
      await releaseTurnEnd(service, 'session-held')
      // 台账早退在前：零归档动作、零 SERIAL-NET 留痕（sticky 意图永不重复付费）。
      const net = warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('SERIAL-NET'))
      expect(net).toEqual([])
      expect(service.ledgerSnapshot().entries['session-held']?.archivedAt).toBeGreaterThan(0)
    } finally {
      warn.mockRestore()
      service.stop()
    }
  })
})
