/**
 * GET /api/session-dispatch/attention — the read-only id → class face the
 * hover card's session-origin line consumes (hover-sessionclass-1121).
 *
 * Covers the route contract end to end: a real AttentionLedger over an
 * injected extension store answers 200 with the stored map, the route mounts
 * only while an attention service is composed, the method and loopback
 * fences hold, and a ledger failure answers 500 rather than a partial map.
 */
import { describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import {
  AttentionLedger,
  type AttentionRecord,
  type AttentionRegistry,
  type AttentionStore,
} from '../src/host/attention.ts'
import {
  makeAttentionRoute,
  makeDispatchRoutes,
  type DispatchAttentionApi,
} from '../src/host/routes.ts'

/** Minimal req/res doubles (same shape as routes.spec.ts). */
function fakeReq(method: string, opts: { loopback?: boolean; url?: string } = {}): IncomingMessage {
  const stream = Readable.from([Buffer.from('')]) as IncomingMessage
  stream.method = method
  stream.url = opts.url ?? '/api/session-dispatch/attention'
  stream.headers = { host: '127.0.0.1:3080' }
  stream.socket = { remoteAddress: opts.loopback === false ? '203.0.113.7' : '127.0.0.1' } as IncomingMessage['socket']
  return stream
}

interface Captured { status: number; body: unknown }
function fakeRes(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: undefined }
  const res = {
    writeHead(status: number) { captured.status = status; return res },
    end(payload?: string) { if (payload !== undefined) captured.body = JSON.parse(payload) },
  } as unknown as ServerResponse
  return { res, captured }
}

async function run(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void, req: IncomingMessage): Promise<Captured> {
  const { res, captured } = fakeRes()
  await handler(req, res)
  return captured
}

/** Registry double: the seeded members, archive empty (the read face never mutates). */
class SeededRegistry implements AttentionRegistry {
  constructor(private readonly seeded: readonly string[]) {}

  list(): readonly { readonly sessionIds: readonly string[] }[] {
    return [{ sessionIds: this.seeded }]
  }

  get archivedSessionIds(): readonly string[] {
    return []
  }
}

/** In-memory store pre-seeded with records (canonical keys, like the production store). */
class SeededStore implements AttentionStore {
  readonly records = new Map<string, AttentionRecord>()

  constructor(entries: Readonly<Record<string, AttentionRecord>>) {
    for (const [id, record] of Object.entries(entries)) {
      this.records.set(id.startsWith('session-') ? id : `session-${id}`, record)
    }
  }

  async read(ids: readonly string[]): Promise<ReadonlyMap<string, AttentionRecord> | null> {
    const out = new Map<string, AttentionRecord>()
    for (const id of ids) {
      const record = this.records.get(id)
      if (record !== undefined) out.set(id, record)
    }
    return out
  }

  async write(): Promise<void> {
    throw new Error('the read face must not write')
  }
}

function record(sessionClass: AttentionRecord['class'], source: AttentionRecord['source']): AttentionRecord {
  return { class: sessionClass, source, updatedAt: '2026-11-21T00:00:00.000Z' }
}

/** Ledger over a store pre-seeded with records for the given member ids. */
function ledgerFor(sessions: Record<string, AttentionRecord>): AttentionLedger {
  const store = new SeededStore(sessions)
  return new AttentionLedger({
    registry: new SeededRegistry(Object.keys(sessions)),
    store,
    now: () => '2026-10-29T00:00:00.000Z',
  })
}

describe('GET /api/session-dispatch/attention', () => {
  it('answers 200 with the stored id → class map, keys canonical', async () => {
    const ledger = ledgerFor({
      'session-a': record('bot-worker', 'dispatch'),
      'session-b': record('human', 'startup'),
      // The workspace lists the bare spelling; the store resolves both
      // spellings to one canonical record key.
      'bare-c': record('bot-boss', 'first-message'),
    })
    const captured = await run(makeAttentionRoute(ledger).handler!, fakeReq('GET'))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({
      ok: true,
      classes: {
        'session-a': 'bot-worker',
        'session-b': 'human',
        'session-bare-c': 'bot-boss',
      },
    })
  })

  it('answers 200 with an empty map when no member carries a record', async () => {
    const ledger = new AttentionLedger({
      registry: new SeededRegistry([]),
      store: new SeededStore({}),
    })
    const captured = await run(makeAttentionRoute(ledger).handler!, fakeReq('GET'))
    expect(captured.status).toBe(200)
    expect(captured.body).toEqual({ ok: true, classes: {} })
  })

  it('answers 405 for a non-GET method and 403 off the loopback fence', async () => {
    const ledger = ledgerFor({})
    const route = makeAttentionRoute(ledger)
    const post = await run(route.handler!, fakeReq('POST'))
    expect(post.status).toBe(405)
    const offHost = await run(route.handler!, fakeReq('GET', { loopback: false }))
    expect(offHost.status).toBe(403)
  })

  it('answers 500 with the error detail when the ledger read fails', async () => {
    const broken: DispatchAttentionApi = {
      async declare() {},
      async classes() { throw new Error('ledger read failed') },
    }
    const captured = await run(makeAttentionRoute(broken).handler!, fakeReq('GET'))
    expect(captured.status).toBe(500)
    expect(captured.body).toEqual({ ok: false, error: 'ledger read failed' })
  })

  it('mounts the attention route only while an attention service is composed', () => {
    const attention: DispatchAttentionApi = {
      async declare() {},
      async classes() { return {} },
    }
    const paths = (services: { attention?: DispatchAttentionApi }): string[] =>
      makeDispatchRoutes({
        sessions: {
          async create() { return { sessionId: 'session-abc' } },
          async rename() { return {} },
          async prompt() { return { accepted: true } },
          async cancel() { return { accepted: true } },
        },
        workspaces: { get: () => undefined },
        ...(services.attention === undefined ? {} : { attention: services.attention }),
      }).map(route => route.path)
    expect(paths({ attention })).toContain('/api/session-dispatch/attention')
    expect(paths({})).not.toContain('/api/session-dispatch/attention')
  })
})
