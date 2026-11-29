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
import { createFakeHost, fakeEventContext } from './fixtures.ts'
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
})
