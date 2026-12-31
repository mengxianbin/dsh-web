// @vitest-environment node
/**
 * 件1 账绑事实（archive-driver-single-source-1230）：转移事实的唯一写口 =
 * `recordArchiveFact`，台账 + journal 从此绑在事实出口上——
 *
 *  - **外部通道**（harness 原生 UI / better-sidebar / remote-bridge / agent
 *    工具）归档时插件的 `/archive` 从没被调用，但 `workspace/session-archived`
 *    事件必达 → 事件腿 `recordExternalFact` 补账（17 条双账漂移的根因洞）；
 *  - **本插件自己发起**的转移在 `await archiveSession` 前登记 `selfRecording`
 *    标记 → 事件腿让路 → 一次状态转移 = 一行台账 + 一行 journal；
 *  - **幂等护栏**：同一转移的重复事件不重记，也不把发起方写好的富条目
 *    （`source:'manual'` + actor）冲成 `observed`；
 *  - **时刻单源（甲案）**：事件腿读 host 的 `archivedAtById`，不读插件自己钟。
 *
 * ⛔ 沙箱：每例都跑在 `createFakeHost` 的 mkdtemp dshHome 上，够不到真实
 * workspace（AGENTS「DSH 专有规则」节，2026-10-24 误归档事故）。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ArchiveService } from '../src/host/janitor.ts'
import { writeJsonAtomic } from '../src/host/ledger.ts'
import { createFakeHost, fakeEventContext, fixtureSources, greenHandoffReader, type FakeHost } from './fixtures.ts'

/** host 侧归档时刻（夹具预置；实链路由 harness 在 archiveSession 里盖戳）。 */
const HOST_STAMP = 1_700_000_000_000

interface JournalRow {
  id: string
  op: string
  at: number
  actor?: string
  entry?: Record<string, unknown>
}

function journalPath(host: FakeHost): string {
  return join(host.home, 'dsh-session-archive', 'archive-events.jsonl')
}

function readRows(host: FakeHost): JournalRow[] {
  const path = journalPath(host)
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (raw.trim() === '') return []
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JournalRow)
}

/**
 * 事件腿的 journal 写是 fire-and-forget（`void this.journal(...)`）→ 轮询到
 * 行数够，或超时抛（不静默通过）。
 */
async function waitForRows(host: FakeHost, min: number): Promise<JournalRow[]> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = readRows(host)
    if (rows.length >= min) return rows
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`journal 未在 2s 内落够 ${min} 行（实得 ${readRows(host).length}）`)
}

/** 静置一拍：让「本该落的行」有机会落下，再断言「没落」。 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 60))
}

async function settledService(host: FakeHost): Promise<ArchiveService> {
  const service = new ArchiveService(fakeEventContext(host).ctx as never, {
    dshHome: host.home,
    verdictSources: fixtureSources(),
    handoffReader: greenHandoffReader,
  })
  service.applyConfig({ enabled: true })
  await service.start()
  return service
}

function externalHost(): FakeHost {
  return createFakeHost({
    feedItems: [{ sessionId: 'session-a', updatedAt: 1 }],
    persistedIds: ['session-a'],
    dirs: ['session-a'],
    archivedAtById: { 'session-a': HOST_STAMP },
  })
}

describe('件1 事件腿：外部通道的归档事实补账', () => {
  it('原生归档事件落一行台账（source=observed，时刻读 host 钟）+ 一行 journal', async () => {
    const host = externalHost()
    const { ctx, emit } = fakeEventContext(host)
    const service = new ArchiveService(ctx as never, {
      dshHome: host.home,
      verdictSources: fixtureSources(),
      handoffReader: greenHandoffReader,
    })
    service.applyConfig({ enabled: true })
    await service.start()
    try {
      // Given: 事件还没到，账面干净（没有任何回填腿替事件腿写账）
      expect(service.ledgerSnapshot().entries['session-a']).toBeUndefined()

      // When: harness 走自己的 registry 通道归档（/archive 路由从未被调用），
      // 随后按真实链路在 durable write 之后派发事件
      await host.registry.archiveSession('session-a')
      emit('workspace/session-archived', { sessionId: 'session-a' })

      // Then: 台账立刻有账，且时刻 = host 的归档戳（甲案：不读插件自己钟——
      // 插件钟是当前毫秒，HOST_STAMP 是固定历史时刻，读错即断言红）
      expect(service.ledgerSnapshot().entries['session-a']).toEqual({
        archivedAt: HOST_STAMP,
        source: 'observed',
      })

      // And: journal 恰好一行 op=archive，行内条目与台账同刻
      const rows = await waitForRows(host, 1)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        id: 'session-a',
        op: 'archive',
        entry: { archivedAt: HOST_STAMP, source: 'observed' },
      })
    } finally {
      service.stop()
    }
  })

  it('解档事件清台账，并把被删条目快照进 journal（B′ 语义）', async () => {
    const host = externalHost()
    const { ctx, emit } = fakeEventContext(host)
    const service = new ArchiveService(ctx as never, {
      dshHome: host.home,
      verdictSources: fixtureSources(),
      handoffReader: greenHandoffReader,
    })
    service.applyConfig({ enabled: true })
    await service.start()
    try {
      await host.registry.archiveSession('session-a')
      emit('workspace/session-archived', { sessionId: 'session-a' })
      await waitForRows(host, 1)

      // When: 外部通道解档（真实链路在 durable write 之前派发这个事件）
      await host.registry.unarchiveSession('session-a')
      emit('workspace/session-unarchiving', { sessionId: 'session-a' })

      // Then: 写前台账即清（防死条目），journal 第二行带原条目快照
      expect(service.ledgerSnapshot().entries['session-a']).toBeUndefined()
      const rows = await waitForRows(host, 2)
      expect(rows).toHaveLength(2)
      expect(rows[1]).toMatchObject({ id: 'session-a', op: 'unarchive' })
      expect(rows[1].entry).toMatchObject({
        archivedAt: HOST_STAMP,
        source: 'observed',
      })
    } finally {
      service.stop()
    }
  })

  it('同一转移的重复事件不重记：一行台账 + 一行 journal', async () => {
    const host = externalHost()
    const { ctx, emit } = fakeEventContext(host)
    const service = new ArchiveService(ctx as never, {
      dshHome: host.home,
      verdictSources: fixtureSources(),
      handoffReader: greenHandoffReader,
    })
    service.applyConfig({ enabled: true })
    await service.start()
    try {
      await host.registry.archiveSession('session-a')
      emit('workspace/session-archived', { sessionId: 'session-a' })
      const first = await waitForRows(host, 1)
      expect(first).toHaveLength(1)

      // 事件重放（harness 重试 / 手工补发）——账面与 journal 都不动
      emit('workspace/session-archived', { sessionId: 'session-a' })
      emit('workspace/session-archived', { sessionId: 'session-a' })
      await settle()
      expect(readRows(host)).toHaveLength(1)
      expect(service.ledgerSnapshot().entries['session-a']).toEqual({
        archivedAt: HOST_STAMP,
        source: 'observed',
      })
    } finally {
      service.stop()
    }
  })

  it('不冲掉发起方写好的富条目：已记且同刻 → 事件腿直接让路（0 行 journal）', async () => {
    const host = externalHost()
    // Given: 本插件先前按 manual 落过富条目（同刻 = 同一次状态转移）
    await writeJsonAtomic(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), {
      version: 1,
      entries: {
        'session-a': { archivedAt: HOST_STAMP, source: 'manual', actor: 'session-boss' },
      },
    })
    const { ctx, emit } = fakeEventContext(host)
    const service = new ArchiveService(ctx as never, {
      dshHome: host.home,
      verdictSources: fixtureSources(),
      handoffReader: greenHandoffReader,
    })
    service.applyConfig({ enabled: true })
    await service.start()
    try {
      await host.registry.archiveSession('session-a')
      emit('workspace/session-archived', { sessionId: 'session-a' })
      await settle()

      // Then: 富条目原样（source/actor 未被冲成 observed），journal 零行
      expect(service.ledgerSnapshot().entries['session-a']).toEqual({
        archivedAt: HOST_STAMP,
        source: 'manual',
        actor: 'session-boss',
      })
      expect(readRows(host)).toHaveLength(0)
    } finally {
      service.stop()
    }
  })
})

describe('件1 让路：本插件自己发起的转移只记一次', () => {
  it('harness 在归档中途派发事件 → 一行台账 + 一行 journal，富条目不被覆盖', async () => {
    const host = externalHost()
    const { ctx, emit } = fakeEventContext(host)
    // 真实链路：registry 归档（durable write）之后 harness派发事件——事件落在
    // 插件 `await archiveSession` 期间，此时 selfRecording 标记还挂着
    const realArchive = host.registry.archiveSession.bind(host.registry)
    host.registry.archiveSession = async (id: string): Promise<void> => {
      await realArchive(id)
      emit('workspace/session-archived', { sessionId: id })
    }
    const service = new ArchiveService(ctx as never, {
      dshHome: host.home,
      verdictSources: fixtureSources(),
      handoffReader: greenHandoffReader,
    })
    service.applyConfig({ enabled: true })
    await service.start()
    try {
      // When: 插件走自己的 /archive 腿（manual + 渠道 actor——身份门三分类里
      // 无 identityRows 的夹具会拒掉 unclassified actor，见 janitor.spec 同款）
      const response = await service.archive(['session-a'], 'manual', undefined, 'manual')
      expect(response.results).toEqual([{ id: 'session-a', status: 'ok' }])
      await settle()

      // Then: 台账 = 发起方的富条目（事件腿让路，没写成 observed）
      expect(service.ledgerSnapshot().entries['session-a']).toMatchObject({
        source: 'manual',
        actor: 'manual',
      })
      // journal = 发起方那一行，事件腿没造第二行
      const rows = readRows(host)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: 'session-a', op: 'archive', actor: 'manual' })
    } finally {
      service.stop()
    }
  })
})
