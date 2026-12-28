// @vitest-environment node
/**
 * 判据② 沙箱实测 (session-attention-ext-1228): the archive identity gate
 * reading each Session's class off the NATIVE `GET /api/session.query?ids=`
 * row face — the `extensions.attention` record the dispatch writer persists
 * into the session's own `state.json` — instead of the retired
 * `$DSH_HOME/session-attention.json` account.
 *
 * Sandbox discipline: everything here runs against a temp fake DSH home
 * (createFakeHost) and a loopback-only `node:http` face started in this
 * file.⛔ no real m-note workspace, ⛔ no live dsh host, ⛔ nothing outside
 * this process. The production default path is what gets exercised: the
 * ArchiveService is built WITHOUT `identityRows`, so its gate resolves the
 * loopback origin through `ctx.get('webServer')` and fetches for real.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchSessionQueryRows } from '../src/host/archive-verdict.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { ATTENTION_EXTENSION_KEY, mayArchive, readIdentityTable, resolveActorClass } from '../src/host/identity.ts'
import { createFakeHost, fakeContext, fixtureSources, greenHandoffReader, type FakeHost } from './fixtures.ts'

interface SandboxFace {
  readonly origin: string
  /** Ids the face was asked for, one entry per request (proves the reads went over HTTP). */
  readonly requests: string[][]
  setRows(rows: Record<string, string>): void
  setDown(down: boolean): void
  close(): Promise<void>
}

/**
 * A loopback session.query stand-in: answers `?ids=` with the rows it holds,
 * `extensions.attention` carrying the class under the SAME literal key the
 * dispatch writer uses (the business layer owns the key on both sides — no
 * cross-package import, same convention as `handoffState`).
 */
function startSandboxFace(initial: Record<string, string>): Promise<SandboxFace> {
  let rows = initial
  let down = false
  const requests: string[][] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/api/session.query') {
      res.writeHead(404).end()
      return
    }
    const wanted = (url.searchParams.get('ids') ?? '').split(',').filter((id) => id !== '')
    requests.push(wanted)
    if (down) {
      res.writeHead(500).end()
      return
    }
    const payload = {
      ok: true,
      rows: wanted
        .filter((id) => rows[id] !== undefined)
        .map((id) => ({
          id,
          extensions: {
            [ATTENTION_EXTENSION_KEY]: JSON.stringify({ class: rows[id], source: 'dispatch', updatedAt: '2026-12-28T00:00:00.000Z' }),
          },
        })),
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        origin: `http://127.0.0.1:${String(port)}`,
        requests,
        setRows: (next) => { rows = next },
        setDown: (next) => { down = next },
        close: () => new Promise<void>((done) => { server.close(() => { done() }) }),
      })
    })
  })
}

const faces: SandboxFace[] = []
afterAll(async () => {
  for (const face of faces) await face.close()
})

async function sandboxFace(rows: Record<string, string>): Promise<SandboxFace> {
  const face = await startSandboxFace(rows)
  faces.push(face)
  return face
}

/**
 * The ArchiveService wired EXACTLY like production for this gate: no
 * `identityRows` injection, so `identityTable` resolves the loopback origin
 * off `ctx.get('webServer')` and batch-fetches `session.query` itself.
 */
function serviceOn(face: SandboxFace, host: FakeHost): ArchiveService {
  const base = fakeContext(host) as { get(name: string): unknown }
  const ctx = {
    ...base,
    get: (name: string): unknown => (name === 'webServer' ? { getOrigin: () => face.origin } : base.get(name)),
  }
  return new ArchiveService(ctx as never, {
    dshHome: host.home,
    verdictSources: fixtureSources(),
    handoffReader: greenHandoffReader,
  })
}

describe('archive identity gate over the native session.query face (沙箱实测, 判据②)', () => {
  it('the gate decides through real HTTP reads of extensions.attention — boss archives worker, never a human', async () => {
    const face = await sandboxFace({
      'session-boss': 'bot-boss',
      'session-worker': 'bot-worker',
      'session-human': 'human',
    })
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-worker', updatedAt: 1 }, { sessionId: 'session-human', updatedAt: 2 }],
      persistedIds: ['session-worker', 'session-human'],
    })
    const service = serviceOn(face, host)
    await service.start()
    try {
      const allowed = await service.archive(['session-worker'], 'manual', undefined, 'session-boss')
      expect(allowed.results).toEqual([{ id: 'session-worker', status: 'ok' }])

      const denied = await service.archive(['session-human'], 'manual', undefined, 'session-boss')
      expect(denied.results).toEqual([
        { id: 'session-human', status: 'skipped', reason: 'identity-denied', detail: expect.stringContaining('bot-boss cannot archive human') },
      ])

      // Every decision above was fed by real loopback reads of the row face.
      expect(face.requests.length).toBeGreaterThanOrEqual(2)
      expect(face.requests.every((ids) => ids.length > 0)).toBe(true)
      expect(host.registry.archivedSessionIds).toContain('session-worker')
      expect(host.registry.archivedSessionIds).not.toContain('session-human')
    } finally {
      await service.stop()
    }
  })

  it('an unrecorded session actor is denied while a channel actor archives as human (fail-toward-protection)', async () => {
    const face = await sandboxFace({}) // nobody carries a record
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-w2', updatedAt: 1 }], persistedIds: ['session-w2'] })
    const service = serviceOn(face, host)
    await service.start()
    try {
      const denied = await service.archive(['session-w2'], 'manual', undefined, 'session-unknown')
      expect(denied.results[0]).toMatchObject({
        status: 'skipped',
        reason: 'identity-denied',
        detail: expect.stringContaining('unclassified'),
      })

      const allowed = await service.archive(['session-w2'], 'manual', undefined, 'manual')
      expect(allowed.results).toEqual([{ id: 'session-w2', status: 'ok' }])
    } finally {
      await service.stop()
    }
  })

  it('an unreadable face yields an empty table: session actors denied, targets count human', async () => {
    const face = await sandboxFace({ 'session-boss': 'bot-boss', 'session-worker': 'bot-worker' })
    face.setDown(true)
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-worker', updatedAt: 1 }], persistedIds: ['session-worker'] })
    const service = serviceOn(face, host)
    await service.start()
    try {
      // The stored bot-worker class is UNREACHABLE — the gate must not guess
      // it from memory, and must not let a session actor through either.
      const denied = await service.archive(['session-worker'], 'manual', undefined, 'session-boss')
      expect(denied.results[0]).toMatchObject({
        status: 'skipped',
        reason: 'identity-denied',
        detail: expect.stringContaining('unclassified'),
      })
      expect(host.registry.archivedSessionIds).not.toContain('session-worker')

      // A human channel still archives: the target counts human (absent file
      // semantics preserved on the unreadable face).
      face.setDown(false)
      const allowed = await service.archive(['session-worker'], 'manual', undefined, 'manual')
      expect(allowed.results).toEqual([{ id: 'session-worker', status: 'ok' }])
    } finally {
      await service.stop()
    }
  })

  it('managedState answers sessionType from the same face (B-⑦ query leg)', async () => {
    const face = await sandboxFace({ 'session-managed-1': 'bot-worker' })
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-managed-1', updatedAt: 1 }], persistedIds: ['session-managed-1'] })
    const service = serviceOn(face, host)
    await service.start()
    try {
      const rows = await service.managedState(['session-managed-1', 'session-nobody'])
      expect(rows).toEqual([
        { id: 'session-managed-1', mode: 'managed', source: 'default', sessionType: 'bot-worker' },
        { id: 'session-nobody', mode: 'non-managed', source: 'default', sessionType: 'human' },
      ])
      expect(face.requests.length).toBeGreaterThanOrEqual(1)
    } finally {
      await service.stop()
    }
  })
})

describe('fetchSessionQueryRows (the batch reader behind the gate)', () => {
  it('answers rows for every id that has one, keyed as stored', async () => {
    const face = await sandboxFace({ 'session-a': 'bot-worker', 'session-b': 'human' })

    const rows = await fetchSessionQueryRows(face.origin, ['session-a', 'session-b', 'session-ghost'])

    expect(rows).not.toBeNull()
    expect(rows?.map((row) => row.id).sort()).toEqual(['session-a', 'session-b'])
    expect(rows?.find((row) => row.id === 'session-a')?.extensions?.[ATTENTION_EXTENSION_KEY]).toContain('"class":"bot-worker"')
  })

  it('chunks past the ids cap (64 per request) without losing rows', async () => {
    const ids = Array.from({ length: 70 }, (_, index) => `session-${String(index).padStart(3, '0')}`)
    const face = await sandboxFace(Object.fromEntries(ids.map((id) => [id, 'human'])))

    const rows = await fetchSessionQueryRows(face.origin, ids)

    expect(rows).toHaveLength(70)
    expect(face.requests).toHaveLength(2)
    expect(face.requests[0]).toHaveLength(64)
    expect(face.requests[1]).toHaveLength(6)
  })

  it('folds a non-200 face to null (unreadable is the whole batch)', async () => {
    const face = await sandboxFace({ 'session-a': 'bot-worker' })
    face.setDown(true)

    expect(await fetchSessionQueryRows(face.origin, ['session-a'])).toBeNull()
  })

  it('answers an empty list for an empty id list without a request', async () => {
    const face = await sandboxFace({})
    expect(await fetchSessionQueryRows(face.origin, [])).toEqual([])
    expect(face.requests).toHaveLength(0)
  })
})

describe('gate algebra over a face-read table', () => {
  it('resolveActorClass + mayArchive reproduce the triclass table from row-sourced classes', async () => {
    const face = await sandboxFace({
      'session-boss': 'bot-boss',
      'session-worker': 'bot-worker',
      'session-human': 'human',
      'session-legacy': 'bot', // the pre-triclass spelling normalizes on read
    })
    const table = await readIdentityTable(
      (ids) => fetchSessionQueryRows(face.origin, ids),
      ['session-boss', 'session-worker', 'session-human', 'session-legacy', 'session-ghost'],
    )

    expect(resolveActorClass('session-boss', table)).toBe('bot-boss')
    expect(resolveActorClass('manual', table)).toBe('human')
    expect(resolveActorClass('session-ghost', table)).toBeUndefined()
    expect(table.get('session-legacy')).toBe('bot-worker')
    expect(mayArchive('bot-boss', table.get('session-worker') ?? 'human')).toBe(true)
    expect(mayArchive('bot-boss', table.get('session-human') ?? 'bot-worker')).toBe(false)
    expect(mayArchive(undefined, 'human')).toBe(false)
  })
})
