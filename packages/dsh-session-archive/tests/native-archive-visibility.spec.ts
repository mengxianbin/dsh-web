// @vitest-environment node
/**
 * 沙箱集成用例 (spec②, archive-inventory-refresh-1129): a session archived
 * through the harness's own registry channel — never this plugin's `/archive`
 * route — reaches the panel's next read over the real HTTP surface.
 *
 * ⛔ Every archive here happens against a throwaway `mkdtemp` dshHome under the
 * OS temp dir (`createFakeHost`). Touching a real workspace's session
 * lifecycle is forbidden — AGENTS「DSH 专有规则」节, the 2026-10-24 misarchive
 * incident — so no test in this file can reach m-note.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { createArchiveStore } from '../src/client/archive-store.ts'
import { createFakeHost, fakeEventContext } from './fixtures.ts'
import type { InventoryView } from '../src/core/types.ts'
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

interface Reading {
  status: number
  cache: string | null
  archived: boolean | undefined
}

/** One panel read: `fresh` issues the `?fresh=1` the auto-reload sends. */
async function read(url: string, fresh = false): Promise<Reading> {
  const response = await fetch(`${url}/api/dsh-session-archive/inventory${fresh ? '?fresh=1' : ''}`)
  const body = await response.json() as { rows?: { archived?: boolean }[] }
  return {
    status: response.status,
    cache: response.headers.get('x-dsh-inventory-cache'),
    archived: body.rows?.[0]?.archived,
  }
}

/** One panel delta request; `rev` omitted is the no-baseline first ask. */
async function askPatch(url: string, rev?: number): Promise<{ rev: number; patch?: { id: string; archived: boolean }[]; full?: true }> {
  const response = await fetch(`${url}/api/dsh-session-archive/patch${rev === undefined ? '' : `?rev=${rev}`}`)
  expect(response.status).toBe(200)
  return await response.json() as { rev: number; patch?: { id: string; archived: boolean }[]; full?: true }
}

describe('a native archive reaches the panel inside a sandbox workspace', () => {
  it('answers the panel\'s next read with archived=true after the harness event', async () => {
    // Given a sandbox dshHome whose one session is still active, and a panel
    // that has already read a snapshot saying so
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 1 }],
      persistedIds: ['session-a'],
    })
    const { ctx, emit } = fakeEventContext(host)
    const service = new ArchiveService(ctx as never, { dshHome: host.home })
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      const before = await read(url)
      expect(before.status).toBe(200)
      expect(before.archived).toBe(false)

      // When the harness archives it through its own registry channel — the
      // plugin's /archive route is never called — and then dispatches
      // workspace/session-archived, as it does after its durable write
      await host.registry.archiveSession('session-a')
      emit('workspace/session-archived', { sessionId: 'session-a' })

      // Then the retained bytes still answer once, flagged stale: that
      // reading is exactly why the panel's auto-reload asks for ?fresh=1
      // instead of repeating the plain read it makes on mount
      const retained = await read(url)
      expect(retained.status).toBe(200)
      expect(retained.cache).toBe('stale')
      expect(retained.archived).toBe(false)

      // And the read the panel issues next carries the archive
      const fresh = await read(url, true)
      expect(fresh.status).toBe(200)
      expect(fresh.cache).not.toBe('stale')
      expect(fresh.archived).toBe(true)
    } finally {
      service.stop()
    }
  })

  it('answers a delta for that archive and flips that one row with no second pass (spec5)', async () => {
    // Given a sandbox holding two sessions, and a panel that has read one
    // snapshot of both — exactly one whole pass, counted below
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-a', updatedAt: 1 },
        { sessionId: 'session-b', updatedAt: 2 },
      ],
      persistedIds: ['session-a', 'session-b'],
    })
    const { ctx, emit } = fakeEventContext(host)
    const service = new ArchiveService(ctx as never, { dshHome: host.home })
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    try {
      const response = await fetch(`${url}/api/dsh-session-archive/inventory`)
      expect(response.status).toBe(200)
      const snapshot = await response.json() as InventoryView
      expect(snapshot.rows).toHaveLength(2)
      // The whole response carries the revision it was built as of (§5.4)
      expect(typeof snapshot.rev).toBe('number')
      expect(service.inventoryBuilds).toBe(1)

      // The panel holds that revision as its baseline
      const baseline = await askPatch(url)
      expect(baseline.full).toBe(true)
      expect(baseline.rev).toBe(snapshot.rev)
      const store = createArchiveStore().create()
      store.actions.setInventory(snapshot)

      // When the harness archives ONE of them through its own registry channel
      // — the plugin's /archive route is never called
      await host.registry.archiveSession('session-a')
      emit('workspace/session-archived', { sessionId: 'session-a' })

      // Then the delta names exactly that one change
      const delta = await askPatch(url, baseline.rev)
      expect(delta.patch).toHaveLength(1)
      expect(delta.patch?.[0]?.id).toBe('session-a')
      expect(delta.patch?.[0]?.archived).toBe(true)

      // And applying it flips that row alone; the other keeps its state and
      // the view state the panel holds travels with the revision
      store.actions.applyPatch(delta.patch ?? [], delta.rev)
      const rows = store.getSnapshot().inventory?.rows ?? []
      expect(rows.find((row) => row.id === 'session-a')?.archived).toBe(true)
      expect(rows.find((row) => row.id === 'session-b')?.archived).toBe(false)
      expect(store.getSnapshot().inventory?.rev).toBe(delta.rev)

      // Crucially, the whole exchange ran no second inventory pass: the delta
      // came from the revision, registry stamp and ledger alone (design §5.2)
      expect(service.inventoryBuilds).toBe(1)
    } finally {
      service.stop()
    }
  })
})
