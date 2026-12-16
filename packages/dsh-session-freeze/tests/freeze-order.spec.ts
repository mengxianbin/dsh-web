/**
 * freeze-order specs (Phase-3 细化批 step 4, §6.6 验收③ 的纯函数面):
 * the §6.6.3 freeze order (持闸者 → 运行中足迹降序 → 空闲足迹降序, D14 认稿
 * 回执 id=`d14-order`), the exemption-before-sort invariant, the wake order
 * riding the same key (D3 每拍取头), the #4 whitelist + 释放MB÷重跑损失 kill
 * data face (D14 杀序, step 6 consumes), and the file-backed context reader
 * (history 持闸者 / metrics 足迹 / ledger grace+spawn — every read fails open).
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — a sort key
 * and file parsers have no user role (bdd-title would be the fiction); bodies
 * are seed-arrange-assert (corpus style), same header convention as the
 * watcher spec.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskRecord } from '../../dsh-task-fsm/src/core/schema.ts'
import type { AttentionTable } from '../src/host/freeze-permission.ts'
import {
  EMPTY_ORDER_CONTEXT, buildOrderContext, classifyKillCmd,
  freezeOrder, isFreezeEligible, killOrder, wakeOrder,
} from '../src/host/freeze-order.ts'
import type { FreezeOrderContext, FreezeRow, KillCandidate } from '../src/host/freeze-order.ts'
import type { PidSessionTable } from '../src/host/pid-session-map.ts'

const NOW = Date.parse('2026-12-02T12:00:00.000Z')

let dir: string

function record(taskRef: string, sessionId: string, extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    version: 1,
    taskRef,
    scope: 'content/tech/ai/dsh',
    state: 'active',
    queue: 'none',
    attempts: { redisp: 0, autofix: 0 },
    history: [],
    session: { id: sessionId, mode: 'active', reason: '' },
    ...extra,
  }
}

function row(taskRef: string, sessionId: string, extra: Partial<TaskRecord> = {}): FreezeRow {
  return { taskRef, record: record(taskRef, sessionId, extra) }
}

/** Every seeded session is bot-worker inside a declared scope (permission constant). */
const ATTENTION: AttentionTable = {
  'session-a': 'bot-worker',
  'session-b': 'bot-worker',
  'session-c': 'bot-worker',
  'session-d': 'bot-worker',
  'session-human': 'human',
}
const SCOPES = new Set(['content/tech/ai/dsh'])

function ctx(over: Partial<FreezeOrderContext> = {}): FreezeOrderContext {
  // 基底（2026-12-16 甲案 m-note #freeze-running-only-1216）：四个 bot 会话默认
  // 运行中 = 各豁免专例的前置（出局原因才专属 human/thaw/grace/lifecycle）；
  // 需要「停轮」语义的用例显式传 running 覆盖（负例见停轮豁免专例）。
  return {
    holderSessionId: null,
    footprint: new Map(),
    running: new Set(['session-a', 'session-b', 'session-c', 'session-d']),
    grace: new Set(),
    ...over,
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fsm-freeze-order-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('冻结序 freezeOrder（§6.6.3 D14：持闸者 → 运行中 → 空闲，组内足迹降序）', () => {
  it('豁免恒前置于排序：human / human-thaw / grace 先被滤掉（生命周期状态不再挡 — freeze-gate-retire-1209）', () => {
    const rows: FreezeRow[] = [
      row('t-human', 'session-human'),
      row('t-thaw', 'session-a'),
      row('t-grace', 'session-b'),
      row('t-backlog', 'session-c', { state: 'backlog' }),
      row('t-ok', 'session-d'),
    ]
    const order = freezeOrder(rows, ATTENTION, SCOPES, ctx({
      grace: new Set(['session-b']),
      footprint: new Map([['session-human', 9999], ['session-b', 9999]]),
      // 三态档位单源 = 会话侧读口（记录侧残值兜底已随 Wave 2 下岗 = 偏离④）。
      sessionControl: (sid) => (sid === 'session-a' ? 'human-thaw' : undefined),
    }))
    // t-backlog 只是任务记在 backlog，会话活着就照常入列（格判退役）；豁免三行仍进不了排序。
    expect(order).toEqual(['t-backlog', 't-ok'])
  })

  it('持闸者排头 → 运行中按足迹降序；停轮（空闲）行不入列（2026-12-16 甲案改判）；taskRef 定序兜底', () => {
    const rows: FreezeRow[] = [
      row('t-idle-1', 'session-c'), // 停轮 3000 —— 甲案豁免，不再入候选
      row('t-run-1', 'session-b'), // 运行中 500
      row('t-run-2', 'session-a'), // 运行中 1500
      row('t-holder', 'session-d'), // 持闸者 50（最小足迹仍最优先；持闸者自身须运行中）
    ]
    const order = freezeOrder(rows, ATTENTION, SCOPES, ctx({
      holderSessionId: 'session-d',
      footprint: new Map([['session-c', 3000], ['session-b', 500], ['session-a', 1500], ['session-d', 50]]),
      running: new Set(['session-a', 'session-b', 'session-d']), // session-c 停轮
    }))
    expect(order).toEqual(['t-holder', 't-run-2', 't-run-1'])
    expect(order).not.toContain('t-idle-1') // 停轮行豁免（甲案）
  })

  it('同键行按 taskRef 字典序（D10：出生/资历不进排序键，序可复算）', () => {
    const rows: FreezeRow[] = [
      row('t-zzz', 'session-b', { attempts: { redisp: 9, autofix: 9 } }),
      row('t-aaa', 'session-a'),
    ]
    expect(freezeOrder(rows, ATTENTION, SCOPES, ctx())).toEqual(['t-aaa', 't-zzz'])
  })

  it('isFreezeEligible 单独可查：权限表失败方向 = 不入列', () => {
    expect(isFreezeEligible(record('t-x', 'session-unknown'), ATTENTION, SCOPES, ctx())).toBe(false) // 未分类 → human
    expect(isFreezeEligible(record('t-x', 'session-a'), ATTENTION, SCOPES, ctx())).toBe(true)
    expect(isFreezeEligible(record('t-x', 'session-a'), ATTENTION, SCOPES, ctx({ sessionControl: () => 'human-freeze' }))).toBe(true) // human-freeze 只挡唤醒，不挡冻结（读口单源）
    // 残值兜底已下岗（裁决：偏离④）：record.freezeControl 不再参与豁免判定。
    expect(isFreezeEligible(record('t-x', 'session-a', { freezeControl: 'human-thaw' }), ATTENTION, SCOPES, ctx())).toBe(true)
    // 格判退役 (freeze-gate-retire-1209): 记录生命周期不再挡自动冻资格；无会话仍出局。
    expect(isFreezeEligible(record('t-x', 'session-a', { state: 'done' }), ATTENTION, SCOPES, ctx())).toBe(true)
    expect(isFreezeEligible(record('t-x', 'session-a', { state: 'backlog' }), ATTENTION, SCOPES, ctx())).toBe(true)
    expect(isFreezeEligible(record('t-x', 'session-a', { state: 'done', session: undefined }), ATTENTION, SCOPES, ctx())).toBe(false)
    // 读源改道（冻结态单源 = 会话侧 `sessionFrozen` 注入，镜像不作判据）：
    expect(isFreezeEligible(record('t-x', 'session-a'), ATTENTION, SCOPES, ctx({ sessionFrozen: () => ({ mode: 'frozen', reason: 'r' }) }))).toBe(false) // 会话侧已冻 → 跳过
    expect(isFreezeEligible(record('t-x', 'session-a'), ATTENTION, SCOPES, ctx({ sessionFrozen: () => ({ mode: 'locked', reason: 'r' }) }))).toBe(false) // locked 同跳
    // 镜像喊冻、会话侧已解 → 照常入列（反向脱钩不挡冻）
    expect(isFreezeEligible(record('t-x', 'session-a', { session: { id: 'session-a', mode: 'frozen', reason: 'stale' } }), ATTENTION, SCOPES, ctx({ sessionFrozen: () => null }))).toBe(true)
    // 注入缺席 = 不跳（fail-open 到可冻，与 sessionControl 缺席同款）
    expect(isFreezeEligible(record('t-x', 'session-a', { session: { id: 'session-a', mode: 'frozen', reason: 'stale' } }), ATTENTION, SCOPES, ctx())).toBe(true)
  })

  it('停轮行全豁免（红/黄/绿/灰/💤 各一）——候选谓词 = ∈ ctx.running（2026-12-16 甲案 m-note #freeze-running-only-1216）', () => {
    const stopped = ['session-red', 'session-yellow', 'session-green', 'session-gray', 'session-zzz']
    // 停轮五行 + 运行中 session-a 全部 bot-worker、scope 内、未冻、无 grace ——
    // 出局原因只可能是「停轮」这一个门（漏分会把 session-a 误判 human 而假绿）。
    const attention: AttentionTable = {
      ...Object.fromEntries(stopped.map((id) => [id, 'bot-worker'])),
      'session-a': 'bot-worker',
    }
    const rows: FreezeRow[] = [
      row('t-red', 'session-red'), // 🔴 上轮失败待处理
      row('t-yellow', 'session-yellow'), // 🟡 ask 待答
      row('t-green', 'session-green'), // 🟢 完成待收讫
      row('t-gray', 'session-gray'), // 灰 空闲
      row('t-zzz', 'session-zzz'), // 💤 待唤醒
      row('t-run', 'session-a'), // 运行中
    ]
    const order = freezeOrder(rows, attention, SCOPES, ctx({
      footprint: new Map([...stopped.map((id): [string, number] => [id, 9999]), ['session-a', 100]]),
      running: new Set(['session-a']),
    }))
    expect(order).toEqual(['t-run']) // 足迹最大的五行全是停轮行——照样一个不入
    for (const id of stopped) {
      expect(isFreezeEligible(record('t-x', id), attention, SCOPES, ctx({ running: new Set(['session-a']) }))).toBe(false)
    }
    // 豁免随状态动态：同一行一旦运行中即可入列（待处理被消费后回到可冻池）
    expect(isFreezeEligible(record('t-x', 'session-red'), attention, SCOPES, ctx({ running: new Set(['session-red']) }))).toBe(true)
  })
})

describe('醒序 wakeOrder（D3 每拍取头：同一 §6.6.3 键）', () => {
  it('持闸者先醒、组内足迹降序（E4 目标筛选归调用方，这里只定序）', () => {
    const targets: FreezeRow[] = [
      { taskRef: 't-idle', record: { ...record('t-idle', 'session-c'), session: { id: 'session-c', mode: 'frozen', reason: '' }, cause: 'quota-wait' } },
      { taskRef: 't-holder', record: { ...record('t-holder', 'session-d'), session: { id: 'session-d', mode: 'frozen', reason: '' }, cause: 'quota-wait' } },
      { taskRef: 't-run', record: { ...record('t-run', 'session-a'), session: { id: 'session-a', mode: 'frozen', reason: '' }, cause: 'quota-wait' } },
    ]
    const order = wakeOrder(targets, ctx({
      holderSessionId: 'session-d',
      footprint: new Map([['session-c', 4000], ['session-a', 1000]]),
      running: new Set(['session-a']),
    }))
    expect(order).toEqual(['t-holder', 't-run', 't-idle'])
    expect(order.slice(0, 1)).toEqual(['t-holder']) // 每拍 1 = 取头
  })
})

describe('杀序数据面 killOrder（D14 / #4 白名单 / 释放MB ÷ 重跑损失 — step 6 消费）', () => {
  it('#4 白名单：构建/测试 = auto；写入·git 与未知形态 = 恒人', () => {
    expect(classifyKillCmd('pnpm exec tsc -b tsconfig.split.json')).toBe('auto-low-loss')
    expect(classifyKillCmd('node node_modules/vitest/vitest.mjs run')).toBe('auto-low-loss')
    expect(classifyKillCmd('pnpm run build')).toBe('auto-low-loss')
    expect(classifyKillCmd('git push origin dev')).toBe('human')
    expect(classifyKillCmd('node scripts/heavy-io-gate.ts "git push"')).toBe('human') // 包裹串带 git → 恒人硬边优先
    expect(classifyKillCmd('some-mystery-server --daemon')).toBe('human') // 未知 = 保守恒人
  })

  it('auto 序 = 释放MB ÷ 重跑损失 降序（不是裸 MB 降序）；恒人只报告不入 auto', () => {
    const candidates: KillCandidate[] = [
      { pid: 1, sessionId: 'session-a', cmd: 'pnpm run build', releaseMB: 1000, heldMs: 0 },
      { pid: 2, sessionId: 'session-b', cmd: 'tsc -b big.json', releaseMB: 1500, heldMs: 600_000 }, // 10 分钟进度 → 分母 11
      { pid: 3, sessionId: 'session-c', cmd: 'git push origin main', releaseMB: 9999, heldMs: 0 },
    ]
    const { auto, human } = killOrder(candidates)
    expect(auto.map((c) => c.pid)).toEqual([1, 2]) // 1000÷1 = 1000 > 1500÷11 ≈ 136
    expect(human.map((c) => c.pid)).toEqual([3]) // 恒人不进 auto 列
  })

  it('attempts 抬高重跑损失 → 同 MB 下排序后移（#4+heldMs+attempts 三输入在场）', () => {
    const candidates: KillCandidate[] = [
      { pid: 1, sessionId: 'session-a', cmd: 'vitest run', releaseMB: 1000, heldMs: 0, attempts: 5 },
      { pid: 2, sessionId: 'session-b', cmd: 'vitest run', releaseMB: 900, heldMs: 0 },
    ]
    const { auto } = killOrder(candidates)
    expect(auto.map((c) => c.pid)).toEqual([2, 1]) // 900 ÷ 1 > 1000 ÷ 6
  })
})

describe('buildOrderContext（§6.6.3 谓词表数据源：history 持闸者 / metrics 足迹 / ledger grace）', () => {
  const table: PidSessionTable = new Map([
    [111, { sessionId: 'session-a', source: 'shell' }],
    [222, { sessionId: 'session-b', source: 'shell' }],
  ])

  it('三源合取：活持闸者归属 + per-pid 足迹求和 + 近窗 git spawn = grace、近窗 spawn = 运行中', () => {
    const historyPath = join(dir, 'history.log')
    // 活 pid（vitest 自身）+ pathless cmd 且不在表里 → 持闸者归属不到 = null（直接命中路径见下一例）
    writeFileSync(historyPath, `2026-12-02T11:59:40.000Z acquire pid=${process.pid} cmd=tsc -b y.json\n`, 'utf8')

    const metricsPath = join(dir, 'gate-run-metrics.jsonl')
    writeFileSync(metricsPath, [
      JSON.stringify({ ts: '2026-12-02T11:58:00.000Z', pid: 111, cmd: 'tsc -b a', heldMs: 1000, peakWS_MB: 700 }),
      JSON.stringify({ ts: '2026-12-02T11:58:10.000Z', pid: 111, cmd: 'tsc -b a', heldMs: 1000, peakWS_MB: 800 }), // 同 pid 取最新
      JSON.stringify({ ts: '2026-12-02T11:58:20.000Z', pid: 222, cmd: 'build', heldMs: 1000, peakWS_MB: 500 }),
      JSON.stringify({ ts: '2026-12-02T11:58:30.000Z', pid: 333, cmd: 'pathless-cmd', heldMs: 1000, peakWS_MB: 999 }), // 归属不到 → 不计
    ].join('\n') + '\n', 'utf8')

    const ledgerPath = join(dir, 'subprocess-ledger.jsonl')
    writeFileSync(ledgerPath, [
      JSON.stringify({ ts: '2026-12-02T11:59:50.000Z', event: 'spawn', runner: 111, target: 'C:\\Program Files\\Git\\cmd\\git.exe' }),
      JSON.stringify({ ts: '2026-12-02T11:59:55.000Z', event: 'spawn', runner: 222, target: 'C:\\node.exe' }),
      JSON.stringify({ ts: '2026-12-02T11:50:00.000Z', event: 'spawn', runner: 111, target: 'C:\\Program Files\\Git\\cmd\\git.exe' }), // 超窗 → 不计
      JSON.stringify({ ts: '2026-12-02T11:59:56.000Z', event: 'settle', runner: 111 }),
    ].join('\n') + '\n', 'utf8')

    const built = buildOrderContext({
      dshHome: dir,
      pidTable: table,
      running: new Set(['session-c']),
      now: NOW,
      historyPath,
      metricsPath,
      ledgerPath,
      env: {}, // 不读真实 LOCALAPPDATA
    })
    expect(built.holderSessionId).toBeNull() // 真活 pid 但 cmd pathless 且不在表 → 归属不到（fail-open 方向）
    expect(built.footprint.get('session-a')).toBe(800) // per-pid 最新 800（700 被覆盖）
    expect(built.footprint.get('session-b')).toBe(500)
    expect(built.footprint.has('session-c')).toBe(false) // 333 归属不到 → 零贡献（D15 覆盖方向）
    expect(built.grace.has('session-a')).toBe(true) // 近窗 git spawn
    expect(built.grace.has('session-b')).toBe(false) // 非 git
    expect(built.running.has('session-a')).toBe(true) // 近窗 spawn 活动
    expect(built.running.has('session-b')).toBe(true)
    expect(built.running.has('session-c')).toBe(true) // 调用方注入的 running 保留
  })

  it('表内 pid 直连归属：持闸者 pid 在 D15 表里 → holderSessionId 直接命中', () => {
    const historyPath = join(dir, 'history.log')
    writeFileSync(historyPath, `2026-12-02T11:59:40.000Z acquire pid=${process.pid} cmd=pathless\n`, 'utf8')
    const built = buildOrderContext({
      dshHome: dir,
      pidTable: new Map([[process.pid, { sessionId: 'session-a', source: 'shell' }]]),
      now: NOW,
      historyPath,
      metricsPath: join(dir, 'missing-metrics.jsonl'),
      ledgerPath: join(dir, 'missing-ledger.jsonl'),
      env: {},
    })
    expect(built.holderSessionId).toBe('session-a')
    expect(built.footprint.size).toBe(0)
    expect(built.grace.size).toBe(0)
  })

  it('release / stale-break 关闭持闸者；死 pid 不算持闸者；缺文件 = 空贡献（fail-open）', () => {
    const historyPath = join(dir, 'history.log')
    writeFileSync(historyPath, [
      `2026-12-02T11:59:00.000Z acquire pid=${process.pid} cmd=a`,
      `2026-12-02T11:59:10.000Z release pid=${process.pid} heldMs=10000 cmd=a`,
      '2026-12-02T11:59:20.000Z acquire pid=999999999 cmd=b', // 死 pid → 不算
    ].join('\n') + '\n', 'utf8')
    const released = buildOrderContext({
      dshHome: dir, now: NOW, historyPath,
      metricsPath: join(dir, 'nope1.jsonl'), ledgerPath: join(dir, 'nope2.jsonl'), env: {},
    })
    expect(released.holderSessionId).toBeNull()

    writeFileSync(historyPath, `2026-12-02T11:59:20.000Z acquire pid=999999999 cmd=b\n`, 'utf8')
    const dead = buildOrderContext({
      dshHome: dir, now: NOW, historyPath,
      metricsPath: join(dir, 'nope1.jsonl'), ledgerPath: join(dir, 'nope2.jsonl'), env: {},
    })
    expect(dead.holderSessionId).toBeNull()

    const missing = buildOrderContext({
      dshHome: dir, now: NOW, historyPath: null,
      metricsPath: join(dir, 'nope1.jsonl'), ledgerPath: join(dir, 'nope2.jsonl'), env: {},
    })
    expect(missing).toEqual(EMPTY_ORDER_CONTEXT) // 全缺 = 空上下文，不抛
  })
})
