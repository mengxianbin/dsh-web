// @vitest-environment node
/**
 * 批2 数据面 + 批3 结构归位 — the handoff readings on `POST /seal-check`
 * (archive-seal-criteria-1205; 读取器 spec =
 * m-note `content/tech/ai/dsh/handoff-standard-twolevel-1205.md` §五; 归位表 =
 * m-note `content/tech/ai/dsh/archive-handoff-gate-brief-1205.md` §⑦ 结构裁定,
 * 2026-12-06 T2 拍定「按两层总纲归位」):
 *
 *  ① a reader that answers RED lands its red readings on the merged face while
 *     the four-tuple `verdict` stays untouched (`report` mode = 只报不拦);
 *  ② a reader that hangs, dies or lies about its shape folds to `UNKNOWN`
 *     with the 4 session rows all `unreadable` — ⛔ never green, never absent;
 *  ③ a session id the host cannot resolve still gets a reading (the
 *     `session-not-found` row keeps its grouping and gains a fail-closed one);
 *  ④ the switches: no `handoff` ask = no field and no spawn (the row-light's
 *     pull pays nothing), `handoffMode: 'block'` echoes while behaving like
 *     `report` (placeholder pending T2), and a non-task session is asked the
 *     same as any other (判据源 = 用户 2026-12-06「Q2 按两层结构判」— the
 *     `4t-non-task` vacuous-green channel is retired in this face);
 *  ⑤ 归位映射 (批3): `contract`→Q1, `e8 ∧ pushed`→Q2 (二值 AND, 只经 Q2 计
 *     一次 = 反双计), `debt`→Q4, merged face = 4 + 6×N rows with
 *     `question`/`sources`, 两层二值-AND verdict, fail-closed fills;
 *  ⑥ 对照三列读数 (批3): same fixtures read as ① row.verdict (4t 现值)
 *     ② old handoff.verdict (reader 单判, c04d054ec) ③ new 两层 AND — the
 *     readings the lead reports to the user for the (B) T2 ruling.
 *
 * Plus the reader module's own legs: shape stability, the fail-closed folds,
 * and the real spawn timeout.
 * @module tests/handoff-seal-check.spec
 */

import { afterAll, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { makeArchiveRoutes } from '../src/host/routes.ts'
import { ArchiveService } from '../src/host/janitor.ts'
import { assembleHandoff, failClosedHandoff, parseHandoff, readHandoff, runPython } from '../src/host/handoff.ts'
import type { HandoffCriterion, HandoffQuestion, HandoffReading, SealCriterion } from '../src/core/types.ts'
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

const GREEN_REF = 'content/tech/ai/dsh/tasks.md#handoff-green'
const NON_TASK_ID = 'session-non-task'
const IDS = ['session-green', 'session-red', NON_TASK_ID]

function gateHost(ids: string[] = IDS): FakeHost {
  return createFakeHost({
    feedItems: ids.map((sessionId) => ({ sessionId, updatedAt: 1 })),
    persistedIds: ids,
  })
}

/** All-green four-tuple for `session-green`; the red twin fails E8; the third has no binding (非任务). */
function gateSources(): ReturnType<typeof fixtureSources> {
  return fixtureSources({
    bindings: {
      'session-green': { taskRef: GREEN_REF, workspaceId: 'ws-fixture' },
      'session-red': { taskRef: 'content/tech/ai/dsh/tasks.md#handoff-red', workspaceId: 'ws-fixture' },
      [NON_TASK_ID]: undefined,
    },
    fsm: {
      [GREEN_REF]: { state: 'done', history: [{ event: 'E8' }] },
      'content/tech/ai/dsh/tasks.md#handoff-red': { state: 'active', history: [] },
    },
  })
}

// ── 读取器答案构造器（夹具 = reader §五 完整形状） ─────────────────────

type Cell = 'pass' | 'fail' | 'na' | 'unreadable'

const SESSION_ORDER = ['five-clean', 'ctx', 'handoff-block', 'transcript-readable'] as const
const SESSION_LABELS: Record<string, readonly [string, string]> = {
  'five-clean': ['五清（树/分支/目录/meta/账）', '离场五清'],
  ctx: ['ctx 未提交清零', '未提交改动 = 0'],
  'handoff-block': ['交接块在场', '会话尾交接块在场（A 段转录或 B 段随注）'],
  'transcript-readable': ['转录可读', '转录存在、可解码、≥1 行'],
}
const LINE_ORDER = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'] as const
const LINE_LABELS: Record<string, readonly [string, string]> = {
  q1: ['Q1 在哪', '落点在场（行随注 hash 或板落点头 commit）'],
  q2: ['Q2 做到哪', '状态段在场、stage_kn 可算'],
  q3: ['Q3 为什么', '板行判据源段在场'],
  q4: ['Q4 还欠什么', '欠账显式化（档 §未决 / 行内未决披露在场）'],
  q5: ['Q5 下一步', '下一步可定位（非终态有当前段；终态可答无）'],
  q6: ['Q6 能不能信', '档 §门禁读数在场且读数干净（无未跑/跑挂）'],
}
const ACTUAL_OF: Record<Cell, string> = {
  pass: '在场（夹具实读）',
  fail: '缺席（夹具实读）',
  na: '不适用（夹具实读）',
  unreadable: '读挂（夹具实读）',
}

interface ReaderAnswerSpec {
  readonly sessionId: string
  /** Session ids → state; omitted ids default to `pass` (the 4 rows are always emitted, as the reader does). */
  readonly session?: Readonly<Record<string, Cell>>
  /** The `lines` info row state; omit the row entirely when `lines` is absent. */
  readonly info?: Cell
  /** lineRef → question → state; omitted questions default to `pass`. */
  readonly lines?: Readonly<Record<string, Readonly<Record<string, Cell>>>>
}

/** Build the reader's stdout JSON (verdict computed by the reader's own rule, so the 旧 column stays faithful to c04d054ec). */
function readerAnswer(spec: ReaderAnswerSpec): string {
  const criteria: Record<string, unknown>[] = []
  for (const id of SESSION_ORDER) {
    const state = spec.session?.[id] ?? 'pass'
    const [name, expected] = SESSION_LABELS[id]
    criteria.push({ id, layer: 'session', name, expected, actual: ACTUAL_OF[state], state })
  }
  if (spec.info !== undefined && spec.lines !== undefined) {
    criteria.push({
      id: 'lines',
      layer: 'session',
      name: '线发现（转录 ∪ FSM）',
      expected: '两路并集去重可算',
      actual: ACTUAL_OF[spec.info],
      state: spec.info,
    })
  }
  for (const [ref, byQuestion] of Object.entries(spec.lines ?? {})) {
    for (const id of LINE_ORDER) {
      const state = byQuestion[id] ?? 'pass'
      const [name, expected] = LINE_LABELS[id]
      criteria.push({ id, layer: 'line', lineRef: ref, name, expected, actual: ACTUAL_OF[state], state })
    }
  }
  const states = criteria.map((row) => String(row.state))
  const verdict = states.includes('fail')
    ? 'RED'
    : states.includes('unreadable')
      ? 'UNKNOWN'
      : criteria.some((row) => row.layer === 'session' && row.state === 'pass')
        ? 'GREEN'
        : 'UNKNOWN'
  return JSON.stringify({ sessionId: spec.sessionId, verdict, criteria })
}

/** The full-shape RED answer: S1 red + the bound line's Q2 red (the reader's own two reds). */
const RED_ANSWER = readerAnswer({
  sessionId: 'session-green',
  session: { 'five-clean': 'fail' },
  info: 'na',
  lines: { [GREEN_REF]: { q2: 'fail' } },
})

/** The all-green answer for the bound line (used as the reader side of the 归位 comparisons). */
function greenAnswer(sessionId: string, ref = GREEN_REF): string {
  return readerAnswer({ sessionId, info: 'na', lines: { [ref]: {} } })
}

function serviceWith(
  reader: (id: string, root: string) => Promise<string>,
  options: { host?: FakeHost; sources?: ReturnType<typeof fixtureSources> } = {},
): ArchiveService {
  const host = options.host ?? gateHost()
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    verdictSources: options.sources ?? gateSources(),
    handoffReader: reader,
  })
}

/** The five contract field names, verbatim from `SealCriterion` — the shape both sides share. */
const FIVE: readonly (keyof SealCriterion)[] = ['id', 'name', 'expected', 'actual', 'state']

/** The readings face of a typed row (asserting presence beats `!` at 20 call sites). */
function faceOf(row: { readonly handoff?: HandoffReading }): HandoffReading {
  if (row.handoff === undefined) throw new Error('handoff face missing')
  return row.handoff
}

/** The 10-slot question vocabulary (§⑦ 归位表). */
const QUESTIONS: readonly HandoffQuestion[] = ['s1', 's2', 's3', 's4', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6']

// ── ① reader RED → 红读数落面，四元组 verdict 不动 ────────────────────

describe('① reader RED → 响应带红 readings（report 模式 verdict 不变）', () => {
  it('a green four-tuple row keeps DONE while its handoff face reports RED', async () => {
    const reader = vi.fn(async () => RED_ANSWER)
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })
    expect(response.status).toBe(200)
    const row = response.body.results[0]

    // 四元组语义零动（report = 只报不拦；批3 (A) 定案：row.verdict 本批零动）
    expect(row.verdict).toBe('DONE')
    expect(row.detail).toBe('4t-pass')
    expect(row.readings.contract.state).toBe('pass')

    // 交接读数面带红，归位 face = 4 会话级 + 6×N 线级、零重复
    expect(faceOf(row).verdict).toBe('RED')
    expect(faceOf(row).mode).toBe('report')
    expect(faceOf(row).sessionId).toBe('session-green')
    expect(faceOf(row).criteria).toHaveLength(4 + 6 * 1)
    const failed = faceOf(row).criteria.filter((criterion: HandoffCriterion) => criterion.state === 'fail')
    expect(failed.map((criterion: HandoffCriterion) => `${criterion.question}:${criterion.id}`))
      .toEqual(['s1:five-clean', 'q2:q2'])
    const q2 = faceOf(row).criteria.find((criterion: HandoffCriterion) => criterion.question === 'q2')!
    expect(q2.lineRef).toBe(GREEN_REF)
    expect(q2.actual).toContain('归位 e8=') // 四元组并入 Q2（读数在场）
    // 五字段契约照旧 + 每行 question/sources 齐
    for (const criterion of faceOf(row).criteria as HandoffCriterion[]) {
      for (const key of FIVE) expect(criterion[key]).toEqual(expect.any(String))
      expect(QUESTIONS).toContain(criterion.question)
      expect(criterion.sources.length).toBeGreaterThan(0)
    }
    // `lines` 信息行（N 显式化）不占总纲维数
    expect(faceOf(row).criteria.some((criterion: HandoffCriterion) => criterion.id === 'lines')).toBe(false)
    expect(reader).toHaveBeenCalledWith('session-green', expect.any(String))
  })

  it('the reader is asked for a non-task session too (非任务同判，4t-non-task 在本面作废)', async () => {
    const reader = vi.fn(async (id: string) => readerAnswer({
      sessionId: id,
      session: { 'five-clean': 'fail' },
    }))
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const response = await post(url, '/api/dsh-session-archive/seal-check', { ids: [NON_TASK_ID], handoff: true })
    const row = response.body.results[0]

    // No binding record → the four-tuple still answers its own grouping
    // (公式未动), but the readings face asks the reader all the same …
    expect(reader).toHaveBeenCalledWith(NON_TASK_ID, expect.any(String))
    // … and N=0 walks session-level only — 4 rows, zero line rows, red lands.
    expect(faceOf(row).verdict).toBe('RED')
    expect(faceOf(row).criteria).toHaveLength(4)
    expect(faceOf(row).criteria.every((criterion: HandoffCriterion) => criterion.layer === 'session')).toBe(true)
    expect(faceOf(row).criteria.filter((criterion: HandoffCriterion) => criterion.state === 'fail')).toHaveLength(1)
  })
})

// ── ② 读挂 → UNKNOWN 不绿 ────────────────────────────────────────────

describe('② reader 超时/坏输出 → UNKNOWN 不绿', () => {
  it('a reader that times out folds to UNKNOWN + four unreadable session rows', async () => {
    const service = serviceWith(() => Promise.reject(new Error('timeout')))
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })).body.results[0]
    expect(row.verdict).toBe('DONE')
    expect(faceOf(row).verdict).toBe('UNKNOWN')
    expect(faceOf(row).error).toContain('timeout')
    // 归位 face 的 fail-closed 形状：4 会话级全 unreadable（N=0），⛔ 绝不绿
    expect(faceOf(row).criteria).toHaveLength(4)
    expect(faceOf(row).criteria.map((criterion: HandoffCriterion) => criterion.question)).toEqual(['s1', 's2', 's3', 's4'])
    for (const criterion of faceOf(row).criteria as HandoffCriterion[]) {
      expect(criterion.state).toBe('unreadable')
      expect(criterion.actual).toContain('timeout')
      expect(criterion.sources).toEqual(['handoff-check'])
    }
  })

  it('a non-JSON answer and a shape-invalid answer both fold fail-closed', async () => {
    for (const bad of ['not json at all', JSON.stringify({ sessionId: 'session-green', verdict: 'GREEN' })]) {
      const service = serviceWith(async () => bad)
      const { server, url } = await startServer(makeArchiveRoutes(service))
      servers.push(server)
      const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'], handoff: true })).body.results[0]
      expect(faceOf(row).verdict).toBe('UNKNOWN')
      expect(faceOf(row).criteria).toHaveLength(4)
      expect(faceOf(row).criteria.every((criterion: HandoffCriterion) => criterion.state === 'unreadable')).toBe(true)
      expect(row.verdict).toBe('DONE')
    }
  })
})

// ── ③ sessionId 缺失路径 ─────────────────────────────────────────────

describe('③ sessionId 缺失路径', () => {
  it('an id the host cannot resolve still carries a fail-closed reading', async () => {
    const reader = vi.fn(async () => RED_ANSWER)
    const host = gateHost()
    // No workspace owner for the ghost id → the reader never runs (no cwd),
    // and the row still gains the fail-closed face instead of a bare field.
    const sources = { ...gateSources(), workspaceOf: () => undefined }
    const service = new ArchiveService(fakeContext(host) as never, {
      dshHome: host.home,
      verdictSources: sources as ReturnType<typeof fixtureSources>,
      handoffReader: reader,
    })
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-ghost'], handoff: true })).body.results[0]
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.detail).toBe('session-not-found')
    expect(faceOf(row).verdict).toBe('UNKNOWN')
    expect(faceOf(row).criteria).toHaveLength(4)
    expect(faceOf(row).criteria.every((criterion: HandoffCriterion) => criterion.state === 'unreadable')).toBe(true)
    expect(faceOf(row).criteria[0].actual).toContain('workspace-root-unresolved')
    expect(reader).not.toHaveBeenCalled()
  })
})

// ── ④ 开关与默认面 ───────────────────────────────────────────────────

describe('④ 开关与默认面', () => {
  it('without a handoff ask no field ships and no reader runs (行灯零成本)', async () => {
    const reader = vi.fn(async () => RED_ANSWER)
    const service = serviceWith(reader)
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', { ids: ['session-green'] })).body.results[0]
    expect(row.handoff).toBeUndefined()
    expect(reader).not.toHaveBeenCalled()
  })

  it('handoffMode block echoes while behaving like report (占位, 待 T2)', async () => {
    const service = serviceWith(async (id) => readerAnswer({ sessionId: id, session: { 'five-clean': 'fail' } }))
    const { server, url } = await startServer(makeArchiveRoutes(service))
    servers.push(server)

    const row = (await post(url, '/api/dsh-session-archive/seal-check', {
      ids: ['session-red'],
      handoff: true,
      handoffMode: 'block',
    })).body.results[0]
    // The four-tuple red is its own (E8 not done) — the handoff face adds no verdict change.
    expect(row.verdict).toBe('UNSEALED')
    expect(row.detail).toBe('4t-red-e8')
    expect(faceOf(row).mode).toBe('block')
    expect(faceOf(row).verdict).toBe('RED')
    // 非任务行外 taskRef 在案但 reader 无线 → 四元组补位出 6 行（4+6×1），不绿。
    expect(faceOf(row).criteria).toHaveLength(10)
  })
})

// ── ⑤ 归位映射（两层 AND + 反双计） ───────────────────────────────────

describe('⑤ 归位映射（四元组 → Q1/Q2/Q4，两层 AND，反双计）', () => {
  /** One scenario service: fixed host ids + per-scenario four-tuple sources. */
  function scenario(id: string, sources: ReturnType<typeof fixtureSources>, answer: string) {
    const host = gateHost([id])
    const reader = vi.fn(async () => answer)
    return { service: serviceWith(reader, { host, sources }), reader, id }
  }

  it('Q2 = e8 ∧ pushed computed once; total = 4 + 6N with zero duplicate rows (反双计)', async () => {
    const ref = 'content/tech/ai/dsh/tasks.md#structure-e8'
    const sources = fixtureSources({
      bindings: { 'session-struct': { taskRef: ref, workspaceId: 'ws-fixture' } },
      fsm: { [ref]: { state: 'active', history: [] } }, // → e8 fail
    })
    const { service, id } = scenario('session-struct', sources, greenAnswer('session-struct', ref))
    const [row] = await service.sealCheck([id], { handoff: true })

    // 4t 现值不动，只作数据源（(A) 定案）
    expect(row.verdict).toBe('UNSEALED')
    expect(row.detail).toBe('4t-red-e8')

    const criteria = faceOf(row).criteria as HandoffCriterion[]
    const lineRefs = [...new Set(criteria.filter((c) => c.layer === 'line').map((c) => c.lineRef))]
    expect(criteria).toHaveLength(4 + 6 * lineRefs.length)
    // 零重复：复合键 (layer|lineRef|question) 全唯一；四元组维不自立行
    const keys = criteria.map((c) => `${c.layer}|${c.lineRef ?? ''}|${c.question}`)
    expect(new Set(keys).size).toBe(keys.length)
    for (const banned of ['contract', 'e8', 'pushed', 'debt']) {
      expect(criteria.some((c) => c.id === banned)).toBe(false)
    }
    // 反双计断言本体：同夹具下 Q2 状态 == e8 ∧ pushed（reader q2 = pass）
    const q2 = criteria.find((c) => c.question === 'q2' && c.lineRef === ref)!
    const e8 = row.readings.e8.state
    const pushed = row.readings.pushed.state
    const andOf = [e8, pushed].includes('fail') ? 'fail' : [e8, pushed].includes('unreadable') ? 'unreadable' : 'pass'
    expect(q2.state).toBe(andOf)
    expect(q2.state).toBe('fail')
    expect(q2.sources).toEqual(['handoff-check', 'fsm', 'save-status'])
    // 两层 AND：Q2 红 → 读数面 RED（旧面此处 = reader 单判 GREEN，见⑥对照）
    expect(faceOf(row).verdict).toBe('RED')
  })

  it('debt folds into Q4 and contract into Q1 (归位表逐维), each source anchored', async () => {
    const ref = 'content/tech/ai/dsh/tasks.md#structure-debt'
    const debtSources = fixtureSources({
      bindings: { 'session-debt': { taskRef: ref, workspaceId: 'ws-fixture' } },
      debt: { count: 2 },
    })
    const debt = (await scenario('session-debt', debtSources, greenAnswer('session-debt', ref)).service.sealCheck(['session-debt'], { handoff: true }))[0]
    const debtQ4 = (faceOf(debt).criteria as HandoffCriterion[]).find((c) => c.question === 'q4')!
    expect(debtQ4.state).toBe('fail')
    expect(debtQ4.sources).toContain('debt-scan')
    expect(faceOf(debt).verdict).toBe('RED')

    // contract unreadable（bindings 无记录 + FSM 读挂）→ 无 taskRef 锚 + 任一维非 pass
    // → 无锚地板：读数面 UNKNOWN（⛔ 不照读 reader 的绿），4t 行仍 UNKNOWN。
    const unreadSources = fixtureSources({ bindings: { 'session-unread': undefined }, fsm: null })
    const unread = (await scenario('session-unread', unreadSources, greenAnswer('session-unread')).service.sealCheck(['session-unread'], { handoff: true }))[0]
    expect(unread.verdict).toBe('UNKNOWN')
    expect(unread.detail).toBe('4t-unreadable-contract')
    expect(faceOf(unread).verdict).toBe('UNKNOWN')
    expect(faceOf(unread).criteria).toHaveLength(4 + 6 * 1) // reader 自带一线（夹具），floor 只降 verdict
  })

  it('a bound line the reader never discovered gets a fail-closed synthesized line (四元组补位)', async () => {
    // reader 只报 OTHER 线，四元组锚在 GREEN_REF → 补位 GREEN_REF 六行：
    // q1/q2/q4 由四元组补（全 pass），q3/q5/q6 unreadable → 面 UNKNOWN 不绿。
    const sources = fixtureSources({
      bindings: { 'session-synth': { taskRef: GREEN_REF, workspaceId: 'ws-fixture' } },
      fsm: { [GREEN_REF]: { state: 'done', history: [{ event: 'E8' }] } },
    })
    const other = 'content/tech/ai/dsh/tasks.md#other-line'
    const answer = readerAnswer({ sessionId: 'session-synth', lines: { [other]: {} } })
    const { service } = scenario('session-synth', sources, answer)
    const [row] = await service.sealCheck(['session-synth'], { handoff: true })

    const criteria = faceOf(row).criteria as HandoffCriterion[]
    expect(criteria).toHaveLength(4 + 6 * 2)
    const synth = criteria.filter((c) => c.lineRef === GREEN_REF)
    expect(synth.map((c) => c.question)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6'])
    expect(synth.find((c) => c.question === 'q1')!.state).toBe('pass')
    expect(synth.find((c) => c.question === 'q3')!.state).toBe('unreadable')
    expect(faceOf(row).verdict).toBe('UNKNOWN')
    expect(row.verdict).toBe('DONE') // 4t 现值不动（(A)）
  })

  it('a reader that omits one question is filled unreadable, never silently dropped', async () => {
    const answer = readerAnswer({ sessionId: 'session-green', lines: { [GREEN_REF]: { q3: 'na' } } })
    // 构造器必出六问，这里手工去掉 q3 模拟读取器漏行
    const parsed = JSON.parse(answer) as { criteria: Record<string, unknown>[] }
    parsed.criteria = parsed.criteria.filter((c) => !(c.id === 'q3' && c.layer === 'line'))
    const service = serviceWith(async () => JSON.stringify(parsed))
    const [row] = await service.sealCheck(['session-green'], { handoff: true })

    const criteria = faceOf(row).criteria as HandoffCriterion[]
    expect(criteria).toHaveLength(10)
    const filled = criteria.find((c) => c.question === 'q3')!
    expect(filled.state).toBe('unreadable')
    expect(filled.actual).toContain('读取器未产出该问')
    expect(faceOf(row).verdict).toBe('UNKNOWN')
  })
})

// ── ⑥ 对照三列读数（新公式 vs 旧公式 vs 4t 现值，交 lead 呈报） ───────

describe('⑥ 对照三列读数（① row.verdict ② 旧 reader 单判 ③ 新两层 AND）', () => {
  const CMP = 'content/tech/ai/dsh/tasks.md#cmp-task'

  async function compare(name: string, sources: ReturnType<typeof fixtureSources>, answer?: string) {
    const id = 'session-cmp'
    const host = gateHost([id])
    const reader = answer === undefined
      ? () => Promise.reject(new Error('reader dead'))
      : async () => answer
    const service = serviceWith(reader as (i: string, r: string) => Promise<string>, { host, sources })
    const [row] = await service.sealCheck([id], { handoff: true })
    // 旧公式 = c04d054ec 的 handoff.verdict：reader JSON 的 verdict 字段逐字上行
    const old = answer === undefined ? 'UNKNOWN' : parseHandoff(answer, id, 'report').verdict
    const line = `[对照] ${name}｜①row=${row.verdict}(${row.detail})｜②旧=${old}｜③新=${row.handoff?.verdict}｜criteria=${row.handoff?.criteria.length}`
    console.log(line)
    return { row, old, newVerdict: row.handoff?.verdict, count: row.handoff?.criteria.length }
  }

  const alive = { bindings: { 'session-cmp': { taskRef: CMP, workspaceId: 'ws-fixture' } } }

  it('same fixtures read three ways; the new face only ever fails where the old face was blind', async () => {
    // 1 全绿：三列同绿（对照基线）
    const clean = await compare('A 全绿', fixtureSources(alive), greenAnswer('session-cmp', CMP))
    expect([clean.row.verdict, clean.old, clean.newVerdict]).toEqual(['DONE', 'GREEN', 'GREEN'])

    // 2 e8 红：①UNSEALED ②旧=GREEN（读取器看不到 FSM E8）③新=RED ← 关键背离
    const e8 = await compare('B e8红', fixtureSources({ ...alive, fsm: { [CMP]: { state: 'active', history: [] } } }), greenAnswer('session-cmp', CMP))
    expect([e8.row.verdict, e8.old, e8.newVerdict]).toEqual(['UNSEALED', 'GREEN', 'RED'])
    expect(e8.row.detail).toBe('4t-red-e8')

    // 3 debt 红：①UNSEALED ②旧=GREEN（读取器看不到 debt-scan）③新=RED
    const debt = await compare('C debt红', fixtureSources({ ...alive, debt: { count: 2 } }), greenAnswer('session-cmp', CMP))
    expect([debt.row.verdict, debt.old, debt.newVerdict]).toEqual(['UNSEALED', 'GREEN', 'RED'])
    expect(debt.row.detail).toBe('4t-red-debt')

    // 4 contract 查不清：①UNKNOWN ②旧=GREEN ③新=UNKNOWN（无锚地板，不照读绿）
    const unread = await compare('D contract读挂', fixtureSources({ bindings: { 'session-cmp': undefined }, fsm: null }), greenAnswer('session-cmp', CMP))
    expect([unread.row.verdict, unread.old, unread.newVerdict]).toEqual(['UNKNOWN', 'GREEN', 'UNKNOWN'])
    expect(unread.row.detail).toBe('4t-unreadable-contract')

    // 5 reader 自身红：新旧同红（归位不覆盖读取器既有红）
    const red = await compare('E reader红', fixtureSources(alive), readerAnswer({ sessionId: 'session-cmp', session: { ctx: 'fail' }, info: 'na', lines: { [CMP]: {} } }))
    expect([red.row.verdict, red.old, red.newVerdict]).toEqual(['DONE', 'RED', 'RED'])

    // 6 reader 死：新旧同 UNKNOWN（形状=4 行 vs 旧行，见②）
    const dead = await compare('F reader死', fixtureSources(alive))
    expect([dead.row.verdict, dead.old, dead.newVerdict]).toEqual(['DONE', 'UNKNOWN', 'UNKNOWN'])
    expect(dead.count).toBe(4)

    // 7 非任务脏 ctx：①4t-non-task 空转绿 DONE ③新面照红（N=0 只走会话级，能红）
    const nonTask = await compare('G 非任务脏', fixtureSources({ bindings: { 'session-cmp': undefined }, fsm: {} }), readerAnswer({ sessionId: 'session-cmp', session: { ctx: 'fail' } }))
    expect([nonTask.row.verdict, nonTask.old, nonTask.newVerdict]).toEqual(['DONE', 'RED', 'RED'])
    expect(nonTask.row.detail).toBe('4t-non-task')
    expect(nonTask.count).toBe(4)
  })
})

// ── 模块腿：形状稳定性 + fail-closed ──────────────────────────────────

describe('reader module legs — shape stability + fail-closed', () => {
  it('parses a valid answer keeping the five contract fields; assembly attaches question/sources', () => {
    const raw = parseHandoff(RED_ANSWER, 'session-green', 'report')
    expect(raw.verdict).toBe('RED')
    expect(raw.error).toBeUndefined()
    for (const row of raw.criteria) {
      expect(FIVE.every((key) => typeof row[key] === 'string')).toBe(true)
      expect(row).not.toHaveProperty('question')
    }
    const reading = assembleHandoff(raw, {})
    expect(reading.verdict).toBe('RED')
    expect(reading.mode).toBe('report')
    expect(reading.criteria).toHaveLength(4 + 6 * 1)
    expect(reading.criteria[0].question).toBe('s1')
    expect(reading.criteria[4].question).toBe('q1')
    expect(reading.criteria[4]).toMatchObject({ layer: 'line', lineRef: GREEN_REF, sources: ['handoff-check'] })
    expect(reading.criteria.some((row) => row.id === 'lines')).toBe(false)
  })

  it('folds every shape violation to UNKNOWN + four unreadable rows (never a partial trust)', () => {
    const cases = [
      'not json',
      '[]',
      JSON.stringify({ verdict: 'RED', criteria: [] }),
      JSON.stringify({ sessionId: 's', verdict: 'MAYBE', criteria: [] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'ctx', name: 'n', expected: 'e', actual: 'x', state: 'maybe' }] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'a', name: 'n', expected: 'e', actual: 'x', state: 'pass' }] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'ctx', name: 'n', expected: 'e', actual: 'x', state: 'pass', layer: 'planet' }] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [{ id: 'q1', layer: 'line', name: 'n', expected: 'e', actual: 'x', state: 'pass' }] }),
      JSON.stringify({ sessionId: 's', verdict: 'GREEN', criteria: [
        { id: 'ctx', layer: 'session', name: 'n', expected: 'e', actual: 'x', state: 'pass' },
        { id: 'ctx', layer: 'session', name: 'n', expected: 'e', actual: 'x', state: 'pass' },
      ] }),
    ]
    for (const bad of cases) {
      const raw = parseHandoff(bad, 'session-x', 'report')
      expect(raw.verdict, bad).toBe('UNKNOWN')
      expect(raw.error, bad).toBeTruthy()
      const reading = assembleHandoff(raw)
      expect(reading.verdict, bad).toBe('UNKNOWN')
      expect(reading.criteria, bad).toHaveLength(4)
      expect(reading.criteria.every((row) => row.state === 'unreadable'), bad).toBe(true)
      expect(reading.error, bad).toBeTruthy()
    }
  })

  it('a missing workspace root answers fail-closed without calling the reader', async () => {
    const reader = vi.fn(async () => RED_ANSWER)
    const raw = await readHandoff('session-x', undefined, 'report', reader)
    expect(raw.error).toContain('workspace-root-unresolved')
    expect(reader).not.toHaveBeenCalled()
    const reading = assembleHandoff(raw)
    expect(reading.verdict).toBe('UNKNOWN')
    expect(reading.criteria[0].actual).toContain('workspace-root-unresolved')
    expect(failClosedHandoff('session-x', '样因', 'block').mode).toBe('block')
  })

  it('the bounded python spawn really times out (真实超时腿)', async () => {
    await expect(runPython(['-c', 'import time; time.sleep(5)'], process.cwd(), 300)).rejects.toThrow('timeout')
  }, 10_000)
})
