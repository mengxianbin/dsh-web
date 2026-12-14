// @vitest-environment node
/**
 * Half-state reconciliation + heal leg (archive-leg-auth401-1129 收窄版分期 3):
 * - the read-only对账 answers "FSM = done AND session not archived" from the
 *   task-fsm state file classified through the same targeted state `/archive`
 *   decides from (构造半态 → 报出；正常态 → 零误报);
 * - a vanished session is reported as `session-gone` (loud accounting, never
 *   a fabricated archive row);
 * - `POST /half-states/heal` defaults to a dry run, refuses `apply` without
 *   explicit ids/taskRefs, never carries `force`, and intersects its selection
 *   with the CURRENT half-state rows so an archived/gone id can never be
 *   selected (clean state → `nothing-to-heal`);
 * - a real heal runs the same identity + managed + seal gates as the FSM
 *   archive leg (ledger source stays `managed`, an `override` body field is
 *   ignored — this route can never force).
 * @module tests/half-states.spec
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { classifyHalfStates, parseFsmArchiveIntents, parseFsmDoneRows, readFsmArchiveIntents, readFsmDoneRows } from '../src/host/reconcile.ts'
import { createFakeHost, fakeContext, fixtureSources, greenHandoffReader, type FakeHost } from './fixtures.ts'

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

async function get(url: string, path: string): Promise<{ status: number; body: any }> {
  const response = await fetch(url + path)
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

const REF_OPEN = 'content/tech/ai/dsh/tasks.md#half-open'
const REF_OK = 'content/tech/ai/dsh/tasks.md#done-archived'
const REF_GONE = 'content/tech/ai/dsh/tasks.md#done-gone'
const REF_NOSESS = 'content/tech/ai/dsh/tasks.md#done-nosession'
const REF_ACTIVE = 'content/tech/ai/dsh/tasks.md#active-row'
const OPEN = 'session-half'
const ARCHIVED = 'session-archived'
const GONE = 'session-gone'

function e8History(at: string): unknown[] {
  return [
    { event: 'E1', from: 'backlog', to: 'active', at: '2026-11-29T00:00:00.000Z' },
    { event: 'E8', from: 'active', to: 'done', at },
  ]
}

/** The fixture FSM document: 4 done records + 1 active row. */
function fsmDoc(): Record<string, unknown> {
  return {
    version: 1,
    tasks: {
      [REF_ACTIVE]: { state: 'active', session: { id: 'session-active' }, history: [] },
      [REF_NOSESS]: { state: 'done', title: 'no session id', session: { id: '' }, history: e8History('2026-11-29T01:00:00.000Z') },
      [REF_GONE]: { state: 'done', title: 'vanished session', session: { id: GONE }, history: e8History('2026-11-29T02:00:00.000Z') },
      [REF_OK]: { state: 'done', title: 'already archived', session: { id: ARCHIVED }, history: e8History('2026-11-29T03:00:00.000Z') },
      [REF_OPEN]: { state: 'done', title: 'half fixture', session: { id: OPEN }, history: e8History('2026-11-29T04:48:01.000Z') },
    },
  }
}

/**
 * A host where `session-half` exists but is NOT archived (the half-state),
 * `session-archived` is in the archive set (normal state), and `session-gone`
 * answers to nothing (vanished).
 */
function halfHost(): FakeHost {
  return createFakeHost({
    feedItems: [
      { sessionId: OPEN, updatedAt: 1 },
      { sessionId: ARCHIVED, updatedAt: 1 },
    ],
    persistedIds: [OPEN, ARCHIVED],
    archivedSessionIds: [ARCHIVED],
  })
}

function writeFsm(host: FakeHost): void {
  writeFileSync(join(host.home, 'task-fsm-state.json'), JSON.stringify(fsmDoc()))
}

function halfService(host: FakeHost): ArchiveService {
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    // Green four-tuple for the half-state session: the seal gate is the only
    // gate that could still refuse it, and this fixture makes it pass.
    verdictSources: fixtureSources({ bindings: { [OPEN]: { taskRef: REF_OPEN, workspaceId: 'ws-fixture' } } }),
    handoffReader: greenHandoffReader,
  })
}

describe('parseFsmDoneRows (read-only FSM scan)', () => {
  it('keeps only done records that name a session, sorted by taskRef', () => {
    const scan = parseFsmDoneRows(fsmDoc())
    expect(scan.done).toBe(4)
    expect(scan.noSession).toBe(1)
    expect(scan.rows.map((row) => row.taskRef)).toEqual([REF_OK, REF_GONE, REF_OPEN])
    expect(scan.rows[2]).toEqual({
      taskRef: REF_OPEN,
      sessionId: OPEN,
      title: 'half fixture',
      doneAt: '2026-11-29T04:48:01.000Z',
    })
  })

  it('throws loudly on a malformed document instead of reporting zero rows', () => {
    expect(() => parseFsmDoneRows(null)).toThrow(/malformed task-fsm state/)
    expect(() => parseFsmDoneRows({})).toThrow(/missing the `tasks` map/)
  })

  it('answers a missing FSM file with a loud error, never a silent empty report', async () => {
    const host = halfHost()
    await expect(readFsmDoneRows(join(host.home, 'absent-task-fsm-state.json'))).rejects.toThrow(/unreadable task-fsm state/)
  })
})

describe('parseFsmArchiveIntents (persisted ARCHIVE-HELD intents, archive-held-race-1214)', () => {
  it('operator parse collects held rows from records in any state, done scan unchanged (archive-held-race-1214)', () => {
    // Given a document whose active and done records both carry hold intents,
    // When the combined parse runs,
    // Then held rows come back canonicalized and the done scan stays identical.
    const doc = fsmDoc()
    const tasks = (doc as { tasks: Record<string, Record<string, unknown>> }).tasks
    // active 行带意图 = 竞态窗口本体（E8 后被重绑，done 行已消失）。
    tasks[REF_ACTIVE] = { ...tasks[REF_ACTIVE], heldArchive: [{ sessionId: 'session-held-1', at: '2026-12-14T00:00:01.000Z' }] }
    tasks[REF_OPEN] = { ...tasks[REF_OPEN], heldArchive: [{ sessionId: 'session-half', at: '2026-12-14T00:00:02.000Z' }] }

    const scan = parseFsmArchiveIntents(doc)
    expect(scan.heldRows).toEqual([
      { taskRef: REF_ACTIVE, sessionId: 'session-held-1', at: '2026-12-14T00:00:01.000Z' },
      { taskRef: REF_OPEN, sessionId: 'session-half', at: '2026-12-14T00:00:02.000Z' },
    ])
    // done 扫描与拆分前逐字同源（委托同实现）。
    expect(scan.done).toEqual(parseFsmDoneRows(fsmDoc()))
  })

  it('operator parse skips malformed held entries and blank ids without throwing (archive-held-race-1214)', () => {
    // Given a record whose heldArchive mixes residue, blank ids and one valid entry,
    // When the combined parse runs,
    // Then only the valid entry becomes a row and the done scan still answers.
    const doc = {
      version: 1,
      tasks: {
        r1: { state: 'active', heldArchive: [null, 42, { sessionId: '' }, { sessionId: 'session-' }, { nope: 1 }, { sessionId: 'session-ok', at: 7 }] },
        r2: { state: 'done', session: { id: 'session-done' }, history: [] },
      },
    }
    const scan = parseFsmArchiveIntents(doc)
    expect(scan.heldRows).toEqual([{ taskRef: 'r1', sessionId: 'session-ok', at: '' }])
    expect(scan.done.rows.map((row) => row.sessionId)).toEqual(['session-done'])
  })

  it('operator parse keeps whole-document damage loud with the done scan errors (archive-held-race-1214)', async () => {
    // Given a null document, a document without the tasks map and an absent file,
    // When the combined parse and read run,
    // Then each answers with the same loud malformed/unreadable errors as before.
    expect(() => parseFsmArchiveIntents(null)).toThrow(/malformed task-fsm state/)
    expect(() => parseFsmArchiveIntents({})).toThrow(/missing the `tasks` map/)
    const host = halfHost()
    await expect(readFsmArchiveIntents(join(host.home, 'absent-held-intent-state.json'))).rejects.toThrow(/unreadable task-fsm state/)
  })
})

describe('classifyHalfStates (classification)', () => {
  const states = new Map([
    [OPEN, { found: true, archived: false }],
    [ARCHIVED, { found: true, archived: true }],
    [GONE, { found: false, archived: false }],
  ])

  it('flags a found-but-unarchived session as the half-state with its E8 stamp', () => {
    const report = classifyHalfStates(parseFsmDoneRows(fsmDoc()), states, 'C:/fake/task-fsm-state.json', '2026-11-29T00:00:00.000Z')
    expect(report.totals).toEqual({ done: 4, noSession: 1, withSession: 3, archived: 1, halfStates: 1, sessionGone: 1 })
    expect(report.rows).toEqual([
      { taskRef: REF_GONE, sessionId: GONE, title: 'vanished session', doneAt: '2026-11-29T02:00:00.000Z', classification: 'session-gone' },
      { taskRef: REF_OPEN, sessionId: OPEN, title: 'half fixture', doneAt: '2026-11-29T04:48:01.000Z', classification: 'half-state' },
    ])
  })

  it('stays silent on the normal state: archived sessions never become half-states (zero false positives)', () => {
    const clean = new Map([
      [OPEN, { found: true, archived: true }],
      [ARCHIVED, { found: true, archived: true }],
      [GONE, { found: false, archived: false }],
    ])
    const report = classifyHalfStates(parseFsmDoneRows(fsmDoc()), clean, 'C:/fake/task-fsm-state.json', '2026-11-29T00:00:00.000Z')
    expect(report.totals.halfStates).toBe(0)
    expect(report.rows.filter((row) => row.classification === 'half-state')).toEqual([])
    expect(report.totals.archived).toBe(2)
  })

  it('reports a vanished session as session-gone — loud accounting, never a fabricated archive entry', () => {
    // only the gone row is unarchived here: the found rows are archived, so a
    // healable half-state count must stay at zero and the gone row must not be
    // fabricated into one.
    const onlyGone = new Map([
      [OPEN, { found: true, archived: true }],
      [ARCHIVED, { found: true, archived: true }],
      [GONE, { found: false, archived: false }],
    ])
    const report = classifyHalfStates(parseFsmDoneRows(fsmDoc()), onlyGone, 'C:/fake/task-fsm-state.json', '2026-11-29T00:00:00.000Z')
    expect(report.totals.halfStates).toBe(0) // the gone row is NOT counted as a healable half-state
    expect(report.totals.sessionGone).toBe(1)
    expect(report.rows.filter((row) => row.classification === 'session-gone').map((row) => row.sessionId)).toEqual([GONE])
  })
})

describe('GET /half-states (read-only对账 face)', () => {
  it('serves the half-state list and never archives anything', async () => {
    const host = halfHost()
    writeFsm(host)
    const service = halfService(host)
    const archiveSpy = vi.spyOn(service, 'archive')
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await get(url, '/api/dsh-session-archive/half-states')
    expect(response.status).toBe(200)
    expect(response.body.ok).toBe(true)
    expect(response.body.fsmPath).toBe(join(host.home, 'task-fsm-state.json'))
    expect(response.body.totals).toEqual({ done: 4, noSession: 1, withSession: 3, archived: 1, halfStates: 1, sessionGone: 1 })
    expect(response.body.rows).toEqual([
      expect.objectContaining({ taskRef: REF_GONE, classification: 'session-gone' }),
      expect.objectContaining({ taskRef: REF_OPEN, sessionId: OPEN, classification: 'half-state', doneAt: '2026-11-29T04:48:01.000Z' }),
    ])
    expect(archiveSpy).not.toHaveBeenCalled()
    expect(host.registry.archivedSessionIds).toEqual([ARCHIVED])
    await service.stop()
  })

  it('rejects non-GET methods with 405', async () => {
    const host = halfHost()
    writeFsm(host)
    const service = halfService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await post(url, '/api/dsh-session-archive/half-states', {})
    expect(response.status).toBe(405)
    await service.stop()
  })

  it('answers 500 loudly when the FSM state file is absent (never "zero half-states")', async () => {
    const host = halfHost() // no task-fsm-state.json written
    const service = halfService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await get(url, '/api/dsh-session-archive/half-states')
    expect(response.status).toBe(500)
    expect(String(response.body.error)).toMatch(/unreadable task-fsm state/)
    await service.stop()
  })
})

describe('POST /half-states/heal (自愈腿)', () => {
  it('requires an actor with the same wording as POST /archive', async () => {
    const host = halfHost()
    writeFsm(host)
    const service = halfService(host)
    const archiveSpy = vi.spyOn(service, 'archive')
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/half-states/heal', { apply: true, ids: [OPEN] })
    expect(response.status).toBe(400)
    expect(String(response.body.error)).toContain('actor is required')
    expect(archiveSpy).not.toHaveBeenCalled()
    await service.stop()
  })

  it('defaults to a dry run: returns the plan and archives nothing', async () => {
    const host = halfHost()
    writeFsm(host)
    const service = halfService(host)
    const archiveSpy = vi.spyOn(service, 'archive')
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/half-states/heal', { actor: 'fsm-host' })
    expect(response.status).toBe(200)
    expect(response.body).toEqual(expect.objectContaining({ ok: true, applied: false, reason: 'dry-run' }))
    expect(response.body.plan.map((row: { taskRef: string }) => row.taskRef)).toEqual([REF_OPEN])
    expect(archiveSpy).not.toHaveBeenCalled()
    expect(host.registry.archivedSessionIds).toEqual([ARCHIVED])
    await service.stop()
  })

  it('refuses apply without explicit ids or taskRefs — no blind batch heal', async () => {
    const host = halfHost()
    writeFsm(host)
    const service = halfService(host)
    const archiveSpy = vi.spyOn(service, 'archive')
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/half-states/heal', { actor: 'fsm-host', apply: true })
    expect(response.status).toBe(400)
    expect(String(response.body.error)).toMatch(/explicit ids or taskRefs/)
    expect(archiveSpy).not.toHaveBeenCalled()
    await service.stop()
  })

  it('never selects an already-archived or vanished id (clean state → nothing-to-heal, zero false positives)', async () => {
    const host = halfHost()
    writeFsm(host)
    const service = halfService(host)
    const archiveSpy = vi.spyOn(service, 'archive')
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const archivedRequest = await post(url, '/api/dsh-session-archive/half-states/heal', { actor: 'fsm-host', apply: true, ids: [ARCHIVED] })
    expect(archivedRequest.status).toBe(200)
    expect(archivedRequest.body).toEqual(expect.objectContaining({ applied: false, reason: 'nothing-to-heal' }))
    expect(archivedRequest.body.excluded.ids).toEqual([ARCHIVED])

    const goneRequest = await post(url, '/api/dsh-session-archive/half-states/heal', { actor: 'fsm-host', apply: true, ids: [GONE] })
    expect(goneRequest.status).toBe(200)
    expect(goneRequest.body).toEqual(expect.objectContaining({ applied: false, reason: 'nothing-to-heal' }))
    expect(goneRequest.body.excluded.ids).toEqual([GONE])

    expect(archiveSpy).not.toHaveBeenCalled()
    expect(host.registry.archivedSessionIds).toEqual([ARCHIVED])
    await service.stop()
  })

  it('heals exactly the named half-state through the same three gates (identity + managed + seal, never force)', async () => {
    const host = halfHost()
    writeFsm(host)
    // The half-state session is a bot-worker dispatch session: session-type
    // default = managed, so the managed gate passes exactly as the FSM leg's
    // `managedOnly:true` POST would see it.
    writeFileSync(join(host.home, 'session-attention.json'), JSON.stringify({ sessions: { [OPEN]: { class: 'bot-worker' } } }))
    const service = halfService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    // `force` + `reason` ride along in the body on purpose: this route never
    // reads them, so the ledger entry must stay `managed`, never `override`.
    const response = await post(url, '/api/dsh-session-archive/half-states/heal', {
      actor: 'fsm-host',
      apply: true,
      ids: [OPEN],
      force: true,
      reason: 'should be ignored',
    })
    expect(response.status).toBe(200)
    expect(response.body).toEqual(expect.objectContaining({ ok: true, applied: true }))
    expect(response.body.results).toEqual([{ id: OPEN, status: 'ok' }])
    expect(host.registry.archivedSessionIds).toContain(OPEN)
    expect(service.ledgerSnapshot().entries[OPEN]).toEqual(expect.objectContaining({ source: 'managed', actor: 'fsm-host' }))

    // The half-state is gone now: a second pass finds nothing to heal.
    const again = await post(url, '/api/dsh-session-archive/half-states/heal', { actor: 'fsm-host', apply: true, ids: [OPEN] })
    expect(again.body).toEqual(expect.objectContaining({ applied: false, reason: 'nothing-to-heal' }))
    await service.stop()
  })
})
