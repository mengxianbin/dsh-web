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

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { defaultManagedMode, deserializeManaged, managedPath, readFreezeControls, readManaged, resolveManaged, writeManaged } from '../src/host/managed-store.ts'
import { deserializeLedger } from '../src/host/ledger.ts'
import { createFakeHost, fakeContext, fixtureSources, greenHandoffReader } from './fixtures.ts'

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
    handoffReader: greenHandoffReader,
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
      handoffReader: greenHandoffReader,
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

describe('归档档位由冻结档位推导 (session-row-build-1202 §九② 拍板)', () => {
  it('defaultManagedMode: 人解/人冻 → 非托管, 托管 → 托管; 无 FSM 记录回退类型默认; 读不到 fail-closed', () => {
    // 冻结档位在场 → 由它推导 (归档档位被冻结档位收编, §二#8).
    expect(defaultManagedMode('bot-worker', 'human-thaw')).toBe('non-managed')
    expect(defaultManagedMode('bot-worker', 'human-freeze')).toBe('non-managed')
    expect(defaultManagedMode('human', 'auto')).toBe('managed')
    expect(defaultManagedMode(undefined, 'auto')).toBe('managed')
    // 会话无 FSM 记录 → 回退原 sessionClass 默认 (fail-safe, 旧行为逐字不变).
    expect(defaultManagedMode('bot-worker')).toBe('managed')
    expect(defaultManagedMode('human')).toBe('non-managed')
    expect(defaultManagedMode(undefined)).toBe('non-managed')
    // FSM state 读不到 (null) → fail-closed 保守: 自动化宁可不归档.
    expect(defaultManagedMode('bot-worker', null)).toBe('non-managed')
    expect(defaultManagedMode('human', null)).toBe('non-managed')
  })

  it('resolveManaged: override 仍最优先, 推导只改默认面', () => {
    const withOverride = { version: 1 as const, entries: { [SID]: 'managed' as const } }
    expect(resolveManaged(withOverride, SID, 'human', new Map([[SID, 'human-freeze']])))
      .toEqual({ mode: 'managed', source: 'override' })
    const empty = { version: 1 as const, entries: {} }
    expect(resolveManaged(empty, SID, 'human', new Map([[SID, 'auto']]))).toEqual({ mode: 'managed', source: 'default' })
    expect(resolveManaged(empty, SID, 'bot-worker', new Map([[SID, 'human-thaw']]))).toEqual({ mode: 'non-managed', source: 'default' })
    expect(resolveManaged(empty, SID, 'bot-worker', null)).toEqual({ mode: 'non-managed', source: 'default' })
    // 模式库不可读仍最保守 (B-⑧ 契约不动).
    expect(resolveManaged(null, SID, 'bot-worker', new Map([[SID, 'auto']]))).toEqual({ mode: 'non-managed', source: 'default' })
  })

  it('readFreezeControls: 无投影目录 → 空表, 按 checkpoint 档位入表, 目录不可读 → null (fail-closed)', async () => {
    const host = greenHost()
    // 冻结投影检查点缺席 = 插件没挂 / 会话都没设过档 → 空表 (回退类型默认, 不是激进值).
    expect(await readFreezeControls(host.home)).toEqual(new Map())

    const dir = join(host.home, 'storages', 'session_projcache', 'sessions')
    mkdirSync(dir, { recursive: true })
    // 检查点 = `rows.freezeControl.val`（单源 = 会话侧投影键, freeze-exit-fsm-1203 分期 3）。
    const checkpoint = (control: unknown): string => JSON.stringify({
      record: { rows: { freezeControl: { val: { control, audit: [], class: 'bot-boss' } } } },
    })
    writeFileSync(join(dir, `${SID}.json`), checkpoint('human-freeze')) // 光身 id 文件名 → session- 前缀化
    writeFileSync(join(dir, 'session-auto-1.json'), checkpoint('auto'))
    writeFileSync(join(dir, 'session-thaw-1.json'), checkpoint('human-thaw'))
    writeFileSync(join(dir, 'session-class-only-1.json'), JSON.stringify({ record: { rows: { sessionClass: { val: 'human' } } } }))
    const map = await readFreezeControls(host.home)
    expect(map?.get(SID)).toBe('human-freeze')
    expect(map?.get('session-auto-1')).toBe('auto')
    expect(map?.get('session-thaw-1')).toBe('human-thaw')
    expect(map?.has('session-class-only-1')).toBe(false) // 无档位行 → 不入表（缺省归 session-class 腿）
    expect(map?.size).toBe(3)

    // 目录读不到（占位文件 → readdir 非 ENOENT）→ fail-closed null（读不到 = 保守）。
    rmSync(dir, { recursive: true, force: true })
    writeFileSync(dir, 'not a directory', 'utf8')
    expect(await readFreezeControls(host.home)).toBeNull()
  })

  it('readFreezeControls: 未设档位/单文件坏 → 不入表, 走 session-class 腿（与 §6.2 分档逐字等价）', async () => {
    const host = greenHost()
    const dir = join(host.home, 'storages', 'session_projcache', 'sessions')
    mkdirSync(dir, { recursive: true })
    // 四种「没有已存档位」的形态：存 null（从未设过）/ 无档位行 / 单文件坏 / 会话缺席。
    writeFileSync(join(dir, 'session-null.json'), JSON.stringify({
      record: { rows: { freezeControl: { val: { control: null, audit: [], class: 'human' } } } },
    }))
    writeFileSync(join(dir, 'session-nogear.json'), JSON.stringify({ record: { rows: { seal: { val: 'x' } } } }))
    writeFileSync(join(dir, 'session-broken.json'), '{not json')
    const map = await readFreezeControls(host.home)
    expect(map).toEqual(new Map())
    // 这些会话在 resolveManaged 里走既有 session-class 腿；因 IdentityClass 与分档
    // 同为三值域，该腿结果与 §6.2 分档（human·未知 → human-thaw、bot* → auto）一致。
    const doc = { version: 1 as const, entries: {} }
    expect(resolveManaged(doc, 'session-null', 'human', map)).toEqual({ mode: 'non-managed', source: 'default' })
    expect(resolveManaged(doc, 'session-null', 'bot-boss', map)).toEqual({ mode: 'managed', source: 'default' })
    expect(resolveManaged(doc, 'session-nogear', undefined, map)).toEqual({ mode: 'non-managed', source: 'default' })
    expect(resolveManaged(doc, 'session-broken', 'bot-worker', map)).toEqual({ mode: 'managed', source: 'default' })
    // 等价性背书：缺省腿与分档腿分别走，结果逐字相同（三值域映射）。
    expect(defaultManagedMode('human', undefined)).toBe(defaultManagedMode('human', 'human-thaw'))
    expect(defaultManagedMode('bot-boss', undefined)).toBe(defaultManagedMode('bot-boss', 'auto'))
    expect(defaultManagedMode(undefined, undefined)).toBe(defaultManagedMode(undefined, 'human-thaw'))
    // 镜像整体读不到 → null → fail-closed 非托管（语义逐字不变）。
    expect(resolveManaged(doc, 'session-null', 'bot-boss', null)).toEqual({ mode: 'non-managed', source: 'default' })
  })

  it('POST /managed derives from the freeze control on disk (integration: bot + 人解 → 非托管)', async () => {
    const host = greenHost({ attention: { [SID]: { class: 'bot-worker' } } })
    // 类型默认本会是 managed (bot-worker); 会话侧已存档位 human-thaw ⇒ 收编为非托管.
    const dir = join(host.home, 'storages', 'session_projcache', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${SID}.json`), JSON.stringify({
      record: { rows: { freezeControl: { val: { control: 'human-thaw', audit: [], class: 'bot-worker' } } } },
    }))
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    // 类型默认本会是 managed (bot-worker); 冻结档位 human-thaw 收编为非托管.
    const queried = await post(url, '/api/dsh-session-archive/managed', { ids: [SID] })
    expect(queried.body.results).toEqual([
      { id: SID, mode: 'non-managed', source: 'default', sessionType: 'bot-worker' },
    ])
    await service.stop()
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
