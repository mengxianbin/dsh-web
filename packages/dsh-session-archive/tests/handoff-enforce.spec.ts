// @vitest-environment node
/**
 * 执行面 enforcement 腿 (archive-handoff-gate-1206) + 串行闸判据
 * (archive-abort-save-1202 丙裁定, 用户 2026-12-09「可归档判据 = 交接双层结构」)。
 *
 *  ① 默认 OFF（翻闸位保留）: `HANDOFF_ENFORCE_DEFAULT` 仍钉 `false`（反例 = 默认改 ON
 *     未观察先硬拦），seal-check 的只报字段不动；但**归档腿的交接判据不再看这个开关**
 *     —— 串行闸在 seal gate 之前、全 source 读一次会话级 verdict：GREEN 归档、
 *     非 GREEN 一律 `deferred`（排到轮 end 重算，⛔ 不是拒收回执）。四元组红档仍
 *     走旧 `seal-required` 回执且不付 spawn（可用性②）；`wouldBlock` 仍纯上报。
 *  ② ON = **formula 乙分层** (T2 裁定, callId `call_00dda47be4f24dd1ad78fba1`
 *     「3. Q1 乙」): 会话级 GREEN admits, RED/UNKNOWN fail-closed 不放行 —— 丙裁定后
 *     这两支的落点从「seal-required 拒」变成「deferred 延后」（判据先在串行闸判过），
 *     seal gate 里的 enforce 块经 `handoffReading` 的 per-request memo 复用同一次
 *     读数（单请求一次付费）；**线级红只报不拦**、`force` 仍压过一切、四元组红档
 *     回执逐字节同形。
 *  ③ 四元组零回归锚: foldFourTuple/TUPLE_REMEDIES stay the receipt data
 *     source (the 4t-red receipt under ON is byte-identical to OFF).
 *
 * Reader answers ride the same full-shape fixture builder as
 * handoff-seal-check.spec (spec §五 shape); the spawn seam is injected, so
 * no python runs on this path (except the module's own real-timeout leg,
 * which lives in handoff-seal-check.spec).
 * @module tests/handoff-enforce.spec
 */

import { afterAll, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { HANDOFF_ENFORCE_DEFAULT } from '../src/host/handoff.ts'
import type { HandoffReading, SealRef } from '../src/core/types.ts'
import { createFakeHost, fakeContext, fixtureSources, type FakeHost } from './fixtures.ts'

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

const GREEN_REF = 'content/tech/ai/dsh/tasks.md#enforce-green'
const RED_REF = 'content/tech/ai/dsh/tasks.md#enforce-red'

function gateHost(ids: string[]): FakeHost {
  return createFakeHost({
    feedItems: ids.map((sessionId) => ({ sessionId, updatedAt: 1 })),
    persistedIds: ids,
  })
}

/** All-green four-tuple by default; `redTask` flips E8 to fail for the red twin. */
function gateSources(): ReturnType<typeof fixtureSources> {
  return fixtureSources({
    bindings: {
      'session-green': { taskRef: GREEN_REF, workspaceId: 'ws-fixture' },
      'session-red': { taskRef: RED_REF, workspaceId: 'ws-fixture' },
    },
    fsm: {
      [GREEN_REF]: { state: 'done', history: [{ event: 'E8' }] },
      [RED_REF]: { state: 'active', history: [] },
    },
  })
}

// ── 读取器答案构造器（与 handoff-seal-check.spec 同 §五 形状） ──────────

type Cell = 'pass' | 'fail' | 'na' | 'unreadable'

const SESSION_ORDER = ['five-clean', 'ctx', 'handoff-block', 'transcript-readable'] as const
const LINE_ORDER = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'] as const
const ACTUAL_OF: Record<Cell, string> = {
  pass: '在场（夹具实读）',
  fail: '缺席（夹具实读）',
  na: '不适用（夹具实读）',
  unreadable: '读挂（夹具实读）',
}

/** The reader's stdout JSON: 4 session rows + optional `lines` info row + one line's six questions. */
function readerAnswer(spec: {
  readonly sessionId: string
  readonly session?: Readonly<Record<string, Cell>>
  readonly info?: Cell
  readonly lines?: Readonly<Record<string, Readonly<Record<string, Cell>>>>
}): string {
  const criteria: Record<string, unknown>[] = []
  for (const id of SESSION_ORDER) {
    const state = spec.session?.[id] ?? 'pass'
    criteria.push({ id, layer: 'session', name: id, expected: id, actual: ACTUAL_OF[state], state })
  }
  if (spec.info !== undefined && spec.lines !== undefined) {
    criteria.push({ id: 'lines', layer: 'session', name: 'lines', expected: 'lines', actual: ACTUAL_OF[spec.info], state: spec.info })
  }
  for (const [ref, byQuestion] of Object.entries(spec.lines ?? {})) {
    for (const id of LINE_ORDER) {
      const state = byQuestion[id] ?? 'pass'
      criteria.push({ id, layer: 'line', lineRef: ref, name: id, expected: id, actual: ACTUAL_OF[state], state })
    }
  }
  const states = new Set(criteria.map((row) => String(row.state)))
  const verdict = states.has('fail')
    ? 'RED'
    : states.has('unreadable')
      ? 'UNKNOWN'
      : criteria.some((row) => row.layer === 'session' && row.state === 'pass')
        ? 'GREEN'
        : 'UNKNOWN'
  return JSON.stringify({ sessionId: spec.sessionId, verdict, criteria })
}

/** Full-shape GREEN for the bound line. */
const greenAnswer = (sessionId: string, ref = GREEN_REF): string =>
  readerAnswer({ sessionId, info: 'na', lines: { [ref]: {} } })

/** Full-shape RED: session-level s1 red. */
const redAnswer = (sessionId: string): string =>
  readerAnswer({ sessionId, session: { 'five-clean': 'fail' }, info: 'na', lines: { [GREEN_REF]: {} } })

/** Formula 乙 case: 会话级全绿 + 线级一问红（线级只报不拦的主用例）。 */
const sessionGreenLineRedAnswer = (sessionId: string): string =>
  readerAnswer({ sessionId, info: 'na', lines: { [GREEN_REF]: { q3: 'fail' } } })

/** Formula 乙 case: 会话级全绿 + 线级一问 unreadable（线级 UNKNOWN 同样只报不拦）。 */
const sessionGreenLineUnreadableAnswer = (sessionId: string): string =>
  readerAnswer({ sessionId, info: 'na', lines: { [GREEN_REF]: { q5: 'unreadable' } } })

function serviceWith(
  reader: (id: string, root: string) => Promise<string>,
  ids: string[] = ['session-green', 'session-red'],
): ArchiveService {
  const host = gateHost(ids)
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    verdictSources: gateSources(),
    handoffReader: reader,
  })
}

/** Archive one id through the service the way the route does (gate = `{}` unless given). */
async function archiveId(service: ArchiveService, id: string, gate?: { readonly handoffEnforce?: boolean; readonly force?: { readonly reason: string } }) {
  return service.archive([id], 'manual', undefined, 'manual', gate ?? {})
}

/** The `seal` receipt of a one-id batch result (module scope: pure projection). */
function sealOf(result: { results: readonly { seal?: SealRef }[] }): SealRef | undefined {
  return result.results[0]?.seal
}

// ── ① 默认 OFF — 只报不拦 + 翻闸位钉死 ─────────────────────────────────

describe('① 默认 OFF — seal-required 走旧四元组路径、读数只报', () => {
  it('HANDOFF_ENFORCE_DEFAULT is pinned false (翻闸位预留: 默认改 ON = T2 归用户)', () => {
    expect(HANDOFF_ENFORCE_DEFAULT).toBe(false)
  })

  it('seal-check 报 handoffVerdict/wouldBlock 只读字段，row.verdict/detail 一字不动', async () => {
    const reader = vi.fn(async (id: string) => redAnswer(id))
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })).body.results[0]
    // 只报面：读数随行带出，会话级 RED → wouldBlock true（纯上报，公式乙）
    expect(row.handoffVerdict).toBe('RED')
    expect(row.handoffSessionVerdict).toBe('RED')
    expect(row.wouldBlock).toBe(true)
    expect(row.lineRedCount).toBe(0) // 线级全 pass
    // 四元组行语义零动（report = 只报不拦）
    expect(row.verdict).toBe('DONE')
    expect(row.detail).toBe('4t-pass')
    expect(row.handoff.verdict).toBe('RED')
  })

  it('GREEN 读数 → wouldBlock false；UNKNOWN 读数 → wouldBlock true', async () => {
    const green = serviceWith(async (id) => greenAnswer(id))
    const [greenRow] = await green.sealCheck(['session-green'], { handoff: true })
    expect(greenRow.handoffVerdict).toBe('GREEN')
    expect(greenRow.handoffSessionVerdict).toBe('GREEN')
    expect(greenRow.wouldBlock).toBe(false)
    expect(greenRow.lineRedCount).toBe(0)

    const dead = serviceWith(() => Promise.reject(new Error('timeout')))
    const [deadRow] = await dead.sealCheck(['session-green'], { handoff: true })
    expect(deadRow.handoffVerdict).toBe('UNKNOWN')
    expect(deadRow.handoffSessionVerdict).toBe('UNKNOWN')
    expect(deadRow.wouldBlock).toBe(true)
    expect(deadRow.verdict).toBe('DONE') // 行灯四元组照旧
  })

  it('未 ask handoff = 报告字段全不出、零 spawn（行灯载荷零动）', async () => {
    const reader = vi.fn(async (id: string) => greenAnswer(id))
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'] })).body.results[0]
    expect(row.handoff).toBeUndefined()
    expect(row.handoffVerdict).toBeUndefined()
    expect(row.handoffSessionVerdict).toBeUndefined()
    expect(row.wouldBlock).toBeUndefined()
    expect(row.lineRedCount).toBeUndefined()
    expect(reader).not.toHaveBeenCalled()
  })

  it('OFF 期 archive：绿档过交接判据归档（丙：判据不分开关），红档照拦不付 spawn', async () => {
    const reader = vi.fn(async (id: string) => greenAnswer(id))
    const service = serviceWith(reader)

    // 绿档照放 —— 但先过交接两层判据（archive-abort-save-1202 丙裁定, 用户
    // 2026-12-09「可归档判据 = 交接双层结构」全腿生效 → OFF 不再等于「零 spawn」，
    // 串行闸读一次 GREEN 即归档；单请求一次付费见 handoffReading 的 memo）。
    const green = await archiveId(service, 'session-green')
    expect(green.results).toEqual([{ id: 'session-green', status: 'ok' }])
    expect(reader).toHaveBeenCalledTimes(1)
    expect(reader).toHaveBeenCalledWith('session-green', expect.any(String))
    // 红档照拦（回执 = 四元组原样，TUPLE_REMEDIES 数据源未动），且不付 spawn（可用性②）
    const red = await archiveId(service, 'session-red')
    expect(red.results).toEqual([{
      id: 'session-red',
      status: 'skipped',
      reason: 'seal-required',
      seal: { verdict: 'UNSEALED', detail: '4t-red-e8', remedy: expect.stringContaining('验收未过') },
    }])
    expect(reader).toHaveBeenCalledTimes(1) // 仍是绿档那 1 次：红档不重复付费
  })

  it('显式 handoffEnforce:false 与缺省等价（零 spawn、旧回执）', async () => {
    const reader = vi.fn(async (id: string) => greenAnswer(id))
    const service = serviceWith(reader)
    const result = await archiveId(service, 'session-red', { handoffEnforce: false })
    expect(result.results).toEqual([{
      id: 'session-red',
      status: 'skipped',
      reason: 'seal-required',
      seal: { verdict: 'UNSEALED', detail: '4t-red-e8', remedy: expect.stringContaining('验收未过') },
    }])
    expect(reader).not.toHaveBeenCalled()
  })
})

// ── ② ON — admission 读会话级 verdict（formula 乙分层, callId call_00dda47be4f24dd1ad78fba1） ──

describe('② handoffEnforce ON — 会话级绿放 / 会话级红拦 / 会话级 UNKNOWN fail-closed 拦（线级只报不拦）', () => {
  it('GREEN：放行归档，读取器经既有 seam 跑一次', async () => {
    const reader = vi.fn(async (id: string) => greenAnswer(id))
    const service = serviceWith(reader)
    const result = await archiveId(service, 'session-green', { handoffEnforce: true })
    expect(result.results).toEqual([{ id: 'session-green', status: 'ok' }])
    expect(reader).toHaveBeenCalledTimes(1)
    expect(reader).toHaveBeenCalledWith('session-green', expect.any(String))
  })

  it('会话级 RED：延后（deferred handoff-RED），不落台账，轮 end 重算', async () => {
    const reader = vi.fn(async (id: string) => redAnswer(id))
    const service = serviceWith(reader)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await archiveId(service, 'session-green', { handoffEnforce: true })
    // 丙裁定下判据在串行闸先判：非 GREEN = 延后（不是拒收回执），与 OFF 同形
    expect(result.results).toEqual([{
      id: 'session-green',
      status: 'skipped',
      reason: 'deferred',
      detail: expect.stringContaining('handoff-RED'),
    }])
    expect(service.ledgerSnapshot().entries['session-green']).toBeUndefined()
    // 留痕面（验收②「跳过且留痕」）：SERIAL-DEFER warn 必出，且写明放行时点=轮 end
    const deferLogs = warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('SERIAL-DEFER'))
    expect(deferLogs).toEqual([
      expect.stringContaining('id=session-green source=manual handoff-RED（交接两层判据非 GREEN：排到轮 end 重算）'),
    ])
    warn.mockRestore()
  })

  it('会话级绿 + 线级红 → 放行（线级只报不拦），报告字段带线级红', async () => {
    const reader = vi.fn(async (id: string) => sessionGreenLineRedAnswer(id))
    const service = serviceWith(reader)
    // 放行腿：门只读会话级，线级红不参与判定
    const result = await archiveId(service, 'session-green', { handoffEnforce: true })
    expect(result.results).toEqual([{ id: 'session-green', status: 'ok' }])
    // 报告腿：线级红随行带出（handoffVerdict 两层 AND = RED，但 wouldBlock 只看会话级）
    const [row] = await service.sealCheck(['session-green'], { handoff: true })
    expect(row.handoffSessionVerdict).toBe('GREEN')
    expect(row.wouldBlock).toBe(false)
    expect(row.handoffVerdict).toBe('RED')
    expect(row.lineRedCount).toBe(1)
    expect(row.verdict).toBe('DONE') // 行灯四元组照旧
  })

  it('会话级绿 + 线级 UNKNOWN → 同样放行（线级不可读也只报不拦）', async () => {
    const reader = vi.fn(async (id: string) => sessionGreenLineUnreadableAnswer(id))
    const service = serviceWith(reader)
    const result = await archiveId(service, 'session-green', { handoffEnforce: true })
    expect(result.results).toEqual([{ id: 'session-green', status: 'ok' }])
    const [row] = await service.sealCheck(['session-green'], { handoff: true })
    expect(row.handoffSessionVerdict).toBe('GREEN')
    expect(row.wouldBlock).toBe(false)
    expect(row.handoffVerdict).toBe('UNKNOWN') // 两层 AND 镜像照实报
    expect(row.lineRedCount).toBe(0)
  })

  it('会话级 UNKNOWN：spawn 失败与非 JSON 都 fail-closed 延后（deferred handoff-UNKNOWN，无台账）', async () => {
    const cases: readonly ((id: string, root: string) => Promise<string>)[] = [
      () => Promise.reject(new Error('timeout')),
      async () => 'not json at all',
      async () => JSON.stringify({ sessionId: 'session-green', verdict: 'MAYBE', criteria: [] }),
    ]
    // Parallel per case (each owns its own service): no await-in-loop on the gate path.
    await Promise.all(cases.map(async (bad) => {
      const reader = vi.fn(bad)
      const service = serviceWith(reader)
      const result = await archiveId(service, 'session-green', { handoffEnforce: true })
      expect(result.results).toEqual([{
        id: 'session-green',
        status: 'skipped',
        reason: 'deferred',
        detail: expect.stringContaining('handoff-UNKNOWN'),
      }])
      expect(service.ledgerSnapshot().entries['session-green']).toBeUndefined()
    }))
  })

  it('四元组红档：回执照旧（4t-red-e8 + remedy 一字不动）且不付读取器 spawn', async () => {
    const reader = vi.fn(async (id: string) => greenAnswer(id, RED_REF))
    const service = serviceWith(reader)
    const result = await archiveId(service, 'session-red', { handoffEnforce: true })
    expect(result.results).toEqual([{
      id: 'session-red',
      status: 'skipped',
      reason: 'seal-required',
      seal: { verdict: 'UNSEALED', detail: '4t-red-e8', remedy: expect.stringContaining('验收未过') },
    }])
    // spawn 只在「即将放行」的判定点（可用性②：红档不重复付费）
    expect(reader).not.toHaveBeenCalled()
  })

  it('force 仍压过 ON（人通道不动）：强归落账、不付 spawn', async () => {
    const reader = vi.fn(async (id: string) => redAnswer(id))
    const service = serviceWith(reader)
    const result = await service.archive(['session-green'], 'manual', undefined, 'manual', {
      handoffEnforce: true,
      force: { reason: '板行[x] git 收口证据，任务书授权强归' },
    })
    expect(result.results).toEqual([{ id: 'session-green', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-green']).toEqual(expect.objectContaining({ source: 'override' }))
    expect(reader).not.toHaveBeenCalled()
  })
})

// ── ③ wouldBlock 只读证明 + 四元组回执零回归 ───────────────────────────

describe('③ wouldBlock 只读 + 四元组回执零回归', () => {
  it('wouldBlock:true 在 OFF 下也延后（丙：判据不分开关；字段仍只报）', async () => {
    const reader = vi.fn(async (id: string) => redAnswer(id))
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    // 点击 ask：读数面报红、wouldBlock true
    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })).body.results[0]
    expect(row.wouldBlock).toBe(true)

    // 同一服务、OFF：交接读数红 → 延后（不是归档），archive 再付 1 次读取（第 1 次 = seal-check 的）
    const result = await archiveId(service, 'session-green')
    expect(result.results).toEqual([{
      id: 'session-green',
      status: 'skipped',
      reason: 'deferred',
      detail: expect.stringContaining('handoff-RED'),
    }])
    expect(reader).toHaveBeenCalledTimes(2)
  })

  it('ON 的四元组红回执与 OFF 逐字节同形（TUPLE_REMEDIES 数据源零改）', async () => {
    const off = await archiveId(serviceWith(async (id) => greenAnswer(id, RED_REF)), 'session-red', {})
    const on = await archiveId(serviceWith(async (id) => greenAnswer(id, RED_REF)), 'session-red', { handoffEnforce: true })
    expect(sealOf(on)).toEqual(sealOf(off))
    expect(sealOf(on)?.detail).toBe('4t-red-e8')
  })

  it('ON 下 handoff 读数只消费 verdict，criteria 形态与读数面一致（只消费不重定义）', async () => {
    const service = serviceWith(async (id) => redAnswer(id))
    const [row] = await service.sealCheck(['session-green'], { handoff: true })
    const reading: HandoffReading | undefined = row.handoff
    expect(reading?.verdict).toBe('RED')
    expect(reading?.criteria).toHaveLength(4 + 6 * 1)
    expect(row.handoffVerdict).toBe(reading?.verdict)
    expect(row.handoffSessionVerdict).toBe('RED')
    expect(row.wouldBlock).toBe(true)
    expect(row.lineRedCount).toBe(0)
  })
})
