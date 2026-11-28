// @vitest-environment node
/**
 * 归档托管档 (archive-reliable-managed-1128 子任务B):
 * - B-⑥ session type → 默认档 (human → 非托管, bot-* → 托管), type decides
 *   the DEFAULT only — an explicit override always wins;
 * - B-⑦ bidirectional human override through `POST /managed`, persisted in
 *   `managed.json` and restart-safe (an override that did not survive a new
 *   service instance is a rejection);
 * - B-⑧ `managedOnly` archives refuse non-managed ids (`not-managed`) and an
 *   unreadable mode store fails closed (`managed-state-unreadable`) — while
 *   the four-tuple gate keeps refusing red/UNKNOWN for managed ids too (该拦
 *   的仍要拦), and a plain manual archive still works for a non-managed id
 *   (非托管 = 等人工, not 禁人工);
 * - B-⑩ recovery channel unchanged: the archived session restores through
 *   the same `POST /unarchive` path.
 * @module tests/managed.spec
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { defaultManagedMode, deserializeManaged, managedPath, readManaged, resolveManaged, writeManaged } from '../src/host/managed-store.ts'
import { deserializeLedger } from '../src/host/ledger.ts'
import { createFakeHost, fakeContext, fixtureSources } from './fixtures.ts'

function startServer(routes: WebRoute[]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = routes.find((candidate) => candidate.kind === 'exact' && candidate.path === url.pathname)
      if (route === undefined) {
        res.writeHead(404).end()
        return
      }
      void route.handler(req, res)
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo
      resolve({ server, url: `http://127.0.0.1:${address.port}` })
    })
  })
}

const servers: Server[] = []
afterAll(() => {
  for (const server of servers) server.close()
})

async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

const SID = 'session-managed-1'
const REF = 'content/tech/ai/dsh/tasks.md#managed-task'

/** A green four-tuple service over a fake home (so the managed gate is the only refusal left). */
function greenService(host: ReturnType<typeof createFakeHost>): ArchiveService {
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    verdictSources: fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } }),
  })
}

function greenHost(options: { attention?: Record<string, { class: string }> } = {}): ReturnType<typeof createFakeHost> {
  const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
  if (options.attention !== undefined) {
    writeFileSync(join(host.home, 'session-attention.json'), JSON.stringify({ sessions: options.attention }))
  }
  return host
}

describe('B-⑥ session type → default mode', () => {
  it('human and unrecorded sessions default to non-managed; bot classes default to managed', () => {
    expect(defaultManagedMode('human')).toBe('non-managed')
    expect(defaultManagedMode(undefined)).toBe('non-managed')
    expect(defaultManagedMode('bot-boss')).toBe('managed')
    expect(defaultManagedMode('bot-worker')).toBe('managed')
  })

  it('POST /managed (query) answers the type default until an override exists', async () => {
    const host = greenHost({ attention: { [SID]: { class: 'bot-worker' } } })
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const queried = await post(url, '/api/dsh-session-archive/managed', { ids: [SID] })
    expect(queried.status).toBe(200)
    expect(queried.body.results).toEqual([
      { id: SID, mode: 'managed', source: 'default', sessionType: 'bot-worker' },
    ])

    // An unrecorded session counts human → non-managed (fail-toward-protection).
    const unrecorded = await post(url, '/api/dsh-session-archive/managed', { ids: ['session-nobody'] })
    expect(unrecorded.body.results).toEqual([
      { id: 'session-nobody', mode: 'non-managed', source: 'default', sessionType: 'human' },
    ])
    await service.stop()
  })
})

describe('B-⑦ bidirectional override, persisted', () => {
  it('flips both ways, clears back to default, and survives a service restart', async () => {
    const host = greenHost() // no attention record → human → default non-managed
    const first = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(first))
    servers.push(server)

    // Human default → flip UP to managed.
    const up = await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'managed' })
    expect(up.body.results).toEqual([{ id: SID, mode: 'managed', source: 'override', sessionType: 'human' }])

    // Flip DOWN to non-managed (bidirectional).
    const down = await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'non-managed' })
    expect(down.body.results).toEqual([{ id: SID, mode: 'non-managed', source: 'override', sessionType: 'human' }])

    // Clear → the type default applies again.
    const cleared = await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'default' })
    expect(cleared.body.results).toEqual([{ id: SID, mode: 'non-managed', source: 'default', sessionType: 'human' }])
    await first.stop()

    // 重启不丢：set the override once, then a FRESH service over the SAME
    // home reads it back from disk (an override that vanishes on restart is
    // a rejection).
    await writeManaged(host.home, { version: 1, entries: { [SID]: 'managed' } })
    const second = greenService(host)
    const afterRestart = await second.managedState([SID])
    expect(afterRestart).toEqual([{ id: SID, mode: 'managed', source: 'override', sessionType: 'human' }])
    expect(await readManaged(host.home)).toEqual({ version: 1, entries: { [SID]: 'managed' } })
    await second.stop()
  })

  it('rejects an invalid mode with 400 and writes nothing', async () => {
    const host = greenHost()
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const bad = await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'sometimes' })
    expect(bad.status).toBe(400)
    expect(await readManaged(host.home)).toEqual({ version: 1, entries: {} })
    await service.stop()
  })
})

describe('B-⑧ managedOnly archive gate', () => {
  it('refuses a non-managed id with not-managed and archives it once managed', async () => {
    const host = greenHost() // human default → non-managed
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    // 非托管 → 托管腿跳过（等人工）, nothing written.
    const refused = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual', managedOnly: true })
    expect(refused.body.results).toEqual([
      { id: SID, status: 'skipped', reason: 'not-managed', detail: 'effective mode non-managed (default)' },
    ])
    expect(service.ledgerSnapshot().entries[SID]).toBeUndefined()
    expect(host.registry.archivedSessionIds).toEqual([])

    // Flip to managed → same call archives (green four-tuple), ledger source = managed.
    await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'managed' })
    const archived = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual', managedOnly: true })
    expect(archived.body.results).toEqual([{ id: SID, status: 'ok' }])
    expect(service.ledgerSnapshot().entries[SID]).toEqual(expect.objectContaining({ source: 'managed' }))
    expect(host.registry.archivedSessionIds).toEqual([SID])
    await service.stop()
  })

  it('a plain manual archive still works for a non-managed id (非托管 = 等人工, not 禁人工)', async () => {
    const host = greenHost()
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const manual = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual' })
    expect(manual.body.results).toEqual([{ id: SID, status: 'ok' }])
    expect(service.ledgerSnapshot().entries[SID]).toEqual(expect.objectContaining({ source: 'manual' }))
    await service.stop()
  })

  it('fails closed with managed-state-unreadable when the mode store cannot be read', async () => {
    const host = greenHost()
    // A directory where managed.json belongs: a non-ENOENT read error → null.
    mkdirSync(managedPath(host.home), { recursive: true })
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const refused = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual', managedOnly: true })
    expect(refused.body.results).toEqual([
      { id: SID, status: 'skipped', reason: 'managed-state-unreadable' },
    ])
    expect(service.ledgerSnapshot().entries[SID]).toBeUndefined()
    expect(host.registry.archivedSessionIds).toEqual([])
    await service.stop()
  })

  it('the four-tuple gate still refuses red for a managed id (该拦的仍要拦)', async () => {
    const host = greenHost()
    // FSM active (E8 not done) → red, even though the mode store says managed.
    const service = new ArchiveService(fakeContext(host) as never, {
      dshHome: host.home,
      verdictSources: fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, fsm: { [REF]: { state: 'active', history: [] } } }),
    })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'managed' })
    const refused = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual', managedOnly: true })
    expect(refused.body.results).toEqual([
      { id: SID, status: 'skipped', reason: 'seal-required', seal: expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }) },
    ])
    expect(host.registry.archivedSessionIds).toEqual([])
    await service.stop()
  })
})

describe('B-⑩ recovery channel + ledger vocabulary', () => {
  it('a managed-archived session restores through the same POST /unarchive path', async () => {
    const host = greenHost()
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    await post(url, '/api/dsh-session-archive/managed', { ids: [SID], mode: 'managed' })
    await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual', managedOnly: true })
    expect(host.registry.archivedSessionIds).toEqual([SID])

    const restored = await post(url, '/api/dsh-session-archive/unarchive', { ids: [SID] })
    expect(restored.body.results).toEqual([{ id: SID, status: 'ok' }])
    expect(host.registry.archivedSessionIds).toEqual([])
    await service.stop()
  })

  it('the `managed` ledger source survives a reload (whitelist, downgrade-safe)', () => {
    const raw = JSON.stringify({ version: 1, entries: { [SID]: { archivedAt: 5, source: 'managed' } } })
    expect(deserializeLedger(raw).entries[SID]).toEqual({ archivedAt: 5, source: 'managed' })
  })
})

describe('managed-store unit semantics', () => {
  it('an unreadable document resolves fail-closed non-managed; corrupt JSON starts fresh', async () => {
    expect(resolveManaged(null, SID, 'bot-worker')).toEqual({ mode: 'non-managed', source: 'default' })
    expect(deserializeManaged('not json')).toEqual({ version: 1, entries: {} })
    expect(deserializeManaged(JSON.stringify({ version: 2, entries: { [SID]: 'managed' } }))).toEqual({ version: 1, entries: {} })
    expect(deserializeManaged(JSON.stringify({ version: 1, entries: { [SID]: 'maybe', other: 'managed' } })))
      .toEqual({ version: 1, entries: { other: 'managed' } })
  })

  it('writeManaged round-trips through the atomic writer', async () => {
    const host = greenHost()
    await writeManaged(host.home, { version: 1, entries: { [SID]: 'managed' } })
    expect(await readManaged(host.home)).toEqual({ version: 1, entries: { [SID]: 'managed' } })
  })
})
