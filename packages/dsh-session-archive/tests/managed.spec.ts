// @vitest-environment node
/**
 * 归档托管档 (archive-reliable-managed-1128 子任务B; **冻结档位推导层切除 =
 * row-perm-triaxis-1221, 2026-12-21**):
 * - B-⑥ session type → 类型缺省 (human/未记录 → 非托管, bot-* → 托管), 类型只
 *   决定缺省 —— 显式 override 恒胜;
 * - B-⑦ bidirectional human override through `POST /managed`, persisted in
 *   `managed.json` and restart-safe (an override that did not survive a new
 *   service instance is a rejection);
 * - B-⑧ `managedOnly` archives refuse non-managed ids (`not-managed`) and an
 *   unreadable mode store fails closed (`managed-state-unreadable`) — while
 *   the four-tuple gate keeps refusing red/UNKNOWN for managed ids too (该拦
 *   的仍要拦), and a plain manual archive still works for a non-managed id
 *   (非托管 = 等人工, not 禁人工);
 * - B-⑩ recovery channel unchanged: the archived session restores through
 *   the same `POST /unarchive` path;
 * - **推导层已切除 (row-perm-triaxis-1221)**: 旧「归档档位由冻结档位推导」
 *   (session-row-build-1202 §九②, `readFreezeControls` + checkpoint 收编 +
 *   2/4 参签名) 整段退役 —— 冻结权限与归档权限拆成两条独立轴 (8 组合独立
 *   表达), 归档轴缺省 = 类型二分直切不回填. 本文件断言唯一权威 = src 实读:
 *   managed-store.ts `defaultManagedMode(sessionClass)` 1 参、
 *   `resolveManaged(doc, id, sessionClass)` 3 参; janitor `managedState` /
 *   `setManaged` 走 `resolveManaged(managedDoc, id, identity.get(id))`,
 *   `sessionType` = identity 表回退 `?? 'human'`. 验收判据③ = 类缺省全类
 *   矩阵机检. 判据源 = 会话 row-perm-triaxis-1221 用户裁定原话「human 默认
 *   双非, worker 默认 双托」「boss 改双托」「直切不回填」, date 实读 2026-12-21.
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
import { createFakeHost, fakeContext, fixtureSources, greenHandoffReader, identityRowsFor } from './fixtures.ts'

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
/** Second id for the 切轴 integration leg (human class — the opposite flip). */
const HID = 'session-managed-human-1'
const REF = 'content/tech/ai/dsh/tasks.md#managed-task'

/** A green four-tuple service over a fake home (so the managed gate is the only refusal left). */
function greenService(host: ReturnType<typeof createFakeHost>): ArchiveService {
  const attention = (host as { attentionRecords?: Record<string, string> }).attentionRecords
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    verdictSources: fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } } }),
    handoffReader: greenHandoffReader,
    // session-attention-ext-1228: the type default reads the class off the
    // session's own extension record (injected here; production fetches
    // `session.query` rows). The retired account file is never written.
    ...(attention === undefined ? {} : { identityRows: identityRowsFor(attention) }),
  })
}

function greenHost(options: { attention?: Record<string, { class: string }> } = {}): ReturnType<typeof createFakeHost> {
  const host = createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
  if (options.attention !== undefined) {
    (host as { attentionRecords?: Record<string, string> }).attentionRecords = Object.fromEntries(
      Object.entries(options.attention).map(([id, entry]) => [id, entry.class]),
    )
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
      verdictSources: fixtureSources({ bindings: { [SID]: { taskRef: REF, workspaceId: 'ws-1' } }, e8: { [REF]: 'not-done' } }),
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

// 冻结档位推导层已切除 (row-perm-triaxis-1221, 2026-12-21): 旧 describe
// 「归档档位由冻结档位推导 (session-row-build-1202 §九② 拍板)」整段改写 ——
// 三轴拆分后冻结权限与归档权限是两条独立轴, 归档轴不再被冻结轴收编.
describe('冻结档位推导层已切除 (row-perm-triaxis-1221, 2026-12-21)', () => {
  it('验收判据③ 类缺省机检: defaultManagedMode 全类矩阵 — 类型二分, 冻结档位无处可传', () => {
    // 全类矩阵 (IdentityClass 域 = human | bot-boss | bot-worker + undefined):
    // human/未记录 → 非托管 (双非), 任何 bot-* → 托管 (双托, boss 改双托).
    expect(defaultManagedMode('human')).toBe('non-managed')
    expect(defaultManagedMode(undefined)).toBe('non-managed')
    expect(defaultManagedMode('bot-boss')).toBe('managed')
    expect(defaultManagedMode('bot-worker')).toBe('managed')
    // 旧推导签名的冻结档位参数已删 (TS 编译即闸, 此处运行时 arity 复核):
    // defaultManagedMode 1 参 / resolveManaged 3 参, 冻结档位值 (auto/human-*)
    // 在归档轴推导面无处可落.
    expect(defaultManagedMode.length).toBe(1)
    expect(resolveManaged.length).toBe(3)
  })

  it('resolveManaged (3 参): override 恒胜, 缺省纯看类型 — 旧「gear 收编」语义退役', () => {
    // override 最优先, 且与类型缺省方向无关 (human + override managed → 托管).
    const withOverride = { version: 1 as const, entries: { [SID]: 'managed' as const } }
    expect(resolveManaged(withOverride, SID, 'human')).toEqual({ mode: 'managed', source: 'override' })
    // 缺省纯看类型: 旧断言 (class human + gear auto → 托管 / bot-worker +
    // gear human-thaw → 非托管) 随推导层退役, 现只由类型决定.
    const empty = { version: 1 as const, entries: {} }
    expect(resolveManaged(empty, SID, 'human')).toEqual({ mode: 'non-managed', source: 'default' })
    expect(resolveManaged(empty, SID, undefined)).toEqual({ mode: 'non-managed', source: 'default' })
    expect(resolveManaged(empty, SID, 'bot-worker')).toEqual({ mode: 'managed', source: 'default' })
    expect(resolveManaged(empty, SID, 'bot-boss')).toEqual({ mode: 'managed', source: 'default' })
    // 反向 override 也可表达: 归档轴任一值 × 任一类型 (轴独立 = 8 组合可表达
    // 的归档半边, 直切不回填).
    const down = { version: 1 as const, entries: { [SID]: 'non-managed' as const } }
    expect(resolveManaged(down, SID, 'bot-worker')).toEqual({ mode: 'non-managed', source: 'override' })
    // 模式库不可读 → fail-closed 非托管 (B-⑧ 契约不动).
    expect(resolveManaged(null, SID, 'bot-worker')).toEqual({ mode: 'non-managed', source: 'default' })
  })

  it('POST /managed 不读冻结投影检查点 (推导层已切除: bot+人解 → 仍托管, human+托管 → 仍非托管)', async () => {
    const host = greenHost({ attention: { [SID]: { class: 'bot-worker' }, [HID]: { class: 'human' } } })
    // 两份冻结投影检查点落盘 —— 旧语义会把它们收编进归档缺省 (human-thaw →
    // 非托管 / auto → 托管); 切轴后 managedState 根本不读它们, 归档轴只看
    // 类型缺省 (直切不回填).
    const dir = join(host.home, 'storages', 'session_projcache', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${SID}.json`), JSON.stringify({
      record: { rows: { freezeControl: { val: { control: 'human-thaw', audit: [], class: 'bot-worker' } } } },
    }))
    writeFileSync(join(dir, `${HID}.json`), JSON.stringify({
      record: { rows: { freezeControl: { val: { control: 'auto', audit: [], class: 'human' } } } },
    }))
    const service = greenService(host)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)
    const queried = await post(url, '/api/dsh-session-archive/managed', { ids: [SID, HID] })
    expect(queried.status).toBe(200)
    // bot-worker + 检查点 human-thaw → 托管 (旧: 非托管); human + 检查点
    // auto → 非托管 (旧: 托管) —— 两向翻转即切除面的 wire 级实证.
    expect(queried.body.results).toEqual([
      { id: SID, mode: 'managed', source: 'default', sessionType: 'bot-worker' },
      { id: HID, mode: 'non-managed', source: 'default', sessionType: 'human' },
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
