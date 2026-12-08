// @vitest-environment node
import { describe, expect, it, afterAll } from 'vitest'
import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AddressInfo } from 'node:net'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService, PlanMismatchError } from '../src/host/janitor.ts'
import { createFakeHost, fakeContext, fakeEventContext, fixtureSources, greenHandoffReader, writeProjcacheSessionFile } from './fixtures.ts'
import { canonicalSessionId } from '../src/host/session-files.ts'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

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

async function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers })
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

async function get(url: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url + path, { headers })
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

function makeService(): ArchiveService {
  const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
  return new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
}

/**
 * A service whose registry already knows session-a's archive stamp, so a delta
 * has a host time to carry (分期③, archive-inventory-refresh-1129). Module
 * scope: it captures nothing from any test.
 */
function makeDeltaService(): { service: ArchiveService; emit: (name: string, payload: { sessionId: string }) => void } {
  const host = createFakeHost({
    feedItems: [{ sessionId: 'session-a', updatedAt: 1 }],
    persistedIds: ['session-a'],
    archivedAtById: { 'session-a': 1_700_000_000_000 },
  })
  const context = fakeEventContext(host)
  return { service: new ArchiveService(context.ctx as never, { dshHome: host.home }), emit: context.emit }
}

describe('route fencing and contracts', () => {
  it('rejects non-loopback sockets with 403', async () => {
    const service = makeService()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    // Same loopback socket but a cross-site marker is still rejected.
    const crossSite = await get(url, '/api/dsh-session-archive/inventory', { 'sec-fetch-site': 'cross-site' })
    expect(crossSite.status).toBe(403)
    // A foreign Host header is rejected even from loopback (raw request:
    // fetch forbids overriding Host).
    const foreignHost = await new Promise<{ status: number }>((resolve, reject) => {
      const target = new URL(url)
      const req = httpRequest({ host: target.hostname, port: target.port, path: '/api/dsh-session-archive/inventory', headers: { host: 'evil.example' } }, (res) => {
        res.resume()
        resolve({ status: res.statusCode ?? 0 })
      })
      req.on('error', reject)
      req.end()
    })
    expect(foreignHost.status).toBe(403)
    const ok = await get(url, '/api/dsh-session-archive/inventory')
    expect(ok.status).toBe(200)
  })

  it('gates mutating routes to POST', async () => {
    const service = makeService()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await fetch(url + '/api/dsh-session-archive/delete')
    expect(response.status).toBe(405)
  })

  it('validates ids and bodies', async () => {
    const service = makeService()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const noIds = await post(url, '/api/dsh-session-archive/archive', { ids: [] })
    expect(noIds.status).toBe(400)
    const badIds = await post(url, '/api/dsh-session-archive/archive', { ids: ['../etc/passwd'] })
    expect(badIds.status).toBe(400)
    const badPreview = await get(url, '/api/dsh-session-archive/preview?id=nope')
    expect(badPreview.status).toBe(400)
  })

  it('answers 409 with the host plan on a delete total mismatch', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 1 },
        { sessionId: 'session-c', updatedAt: 2, parentSessionId: 'session-p' },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await post(url, '/api/dsh-session-archive/delete', { ids: ['session-p'], expectedTotal: 1 })
    expect(response.status).toBe(409)
    expect((response.body as { error: string }).error).toBe('plan-mismatch')
    expect((response.body as { plan: { targets: string[] } }).plan.targets.sort()).toEqual(['session-c', 'session-p'])
  })

  it('accepts bare-uuid ids (the harness native spelling) and canonicalizes them', async () => {
    const bare = '84777561-8adb-452d-a3ac-b25c7e72d36e'
    const host = createFakeHost({
      feedItems: [{ sessionId: bare, updatedAt: 1 }],
      persistedIds: [bare],
      archivedSessionIds: [bare],
      dirs: [bare],
    })
    host.ledger.entries[bare] = { archivedAt: 5, source: 'manual' }
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await post(url, '/api/dsh-session-archive/delete', { ids: [bare], expectedTotal: 1 })
    expect(response.status).toBe(200)
    const body = response.body as { results: { id: string; status: string }[] }
    expect(body.results[0]?.id).toBe(`session-${bare}`)
    expect(body.results[0]?.status).toBe('ok')
    // The archive set (native bare spelling) is cleaned.
    expect(host.registry.state.archivedSessionIds).toEqual([])
  })

  it('rejects path-unsafe ids', async () => {
    const service = makeService()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await post(url, '/api/dsh-session-archive/delete', { ids: ['../../etc/passwd'] })
    expect(response.status).toBe(400)
  })

  it('answers 409 busy while another operation holds the lock', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    // Gate the feed so the first archive stays mid-flight until released.
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ctx = fakeContext(host) as { get(name: string): { list(): Promise<unknown> } }
    const controller = ctx.get('sessionController')
    const originalList = controller.list.bind(controller)
    controller.list = async (...args: unknown[]) => {
      await gate
      return originalList(...(args as []))
    }
    const service = new ArchiveService(ctx as never, { dshHome: host.home })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const first = service.archive(['session-a'], 'manual', undefined, 'manual-test')
    try {
      const busy = await post(url, '/api/dsh-session-archive/archive', { ids: ['session-a'], actor: 'manual-test' })
      expect(busy.status).toBe(409)
    } finally {
      release?.()
      await first
    }
  })

  it('requires an actor on POST /archive and archives with a declared one', async () => {
    // The merged contract runs both gates on POST /archive: the actor must be
    // declared (triclass, 400 without it) and the target must clear the
    // four-tuple seal gate (contract C2), so session-a carries all-green
    // dimension sources here (lamp-wiring-1126 — no transcript involved).
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home, verdictSources: fixtureSources(), handoffReader: greenHandoffReader })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const missing = await post(url, '/api/dsh-session-archive/archive', { ids: ['session-a'] })
    expect(missing.status).toBe(400)
    expect((missing.body as { error: string }).error).toContain('actor is required')

    const declared = await post(url, '/api/dsh-session-archive/archive', { ids: ['session-a'], actor: 'manual-test' })
    expect(declared.status).toBe(200)
    const body = declared.body as { results: { id: string; status: string }[] }
    expect(body.results).toEqual([{ id: 'session-a', status: 'ok' }])
  })

  it('serves the inventory document', async () => {
    const service = makeService()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await get(url, '/api/dsh-session-archive/inventory')
    expect(response.status).toBe(200)
    const body = response.body as { rows: unknown[]; auto: { cycleRunning: boolean } }
    expect(Array.isArray(body.rows)).toBe(true)
    expect(body.auto.cycleRunning).toBe(false)
  })

  it('serves the inventory through the response cache with observable headers', async () => {
    // The archive behind this test must clear the seal gate (contract C2):
    // the REST route always passes a gate object, so session-a carries
    // all-green four-tuple sources exactly like the archive contract test
    // above — without it the gate skips the id (`seal-required`, still HTTP
    // 200) and the refresh would keep serving archived=false.
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home, verdictSources: fixtureSources(), handoffReader: greenHandoffReader })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    // When the first read builds the document
    const first = await fetch(url + '/api/dsh-session-archive/inventory')

    // Then it reports a miss, keeps the wire no-store, and carries a body
    expect(first.headers.get('x-dsh-inventory-cache')).toBe('miss')
    expect(first.headers.get('cache-control')).toBe('no-store')
    const firstBody = await first.text()

    // When the next read lands inside the window
    const second = await fetch(url + '/api/dsh-session-archive/inventory')

    // Then the very same bytes are served from the cache, with an age
    expect(second.headers.get('x-dsh-inventory-cache')).toBe('hit')
    expect(second.headers.get('cache-control')).toBe('no-store')
    expect(Number(second.headers.get('age'))).toBeGreaterThanOrEqual(0)
    expect(await second.text()).toBe(firstBody)

    // When the plugin itself archives a session
    const archived = await post(url, '/api/dsh-session-archive/archive', { ids: ['session-a'], actor: 'manual-test' })
    expect(archived.status).toBe(200)
    // The archive really happened — a gate skip would still answer 200 and
    // leave the refresh serving archived=false below.
    expect((archived.body as { results: { status: string }[] }).results[0]?.status).toBe('ok')

    // Then the next read answers from the retained (pre-mutation) body at
    // once — reads never pay the rebuild inline — flagged `stale`, and the
    // background refresh lands the archive for the read after it
    const third = await fetch(url + '/api/dsh-session-archive/inventory')
    expect(third.headers.get('x-dsh-inventory-cache')).toBe('stale')
    const thirdBody = JSON.parse(await third.text()) as { rows: { archived: boolean }[] }
    expect(thirdBody.rows[0]?.archived).toBe(false)
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    const fourth = await fetch(url + '/api/dsh-session-archive/inventory')
    expect(fourth.headers.get('x-dsh-inventory-cache')).toBe('hit')
    const fourthBody = JSON.parse(await fourth.text()) as { rows: { archived: boolean }[] }
    expect(fourthBody.rows[0]?.archived).toBe(true)
  })

  it('serves a rebuilt document for ?fresh=1 while plain reads keep the window', async () => {
    // Given a window built while the listed session's projcache file carries
    // no title (the panel's untitled-row complaint, #inventory-first-open-1120)
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    writeProjcacheSessionFile(host.home, 'session-a', { createdAt: 1 })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const first = await fetch(url + '/api/dsh-session-archive/inventory')
    expect(first.headers.get('x-dsh-inventory-cache')).toBe('miss')
    const firstBody = JSON.parse(await first.text()) as { rows: { title?: string }[] }
    expect(firstBody.rows[0]?.title).toBeUndefined()

    // When the title lands on disk afterwards
    writeProjcacheSessionFile(host.home, 'session-a', { title: '迟到的标题', createdAt: 1 })

    // Then a plain read still answers with the retained bytes: a landed title
    // is not a mutation, so the window — not the disk — is its freshness
    const plain = await fetch(url + '/api/dsh-session-archive/inventory')
    expect(plain.headers.get('x-dsh-inventory-cache')).toBe('hit')
    const plainBody = JSON.parse(await plain.text()) as { rows: { title?: string }[] }
    expect(plainBody.rows[0]?.title).toBeUndefined()

    // And the panel's explicit refresh waits out a rebuild that sees it
    const fresh = await fetch(url + '/api/dsh-session-archive/inventory?fresh=1')
    expect(fresh.headers.get('x-dsh-inventory-cache')).toBe('miss')
    const freshBody = JSON.parse(await fresh.text()) as { rows: { title?: string }[] }
    expect(freshBody.rows[0]?.title).toBe('迟到的标题')

    // And the window now answers with those rebuilt bytes
    const after = await fetch(url + '/api/dsh-session-archive/inventory')
    expect(after.headers.get('x-dsh-inventory-cache')).toBe('hit')
    const afterBody = JSON.parse(await after.text()) as { rows: { title?: string }[] }
    expect(afterBody.rows[0]?.title).toBe('迟到的标题')
  })
})

describe('PlanMismatchError carries the plan', () => {
  it('exposes the plan for the 409 body', () => {
    const error = new PlanMismatchError({ direct: [], descendants: [], skipped: [], targets: ['session-a'], totalBytes: 0 })
    expect(error.plan.targets).toEqual(['session-a'])
  })
})

describe('route paths are prefixed', () => {
  it('uses the documented API prefix', () => {
    const service = makeService()
    const routes = makeArchiveRoutes(service)
    for (const route of routes) {
      expect(route.path.startsWith('/api/dsh-session-archive/')).toBe(true)
    }
  })
})

/**
 * The panel's change stream (分期②, archive-inventory-refresh-1129): a
 * loopback-fenced Server-Sent Events endpoint that stays silent until an
 * external archive or unarchive actually invalidates the response cache.
 */
describe('the inventory change stream', () => {
  /** Long enough for a loopback write to land, short enough for the suite. */
  function settle(): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, 60) })
  }

  interface EventStream {
    /** Every byte received since the stream opened. */
    read(): string
    /** Abort the request and drop the connection. */
    close(): void
  }

  async function openEvents(url: string): Promise<EventStream> {
    const abort = new AbortController()
    const response = await fetch(`${url}/api/dsh-session-archive/events`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const body = response.body
    if (body === null) {
      abort.abort()
      throw new Error('change stream exposed no body')
    }
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
        }
      } catch {
        // The test aborted the stream; that is its end.
      }
    })()
    return { read: () => buffer, close: () => { abort.abort() } }
  }

  function makeEventService(): { service: ArchiveService; emit: (name: string, payload: { sessionId: string }) => void } {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const context = fakeEventContext(host)
    const service = new ArchiveService(context.ctx as never, { dshHome: host.home })
    return { service, emit: context.emit }
  }

  it('says nothing on connect and announces every external archive', async () => {
    const { service, emit } = makeEventService()
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const stream = await openEvents(url)
    try {
      // No initial frame: the section already loads on mount, so one here
      // would only cost every open a second, redundant read.
      await settle()
      expect(stream.read()).toBe('')

      // When the harness reports a native archive
      emit('workspace/session-archived', { sessionId: 'session-a' })

      // Then the open panel is told the bytes it holds are stale
      await settle()
      expect(stream.read()).toContain('inventory-invalidated')

      // And an unarchive is announced the same way
      emit('workspace/session-unarchiving', { sessionId: 'session-a' })
      await settle()
      expect(stream.read().match(/inventory-invalidated/g)).toHaveLength(2)
    } finally {
      stream.close()
      service.stop()
    }
  })

  it('refuses non-loopback callers and non-GET verbs', async () => {
    const service = makeService()
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      const crossSite = await get(url, '/api/dsh-session-archive/events', { 'sec-fetch-site': 'cross-site' })
      expect(crossSite.status).toBe(403)
      const post = await fetch(url + '/api/dsh-session-archive/events', { method: 'POST' })
      expect(post.status).toBe(405)
    } finally {
      service.stop()
    }
  })

  it('drops a throwing subscriber instead of failing the unarchive path', async () => {
    const { service, emit } = makeEventService()
    await service.start()
    try {
      let broken = 0
      let healthy = 0
      let detached = 0
      service.subscribeArchiveEvents(() => {
        broken += 1
        throw new Error('listener blew up')
      })
      service.subscribeArchiveEvents(() => { healthy += 1 })
      const offDetached = service.subscribeArchiveEvents(() => { detached += 1 })

      emit('workspace/session-archived', { sessionId: 'session-a' })
      expect(broken).toBe(1)
      expect(healthy).toBe(1)
      expect(detached).toBe(1)

      // The broken one is dropped rather than retried, and the healthy ones
      // keep receiving: `session-unarchiving` is dispatched before the
      // registry's write and outside the harness try/catch, so a listener
      // failure must never reach the caller.
      emit('workspace/session-unarchiving', { sessionId: 'session-a' })
      expect(broken).toBe(1)
      expect(healthy).toBe(2)
      expect(detached).toBe(2)

      // The disposer detaches a live subscriber, twice, without harm.
      offDetached()
      offDetached()
      emit('workspace/session-archived', { sessionId: 'session-a' })
      expect(detached).toBe(2)
      expect(healthy).toBe(3)
    } finally {
      service.stop()
    }
  })
})

describe('the archive delta route (分期③ 真·增量刷新)', () => {
  it('answers a caller one step behind with that one change, and everyone else with full', async () => {
    const { service, emit } = makeDeltaService()
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      // The row id a delta must name is the inventory's own spelling, so a
      // panel can find the row it already holds without a lookup table.
      const inventory = await get(url, '/api/dsh-session-archive/inventory')
      const rows = (inventory.body as { rows: { id: string; archived: boolean }[] }).rows
      expect(rows).toHaveLength(1)
      expect(rows[0].archived).toBe(false)
      const rowId = rows[0].id
      expect(rowId).toBe(canonicalSessionId('session-a'))

      // A caller with no revision cannot claim to be current.
      const baseline = await get(url, '/api/dsh-session-archive/patch')
      expect(baseline.status).toBe(200)
      const first = baseline.body as { rev: number; full?: true }
      expect(first.full).toBe(true)

      // With nothing changed, a caller at the current revision is told so.
      const idle = await get(url, `/api/dsh-session-archive/patch?rev=${first.rev}`)
      expect(idle.body).toEqual({ rev: first.rev, patch: [] })

      // When the harness reports a native archive
      emit('workspace/session-archived', { sessionId: 'session-a' })

      // Then the caller one step behind receives exactly that one change,
      // naming the same row the inventory does and carrying the registry's
      // archive stamp (the host time buildInventory would read).
      const delta = await get(url, `/api/dsh-session-archive/patch?rev=${first.rev}`)
      const changed = delta.body as { rev: number; patch: { id: string; archived: boolean; archivedAt?: number }[] }
      expect(changed.rev).toBe(first.rev + 1)
      expect(changed.patch).toHaveLength(1)
      expect(changed.patch[0]).toMatchObject({ id: rowId, archived: true, archivedAt: 1_700_000_000_000 })

      // And a caller that missed a second change is told to take a full
      // inventory instead: two field-level deltas cannot be merged by a side
      // that never saw the first one's row.
      emit('workspace/session-unarchiving', { sessionId: 'session-a' })
      const behind = await get(url, `/api/dsh-session-archive/patch?rev=${first.rev}`)
      expect(behind.body).toEqual({ rev: first.rev + 2, full: true })
    } finally {
      service.stop()
    }
  })

  it('rejects a revision or a caller it cannot place', async () => {
    const service = makeService()
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      // A non-integer revision is a client bug worth naming, not a silent
      // full reload that hides it.
      const junk = await get(url, '/api/dsh-session-archive/patch?rev=abc')
      expect(junk.status).toBe(400)
      const posted = await fetch(url + '/api/dsh-session-archive/patch?rev=1', { method: 'POST' })
      expect(posted.status).toBe(405)
      const crossSite = await get(url, '/api/dsh-session-archive/patch?rev=1', { 'sec-fetch-site': 'cross-site' })
      expect(crossSite.status).toBe(403)
    } finally {
      service.stop()
    }
  })

  it('answers the delta from live state even while the caller holds a pre-change full response', async () => {
    // spec2 主机侧半段（§5.4）：整包与 patch 是两个独立计数器，patch 不得被
    // 「即将被丢弃的整包行」污染。客户端那半段的 rev 裁决随 S2 落地。
    const { service, emit } = makeDeltaService()
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      const baseline = await get(url, '/api/dsh-session-archive/patch')
      const rev = (baseline.body as { rev: number }).rev

      // A full response lands before the change: its rows say "not archived".
      const before = await get(url, '/api/dsh-session-archive/inventory')
      expect((before.body as { rows: { archived: boolean }[] }).rows[0].archived).toBe(false)

      // When a native archive lands after that response was built
      emit('workspace/session-archived', { sessionId: 'session-a' })

      // Then the caller still holding those bytes sees them served stale
      // (they are the pre-change snapshot), not silently rewritten
      const duringResponse = await fetch(url + '/api/dsh-session-archive/inventory')
      expect(duringResponse.status).toBe(200)
      expect(duringResponse.headers.get('x-dsh-inventory-cache')).toBe('stale')
      const duringRows = ((await duringResponse.json()) as { rows: { archived: boolean }[] }).rows
      expect(duringRows[0].archived).toBe(false)

      // And patch answers from the live revision anyway: the stale full
      // response neither masks the change nor drags the revision back.
      const delta = await get(url, `/api/dsh-session-archive/patch?rev=${rev}`)
      const changed = delta.body as { rev: number; patch: { archived: boolean }[] }
      expect(changed.rev).toBe(rev + 1)
      expect(changed.patch).toHaveLength(1)
      expect(changed.patch[0].archived).toBe(true)
    } finally {
      service.stop()
    }
  })

  it('answers the delta without running an inventory pass', async () => {
    const { service, emit } = makeDeltaService()
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      // Nobody has read the inventory, so no pass has run.
      expect(service.inventoryBuilds).toBe(0)

      // When a change lands and a caller asks for it
      emit('workspace/session-archived', { sessionId: 'session-a' })
      const first = await get(url, '/api/dsh-session-archive/patch')
      const rev = (first.body as { rev: number }).rev
      const delta = await get(url, `/api/dsh-session-archive/patch?rev=${rev - 1}`)
      expect((delta.body as { patch: unknown[] }).patch).toHaveLength(1)
      await get(url, `/api/dsh-session-archive/patch?rev=${rev}`)

      // Then the whole exchange built nothing: the delta comes from the
      // in-memory revision, registry stamp and ledger, never from the
      // directory + feed sweep a full row pass costs (design §5.2).
      expect(service.inventoryBuilds).toBe(0)
    } finally {
      service.stop()
    }
  })
})
