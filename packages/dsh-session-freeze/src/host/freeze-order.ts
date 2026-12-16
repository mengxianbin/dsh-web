/**
 * Freeze / kill ordering and the predicates it derives — the Phase-3 细化批
 * step-4 face (freeze-reclaim-design-1127 §6.6.3, D14 认稿回执 id=`d14-order`
 * 「Q1：认稿：持闸者→足迹降序」, D11 谓词由排序函数倒推).
 *
 * 冻结序 (who the per-tick 「1」 goes to):
 *   ① 持闸者最优先 — the gate holder (history.log 最新未 release 的 acquire);
 *   ② 运行中会话按足迹降序;
 *   ③ 空闲会话按足迹降序.
 * **豁免恒前置于排序** (§6.6.3): human 会话 / `human-thaw` / 写入·git 中走
 * grace are filtered out BEFORE any sort key is computed — an exempt row can
 * never occupy the head slot, no matter how large its footprint.
 *
 * 杀序 (D14, consumed by 施工序 step 6) = 已裁 #15「释放 MB ÷ 重跑损失」:
 * candidates partition through the #4 whitelist (构建/测试 = 低损幂等 → auto;
 * 写入·git 及未知 → 恒人), auto rows sort by releaseMB ÷ rerunLoss where
 * rerunLoss = (1 + heldMs 分钟) × (1 + attempts) — progress and retry count
 * are the sanctioned inputs (§6.6.3 谓词表 重跑损失档).
 *
 * Zero-state hard constraints riding this module (D5/D9/D13):
 *   · D5 深线阀 is pure watermark — this module holds NO valve state at all
 *     (the valve lives as one comparison in the watcher tick);
 *   · D9 无状态 — no batch queue / no sequence number / no inter-batch timer
 *     anywhere: every ordering is recomputed from「当下水位 + FSM 现状」on
 *     each call, inputs injected through {@link FreezeOrderContext};
 *   · D10 出生即判 — the sort key carries no attempts/history/birth signal;
 *     a fresh row and a ten-retry row of equal footprint order identically.
 *
 * The file-backed {@link buildOrderContext} is the production reader for the
 * three data-face sources (§6.6.3 谓词表: metrics 足迹 / history 持闸者 /
 * ledger grace+spawn); every read is a bounded tail read that fails open to
 * an empty contribution — a miss re-orders, it never blocks or over-freezes.
 * @module dsh-task-fsm/host/freeze-order
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
// type-only seam → FSM core schema (freeze-out-fsm-1216 Phase B).
import type { FreezeControl, TaskRecord } from 'dsh-task-fsm/src/core/schema.ts'
import type { FrozenState } from './freeze-side.ts'
import { mayAutoFreeze, type AttentionTable } from './freeze-permission.ts'
import { attributeFromCmd, type PidSessionTable } from './pid-session-map.ts'

/**
 * Injected inputs for one ordering pass — the whole data face the sort is
 * allowed to see (D9: recomputed per call, never persisted by this module).
 */
export interface FreezeOrderContext {
  /** 持闸者归属 session（§6.6.3 序①; null = 无可归属的活持闸者）. */
  readonly holderSessionId: string | null
  /** session → 足迹 MB（序②③ 分子: metrics cmd 级 peakWS 归属求和）. */
  readonly footprint: ReadonlyMap<string, number>
  /** 回合运行中 ∪ 近窗 spawn 活动的 session（2026-12-16 甲案起 = 准入门：非运行中即豁免，见 `isFreezeEligible`; 其余 = 停轮, D11 合取派生）. */
  readonly running: ReadonlySet<string>
  /** 写入·git grace 中的 session（豁免,恒前置于排序）. */
  readonly grace: ReadonlySet<string>
  /**
   * §6.4 三态档位读口（freeze-exit-fsm-1203 分期 3 改道：会话侧投影键
   * `freezeControl` 单源，值域 `'auto' | 'human-thaw' | 'human-freeze'`）。
   * 未设值的缺省分档不在这里解——生产由 watcher 注入 `freezeSide.controlOf(sid)`
   * （分档在 `defaultFreezeControl` 单源）；注入缺席时 `undefined` 直接落到下一行
   * 之后的既有 fail-open 路径（权限表 + grace 兜底，与读口引入前逐字同义）。
   * 记录侧残值兜底 `?? record.freezeControl` 已随 Wave 2 下岗（裁决：偏离④）。
   */
  readonly sessionControl?: (sessionId: string | undefined) => FreezeControl | undefined
  /**
   * 「已冻/已锁跳过」的读源（读源改道收尾：冻结态单源 = 会话侧 `frozen` 投影，
   * `freeze-side.frozenOf`）——记录镜像 `session.mode` 不再参与准入：镜像与
   * 会话侧一旦脱钩（2026-12-15 实证的 save 丢写），按镜像判会把已冻行误判成
   * 可冻、把已解行误判成已冻。注入缺席 = 不跳（fail-open 到可冻，与
   * `sessionControl` 缺席同款直落既有路径；生产由 watcher 注入 `freezeSide.frozenOf`）。
   */
  readonly sessionFrozen?: (sessionId: string) => FrozenState | null
}

/**
 * All-empty context — with the running-only gate（2026-12-16 甲案）an empty
 * `running` set yields zero candidates (the pass acts on nothing = fail-open
 * 同向, watcher 读失败同款); the sort itself still never throws.
 */
export const EMPTY_ORDER_CONTEXT: FreezeOrderContext = Object.freeze({
  holderSessionId: null,
  footprint: new Map<string, number>(),
  running: new Set<string>(),
  grace: new Set<string>(),
})

/** One FSM row entering an ordering pass. */
export interface FreezeRow {
  readonly taskRef: string
  readonly record: TaskRecord
}

/**
 * 豁免前置筛选 (§6.6.3 + §6.2 权限表) — everything that must never reach
 * the sort, decided before any key is computed.
 * @param record - the FSM row.
 * @param attention - §6.2 class ledger.
 * @param declaredScopes - human-declared scopes (bot rows must sit inside).
 * @param ctx - the injected ordering context (grace read here).
 * @returns true when the row may be auto-frozen this tick.
 */
export function isFreezeEligible(
  record: TaskRecord,
  attention: AttentionTable,
  declaredScopes: ReadonlySet<string>,
  ctx: FreezeOrderContext,
): boolean {
  // 记录生命周期资格退役 (freeze-gate-retire-1209): `state !== 'active' → false`
  // （老 E7 只从 active 转移）撤除 —— 自动冻准入只看会话侧与 §6.2 豁免，
  // 任务记到哪一格与这个进程占不占内存无关。
  const sessionId = record.session?.id
  if (record.session === undefined || sessionId === undefined || sessionId === '') return false // session-less
  // 只冻结运行中（2026-12-16 甲案改判，m-note #freeze-running-only-1216）：一切
  // 停轮行（红/黄/绿灯待处理、灰空闲、💤 待唤醒）一律豁免——它们都带待处理语义，
  // 冻上后 = 只读快照 + 输入预冻结、灯仍亮 = 吸引注意力却处理不了（无效注意力调度，
  // 冻结不解则持续）；且 freeze 对停轮行零收益（mark-only：无可停之轮、无活闸命令
  // 可由冻结回收，watcher 头注「no session body is killed」）。判据源 = ask 回执
  // id=`freeze-exempt-scope` custom「甲。 灰与 zzz 也需要被处理，只是 优先级 相对低。」
  // （date 实读 2026-12-16）。人冻 🔒 不经此口（豁免只约束机器自动冻）。
  if (!ctx.running.has(sessionId)) return false
  // 已冻/已锁跳过读会话侧单源（记录镜像 session.mode 只是展示残留，⛔ 不作判据）。
  const frozen = ctx.sessionFrozen?.(sessionId)
  if (frozen !== undefined && frozen !== null) return false // already frozen/locked on the session side
  const control = ctx.sessionControl?.(sessionId)
  if (control === 'human-thaw') return false // §6.4 三态: 豁免期不入自动冻列（A案单源读口）
  if (!mayAutoFreeze(record, attention, declaredScopes)) return false // §6.2: human 不入列 / scope 外不入列
  if (ctx.grace.has(record.session.id)) return false // 写入·git 中走 grace（§6.6.3 豁免）
  return true
}

/** Sort key tuple: holder rank → running rank → −footprint → taskRef tiebreak. */
type OrderKey = readonly [number, number, number, string]

function orderKey(taskRef: string, sessionId: string, ctx: FreezeOrderContext): OrderKey {
  return [
    ctx.holderSessionId !== null && sessionId === ctx.holderSessionId ? 0 : 1,
    ctx.running.has(sessionId) ? 0 : 1,
    -(ctx.footprint.get(sessionId) ?? 0),
    taskRef,
  ]
}

function compareKeys(a: OrderKey, b: OrderKey): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  if (a[2] !== b[2]) return a[2] - b[2]
  return a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0
}

function byOrder(ctx: FreezeOrderContext): (a: FreezeRow, b: FreezeRow) => number {
  return (a, b) => compareKeys(
    orderKey(a.taskRef, a.record.session?.id ?? '', ctx),
    orderKey(b.taskRef, b.record.session?.id ?? '', ctx),
  )
}

/**
 * 冻结序 (§6.6.3): filter the exemptions first — §6.2 权限表 + grace +
 * 2026-12-16 甲案停轮豁免（只冻结运行中, `isFreezeEligible` 的 running 门,
 * m-note #freeze-running-only-1216）— then sort 持闸者 → 运行中（足迹降序）。
 * 原「空闲足迹降序」档已废止：停轮行在过滤段出局, 深线阀 D5 全冻同此漏斗
 * （watcher `take = deepValve ? ordered : …`）。
 * @param rows - candidate rows (any state; the filter is the caller's gate too).
 * @param attention - §6.2 class ledger.
 * @param declaredScopes - human-declared scopes.
 * @param ctx - injected ordering context.
 * @returns eligible taskRefs in freeze order (head = this tick's 「1」).
 */
export function freezeOrder(
  rows: readonly FreezeRow[],
  attention: AttentionTable,
  declaredScopes: ReadonlySet<string>,
  ctx: FreezeOrderContext,
): string[] {
  return rows
    .filter((row) => isFreezeEligible(row.record, attention, declaredScopes, ctx))
    .sort(byOrder(ctx))
    .map((row) => row.taskRef)
}

/**
 * 醒序 — the same §6.6.3 key applied to wake targets (D3 解冻每拍 1 取头).
 * Target selection (session-side frozen / `by` 来源 / human-freeze) stays with
 * the caller: the wake filter is the watcher's three questions (Phase A
 * freeze-out-fsm-1216 后 `by` 来源问取代记录维 cause), this only ranks the
 * survivors.
 * @param rows - wake-candidate rows (already filtered by the caller).
 * @param ctx - injected ordering context.
 * @returns taskRefs in wake order (head = this tick's wake).
 */
export function wakeOrder(rows: readonly FreezeRow[], ctx: FreezeOrderContext): string[] {
  return [...rows].sort(byOrder(ctx)).map((row) => row.taskRef)
}

/** #4 白名单 classification for one kill candidate's command line. */
export type KillClass = 'auto-low-loss' | 'human'

/** Command shapes the 已裁 #4 白名单 lets the machine kill (构建/测试 = 幂等). */
const AUTO_KILL_CMD = /\b(?:tsc|vitest|jest|mocha|pytest|eslint|oxlint|typecheck|go\s+(?:build|test|vet)|cargo\s+(?:build|test)|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:build|test|typecheck))\b/i
/**
 * 写入·git 恒人硬边 (#4): any git/gh mutation or a writer API in the line —
 * checked FIRST so a wrapper that carries both a build word and a git op
 * (`…heavy-io-gate.ts "git push …"`) can never classify as auto-killable.
 */
const HUMAN_KILL_CMD = /\b(?:git|gh)\s+(?:push|commit|merge|rebase|pull|fetch|clone|checkout|add|reset|cherry-pick|am)\b|\bwriteFileSync\b|\bappendFileSync\b/i

/**
 * #4 白名单: 构建/测试 = 低损幂等 → auto; everything else — 写入·git and
 * unknown command shapes included — is 恒人 (conservative by design: an
 * unknown process may be mid-write, and 不可逆恒归人).
 * @param cmd - the recorded command line (owner/history/metrics face).
 * @returns the kill class.
 */
export function classifyKillCmd(cmd: string): KillClass {
  if (HUMAN_KILL_CMD.test(cmd)) return 'human'
  return AUTO_KILL_CMD.test(cmd) ? 'auto-low-loss' : 'human'
}

/** One kill candidate assembled from the dsh 自账 data face (gate ledger). */
export interface KillCandidate {
  /** Process id (must come from the dsh 自账 — 账外 pid恒不碰, protection #15). */
  readonly pid: number
  /** Attributed session (null = unattributed; ordering still works). */
  readonly sessionId: string | null
  /** Recorded command line (the #4 classification input). */
  readonly cmd: string
  /** 释放 MB estimate (metrics peakWS for this pid/cmd). */
  readonly releaseMB: number
  /** Stage progress (gate heldMs) — the rerun-loss input. */
  readonly heldMs: number
  /** FSM redisp attempts of the owning row, when attributable (rerun-loss input). */
  readonly attempts?: number
}

/** Partitioned kill order: auto rows sorted to kill first, human rows reported only. */
export interface KillOrderResult {
  /** Auto-killable (build/test) rows, 释放 MB ÷ 重跑损失 descending. */
  readonly auto: readonly KillCandidate[]
  /** 恒人 rows — listed largest-first for the escalation trail, never auto-killed. */
  readonly human: readonly KillCandidate[]
}

function rerunLoss(candidate: KillCandidate): number {
  const heldMinutes = Math.max(0, candidate.heldMs) / 60_000
  return (1 + heldMinutes) * (1 + Math.max(0, candidate.attempts ?? 0))
}

/**
 * 杀序 (D14 / 已裁 #15 不重开): partition by the #4 whitelist first (恒人
 * never enters the auto list), then rank auto rows by 释放 MB ÷ 重跑损失.
 * @param candidates - rows from the dsh 自账 (gate history/owner/metrics).
 * @returns the partitioned order.
 */
export function killOrder(candidates: readonly KillCandidate[]): KillOrderResult {
  const auto: KillCandidate[] = []
  const human: KillCandidate[] = []
  for (const candidate of candidates) {
    if (classifyKillCmd(candidate.cmd) === 'auto-low-loss') auto.push(candidate)
    else human.push(candidate)
  }
  auto.sort((a, b) => {
    const sa = a.releaseMB / rerunLoss(a)
    const sb = b.releaseMB / rerunLoss(b)
    if (sa !== sb) return sb - sa
    return b.releaseMB - a.releaseMB // stable, deterministic tiebreak
  })
  human.sort((a, b) => b.releaseMB - a.releaseMB)
  return { auto, human }
}

/* ——— file-backed production context (§6.6.3 谓词表 数据源) ——— */

/** Tail-read cap per source file (bounded parse; holder lives at the tail). */
const TAIL_BYTES = 512 * 1024
/** Grace window: a git spawn this recent = 在途写落定 wait (§5.3 #7 不 save). */
export const DEFAULT_GRACE_WINDOW_MS = 60_000
/** Spawn-activity window: a spawn this recent counts the session as 运行中 (D11). */
export const DEFAULT_SPAWN_WINDOW_MS = 30_000

/**
 * Read the last `maxBytes` of a file as UTF-8 (zero subprocess, bounded).
 * A missing/unreadable file answers '' (fail-open contribution).
 */
export function readTailSync(path: string, maxBytes: number): string {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    if (length <= 0) return ''
    const buffer = Buffer.allocUnsafe(length)
    readSync(fd, buffer, 0, length, start)
    const text = buffer.toString('utf8')
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text // drop the torn head line
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already gone */ }
    }
  }
}

/** Zero-subprocess liveness probe (EPERM on Windows = alive, not ours). */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Resolve the gate history path: explicit env wins, else LOCALAPPDATA seat. */
export function resolveHistoryPath(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.DSH_HEAVY_IO_HISTORY
  if (explicit !== undefined && explicit !== '') return explicit
  const appData = env.LOCALAPPDATA
  if (appData === undefined || appData === '') return null
  return join(appData, 'dsh-heavy-io-gate', 'history.log')
}

/**
 * 持闸者 = history.log 最新未 release 的 acquire whose pid is still alive
 * (§6.6.3 谓词表). `stale-break` lines close a holder the same way a
 * `release` does; a dead pid never counts (pid recycling is harmless — the
 * attribution below runs on the recorded cmd, not the pid).
 */
function readHolder(text: string, table: PidSessionTable, attribute: (cmd: string) => string | null): string | null {
  const holders = new Map<number, { at: string; cmd: string }>()
  for (const line of text.split('\n')) {
    const event = line.match(/^\S+ (acquire|release|stale-break) pid=(\d+)/)
    if (event === null) continue
    const pid = Number(event[2])
    if (event[1] === 'acquire') {
      const cmd = line.match(/ cmd=(.*)$/)
      holders.set(pid, { at: line.slice(0, 24), cmd: cmd?.[1] ?? '' })
    } else {
      holders.delete(pid)
    }
  }
  let latest: { pid: number; at: string; cmd: string } | null = null
  for (const [pid, held] of holders) {
    if (latest === null || held.at > latest.at) latest = { pid, ...held }
  }
  if (latest === null || !isPidAlive(latest.pid)) return null
  return table.get(latest.pid)?.sessionId ?? attribute(latest.cmd)
}

/**
 * 足迹 = per-pid latest peakWS_MB from gate-run-metrics.jsonl, rolled up to
 * the owning session (pid table first, path heuristic second). Unattributed
 * rows contribute nothing — the documented D15 coverage direction.
 */
function readFootprint(text: string, table: PidSessionTable, attribute: (cmd: string) => string | null): Map<string, number> {
  const latest = new Map<number, { ts: string; cmd: string; peak: number }>()
  for (const line of text.split('\n')) {
    if (line === '') continue
    let row: { ts?: unknown; pid?: unknown; cmd?: unknown; peakWS_MB?: unknown }
    try {
      row = JSON.parse(line) as typeof row
    } catch {
      continue
    }
    if (typeof row.pid !== 'number' || typeof row.peakWS_MB !== 'number') continue
    const entry = { ts: typeof row.ts === 'string' ? row.ts : '', cmd: typeof row.cmd === 'string' ? row.cmd : '', peak: row.peakWS_MB }
    const prev = latest.get(row.pid)
    if (prev === undefined || entry.ts >= prev.ts) latest.set(row.pid, entry)
  }
  const footprint = new Map<string, number>()
  for (const [pid, entry] of latest) {
    const sessionId = table.get(pid)?.sessionId ?? attribute(entry.cmd)
    if (sessionId === null) continue
    footprint.set(sessionId, (footprint.get(sessionId) ?? 0) + entry.peak)
  }
  return footprint
}

function targetBasename(target: string): string {
  const parts = target.replace(/\\/g, '/').split('/')
  return (parts[parts.length - 1] ?? '').toLowerCase()
}

/**
 * One pass over the ledger tail producing the two time-window predicates:
 *   · grace = 近窗 `git` spawn by an attributed runner（写入·git 中走 grace）;
 *   · spawnActive = 近窗 any spawn by an attributed runner（空闲合取的反面, D11）.
 * Attribution runs on the runner pid through the pid table (the runner IS
 * the provider-managed shell/job process the D15 direct source knows).
 */
function readLedgerWindows(
  text: string,
  table: PidSessionTable,
  now: number,
  graceWindowMs: number,
  spawnWindowMs: number,
): { grace: Set<string>; spawnActive: Set<string> } {
  const grace = new Set<string>()
  const spawnActive = new Set<string>()
  for (const line of text.split('\n')) {
    if (!line.includes('"spawn"')) continue
    let row: { ts?: unknown; event?: unknown; runner?: unknown; target?: unknown }
    try {
      row = JSON.parse(line) as typeof row
    } catch {
      continue
    }
    if (row.event !== 'spawn' || typeof row.runner !== 'number' || typeof row.ts !== 'string') continue
    const at = Date.parse(row.ts)
    if (!Number.isFinite(at)) continue
    const age = now - at
    if (age > graceWindowMs && age > spawnWindowMs) continue
    const sessionId = table.get(row.runner)?.sessionId
    if (sessionId === undefined) continue
    if (age <= spawnWindowMs) spawnActive.add(sessionId)
    if (age <= graceWindowMs && typeof row.target === 'string' && targetBasename(row.target).replace(/\.exe$/, '') === 'git') {
      grace.add(sessionId)
    }
  }
  return { grace, spawnActive }
}

/** Inputs for the production context reader (paths injectable for fixtures). */
export interface OrderContextDeps {
  /** DSH home — seat of `gate-run-metrics.jsonl` and `subprocess-ledger.jsonl`. */
  readonly dshHome: string
  /** Env used to resolve the gate history path (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** D15 pid→session table (shells direct source; refreshed by the host). */
  readonly pidTable?: PidSessionTable
  /** Sessions with an open turn right now (sessionController running rows). */
  readonly running?: ReadonlySet<string>
  /** Clock (default `Date.now()`). */
  readonly now?: number
  /** Grace window ms (default {@link DEFAULT_GRACE_WINDOW_MS}). */
  readonly graceWindowMs?: number
  /** Spawn-activity window ms (default {@link DEFAULT_SPAWN_WINDOW_MS}). */
  readonly spawnWindowMs?: number
  /** Fixture override for the history path. */
  readonly historyPath?: string | null
  /** Fixture override for the metrics path. */
  readonly metricsPath?: string
  /** Fixture override for the ledger path. */
  readonly ledgerPath?: string
}

/**
 * Assemble {@link FreezeOrderContext} from the three data-face files plus
 * the refreshed caches. Every reader fails open: a missing file, a torn
 * line or an unattributed pid contributes nothing and the pass still
 * answers a usable context (ordering degrades, actions never block).
 * @param deps - paths, caches and windows.
 * @returns the context for one ordering pass.
 */
export function buildOrderContext(deps: OrderContextDeps): FreezeOrderContext {
  const env = deps.env ?? process.env
  const table = deps.pidTable ?? new Map()

  const historyPath = deps.historyPath !== undefined ? deps.historyPath : resolveHistoryPath(env)
  const holderSessionId = historyPath === null
    ? null
    : readHolder(readTailSync(historyPath, TAIL_BYTES), table, attributeFromCmd)

  const footprint = readFootprint(
    readTailSync(deps.metricsPath ?? join(deps.dshHome, 'gate-run-metrics.jsonl'), TAIL_BYTES),
    table,
    attributeFromCmd,
  )

  const now = deps.now ?? Date.now()
  const windows = readLedgerWindows(
    readTailSync(deps.ledgerPath ?? join(deps.dshHome, 'subprocess-ledger.jsonl'), TAIL_BYTES),
    table,
    now,
    deps.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS,
    deps.spawnWindowMs ?? DEFAULT_SPAWN_WINDOW_MS,
  )

  const running = new Set(deps.running ?? [])
  for (const sessionId of windows.spawnActive) running.add(sessionId)

  return { holderSessionId, footprint, running, grace: windows.grace }
}
