// @vitest-environment node
/**
 * The archive-readiness four-tuple (lamp-wiring-1126, §8.4):
 * - fold semantics per dimension (pass / fail / unreadable, fail precedence),
 * - the machine readings behind each dimension (the board-row task commit
 *   axis feeding save-status `repos=` cell + debt-scan count/error shapes —
 *   案 B archive-lamp-head-drift-1212, never the workspace HEAD; board row
 *   `[x]` (E8, L8b 批3b 换源), alive binding),
 * - fail-closed at the REST gate: ANY dimension unreadable ⇒ the id refuses
 *   with `seal-required` + the UNKNOWN grouping and NOTHING is written,
 * - two-leg consistency (seal-lamp-consistency-1114): the C1 pull route and
 *   the turn/end Host push leg compute the same structured result from the
 *   same sources — with no transcript on disk, which proves the swap off the
 *   text read for real.
 * @module tests/archive-verdict.spec
 */

import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { computeFourTuple, createVerdictSources, declaredBatchOf, debtScanArgs, extractRowCommits, extractRowLatestCommits, foldFourTuple, fourTupleRefOf, locateBoardRow, saveHashesOf, type FourTuple, type VerdictSources } from '../src/host/archive-verdict.ts'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { analyzeSeal, clearSealMemo } from '../src/host/seal.ts'
import { sessionSealProjection } from '../src/host/seal-projection.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { FIXTURE_ROOT, FIXTURE_SAVE_GREEN, assistantMsg, createFakeHost, fakeContext, fixtureSources, greenHandoffReader, modelHostAppend, userMsg, writeTranscript, type FakeHost } from './fixtures.ts'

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

const SID = 'session-tuple'
const REF = 'content/tech/ai/dsh/tasks.md#tuple-task'

function bindingsFor(sessionId: string, ref: string = REF): VerdictSources {
  return fixtureSources({ bindings: { [sessionId]: { taskRef: ref, workspaceId: 'ws-1' } } })
}

async function verdict(sources: VerdictSources, id = SID): Promise<Awaited<ReturnType<typeof computeFourTuple>>> {
  return computeFourTuple(id, sources)
}

const pass = (state: 'pass' | 'fail' | 'unreadable', note = 'x') => ({ state, source: 'test', note })

describe('foldFourTuple — fail precedence, then unreadable, then green', () => {
  it('operator folds four passes to DONE 4t-pass', () => {
    const readings: FourTuple = { contract: pass('pass'), e8: pass('pass'), pushed: pass('pass'), debt: pass('pass') }
    expect(foldFourTuple(readings)).toEqual({ verdict: 'DONE', detail: '4t-pass' })
  })

  it('operator folds the FIRST red dimension by fold order and beats an unreadable one', () => {
    // e8 red beside an unreadable pushed dim: the AND is already false, so a
    // definitive red answers (the receipt names the actionable dim).
    const readings: FourTuple = { contract: pass('pass'), e8: pass('fail'), pushed: pass('unreadable'), debt: pass('pass') }
    expect(foldFourTuple(readings)).toEqual({ verdict: 'UNSEALED', detail: '4t-red-e8' })
    // contract red outranks everything after it.
    const contractFirst: FourTuple = { contract: pass('fail'), e8: pass('unreadable'), pushed: pass('pass'), debt: pass('pass') }
    expect(foldFourTuple(contractFirst)).toEqual({ verdict: 'UNSEALED', detail: '4t-red-contract' })
  })

  it('operator folds any unreadable (no red) to UNKNOWN, naming the first one', () => {
    const readings: FourTuple = { contract: pass('pass'), e8: pass('pass'), pushed: pass('unreadable'), debt: pass('unreadable') }
    expect(foldFourTuple(readings)).toEqual({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' })
  })
})

describe('computeFourTuple — the four machine readings', () => {
  it('operator reads an alive binding + board row [x] + reached push lines + zero debt as DONE', async () => {
    const result = await verdict(bindingsFor(SID))
    expect(result.verdict).toBe('DONE')
    expect(result.detail).toBe('4t-pass')
    expect(result.readings).toEqual({
      contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
      e8: { state: 'pass', source: 'board row (taskRef)', note: 'e8-done' },
      pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'reached-push-lines' },
      debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' },
    })
  })

  it('operator reads no dispatch record AND no third-source hit as a non-task session — 纯查询会话不再要哨兵', async () => {
    // 子任务A ③ / 机检 A-3: a pure query/test chat was never dispatched, so
    // it carries no contract, no task and no save chain — demanding a save
    // sentinel (old transcript judge) or a回约 (first four-tuple cut) both
    // mis-blocked it. No binding record + third source readable and empty =
    // definitive non-task: vacuous pass, detail `4t-non-task`.
    const result = await verdict(fixtureSources({ bindings: { [SID]: undefined } }))
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-non-task' }))
    expect(result.readings).toEqual({
      contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'non-task-session' },
      e8: { state: 'pass', source: 'board row (taskRef)', note: 'not-applicable' },
      pushed: { state: 'pass', source: 'scripts/git/save-status.py (repos= cell)', note: 'not-applicable' },
      debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'not-applicable' },
    })
  })

  it('operator reads a present-but-dead binding record as a red contract dim (该拦的仍要拦)', async () => {
    const result = await verdict(fixtureSources({
      bindings: { [SID]: { kind: 'dead', taskRef: REF, workspaceId: 'ws-1' } },
    }))
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-contract' }))
    expect(result.readings.contract.note).toBe('binding-not-alive')
  })

  it('operator keys a record-less session through the third source (FSM binding fallback retired, L8b 批3b)', async () => {
    // #bindings-retire-1126 误拦面② had the FSM authority catch sessions the
    // quick-ledger missed; with dsh-task-fsm 下线 the transcript grep is that
    // net — a session whose transcript carries a taskRef is judged bound on
    // the third source, not mis-blocked `no-alive-binding`.
    const bound = await verdict(fixtureSources({
      bindings: { [SID]: undefined },
      taskRefEvidence: { transcript: REF },
      e8: { [REF]: 'done' },
    }))
    expect(bound.readings.contract).toEqual({ state: 'pass', source: 'transcript+git-log taskRef grep', note: 'transcript-taskref' })
    // …and the task dims still key on that taskRef (board row [x] → green).
    expect(bound).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))

    const notDone = await verdict(fixtureSources({
      bindings: { [SID]: undefined },
      taskRefEvidence: { transcript: REF },
      e8: { [REF]: 'not-done' },
    }))
    expect(notDone).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }))

    // Fail-closed: no record anywhere AND a third-source leg unreadable →
    // UNKNOWN, never a silent non-task pass.
    const unreadable = await verdict(fixtureSources({ bindings: { [SID]: undefined }, taskRefEvidence: { transcript: null } }))
    expect(unreadable).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(unreadable.readings.contract.note).toBe('third-source-unreadable')
  })

  it('operator reads an unreadable bindings source as UNKNOWN (查不清即拦)', async () => {
    const result = await verdict(fixtureSources({ bindings: { [SID]: null } }))
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(result.readings.contract.note).toBe('bindings-unreadable')
  })

  it('operator folds the board row into the E8 dim (L8b 批3b 换源)', async () => {
    const base = { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } }
    const missing = await verdict(fixtureSources({ ...base, e8: {} }))
    expect(missing).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }))
    expect(missing.readings.e8.note).toBe('task-missing')

    const active = await verdict(fixtureSources({ ...base, e8: { [REF]: 'not-done' } }))
    expect(active).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }))
    expect(active.readings.e8.note).toBe('task-not-done')

    const unreadable = await verdict(fixtureSources({ ...base, e8: null }))
    expect(unreadable).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-e8' }))
    expect(unreadable.readings.e8.note).toBe('board-unreadable')
  })

  it('operator reads the save-status repos= cell into the pushed dim', async () => {
    const base = { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } }
    const green = await verdict(fixtureSources({ ...base, save: FIXTURE_SAVE_GREEN }))
    expect(green.readings.pushed).toEqual(expect.objectContaining({ state: 'pass', note: 'reached-push-lines' }))

    const partial = await verdict(fixtureSources({ ...base, save: 'SAVE_STATUS=PENDING 未达入仓线; repo=/x commits=1/1 repos=1/2 hashes=abc' }))
    expect(partial).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-pushed' }))
    expect(partial.readings.pushed.note).toBe('not-reached-1of2')

    const vacuous = await verdict(fixtureSources({ ...base, save: 'SAVE_STATUS=DONE repo=/x repos=0/0 hashes=' }))
    expect(vacuous.readings.pushed).toEqual(expect.objectContaining({ state: 'pass', note: 'no-changed-repos' }))

    const registryDown = await verdict(fixtureSources({ ...base, save: 'SAVE_STATUS=PENDING not-a-git-repo; repo=/x repos=n/a hashes=' }))
    expect(registryDown).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' }))
    expect(registryDown.readings.pushed.note).toBe('registry-unavailable')

    const unparseable = await verdict(fixtureSources({ ...base, save: 'garbage with no cell' }))
    expect(unparseable).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' }))
    expect(unparseable.readings.pushed.note).toBe('save-status-unparseable')

    const spawnFailed = await verdict(fixtureSources({ ...base, save: null }))
    expect(spawnFailed).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' }))
    expect(spawnFailed.readings.pushed.note).toBe('save-status-unreadable')
  })

  it('operator maps the debt-scan count and fail-open error shapes into the debt dim', async () => {
    const base = { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } }
    const clean = await verdict(fixtureSources({ ...base, debt: { count: 0 } }))
    expect(clean.readings.debt).toEqual(expect.objectContaining({ state: 'pass', note: 'no-debt-markers' }))

    const dirty = await verdict(fixtureSources({ ...base, debt: { count: 3 } }))
    expect(dirty).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-debt' }))
    expect(dirty.readings.debt.note).toBe('debt-markers-3')

    // debt-scan's documented fail-open "empty diff" is a legitimate pass.
    const emptyDiff = await verdict(fixtureSources({ ...base, debt: { error: 'diff 为空（无可扫 md 改动）' } }))
    expect(emptyDiff.readings.debt).toEqual(expect.objectContaining({ state: 'pass', note: 'no-diff-to-scan' }))

    // Any other script error could not be read: fail-closed, never a pass.
    const gitDown = await verdict(fixtureSources({ ...base, debt: { error: 'git 错误: not a repository' } }))
    expect(gitDown).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-debt' }))

    const spawnFailed = await verdict(fixtureSources({ ...base, debt: null }))
    expect(spawnFailed).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-debt' }))
    expect(spawnFailed.readings.debt.note).toBe('debt-scan-unreadable')
  })

  it('operator reads an unresolvable workspace root as unreadable for the board row and both script legs', async () => {
    // L8b 批3b: the E8 board read rides the same root as the script legs, so
    // a dead root now folds e8 first (fold order contract → e8 → pushed → debt).
    const result = await verdict(fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, root: null }))
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-e8' }))
    expect(result.readings.e8.note).toBe('board-unreadable')
    expect(result.readings.pushed.note).toBe('no-root')
    expect(result.readings.debt.note).toBe('no-root')
  })

  it('operator folds a running session by its binding alone (activity legs stay external)', async () => {
    // The four-tuple does not read `running`: 回合约态's activity half lives
    // on the retained legs (auto skip, C′ waterfall, harness activity拒, the
    // lamp's client short-circuit). A running row with an alive binding and
    // three green dims still reads DONE here — the channel short-circuits.
    const result = await verdict(bindingsFor(SID))
    expect(result.verdict).toBe('DONE')
  })
})

describe('e8State 行终态判据 — [x]/[-] 过、非终态红、缺行红（判据源 用户 2026-12-31）', () => {
  const DONE_REF = 'content/tech/ai/dsh/tasks.md#e8-terminal-done'
  const CANCEL_REF = 'content/tech/ai/dsh/tasks.md#e8-terminal-cancelled'
  const OPEN_REF = 'content/tech/ai/dsh/tasks.md#e8-terminal-open'
  const ACTIVE_REF = 'content/tech/ai/dsh/tasks.md#e8-terminal-active'
  const MISSING_REF = 'content/tech/ai/dsh/tasks.md#e8-terminal-missing'

  /** A real on-disk board carrying one row per status cell the gate distinguishes. */
  function e8Repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-e8-'))
    mkdirSync(join(dir, 'content', 'tech', 'ai', 'dsh'), { recursive: true })
    writeFileSync(
      join(dir, 'content', 'tech', 'ai', 'dsh', 'tasks.md'),
      [
        `- [x] **完结行（taskRef 锚 = \`${DONE_REF}\`）** — 定义行`,
        `- [-] **取消行（taskRef 锚 = \`${CANCEL_REF}\`）** — 定义行`,
        `- [ ] **在途行（taskRef 锚 = \`${OPEN_REF}\`）** — 定义行`,
        `- [/] **施工行（taskRef 锚 = \`${ACTIVE_REF}\`）** — 定义行`,
        '',
      ].join('\n'),
      'utf8',
    )
    return dir
  }

  function e8Prod(dir: string): ReturnType<typeof createVerdictSources> {
    return createVerdictSources({ origin: () => undefined, workspacePath: () => dir, workspaceOwner: () => 'ws-e8', sessionDir: () => undefined })
  }

  it('operator reads a terminal row — [x] AND [-] both done, [ ] and [/] stay not-done, absent row missing', async () => {
    const dir = e8Repo()
    const prod = e8Prod(dir)
    expect(await prod.e8State(dir, DONE_REF)).toEqual({ kind: 'done' })
    // 判据 = 行终态 {x,-}，不要求行成功完成（判据源 = 用户原话 2026-12-31）。
    expect(await prod.e8State(dir, CANCEL_REF)).toEqual({ kind: 'done' })
    expect(await prod.e8State(dir, OPEN_REF)).toEqual({ kind: 'not-done' })
    expect(await prod.e8State(dir, ACTIVE_REF)).toEqual({ kind: 'not-done' })
    expect(await prod.e8State(dir, MISSING_REF)).toEqual({ kind: 'missing' })
  })

  it('operator gates a cancelled row GREEN end-to-end (4t-pass) while an open row stays 4t-red-e8', async () => {
    const dir = e8Repo()
    const prod = e8Prod(dir)
    const gate = (taskRef: string): VerdictSources => ({
      ...fixtureSources({ bindings: { [SID]: { taskRef, workspaceId: 'ws-e8' } }, root: dir }),
      e8State: (root, ref) => prod.e8State(root, ref),
    })
    const cancelled = await verdict(gate(CANCEL_REF))
    expect(cancelled).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))
    expect(cancelled.readings.e8).toEqual(expect.objectContaining({ state: 'pass', note: 'e8-done' }))
    const open = await verdict(gate(OPEN_REF))
    expect(open).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }))
    expect(open.readings.e8.note).toBe('task-not-done')
  })
})

describe('POST /seal-check + POST /archive — fail-closed, any dim unreadable', () => {
  const dims: Array<{ dim: 'contract' | 'e8' | 'pushed' | 'debt'; detail: string; spec: Parameters<typeof fixtureSources>[0] }> = [
    { dim: 'contract', detail: '4t-unreadable-contract', spec: { bindings: { [SID]: null } } },
    { dim: 'e8', detail: '4t-unreadable-e8', spec: { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, e8: null } },
    { dim: 'pushed', detail: '4t-unreadable-pushed', spec: { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, save: null } },
    { dim: 'debt', detail: '4t-unreadable-debt', spec: { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, debt: null } },
  ]

  for (const entry of dims) {
    it(`operator refuses a ${entry.dim} read failure with zero writes (${entry.detail})`, async () => {
      // Given a service whose ${entry.dim} source cannot be read, everything else green
      const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
      const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home, verdictSources: fixtureSources(entry.spec) })
      await service.start()
      const { server, url } = await startServer(makeArchiveRoutes(service))
      servers.push(server)
      const ledgerPath = join(host.home, 'dsh-session-archive', 'archive-ledger.json')
      const journalPath = join(host.home, 'dsh-session-archive', 'archive-events.jsonl')

      // When the operator asks the lamp and then tries to archive
      const lamp = await post(url, '/api/dsh-session-archive/seal-check', { ids: [SID] })
      const archived = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual' })

      // Then both channels fail closed on the same grouping…
      expect(lamp.status).toBe(200)
      expect(lamp.body.results[0]).toEqual(expect.objectContaining({ id: SID, verdict: 'UNKNOWN', detail: entry.detail }))
      expect(lamp.body.results[0].readings[entry.dim].state).toBe('unreadable')
      expect(archived.status).toBe(200)
      expect(archived.body.results).toEqual([
        { id: SID, status: 'skipped', reason: 'seal-required', seal: { verdict: 'UNKNOWN', detail: entry.detail } },
      ])

      // …and NOTHING is written: no per-id ledger entry (in memory or on
      // disk), no archive, no journal event.
      expect(service.ledgerSnapshot().entries[SID]).toBeUndefined()
      expect(Object.keys(service.ledgerSnapshot().entries)).toHaveLength(0)
      const ledgerAfter = existsSync(ledgerPath)
        ? JSON.parse(readFileSync(ledgerPath, 'utf8')) as { entries: Record<string, unknown> }
        : { entries: {} }
      expect(Object.keys(ledgerAfter.entries)).toHaveLength(0)
      expect(host.registry.archivedSessionIds).toEqual([])
      expect(existsSync(journalPath)).toBe(false)
      await service.stop()
    })
  }

  it('operator receives an actionable per-dim remedy on red and none on unknown', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const red = new ArchiveService(fakeContext(host) as never, {
      dshHome: host.home,
      verdictSources: fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, e8: { [REF]: 'not-done' } }),
    })
    const { server, url } = await startServer(makeArchiveRoutes(red))
    servers.push(server)
    const refused = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual' })
    expect(refused.body.results[0].seal).toEqual({
      verdict: 'UNSEALED',
      detail: '4t-red-e8',
      remedy: expect.stringContaining('验收未过'),
    })
    // UNKNOWN carries only the grouping: an unreadable source is not fixed by an action.
    expect(fourTupleRefOf({ verdict: 'UNKNOWN', detail: '4t-unreadable-e8' })).toEqual({ verdict: 'UNKNOWN', detail: '4t-unreadable-e8' })
  })

  it('operator force-passes a red id and the ledger records the tuple judgement it overrode', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const service = new ArchiveService(fakeContext(host) as never, {
      dshHome: host.home,
      verdictSources: fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, e8: {} }),
    })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const response = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual', force: true, reason: '板行[x] 受命强归' })
    expect(response.body.results).toEqual([{ id: SID, status: 'ok' }])
    expect(service.ledgerSnapshot().entries[SID]).toEqual(expect.objectContaining({ source: 'override', seal: 'UNSEALED:4t-red-e8' }))
  })
})

/** A real cordis context carrying both the archive faces and the projection fold. */
function legHarness(host: FakeHost, sources: VerdictSources): { ctx: Context; service: ArchiveService; session: Session; stateOf: () => unknown } {
  const ctx = new Context()
  const session = Session.create(SessionId(SID))
  // The push leg's record write dispatches through the Host's public `append`
  // and verifies the ignorable stamp (seal-write-crosscopy-1127); model that
  // contract on the rc.3 test copy, whose own append has no LogIntent slot.
  modelHostAppend(session)
  // Keyed by `definition.key` — the production registry is keyed, and
  // `service.start()` mounts BOTH the managed and the seal projections; the
  // old single slot let the later mount shadow the seal fold (dev 既有红 2 条,
  // stash 对照证实非 archive-seal-fastpath-1224 改出).
  const definitions = new Map<string, typeof sessionSealProjection>()
  const stateOf = (): unknown => {
    const registered = definitions.get('seal')
    if (registered === undefined) return undefined
    let state = registered.init(session.header, session.seq)
    for (const event of session.snapshotEvents()) state = registered.apply(state, event)
    return state
  }
  ctx.provide('sessionProjections', {
    register: (definition: typeof sessionSealProjection) => {
      definitions.set(definition.key, definition)
      return () => { definitions.delete(definition.key) }
    },
    stateOf: (target: Session, key: string) => (key === 'seal' ? stateOf() : undefined),
    onChanged: () => () => undefined,
  } as never)
  ctx.provide('sessions', { get: (id: string) => (id === String(session.id) ? session : undefined) } as never)
  ctx.provide('workspaceRegistry', host.registry as never)
  ctx.provide('sessionController', {
    async list() { return { items: host.feedItems } },
    async inspect() { return { meta: {}, events: [] } },
  } as never)
  const service = new ArchiveService(ctx as never, { dshHome: host.home, verdictSources: sources })
  return { ctx, service, session, stateOf }
}

describe('two-leg consistency — C1 pull route and turn/end Host push leg', () => {
  it('operator sees the same structured result from both legs — with no transcript on disk', async () => {
    // Given a session with NO transcript at all (the old text read would
    // answer UNKNOWN transcript-not-found) and all four dims green
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const { ctx, service, session, stateOf } = legHarness(host, bindingsFor(SID))
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    // When the C1 pull leg answers over its route…
    const c1 = await post(url, '/api/dsh-session-archive/seal-check', { ids: [SID] })
    expect(c1.status).toBe(200)
    const row = c1.body.results[0]

    // …and the Host push leg answers from a real turn/end
    const event = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } as never })
    ctx.emit('session/event', session, event as SessionEvent)
    await vi.waitFor(() => { expect(stateOf()).not.toBeNull() })
    const pushed = stateOf() as { verdict: string; detail: string }

    // Then both legs carry the SAME structured result — the four-tuple, not a
    // transcript read (no transcript exists to read).
    expect(row).toEqual(expect.objectContaining({ id: SID, verdict: 'DONE', detail: '4t-pass' }))
    expect(pushed.verdict).toBe(row.verdict)
    expect(pushed.detail).toBe(row.detail)
    expect(pushed.verdict).toBe('DONE')

    await service.stop()
    await ctx.fiber.dispose()
  })

  it('operator sees both legs agree on UNKNOWN when a source is unreadable', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const { ctx, service, session, stateOf } = legHarness(host, fixtureSources({ bindings: { [SID]: null } }))
    await service.start()
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const c1 = await post(url, '/api/dsh-session-archive/seal-check', { ids: [SID] })
    const event = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } as never })
    ctx.emit('session/event', session, event as SessionEvent)
    await vi.waitFor(() => { expect(stateOf()).not.toBeNull() })
    const pushed = stateOf() as { verdict: string; detail: string }

    expect(c1.body.results[0]).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(pushed).toEqual({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' })

    await service.stop()
    await ctx.fiber.dispose()
  })
})

describe('per-request source dedup — one fetch/scan per request, never across', () => {
  it('operator pays one board-row E8 read and one debt scan for a three-id seal-check', async () => {
    const host = createFakeHost({
      feedItems: ['a', 'b', 'c'].map((n) => ({ sessionId: `session-${n}`, updatedAt: 1 })),
      persistedIds: ['session-a', 'session-b', 'session-c'],
    })
    const inner = fixtureSources({
      bindings: {
        'session-a': { taskRef: REF, workspaceId: 'ws-1' },
        'session-b': { taskRef: REF, workspaceId: 'ws-1' },
        'session-c': { taskRef: REF, workspaceId: 'ws-1' },
      },
    })
    const e8Spy = vi.fn((root: string | undefined, taskRef: string) => inner.e8State(root, taskRef))
    const debtSpy = vi.fn(() => inner.debtScan(FIXTURE_ROOT, []))
    const bindingSpy = vi.fn((id: string) => inner.binding(id))
    const service = new ArchiveService(fakeContext(host) as never, {
      dshHome: host.home,
      verdictSources: { ...inner, binding: bindingSpy, e8State: e8Spy, debtScan: debtSpy },
    })

    const rows = await service.sealCheck(['session-a', 'session-b', 'session-c'])
    expect(rows.map((row) => row.verdict)).toEqual(['DONE', 'DONE', 'DONE'])
    // Bindings key per session; the shared legs (one board row for the shared
    // taskRef, one debt scan) dedup to one call across the whole request.
    expect(bindingSpy).toHaveBeenCalledTimes(3)
    expect(e8Spy).toHaveBeenCalledTimes(1)
    expect(debtSpy).toHaveBeenCalledTimes(1)
    // And the next request recomputes: no cross-request cache exists.
    await service.sealCheck(['session-a'])
    expect(e8Spy).toHaveBeenCalledTimes(2)
  })
})

describe('machine check A-2 — 判定锚在结构化信号，不在转录哨兵行文本', () => {
  /** A closed-out transcript: real work traces (backticked hash / board backfill) and NO `SAVE_STATUS=` sentinel line anywhere. */
  const CLOSED_OUT_NO_SENTINEL = [
    userMsg('看下 content/tech/ai/dsh/tasks.md#some-task 的进度'),
    assistantMsg('已核 `deadbeef` 落点头，随注已补，任务书判据逐条过'),
  ]

  function transcriptService(host: FakeHost, sources: VerdictSources): ArchiveService {
    return new ArchiveService(fakeContext(host) as never, { dshHome: host.home, verdictSources: sources, handoffReader: greenHandoffReader })
  }

  it('operator judges a closed-out session DONE even though its transcript carries no sentinel line text', async () => {
    // Given a session whose transcript would trip the OLD text anchor
    // (SAVE_TRACE/WORK_TRACE grep → UNSEALED) but whose structured sources
    // all read green (board row [x], save-status repos= green, zero debt)
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const transcriptDir = dirname(writeTranscript(host, SID, CLOSED_OUT_NO_SENTINEL))
    const service = transcriptService(host, bindingsFor(SID))
    const rows = await service.sealCheck([SID])

    // When the OLD transcript-text judge reads the same fixture it refuses…
    clearSealMemo()
    const oldAnchor = analyzeSeal(SID, transcriptDir)
    expect(oldAnchor.verdict).toBe('UNSEALED')
    expect(oldAnchor.detail).toBe('work-trace-no-sentinel')

    // …the structured verdict answers DONE (the anchor moved, 机检 A-2①).
    expect(rows[0]).toEqual(expect.objectContaining({ id: SID, verdict: 'DONE', detail: '4t-pass' }))
    await service.stop()
  })

  it('operator keeps refusing a truly-unclosed session (reversal: 真未收口仍 UNSEALED)', async () => {
    // Same transcript, but the task is NOT E8-done: the four-tuple must
    // still refuse — the fix never turns UNSEALED off (反例判据 guard).
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    writeTranscript(host, SID, CLOSED_OUT_NO_SENTINEL)
    const service = transcriptService(host, fixtureSources({
      bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } },
      e8: { [REF]: 'not-done' },
    }))
    const rows = await service.sealCheck([SID])
    expect(rows[0]).toEqual(expect.objectContaining({ id: SID, verdict: 'UNSEALED', detail: '4t-red-e8' }))
    await service.stop()
  })

  it('operator archives a non-task session through the gate without any sentinel (机检 A-3 route leg)', async () => {
    // Given a pure query/test session (no dispatch record, no third-source hit)
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const service = transcriptService(host, fixtureSources({ bindings: { [SID]: undefined } }))
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    // When both channels are asked…
    const lamp = await post(url, '/api/dsh-session-archive/seal-check', { ids: [SID] })
    const archived = await post(url, '/api/dsh-session-archive/archive', { ids: [SID], actor: 'manual' })

    // …the lamp is green and the gate archives: no sentinel demanded.
    expect(lamp.body.results[0]).toEqual(expect.objectContaining({ id: SID, verdict: 'DONE', detail: '4t-non-task' }))
    expect(archived.body.results).toEqual([{ id: SID, status: 'ok' }])
    expect(service.ledgerSnapshot().entries[SID]).toEqual(expect.objectContaining({ source: 'manual' }))
    await service.stop()
  })
})

describe('third source — no binding record ⇒ grep transcript + git commits for a taskRef (archive-gate-fakegreen-1203 裁定 C)', () => {
  it('operator walks the four dims when the transcript carries a taskRef (原生无记录不判 nonTask)', async () => {
    // Given a session the native face forgets, whose transcript
    // still names its task (读数: 近 100 次归档双源皆无 = 49，转录现存 20 例
    // 20/20 含 taskRef — the population this fixture pins).
    const sources = fixtureSources({
      bindings: { [SID]: undefined },
      taskRefEvidence: { transcript: REF },
    })
    // When the verdict is computed
    const result = await verdict(sources)
    // Then it is NOT a non-task pass: contract reads the third source and the
    // four dims judge it normally (no board row for the grepped taskRef →
    // task-missing red).
    expect(result.detail).not.toBe('4t-non-task')
    expect(result.readings.contract).toEqual({ state: 'pass', source: 'transcript+git-log taskRef grep', note: 'transcript-taskref' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }))
    expect(result.readings.e8.note).toBe('task-missing')
    expect(result.readings.pushed.note).not.toBe('not-applicable')
    expect(result.readings.debt.note).not.toBe('not-applicable')
  })

  it('operator falls back to the git-commit leg when the transcript reads clean', async () => {
    // Given a lost transcript but a commit message that names the task
    const result = await verdict(fixtureSources({
      bindings: { [SID]: undefined },
      taskRefEvidence: { commits: REF },
    }))
    // Then the git leg's hit walks the same four dims
    expect(result.readings.contract).toEqual({ state: 'pass', source: 'transcript+git-log taskRef grep', note: 'commit-taskref' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-e8' }))
  })

  it('operator declares non-task only when both third-source legs read clean and find nothing (三源皆无)', async () => {
    // Given both legs definitively answer `none` (fixture default)
    const result = await verdict(fixtureSources({ bindings: { [SID]: undefined }, taskRefEvidence: {} }))
    // Then the A-3 vacuous pass still lands — the fix narrows, never widens
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-non-task' }))
    expect(result.readings.contract.note).toBe('non-task-session')
  })

  it('operator fails closed to UNKNOWN when any third-source leg cannot be read (查不清即拦)', async () => {
    // Given an unreadable transcript
    const transcriptDown = await verdict(fixtureSources({
      bindings: { [SID]: undefined },
      taskRefEvidence: { transcript: null },
    }))
    // Then the contract dim folds to UNKNOWN, never a pass
    expect(transcriptDown).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(transcriptDown.readings.contract.note).toBe('third-source-unreadable')

    // Transcript clean, but the git leg cannot answer (not a repo / spawn failure)
    const commitsDown = await verdict(fixtureSources({
      bindings: { [SID]: undefined },
      taskRefEvidence: { commits: null },
    }))
    expect(commitsDown).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(commitsDown.readings.contract.note).toBe('third-source-unreadable')

    // …and with no workspace root the git leg cannot even run → same fail-closed
    const noRoot = await verdict(fixtureSources({ bindings: { [SID]: undefined }, owner: null }))
    expect(noRoot).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(noRoot.readings.contract.note).toBe('third-source-unreadable')
  })
})

describe('debt dim rides the task commit axis (archive-gate-fakegreen-1203 ④; 输入轴换代 = 案 B archive-lamp-head-drift-1212)', () => {
  it('operator passes the task axis to debt-scan; markers in that range fold red (暂存区空也拦)', async () => {
    // Given a fixture whose declared axis names the batch commits (板行该单提交)
    const inner = fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } })
    const seen: Array<readonly string[]> = []
    const sources: VerdictSources = {
      ...inner,
      debtScan: (_root: string, commits: readonly string[]): Promise<{ readonly count: number } | { readonly error: string }> => {
        seen.push(commits)
        // The staged leg is always empty at archive time; the COMMIT RANGE
        // carries the marker words — the old staged-only call read this as
        // `diff 为空` pass and scanned nothing.
        return Promise.resolve(commits.length > 0 ? { count: 2 } : { error: 'diff 为空（无可扫 md 改动）' })
      },
    }
    // When the verdict is computed
    const result = await verdict(sources)
    // Then debt-scan was wired the declared commits…
    expect(seen).toEqual([['abc1234']])
    // …and the reading is red, not the old empty-diff pass.
    expect(result.readings.debt).toEqual({ state: 'fail', source: 'scripts/dsh/debt-scan.py --json', note: 'debt-markers-2' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-debt' }))
  })

  it('operator keeps the staged leg when the axis is empty (真·无提交 → 不误拦)', async () => {
    // Given a fixture whose declared axis carries no commit (nothing to scan)
    const inner = fixtureSources({
      bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } },
      save: 'SAVE_STATUS=DONE repo=/x repos=0/0 hashes=',
    })
    const seen: Array<readonly string[]> = []
    const sources: VerdictSources = {
      ...inner,
      debtScan: (_root: string, commits: readonly string[]): Promise<{ readonly count: number } | { readonly error: string }> => {
        seen.push(commits)
        return Promise.resolve({ error: 'diff 为空（无可扫 md 改动）' })
      },
    }
    const result = await verdict(sources)
    // Then the scan runs the staged leg (no --commits) and its documented
    // empty-diff reading stays a pass — no false block.
    expect(seen).toEqual([[]])
    expect(result.readings.debt).toEqual({ state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-diff-to-scan' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))
  })

  it('operator builds the exact debt-scan argv for each commit axis (debtScanArgs 纯函数)', () => {
    expect(debtScanArgs('C:/r/scripts/dsh/debt-scan.py', 'C:/r', ['a1', 'b2']))
      .toEqual(['C:/r/scripts/dsh/debt-scan.py', '--json', '--root', 'C:/r', '--commits', 'a1,b2'])
    expect(debtScanArgs('s.py', 'C:/r', [])).toEqual(['s.py', '--json', '--root', 'C:/r'])
  })

  it('operator parses the save line hashes= cell into the commit axis (saveHashesOf 纯函数)', () => {
    expect(saveHashesOf(FIXTURE_SAVE_GREEN)).toEqual(['abc1234'])
    expect(saveHashesOf('SAVE_STATUS=DONE repo=/x repos=0/0 hashes=')).toEqual([])
    expect(saveHashesOf('SAVE_STATUS=DONE repo=/x repos=1/1 hashes=h1,h2 other=1')).toEqual(['h1', 'h2'])
    expect(saveHashesOf('garbage with no cell')).toEqual([])
    expect(saveHashesOf(null)).toEqual([])
    expect(saveHashesOf(undefined)).toEqual([])
  })
})

// -- real legs: production sources against real files, transcripts and git --

const REAL_VERDICT_SOURCES = () => createVerdictSources({
  origin: () => undefined,
  workspacePath: () => undefined,
  workspaceOwner: () => undefined,
  sessionDir: () => undefined,
})

function gitIn(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...env } }).trim()
}

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verdict-repo-'))
  gitIn(['init', '-q'], dir)
  gitIn(['config', 'user.email', 'test@example.com'], dir)
  gitIn(['config', 'user.name', 'test'], dir)
  return dir
}

function sessionDirOf(host: FakeHost, id: string): string {
  return join(host.home, 'sessions', '--Users-demo--', id.startsWith('session-') ? id.slice('session-'.length) : id)
}

describe('production third-source legs — real transcript files and real git repos', () => {
  it('operator greps a real zstd transcript for a taskRef (leg 1, 真转录)', async () => {
    // Given a real on-disk transcript that names its task
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    writeTranscript(host, SID, [
      userMsg('按 content/tech/ai/dsh/tasks.md#transcript-task 推进'),
      assistantMsg('已核落点头'),
    ])
    const prod = createVerdictSources({
      origin: () => undefined,
      workspacePath: () => undefined,
      workspaceOwner: () => undefined,
      sessionDir: (id) => (id === SID ? sessionDirOf(host, id) : undefined),
    })
    // When the leg reads the file
    const evidence = await prod.transcriptTaskRef(SID)
    // Then the taskRef is grepped out of the decoded frames
    expect(evidence).toEqual({ kind: 'found', taskRef: 'content/tech/ai/dsh/tasks.md#transcript-task' })
    // …a session with no transcript dir is a definitive `none`…
    expect(await prod.transcriptTaskRef('session-absent')).toEqual({ kind: 'none' })
    // …and a transcript without any taskRef is a definitive `none` too.
    const plainHost = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    writeTranscript(plainHost, SID, [userMsg('今天天气怎么样'), assistantMsg('晴')])
    const plain = createVerdictSources({
      origin: () => undefined,
      workspacePath: () => undefined,
      workspaceOwner: () => undefined,
      sessionDir: (id) => (id === SID ? sessionDirOf(plainHost, id) : undefined),
    })
    expect(await plain.transcriptTaskRef(SID)).toEqual({ kind: 'none' })
    // The gate composed on that clean `none` still lands the A-3 non-task pass.
    const gated = await computeFourTuple(SID, {
      ...fixtureSources({ bindings: { [SID]: undefined } }),
      transcriptTaskRef: plain.transcriptTaskRef,
    })
    expect(gated).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-non-task' }))
  })

  it('operator fails closed when the transcript file cannot be read (leg 1 读不到 → UNKNOWN)', async () => {
    // Given a session dir whose transcript NAME is a directory — readdir
    // finds it, readFileSync throws EISDIR (the unreadable face, not `none`).
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    const dir = sessionDirOf(host, SID)
    mkdirSync(join(dir, 'session.jsonl.zstd'), { recursive: true })
    const prod = createVerdictSources({
      origin: () => undefined,
      workspacePath: () => undefined,
      workspaceOwner: () => undefined,
      sessionDir: (id) => (id === SID ? dir : undefined),
    })
    expect(await prod.transcriptTaskRef(SID)).toBeNull()
    // Through the gate: contract folds to UNKNOWN (查不清即拦).
    const result = await computeFourTuple(SID, {
      ...fixtureSources({ bindings: { [SID]: undefined } }),
      transcriptTaskRef: prod.transcriptTaskRef,
    })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
    expect(result.readings.contract.note).toBe('third-source-unreadable')
  })

  it('operator greps real git commit messages for a taskRef (leg 2, 真 git)', async () => {
    // Given a repository whose commit message names a task
    const repo = tempRepo()
    writeFileSync(join(repo, 'a.md'), 'x\n')
    gitIn(['add', '.'], repo)
    gitIn(['commit', '-q', '-m', 'chore(tasks): content/tech/ai/dsh/tasks.md#real-git-task 落账'], repo)
    const prod = REAL_VERDICT_SOURCES()
    // When the leg reads the log
    // Then the taskRef is found…
    expect(await prod.commitTaskRef(repo)).toEqual({ kind: 'found', taskRef: 'content/tech/ai/dsh/tasks.md#real-git-task' })
    // …a repository without any commit is a definitive `none`…
    expect(await prod.commitTaskRef(tempRepo())).toEqual({ kind: 'none' })
    // …and a directory that is not a repository could not be read → null.
    expect(await prod.commitTaskRef(mkdtempSync(join(tmpdir(), 'verdict-nogit-')))).toBeNull()
  })
})

const MNOTE = 'D:/tech/m-note'
const REAL_DEBT_SCAN = join(MNOTE, 'scripts', 'dsh', 'debt-scan.py')

/** A clean repo whose HEAD commit adds an md line carrying a debt marker word. */
function debtRepo(): { dir: string; hash: string } {
  const dir = tempRepo()
  mkdirSync(join(dir, 'scripts', 'dsh'), { recursive: true })
  copyFileSync(REAL_DEBT_SCAN, join(dir, 'scripts', 'dsh', 'debt-scan.py'))
  writeFileSync(join(dir, 'base.md'), '# base\n')
  gitIn(['add', '.'], dir)
  gitIn(['commit', '-q', '-m', 'base'], dir)
  writeFileSync(join(dir, 'notes.md'), '排期里那条 待施工 还没立单。\n')
  gitIn(['add', 'notes.md'], dir)
  gitIn(['commit', '-q', '-m', 'notes: carry a debt marker'], dir)
  // Staging is empty after the commit — exactly the archive-time state.
  return { dir, hash: gitIn(['rev-parse', 'HEAD'], dir) }
}

/** The gate's sources for one real repo: fixture dims everywhere except the debt leg, which runs the production subprocess. */
function gateOn(dir: string, save: string): VerdictSources {
  const prod = createVerdictSources({
    origin: () => undefined,
    workspacePath: () => dir,
    workspaceOwner: () => 'ws-real',
    sessionDir: () => undefined,
  })
  return {
    ...fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-real' } }, root: dir, save }),
    debtScan: (root, commits) => prod.debtScan(root, commits),
  }
}

describe.runIf(existsSync(REAL_DEBT_SCAN))('real debt-scan.py end-to-end — acceptance ③④ (m-note 真脚本 + 临时 git 仓)', () => {
  it('operator reads RED from a commit-range marker while the staging area is empty (验收③)', async () => {
    // Given a repo whose HEAD commit adds `待施工` and an empty staging area
    const { dir, hash } = debtRepo()
    // When the gate runs the real script on the save line's commit axis
    const result = await verdict(gateOn(dir, `SAVE_STATUS=DONE repo=/x repos=1/1 hashes=${hash}`))
    // Then the debt dim is red — the old staged-only call read `diff 为空` pass here.
    expect(result.readings.debt).toEqual({ state: 'fail', source: 'scripts/dsh/debt-scan.py --json', note: 'debt-markers-1' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-debt' }))
  })

  it('operator reads PASS when the save chain declared no commit (验收④ 真·无提交 → 不误拦)', async () => {
    // Given the same clean repo but a save line with hashes= empty
    const { dir } = debtRepo()
    // When the gate runs the real script with no --commits (staged leg)
    const result = await verdict(gateOn(dir, 'SAVE_STATUS=DONE repo=/x repos=0/0 hashes='))
    // Then the documented empty-diff reading passes — no false block.
    expect(result.readings.debt).toEqual({ state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-diff-to-scan' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))
  })
})

// -- 案 B: the shared commit axis reads the task's own board row -------------
// -- (archive-lamp-head-drift-1212, T2 择定 2026-12-13; 三夹具 = 验收①) ------

describe('案 B axis — dims ride the task commits, never the workspace HEAD (archive-lamp-head-drift-1212)', () => {
  it('fixture①: HEAD diff 含词 ∧ 该单提交不含 → 该单 debt 维绿（轴 = 板行该单提交）', async () => {
    // Given a fixture whose board axis differs from the save line's declared
    // batch: the old wiring fed debt-scan the save line / workspace HEAD,
    // the new wiring feeds exactly the board-row task commits.
    const inner = fixtureSources({
      bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } },
      save: 'SAVE_STATUS=DONE repo=/x repos=1/1 hashes=deadbeef',
      commits: ['0badc0de'],
    })
    const seen: Array<readonly string[]> = []
    const sources: VerdictSources = {
      ...inner,
      debtScan: (_root: string, commits: readonly string[]): Promise<{ readonly count: number } | { readonly error: string }> => {
        seen.push(commits)
        // The task's own commits are clean; whoever committed to HEAD last
        // (the 词表撞叙事 red) is off this axis by construction.
        return Promise.resolve({ count: 0 })
      },
    }
    const result = await verdict(sources)
    expect(seen).toEqual([['0badc0de']])
    expect(result.readings.debt).toEqual({ state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))
  })

  it('fixture②: 该单提交含词 → debt 红（不虚空化）', async () => {
    const result = await verdict(fixtureSources({
      bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } },
      commits: ['feedface'],
      debt: { count: 2 },
    }))
    expect(result.readings.debt).toEqual({ state: 'fail', source: 'scripts/dsh/debt-scan.py --json', note: 'debt-markers-2' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-debt' }))
  })

  it('fixture③: 读不到该单提交 → pushed/debt 双 unreadable → UNKNOWN 拦（⛔ 读不到不放绿）', async () => {
    const result = await verdict(fixtureSources({
      bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } },
      commits: null,
    }))
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' }))
    expect(result.readings.pushed).toEqual({ state: 'unreadable', source: 'scripts/git/save-status.py (repos= cell)', note: 'task-commits-unreadable' })
    expect(result.readings.debt).toEqual({ state: 'unreadable', source: 'scripts/dsh/debt-scan.py --json', note: 'task-commits-unreadable' })
  })
})

const REAL_PREDICATE_CHECK = join(MNOTE, 'scripts', 'dsh', 'predicate-check.py')

/** A repo where HEAD carries a debt marker (someone else's later commit) while an earlier clean commit is the task's own save tip. */
function axisRepo(): { dir: string; clean: string; dirty: string } {
  const dir = tempRepo()
  mkdirSync(join(dir, 'content', 'tech', 'ai', 'dsh'), { recursive: true })
  writeFileSync(join(dir, 'content', 'tech', 'ai', 'dsh', 'tasks.md'), '# board\n')
  writeFileSync(join(dir, 'base.md'), '# base\n')
  // The production debtScan spawns `<root>/scripts/dsh/debt-scan.py`; the
  // fixture repo needs the real script on disk (same trick as axis-preflight).
  mkdirSync(join(dir, 'scripts', 'dsh'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'dsh', 'debt-scan.py'), readFileSync(REAL_DEBT_SCAN, 'utf8'))
  gitIn(['add', '.'], dir)
  gitIn(['commit', '-q', '-m', 'base'], dir)
  // The task's own save commit: clean, no marker words.
  writeFileSync(join(dir, 'notes.md'), '本单改动已入仓。\n')
  gitIn(['add', 'notes.md'], dir)
  gitIn(['commit', '-q', '-m', 'task: own save commit'], dir)
  const clean = gitIn(['rev-parse', 'HEAD'], dir)
  // Someone else's later commit onto HEAD: carries a marker word — the old
  // HEAD axis scanned THIS and red-flagged every session at that instant.
  writeFileSync(join(dir, 'intruder.md'), '排期里那条 待施工 还没立单。\n')
  gitIn(['add', 'intruder.md'], dir)
  gitIn(['commit', '-q', '-m', 'other: carries a debt marker'], dir)
  const dirty = gitIn(['rev-parse', 'HEAD'], dir)
  return { dir, clean, dirty }
}

/** Write the fixture board row for REF; `hash = null` = a row carrying no pointer at all (两源皆无). */
function writeAxisBoard(dir: string, hash: string | null): void {
  const tail = hash === null
    ? '  **【收口随注】** 本行无任何提交指针\n'
    : `  **【收口随注】** 落点头 \`${hash}\`\n`
  writeFileSync(join(dir, 'content', 'tech', 'ai', 'dsh', 'tasks.md'), `- [x] **夹具任务（taskRef 锚 = \`${REF}\`）** — 定义行\n${tail}`)
}

/** The gate on a real repo: fixture dims everywhere except the axis + debt legs, which run the production readers. */
function axisGate(dir: string): VerdictSources {
  const prod = createVerdictSources({
    origin: () => undefined,
    workspacePath: () => dir,
    workspaceOwner: () => 'ws-axis',
    sessionDir: () => undefined,
  })
  return {
    ...fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-axis' } }, root: dir, save: 'SAVE_STATUS=DONE repo=/x repos=1/1 hashes=fixture' }),
    taskCommits: (root, ref) => prod.taskCommits(root, ref),
    debtScan: (root, commits) => prod.debtScan(root, commits),
  }
}

describe.runIf(existsSync(REAL_DEBT_SCAN))('real board-row axis end-to-end — 案 B 三夹具 (验收①, m-note 真脚本 + 临时 git 仓)', () => {
  it('夹具①: HEAD diff 含词 ∧ 该单提交不含 → debt 绿（真 debt-scan 扫该单轴，⛔ 不扫 HEAD）', async () => {
    const { dir, clean } = axisRepo()
    writeAxisBoard(dir, clean)
    const gate = axisGate(dir)
    const seen: Array<readonly string[]> = []
    const sources: VerdictSources = {
      ...gate,
      debtScan: (root, commits) => {
        seen.push(commits)
        return gate.debtScan(root, commits)
      },
    }
    const result = await verdict(sources)
    expect(seen).toEqual([[clean]])
    expect(result.readings.debt).toEqual({ state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))
    // 执行包络（非判据）：真 git e2e（axisRepo 建仓提交 + python debt-scan spawn）基线 3.4–4.4s
    // 贴 vitest 默认 5s 天花板零余量 —— 2026-12-14 13:21 高压窗口实跑 12321ms 被 5s 打死
    // （R2–R6 同测全绿）；断言本体零改。
  }, 30_000)

  it('夹具②: 该单提交含词 → debt 红（真 debt-scan 命中 marker）', async () => {
    const { dir, dirty } = axisRepo()
    writeAxisBoard(dir, dirty)
    const result = await verdict(axisGate(dir))
    expect(result.readings.debt).toEqual({ state: 'fail', source: 'scripts/dsh/debt-scan.py --json', note: 'debt-markers-1' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-debt' }))
  }, 30_000)

  it('夹具③: 板行两源皆无 → taskCommits null → UNKNOWN 拦（读不到不放绿）', async () => {
    const { dir } = axisRepo()
    writeAxisBoard(dir, null)
    const gate = axisGate(dir)
    expect(await gate.taskCommits(dir, REF)).toBeNull()
    const result = await verdict(gate)
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' }))
    expect(result.readings.debt.note).toBe('task-commits-unreadable')
  }, 30_000)
})

describe.runIf(existsSync(REAL_PREDICATE_CHECK))('board-row extraction parity — TS port vs python _mc_extract_hashes (双造防漂移机检)', () => {
  const REF_PARITY = 'content/tech/ai/dsh/tasks.md#parity-task'
  const cases: ReadonlyArray<{ readonly name: string; readonly row: string; readonly expect: readonly string[] }> = [
    { name: 'primary-single', row: '  **【收口随注】** 落点头 `aaa1111`\n', expect: ['aaa1111'] },
    { name: 'primary-comma-chain', row: '  落点头 `aaa1111`,`bbb2222`\n', expect: ['aaa1111', 'bbb2222'] },
    { name: 'in-pair-comma-no-match', row: '  落点头 `aaa1111,bbb2222`\n', expect: [] },
    { name: 'parenthetical-tolerated', row: '  落点头（本批前段）= `aaa1111`\n', expect: ['aaa1111'] },
    { name: 'cross-task-skipped', row: '  #other 收口随注（落点头 `aaa1111`）\n', expect: [] },
    { name: 'endorsement-fallback', row: '  SAVE_STATUS=DONE repo=/x repos=1/1 hashes=ccc3333,ddd4444\n', expect: ['ccc3333', 'ddd4444'] },
  ]
  const tmp = mkdtempSync(join(tmpdir(), 'parity-board-'))
  cases.forEach((c, index) => {
    it(`parity: ${c.name}`, () => {
      const text = `- [x] **t（taskRef 锚 = \`${REF_PARITY}\`）** — 定义行\n${c.row}`
      const row = locateBoardRow(text, REF_PARITY)
      expect(row).not.toBeNull()
      if (row === null) return
      expect(extractRowCommits(row.block)).toEqual(c.expect)
      // The python original on the same row: its judge tail fails on the fake
      // hashes (exit 2) — but the `hashes=` line prints BEFORE it, which is
      // exactly the face this reader consumes.
      const board = join(tmp, `case-${index}.md`)
      writeFileSync(board, text)
      const run = spawnSync('python', [REAL_PREDICATE_CHECK, 'merge-check', '--taskref', REF_PARITY, '--task', board, '--row-line', String(row.line)], { encoding: 'utf8' })
      const match = /(?:^|\s)hashes=([0-9a-f][0-9a-f,]*)/.exec(run.stdout ?? '')
      const pyHashes = match === null ? [] : match[1].replace(/,+$/, '').split(',').filter((hash) => hash !== '')
      expect(pyHashes).toEqual(c.expect)
    })
  })
})

// -- seal-axis-marker-absorb-1216: 轴读源换代 --------------------------------
// -- 转录背书批（须与板行互证）→ 板行末段落点头 → UNKNOWN；A2 逐提交 ------------

/** One transcript record carrying `text` as its message body (the JSONL shape the reader walks). */
function jsonlEvent(type: string, text: string): string {
  return JSON.stringify({ type, data: { message: { content: [{ type: 'text', text }] } } })
}

/** The tool-output-face record (the only face that may declare a batch), as a transcript event. */
function toolResultMsg(text: string): Record<string, unknown> {
  return { type: 'tool/result', seq: 1, time: 1, data: { message: { source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text }] } } }
}

/** A well-formed endorsement line (save-status.py's declared face). */
function endorse(hashes: string): string {
  const n = hashes.split(',').filter(Boolean).length
  return `SAVE_STATUS=DONE repo=/x commits=${n}/${n} pushedBranch=${n}/${n} merged=${n}/${n} pushedMain=${n}/${n} auditCleaned=yes dirty=0 hashes=${hashes}`
}

describe('declaredBatchOf — 转录背书批读源（方案 A 主读源，纯函数）', () => {
  it('取整份转录里最后一条行首背书的 hashes= 清单（JSONL 行还原后按行首判）', () => {
    const text = [
      jsonlEvent('tool/result', endorse('aaa1111')),
      jsonlEvent('tool/result', `收口完成\n${endorse('bbb2222,ccc3333')}`),
    ].join('\n')
    expect(declaredBatchOf(text)).toEqual(['bbb2222', 'ccc3333'])
  })

  it('assistant 正文与流式残片只是引用，不构成轴（只有 tool/result 宣告批）', () => {
    // 正文引用一条完好背书：搬不动轴，轴仍是早前那条 tool/result。
    const quoted = jsonlEvent('assistant/message', `背书：\`${endorse('aaa1111')}\`\n**SAVE_STATUS=DONE**（4/4 四格全过）`)
    const withTool = [jsonlEvent('tool/result', endorse('bbb2222')), quoted].join('\n')
    expect(declaredBatchOf(withTool)).toEqual(['bbb2222'])
    // 纯正文引用（无 tool/result）→ null，回落板行。
    expect(declaredBatchOf(quoted)).toBeNull()
    // 流式残片（缺 commits=）截断在半句：不得把整份转录判成 null。
    const fragment = jsonlEvent('assistant/stream', 'SAVE_STATUS=DONE for the new batch')
    expect(declaredBatchOf([jsonlEvent('tool/result', endorse('ccc3333')), fragment].join('\n'))).toEqual(['ccc3333'])
    expect(declaredBatchOf(fragment)).toBeNull()
  })

  it('末条背书格式不全 → null（⛔ 不回退去挑更早的干净批）', () => {
    const text = [
      jsonlEvent('tool/result', endorse('aaa1111')),
      jsonlEvent('tool/result', 'SAVE_STATUS=DONE 口头说绿了'),
    ].join('\n')
    expect(declaredBatchOf(text)).toBeNull()
  })

  it('commits=n/n 与清单长度不符 / 非 hex 项 → null（自洽才成轴）', () => {
    expect(declaredBatchOf(jsonlEvent('tool/result', 'SAVE_STATUS=DONE repo=/x commits=3/3 hashes=aaa1111,bbb2222'))).toBeNull()
    expect(declaredBatchOf(jsonlEvent('tool/result', 'SAVE_STATUS=DONE repo=/x commits=1/1 hashes=not-a-hex'))).toBeNull()
  })

  it('无背书行 → null（legacy 会话回落板行）；反引号清单项按 seal 同口径剥壳', () => {
    expect(declaredBatchOf(jsonlEvent('user/message', '今天天气怎么样'))).toBeNull()
    expect(declaredBatchOf(jsonlEvent('tool/result', 'SAVE_STATUS=DONE repo=/x commits=1/1 hashes=`aaa1111`'))).toEqual(['aaa1111'])
  })
})

describe('extractRowLatestCommits — 板行末段落点头（多轮行不再整行入轴）', () => {
  const block = [
    '- [x] **任务（taskRef 锚 = `content/tech/ai/dsh/tasks.md#tail-task`）** — 定义行',
    '  **【收口随注·第一轮】** 落点头 `aaa1111`',
    '  **【收口随注·第二轮】** 落点头 `bbb2222`',
  ]

  it('整行读取（parity面，python 同源）仍取全部；末段读取只取最后一轮', () => {
    expect(extractRowCommits(block)).toEqual(['aaa1111', 'bbb2222'])
    expect(extractRowLatestCommits(block)).toEqual(['bbb2222'])
  })

  it('行内无任何落点头 → []（源侧折 null → 读不到拦，不猜）', () => {
    expect(extractRowLatestCommits(['- [x] 定义行', '  本行无任何提交指针'])).toEqual([])
  })
})

describe('axis chain — 转录背书批须与板行互证，末段落点头兜底（方案 A 接线）', () => {
  const base = { bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } }

  function recordingGate(spec: { batch?: readonly string[] | null; commits?: readonly string[] | null }): { sources: VerdictSources; seen: Array<readonly string[]> } {
    const seen: Array<readonly string[]> = []
    const sources: VerdictSources = {
      ...fixtureSources({ ...base, ...spec }),
      debtScan: (_root, commits) => {
        seen.push(commits)
        return Promise.resolve({ count: 0 })
      },
    }
    return { sources, seen }
  }

  it('与板行互证的背书批成轴（批内 hash 可多于板行末段）', async () => {
    const { sources, seen } = recordingGate({ batch: ['aaa1111', 'ccc3333'], commits: ['aaa1111'] })
    const result = await verdict(sources)
    expect(seen).toEqual([['aaa1111', 'ccc3333']])
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-pass' }))
  })

  it('未互证的背书批不入本单轴（多任务会话防串轴）→ 用板行末段', async () => {
    const { sources, seen } = recordingGate({ batch: ['ddd4444'], commits: ['aaa1111'] })
    await verdict(sources)
    expect(seen).toEqual([['aaa1111']])
  })

  it('板行无指针时背书批单源成轴（行缺不等于读不到）', async () => {
    const { sources, seen } = recordingGate({ batch: ['aaa1111'], commits: null })
    await verdict(sources)
    expect(seen).toEqual([['aaa1111']])
  })

  it('两源皆读不到 → task-commits-unreadable → UNKNOWN 拦（读不到不放绿）', async () => {
    const { sources } = recordingGate({ batch: null, commits: null })
    const result = await verdict(sources)
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-pushed' }))
    expect(result.readings.debt.note).toBe('task-commits-unreadable')
  })
})

/** A real repo where main carries two clean own commits, `side` carries a debt marker, and the merge brings the marker into main. */
function mergeRepo(): { dir: string; base: string; side: string; merge: string } {
  const dir = tempRepo()
  mkdirSync(join(dir, 'scripts', 'dsh'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'dsh', 'debt-scan.py'), readFileSync(REAL_DEBT_SCAN, 'utf8'))
  writeFileSync(join(dir, 'seed.md'), '种子提交（给后续提交一个 parent，debt-scan 的 h^..h 才成立）。\n')
  gitIn(['add', '.'], dir)
  gitIn(['commit', '-q', '-m', 'seed'], dir)
  writeFileSync(join(dir, 'clean.md'), '本单改动已入仓。\n')
  gitIn(['add', 'clean.md'], dir)
  gitIn(['commit', '-q', '-m', 'base'], dir)
  const base = gitIn(['rev-parse', 'HEAD'], dir)
  const main = gitIn(['rev-parse', '--abbrev-ref', 'HEAD'], dir)
  gitIn(['checkout', '-q', '-b', 'side'], dir)
  writeFileSync(join(dir, 'intruder.md'), '排期里那条 待施工 还没立单。\n')
  gitIn(['add', 'intruder.md'], dir)
  gitIn(['commit', '-q', '-m', 'other: carries a debt marker'], dir)
  const side = gitIn(['rev-parse', 'HEAD'], dir)
  gitIn(['checkout', '-q', main], dir)
  writeFileSync(join(dir, 'round2.md'), '第二轮改动已入仓。\n')
  gitIn(['add', 'round2.md'], dir)
  gitIn(['commit', '-q', '-m', 'task: round two'], dir)
  gitIn(['merge', '-q', '--no-ff', '-m', 'merge side', 'side'], dir)
  const merge = gitIn(['rev-parse', 'HEAD'], dir)
  return { dir, base, side, merge }
}

/** The gate on that repo with a declared batch axis: fixture dims, production debtScan (A2 逐提交). */
function batchGate(dir: string, batch: readonly string[]): VerdictSources {
  const prod = createVerdictSources({
    origin: () => undefined,
    workspacePath: () => dir,
    workspaceOwner: () => 'ws-axis',
    sessionDir: () => undefined,
  })
  return {
    ...fixtureSources({
      bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-axis' } },
      root: dir,
      save: 'SAVE_STATUS=DONE repo=/x repos=1/1 hashes=fixture',
      batch,
      commits: null,
    }),
    debtScan: (root, commits) => prod.debtScan(root, commits),
  }
}

describe.runIf(existsSync(REAL_DEBT_SCAN))('A2 逐提交 — 合并提交不扫他方带入内容（seal-axis-marker-absorb-1216，真 git + 真 debt-scan）', () => {
  it('轴含合并提交 → 绿（合并带入的他方词不入本单）；轴含被并分支本体 → 红（扫描器没松）', async () => {
    const { dir, side, merge } = mergeRepo()
    const merged = await verdict(batchGate(dir, [merge]))
    expect(merged.readings.debt).toEqual({ state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'no-debt-markers' })
    const control = await verdict(batchGate(dir, [side]))
    expect(control.readings.debt).toEqual({ state: 'fail', source: 'scripts/dsh/debt-scan.py --json', note: 'debt-markers-1' })
    expect(control).toEqual(expect.objectContaining({ verdict: 'UNSEALED', detail: '4t-red-debt' }))
  }, 30_000)

  it('夹在两枚轴提交之间的他方提交不被吸入（旧 first^..last 区间会读红）；放进轴即红', async () => {
    const { dir, base, side, merge } = mergeRepo()
    // `side` sits in the history BETWEEN base and the merge: the old range
    // `base^..merge` walked through it, the per-commit axis never does.
    const clean = await verdict(batchGate(dir, [base, merge]))
    expect(clean.readings.debt.note).toBe('no-debt-markers')
    const withIntruder = await verdict(batchGate(dir, [base, side, merge]))
    expect(withIntruder.readings.debt.note).toBe('debt-markers-1')
  }, 30_000)
})

describe('production sessionSaveHashes — 真转录背书批 → 过滤本仓外 hash 并旧→新排', () => {
  it('背书批按本仓解析（他仓 hash 滤掉）、按提交时间排序；无转录 → null', async () => {
    const dir = tempRepo()
    writeFileSync(join(dir, 'a.md'), 'a\n')
    gitIn(['add', '.'], dir)
    // Pin distinct committer times: two saves in the same second tie on %ct
    // (axis order then falls back to declaration order — the verdict is
    // unaffected because A2 sums per commit), and this test asserts the
    // oldest→newest reading, so its fixture must not be a coin flip.
    gitIn(['commit', '-q', '-m', 'a'], dir, { GIT_COMMITTER_DATE: '2026-01-01T00:00:00 +0000', GIT_AUTHOR_DATE: '2026-01-01T00:00:00 +0000' })
    const first = gitIn(['rev-parse', 'HEAD'], dir)
    writeFileSync(join(dir, 'b.md'), 'b\n')
    gitIn(['add', 'b.md'], dir)
    gitIn(['commit', '-q', '-m', 'b'], dir, { GIT_COMMITTER_DATE: '2026-01-01T00:00:10 +0000', GIT_AUTHOR_DATE: '2026-01-01T00:00:10 +0000' })
    const second = gitIn(['rev-parse', 'HEAD'], dir)
    const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
    // Declared newest-first + one hash of ANOTHER repo: the reader must keep
    // only what exists here and answer oldest→newest (debt-scan range order).
    // The trailing assistant quote declares a DIFFERENT batch: prose quotes of
    // the sentinel must not move the axis (only the tool face declares).
    writeTranscript(host, SID, [
      toolResultMsg(`收口 save\n${endorse(`${second},${first},ffffffffffffffff`)}`),
      assistantMsg(`背书贴文\n${endorse('deadbeef')}`),
    ])
    const prod = createVerdictSources({
      origin: () => undefined,
      workspacePath: () => dir,
      workspaceOwner: () => 'ws-axis',
      sessionDir: (id) => (id === SID ? sessionDirOf(host, id) : undefined),
    })
    expect(await prod.sessionSaveHashes(dir, SID)).toEqual([first, second])
    expect(await prod.sessionSaveHashes(dir, 'session-absent')).toBeNull()
  }, 30_000)
})

// -- native-face binding leg (mode② `?ids=`) — bindings-retire-consumers-1202 换源四态 --
/** Production sources whose `binding()` leg reads a mocked native face (module-level: no describe capture). */
function nativeProd(rows: readonly unknown[] | null, opts: { readonly status?: number; readonly owner?: string | null } = {}) {
  const status = opts.status ?? 200
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => (rows === null ? undefined : { ok: true, rows }),
    })),
  )
  return createVerdictSources({
    origin: () => 'http://127.0.0.1:3080',
    workspaceOwner: () => (opts.owner === undefined ? 'ws-native' : opts.owner),
    workspacePath: () => undefined,
    sessionDir: () => undefined,
  })
}

describe('production binding leg — native face ?ids= mapping (bindings-retire-consumers-1202)', () => {
  const NATIVE_REF = 'content/tech/ai/dsh/tasks.md#native-face-binding'
  const SRC = 'GET /api/session.query?ids='

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const nativeRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: SID,
    cwd: 'C:/virtual/m-note',
    origin: null,
    running: false,
    archived: false,
    taskRef: NATIVE_REF,
    ...extra,
  })

  it('alive: row ∧ taskRef ∧ ¬archived → alive, workspaceId from the in-process owner', async () => {
    const prod = nativeProd([nativeRow()])
    expect(await prod.binding(SID)).toEqual({ kind: 'alive', taskRef: NATIVE_REF, workspaceId: 'ws-native' })
    // mode② by-id query — the by-id leg, not the retired full ledger face.
    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string
    expect(url).toContain(`/api/session.query?ids=${SID}`)
  })

  it('dead: archived row → binding-not-alive (死/归档绑定仍红)', async () => {
    const prod = nativeProd([nativeRow({ archived: true })])
    expect(await prod.binding(SID)).toEqual({ kind: 'dead', taskRef: NATIVE_REF, workspaceId: 'ws-native' })
  })

  it('none: taskRef null (write side not landed) and row absent both fall to the third source', async () => {
    expect(await nativeProd([nativeRow({ taskRef: null })]).binding(SID)).toEqual({ kind: 'none' })
    expect(await nativeProd([]).binding(SID)).toEqual({ kind: 'none' })
  })

  it('S0 row shape: extensions.taskRef → alive/dead; extensions {} 缺键 → none (双行形同判, session-ext-area-design-1217)', async () => {
    const extRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: SID,
      cwd: 'C:/virtual/m-note',
      origin: null,
      running: false,
      archived: false,
      extensions: { taskRef: NATIVE_REF },
      ...extra,
    })
    expect(await nativeProd([extRow()]).binding(SID)).toEqual({ kind: 'alive', taskRef: NATIVE_REF, workspaceId: 'ws-native' })
    expect(await nativeProd([extRow({ archived: true })]).binding(SID)).toEqual({ kind: 'dead', taskRef: NATIVE_REF, workspaceId: 'ws-native' })
    expect(await nativeProd([extRow({ extensions: {} })]).binding(SID)).toEqual({ kind: 'none' })
  })

  it('none: no workspace owner mirrors the old workspaceId-less skip', async () => {
    expect(await nativeProd([nativeRow()], { owner: null }).binding(SID)).toEqual({ kind: 'none' })
  })

  it('null: non-200 (读挂) stays fail-closed UNKNOWN', async () => {
    expect(await nativeProd([nativeRow()], { status: 500 }).binding(SID)).toBeNull()
  })

  // Verdict-level four states (方案档 §六.1 夹具): the fold around the migrated leg.
  async function verdictWith(
    prod: ReturnType<typeof createVerdictSources>,
    e8: NonNullable<Parameters<typeof fixtureSources>[0]>['e8'] = { [NATIVE_REF]: 'done' },
  ) {
    return computeFourTuple(SID, { ...fixtureSources({ e8 }), binding: prod.binding })
  }

  it('verdict: alive row → pass / alive-binding with the new source label', async () => {
    const result = await verdictWith(nativeProd([nativeRow()]))
    expect(result.readings.contract).toEqual({ state: 'pass', source: SRC, note: 'alive-binding' })
    expect(result.verdict).toBe('DONE')
  })

  it('verdict: archived row → red binding-not-alive (该拦的仍拦)', async () => {
    const result = await verdictWith(nativeProd([nativeRow({ archived: true })]))
    expect(result.readings.contract).toEqual({ state: 'fail', source: SRC, note: 'binding-not-alive' })
    expect(result.verdict).toBe('UNSEALED')
  })

  it('verdict: taskRef null → third source clean → 4t-non-task (待钉点1 反例防线)', async () => {
    const result = await verdictWith(nativeProd([nativeRow({ taskRef: null })]))
    expect(result).toEqual(expect.objectContaining({ verdict: 'DONE', detail: '4t-non-task' }))
  })

  it('verdict: non-200 → bindings-unreadable → UNKNOWN fail-closed (查无 vs 读挂正交)', async () => {
    const result = await verdictWith(nativeProd([nativeRow()], { status: 503 }))
    expect(result.readings.contract).toEqual({ state: 'unreadable', source: SRC, note: 'bindings-unreadable' })
    expect(result).toEqual(expect.objectContaining({ verdict: 'UNKNOWN', detail: '4t-unreadable-contract' }))
  })
})
