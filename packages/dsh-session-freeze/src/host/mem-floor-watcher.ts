/**
 * Memory-floor watcher — the freeze/wake trigger on the §6.4 dual threshold
 * (freeze-reclaim-design-1127 分期3, 裁定 #16/#17; supersedes the single-line
 * floor trigger wired in mem-floor-freeze-wiring-1124).
 *
 * One low-frequency tick reads system free memory with `os.freemem()` — a
 * cheap synchronous syscall, **no child process is ever started** (reading
 * memory by spawning a subprocess is the availability gate's anti-pattern):
 *   · free < 进场线 800M, held ≥ 时间轴 30s  →  the freeze leg, written
 *     session-side ONLY by `freezeSide.freeze` since 分期 3 (E7 零发射;
 *     记录生命周期格判已退役 = freeze-gate-retire-1209 — 准入只剩绑定会话
 *     + §6.2 豁免; record-face mirror removed Phase A = freeze-out-fsm-1216);
 *   · 800M–1600M 中带 (dead band)  →  no action at all (新照常、旧排队);
 *   · free ≥ 唤醒线 1600M, held ≥ 30s  →  the wake leg, written session-side
 *     ONLY by `freezeSide.setFrozen(id, null)` since 分期 3 (E4 零发射).
 * The 800M gap between the lines IS the hysteresis (进场与唤醒不来回抖,
 * 空间轴为主); the 30s hold is the anti-jitter auxiliary (时间轴为辅).
 * The old single line floor (total×10% = 1611M) is RETIRED (2026-12-09, date
 * 实读): it no longer triggers anything and is no longer reported either —
 * the ratio constant, the tick field and the config key went with it as
 * single-line residue (#floor-watcher-1611-retire-1209). The dispatch-side
 * gate on the same ratio lives outside dsh-web and is retired too (m-note
 * #heavyio-floor-retire-1207, 2026-12-07 地板检下岗) — readers no longer
 * need a cross-repo check to tell whether the old floor is alive.
 *
 * 三态 (§6.4, 裁定 #16): the control state is read from the SESSION-side
 * single source — `freezeSide.controlOf(sid)`（freeze-exit-fsm-1203 分期 3
 * 读源改道: the session-scoped gear map and the record-side residue are gone,
 * the projection key carries the gear and its 缺省分档 resolves through
 * `defaultFreezeControl` — this module never writes its own default）——
 *   · `human-thaw`    豁免期不入自动冻列 (the freeze pass skips the row);
 *   · `human-freeze`  只有人能解 (the wake pass skips the row);
 *   · `auto`          自动托管 (the machine manages both directions);
 *   · 未设值 → 按会话类分档 (§6.2 缺省单源, never `?? 'auto'` in here).
 *
 * Hard boundaries (board row ⛔): the E event set is untouched AND this
 * module **emits nothing any more** — since freeze-exit-fsm-1203 分期 3
 * (§6.7.2 E 留表停发) both legs write the SESSION side through
 * `freezeSide.freeze` / `freezeSide.setFrozen`; since Phase A
 * (freeze-out-fsm-1216, 摘镜像写) they keep **no record-face mirror at all**
 * — the record face keeps only the binding `record.session.id` (candidate
 * addressing), display readers read the session-side keys (`freezeSummary`
 * B2 换源), and both passes judge frozen-state through the session side
 * (`freezeSide.frozenOf`, source tag `by` on the wake pass) — ⛔ never through
 * `record.session.mode`（读源改道：镜像脱钩 = 2026-12-15「冻得进醒不出」
 * 病灶，判据只信单源）; no state-machine event is
 * emitted, no history row, no new event — and no session body is killed
 * (freeze = mark + input hiding; reclamation of already-spawned subprocesses
 * is natural drain, documented in the construction doc).
 *
 * Frequency is bounded by construction (period clamped to
 * ≥ `MIN_WATCH_PERIOD_MS`) and every read is held to `READ_BUDGET_MS`; an
 * over-budget or failing read makes the tick fail OPEN (no freeze, no wake)
 * — there is no floor reading left to fall back on: fail-open simply means
 * this tick acts on nothing (板行失败形态④; the dispatch-side gate that once
 * backstopped this retired with it, m-note #heavyio-floor-retire-1207).
 *
 * Two Phase-1 seams (freeze-reclaim-design-1127 分期4):
 *   · **§6.2 权限表** — the E7 pass selects rows through `isFreezeEligible`
 *     (human never auto-frozen, undeclared class = human, bot only inside a
 *     declared scope; the predicate itself lives in `freeze-order.ts`).
 *     Wake stays ungated by class: 解冻永可用 (§6.2 防自锁).
 *   · **三信号只读接入** — every tick carries the 伤害 (event-loop lamp) and
 *     竞争 (IO-gate queue depth) readings through `readSignals`; they are
 *     observability only (E event set diff = 0, verdict unchanged).
 *
 * Phase-3 细化批 seams (freeze-reclaim-design-1127 §6.6, 施工序 step 2–4):
 *   · **拍频 10s（D1, 回执「10s 拍频 ok」）** — default and floor both 10_000;
 *     时间轴维持 30s（D2 不动）.
 *   · **冻·醒各每拍 1（D3/D4）** — both passes take the §6.6.3 order head
 *     only; the deep valve below is the one documented 全冻 exception.
 *   · **400M 深线全冻阀（D5）** — `free < 400M` freezes every eligible row
 *     on THIS tick (time axis bypassed): pure watermark, zero state, no file.
 *   · **§6.6.3 冻结序（D14 认稿；2026-12-16 甲案改判 = 只冻结运行中, m-note
 *     #freeze-running-only-1216）** — 持闸者 → 运行中（足迹降序），停轮行
 *     （空闲档）整体豁免出局、深线阀 D5 全冻同漏斗，豁免恒前置于排序;
 *     inputs arrive through the injected
 *     order context (default = the file-backed reader in `freeze-order.ts`).
 * @module dsh-task-fsm/host/mem-floor-watcher
 */
import { performance } from 'node:perf_hooks'
import { freemem, totalmem } from 'node:os'
// type-only seams → dsh-task-fsm (freeze-out-fsm-1216 Phase B): schema + the
// record store type. Name imports via tsconfig `paths` (package.json declares
// no dsh-task-fsm dependency — the runtime edge is one-way old→new).
import type { FsmFile, FreezeControl } from 'dsh-task-fsm/src/core/schema.ts'
import type { FsmStore } from 'dsh-task-fsm/src/host/store.ts'
import { readAttentionTable, type AttentionTable } from './freeze-permission.ts'
import { NULL_FREEZE_SIDE, type FreezeSide, type FreezeWriteResult } from './freeze-side.ts'
import {
  buildOrderContext, EMPTY_ORDER_CONTEXT, freezeOrder, wakeOrder,
  type FreezeOrderContext, type FreezeRow,
} from './freeze-order.ts'
import type { PidSessionTable } from './pid-session-map.ts'
import { reconcileTier1Signal, tier1SignalPath } from './tier1-signal.ts'
import {
  EMPTY_KILL_STATE,
  type KillState,
  type KillTickInput,
  type KillTickResult,
} from './reclaim-kill.ts'
import { recordReclaimAudit } from './reclaim-audit.ts'
import { resolveKillAuditPath } from './kill-audit.ts'

/** 频率有界（板行判据③ + D1 拍频 10s, 回执「10s 拍频 ok」）：周期下限 10s — smaller config values clamp here. */
export const MIN_WATCH_PERIOD_MS = 10_000
/** Default period (D1 拍频 10s): 日占空秒级以下（四问②）; 首反应 60→30s（回放 C1）. */
export const DEFAULT_WATCH_PERIOD_MS = 10_000
/** Single-read budget (板行判据③ 单次亚毫秒): over budget = fail-open tick. */
export const READ_BUDGET_MS = 1
/** §6.4 新会话进场线（裁定 #17）：free < this → 冻结区. 800 MiB. */
export const ENTER_LINE_BYTES = 800 * 1024 * 1024
/** §6.4 旧会话唤醒线（裁定 #17）：free ≥ this → 唤醒区. 1600 MiB. */
export const WAKE_LINE_BYTES = 1600 * 1024 * 1024
/** §6.6.2 D5 深线全冻阀（纯水位零状态, 回执 `deep-valve`）：free < this → 当拍全冻（时间轴旁路）. 400 MiB. */
export const DEEP_LINE_BYTES = 400 * 1024 * 1024
/** §6.4 时间轴（裁定 #17）：水位越线持续 ≥ this 才动作（时间轴为辅）. 30s. */
export const DEFAULT_TIME_AXIS_MS = 30_000

/** 三色灯档（伤害信号）: green = healthy, yellow = degraded, red = hurt already. */
export type LampColor = 'green' | 'yellow' | 'red'

/**
 * §6.4 空间分区（主判据）：进场线之下 / 中带死区 / 唤醒线之上。
 * verdict = 本区名，或 `anomaly`（fail-open，本拍无分区知识）。
 */
export type MemFloorZone = 'below-enter' | 'mid-band' | 'above-wake'

/**
 * 三信号只读读数（§三, 分期4）: carried on EVERY tick face for the 判据层 /
 * 观测面 — Phase 1 never acts on them (E event set diff = 0, the verdict
 * and every transition stay exactly as before).
 */
export interface FreezeSignalReadings {
  /** 伤害: event-loop lamp (帧延迟 / ELU 三色灯). Absent = no reading. */
  lamp?: LampColor
  /** 竞争: heavy-io-gate queue depth (waiting count). Absent = no reading. */
  queueDepth?: number
}

/** Result of one tick — observability seam for tests and host wiring. */
export interface MemFloorTickInfo {
  /** Clock reading at tick start (injected `now()`). */
  at: number
  /** Free bytes read this tick (0 on anomaly). */
  free: number
  /** Total bytes read this tick (0 on anomaly). */
  total: number
  /** What the tick decided: the §6.4 spatial zone, or anomaly (fail-open). */
  verdict: MemFloorZone | 'anomaly'
  /**
   * How long the reading has held this zone (ms; 0 on anomaly) — the 时间轴
   * input: an action fires only when this reaches `timeAxisMs`.
   */
  zoneHeldMs: number
  /** Duration of the memory reads (ms, `performance.now()` — budget check). */
  readMs: number
  /** taskRefs frozen by this tick (session side via `freezeSide.freeze`; zero history rows). */
  frozen: readonly string[]
  /** taskRefs woken by this tick (session side via `freezeSide.setFrozen(id, null)`). */
  woken: readonly string[]
  /** 三信号只读读数（分期4；空对象 = 无读数，绝不影响 verdict）。 */
  signals: FreezeSignalReadings
  /** Anomaly detail (read failure / over-budget / corrupt store). */
  detail?: string
}

export interface MemFloorWatcherOptions {
  /** Machine-authority store (`~/.dsh/task-fsm-state.json`). */
  store: FsmStore
  /** DSH home (guard source wiring, same as the routes). */
  dshHome: string
  /** G5 redisp breaker cap (wiring parity with `makeTaskFsmRoutes`). */
  maxRedisp: number
  /** Tick period ms; clamped to ≥ `MIN_WATCH_PERIOD_MS`. Default 10s (D1 拍频). */
  periodMs?: number
  /** §6.4 时间轴: a zone must hold ≥ this before the tick acts. Default 30s (裁定 #17). */
  timeAxisMs?: number
  /** Free-memory reader (fixture seam). Default `os.freemem`. */
  readFreeMem?: () => number
  /** Total-memory reader (fixture seam). Default `os.totalmem`. */
  readTotalMem?: () => number
  /** Clock (zone-hold bookkeeping only; read budget uses `performance.now()`). */
  now?: () => number
  /** Per-tick observability hook (tests / optional host logging). */
  onTick?: (info: MemFloorTickInfo) => void
  /**
   * §6.2 权限表 class reader (fixture seam; one table read per sustained
   * below-enter tick). Default = the attention ledger under `dshHome`
   * (attendance 同文件).
   */
  readAttention?: () => AttentionTable
  /** 三信号只读读数 (fixture seam; default = no readings — empty object). */
  readSignals?: () => FreezeSignalReadings
  /**
   * §6.6.3 排序数据面 (fixture seam): 持闸者 / 足迹 / 运行中 / grace 注入.
   * Default = the file-backed `buildOrderContext` over `dshHome` plus the
   * refreshed pid-table/running caches (every read fails open to empty).
   */
  readOrderContext?: () => FreezeOrderContext
  /** D15 表异步刷新（shells 直连源, 判据 = 回合取头质量）；失败保留旧缓存. */
  loadPidTable?: () => Promise<PidSessionTable>
  /** 回合运行中异步刷新（`sessionController.list` 的 running 行）；失败保留旧缓存. */
  loadRunning?: () => Promise<ReadonlySet<string>>
  /**
   * 档1 黄信号文件路径（C 案回执 id=`yellow-landing-4`）: `null` = 关闭信号面,
   * `undefined` = 默认按 env 解析（`DSH_HEAVY_IO_TIER1` / LOCALAPPDATA 座）。
   */
  tier1SignalPath?: string | null
  /**
   * 档1 红 cancel 执行缝（§5.2; 裁定 red-trigger「越 800M 当拍即红」）: 收到
   * 本拍在跑会话 id 后发起取消（生产 = 回环 POST /api/session-stop, actor
   * `mem-reclaim`）；未配置 = 只留痕（测试/降级面）。
   */
  cancelRunning?: (sessionIds: readonly string[]) => void
  /**
   * 档2 kill seam (step 6): default = `reclaimKillTick`（armed/池/预算判定全在
   * 模块内）；测试注入计数缝。执行器（taskkill spawn）也住在 reclaim-kill.ts——
   * 本文件保持零子进程（既有 D 反证 grep 续绿）。
   */
  killTick?: (input: KillTickInput) => KillTickResult
  /**
   * freeze-exit-fsm-1203 分期 3 写/读面单源（§6.2/§6.3 终态）: the session-side
   * face both legs write (`freeze` / `setFrozen`) and the 三态读口 both legs
   * read (`controlOf`). Default = {@link NULL_FREEZE_SIDE} — the fail-open
   * face: reads answer 分档缺省 (`human-thaw` for an unknown class ⇒ this
   * watcher freezes nothing, conservative) and writes answer loud in the
   * background. Production wiring passes the plugin's real face (index.ts).
   */
  freezeSide?: FreezeSide
}

const MB = 1024 * 1024

/**
 * The host-side memory floor watcher. One bounded timer; every tick is a
 * cheap read + at most one state-machine pass (E7 freeze below the enter
 * line / E4 wake above the wake line) — never a new event, never a
 * subprocess, never a high-frequency poll.
 */
export class MemFloorWatcher {
  /** Effective period after the ≥10s clamp (frequency bound, 判据③ + D1). */
  readonly periodMs: number
  /** §6.4 时间轴 ms (anti-jitter hold, 裁定 #17). */
  readonly timeAxisMs: number

  /** Duration of the last completed memory read (ms, 判据③ sub-ms assertion). */
  lastReadMs = 0

  private readonly store: FsmStore
  private readonly dshHome: string
  private readonly maxRedisp: number
  private readonly readFreeMem: () => number
  private readonly readTotalMem: () => number
  private readonly now: () => number
  private readonly onTick?: (info: MemFloorTickInfo) => void
  private readonly readAttention: () => AttentionTable
  private readonly readSignals: () => FreezeSignalReadings
  private readonly readOrderContext: () => FreezeOrderContext
  private readonly loadPidTable?: () => Promise<PidSessionTable>
  private readonly loadRunning?: () => Promise<ReadonlySet<string>>
  private readonly tier1Path: string | null
  private readonly cancelRunning?: (sessionIds: readonly string[]) => void
  private readonly killTick: (input: KillTickInput) => KillTickResult
  /** 会话侧冻结单源 (分期 3): 两腿写面 + 三态读口都走它（§6.2/§6.3 终态）. */
  private readonly freezeSide: FreezeSide
  /**
   * 档2 kill 预算 (D7, in-memory only): streak counts consecutive kill
   * attempts while the water stays below the enter line; the zone leaving
   * below-enter clears it (回线即复位) — no persistence, no batch state (D9).
   */
  private killState: KillState = EMPTY_KILL_STATE
  /** Refreshed caches read by the default context builder (D15 表 + running). */
  private orderCaches: { pidTable: PidSessionTable; running: ReadonlySet<string> } = {
    pidTable: new Map(),
    running: new Set(),
  }
  /** Current §6.4 zone (null before the first zoned tick). */
  private zone: MemFloorZone | null = null
  /** When the reading entered the current zone (越区即重数时间轴). */
  private zoneSince = 0
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(options: MemFloorWatcherOptions) {
    this.store = options.store
    this.dshHome = options.dshHome
    this.maxRedisp = options.maxRedisp
    this.readFreeMem = options.readFreeMem ?? freemem
    this.readTotalMem = options.readTotalMem ?? totalmem
    this.now = options.now ?? Date.now
    this.onTick = options.onTick
    // §6.2 权限表: default = the attention ledger; a torn ledger reads {} (protect all).
    this.readAttention = options.readAttention ?? (() => readAttentionTable(this.dshHome))
    this.readSignals = options.readSignals ?? (() => ({}))
    // §6.6.3 排序数据面: default = file-backed reader over dshHome + refreshed caches.
    this.readOrderContext = options.readOrderContext
      ?? (() => buildOrderContext({
        dshHome: this.dshHome,
        pidTable: this.orderCaches.pidTable,
        running: this.orderCaches.running,
        now: this.now(),
      }))
    this.loadPidTable = options.loadPidTable
    this.loadRunning = options.loadRunning
    this.tier1Path = options.tier1SignalPath === undefined ? tier1SignalPath() : options.tier1SignalPath
    this.cancelRunning = options.cancelRunning
    // killTick 未配置 = 不执行（cancelRunning 同约：测试/降级面零副作用——
    // 真执行器会读真机 history 池，绝不能做默认值；生产接线在 index.ts）。
    this.killTick = options.killTick ?? ((input) => ({ state: input.state, killed: null, escalated: false }))
    this.freezeSide = options.freezeSide ?? NULL_FREEZE_SIDE
    // 频率有界 (判据③ + D1): the period can never be configured below 10s.
    this.periodMs = Math.max(MIN_WATCH_PERIOD_MS, Math.floor(options.periodMs ?? DEFAULT_WATCH_PERIOD_MS))
    this.timeAxisMs = Math.max(0, Math.floor(options.timeAxisMs ?? DEFAULT_TIME_AXIS_MS))
  }

  /** Start the bounded timer (unref'd — never keeps the host alive). */
  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => { void this.refreshAndTick() }, this.periodMs)
    // The watcher must not hold the process open; it is a background cadence.
    this.timer.unref?.()
  }

  /**
   * Pre-tick async refresh (D15 表 + 回合运行中) then one sync tick — the
   * tick face itself never became async (the watcher spec pins `tick()`),
   * and a failed refresh just keeps the previous cache (fail-open; a D15
   * miss only ever re-orders, it never blocks an action).
   */
  private async refreshAndTick(): Promise<void> {
    try {
      const [pidTable, running] = await Promise.all([
        this.loadPidTable?.(),
        this.loadRunning?.(),
      ])
      this.orderCaches = {
        pidTable: pidTable ?? this.orderCaches.pidTable,
        running: running ?? this.orderCaches.running,
      }
    } catch {
      // stale cache keeps the ranker working (fail-open)
    }
    this.tick()
  }

  /** Stop the timer (idempotent). */
  stop(): void {
    if (this.timer === null) return
    clearInterval(this.timer)
    this.timer = null
  }

  /**
   * One watch tick: cheap read (sub-ms budget, fail-open) → §6.4 zone
   * (进场线 / 中带 / 唤醒线, 空间轴主判据) → 时间轴 hold check → at most one
   * pass (freeze below the enter line / wake above the wake line — both
   * written session-side, zero E emission since 分期 3).
   * @returns the tick's decision record (tests assert on it).
   */
  tick(): MemFloorTickInfo {
    const at = this.now()
    const base = {
      at, free: 0, total: 0, readMs: 0, zoneHeldMs: 0,
      frozen: [] as string[], woken: [] as string[], signals: this.readSignalsSafe(),
    }

    // ———① 廉价读（零子进程）+ 单次亚毫秒预算（超预算 =本轮 fail-open）———
    const t0 = performance.now()
    let free: number
    let total: number
    try {
      free = this.readFreeMem()
      total = this.readTotalMem()
    } catch (error) {
      this.lastReadMs = performance.now() - t0
      return this.emit({
        ...base, verdict: 'anomaly',
        detail: `memory read failed (fail-open, no freeze): ${error instanceof Error ? error.message : String(error)}`,
      })
    }
    this.lastReadMs = performance.now() - t0
    const readMs = this.lastReadMs
    if (readMs >= READ_BUDGET_MS) {
      return this.emit({
        ...base, verdict: 'anomaly', readMs,
        detail: `memory read ${readMs.toFixed(3)}ms ≥ ${READ_BUDGET_MS}ms budget (fail-open, no freeze)`,
      })
    }
    if (!Number.isFinite(free) || !Number.isFinite(total) || free < 0 || total <= 0) {
      return this.emit({
        ...base, verdict: 'anomaly', readMs,
        detail: `non-finite memory reading (fail-open, no freeze): free=${String(free)} total=${String(total)}`,
      })
    }
    // ——— 机器权威读（损坏 = fail-open，绝不在 watcher 里静默重建）———
    let file: FsmFile
    try {
      file = this.store.load()
    } catch (error) {
      return this.emit({
        ...base, free, total, verdict: 'anomaly', readMs,
        detail: `task-fsm store unreadable (fail-open, no freeze): ${error instanceof Error ? error.message : String(error)}`,
      })
    }

    // ——— ② §6.4 空间分区（主判据）：进场线之下 / 中带死区 / 唤醒线之上 ———
    const zone: MemFloorZone = free < ENTER_LINE_BYTES
      ? 'below-enter'
      : free >= WAKE_LINE_BYTES ? 'above-wake' : 'mid-band'
    if (zone !== this.zone) {
      this.zone = zone
      this.zoneSince = at // 越区即重数时间轴（防瞬时抖动）
      if (zone !== 'below-enter') this.killState = EMPTY_KILL_STATE // 档2 预算回线即复位（D7）
    }
    const zoneHeldMs = at - this.zoneSince

    // 档1 黄（§6.6.6 C 案回执 `yellow-landing-4`）：below-1600 持续满轴 → 写闸级
    // 协作停信号（harness 段边界读）；above-wake 持续满轴 → 删（档1 解除）；未满轴
    // 保持（滞回复用本拍 zone/zoneSince，零新状态）。信号 = 档1 sanctioned 持久物、
    // 落独立模块——D5 深阀零状态面（本文件零写）不破。
    if (this.tier1Path !== null) {
      reconcileTier1Signal({
        path: this.tier1Path,
        zone,
        zoneHeldMs,
        timeAxisMs: this.timeAxisMs,
        now: at,
        freeMb: Math.round(free / MB),
      })
    }
    // 档1 红（裁定 red-trigger「越 800M 当拍即红」, date 实读 2026-12-02）：当拍 cancel
    // 在跑回合（§5.2 turn 级停轮 = §6.6.6 收窄后归红档升级手段; reason `mem-reclaim:hard-floor`，
    // §5.4 留痕）。对象面 = 全部在跑回合（字面「档1 禁止交互」全机档、无类别豁免——实现读法
    // 随注记，可纠）；revive 抑制成对 = cancel 走 /api/session-stop 的 abort park 桥接 +
    // 满轴 E7 冻结标（frozenSet）接棒（§5.2 配对约束，本模块零新抑制状态）。
    if (free < ENTER_LINE_BYTES) this.fireRedCancel(free)

    // 中带 800–1600M = 死区：新照常、旧排队 —— 两向都不动作（滞回的另一半）。
    if (zone === 'mid-band') {
      return this.emit({ ...base, free, total, readMs, zoneHeldMs, verdict: 'mid-band' })
    }
    // 深线阀 (D5 纯水位零状态): free < 400M → 当拍全冻，时间轴旁路——
    // 阀不写任何状态（判据 = 本拍水位本身），只存在这一处比较里。
    const deepValve = free < DEEP_LINE_BYTES
    // 时间轴为辅：水位越线持续 ≥30s 才动作；未满只报数、零写盘（深线阀除外）。
    if (!deepValve && zoneHeldMs < this.timeAxisMs) {
      return this.emit({ ...base, free, total, readMs, zoneHeldMs, verdict: zone })
    }

    if (zone === 'below-enter') {
      // ——— ③ 进场线之下 → 会话侧冻结（freeze-side 单源, ⛔ E7 零发射）；行序 = §6.6.3 冻结序（D14 认稿）———
      // 豁免（§6.2 权限表 / human-thaw / 写入·git grace）恒前置于排序；
      // 每拍取头 1 个（D4）；深线阀（D5）当拍全冻（唯一 documented 全冻形态）。
      const attention = this.readAttention()
      const declaredScopes = new Set(Object.keys(file.scopes))
      // 三态读源改道（分期 3）：human-thaw 豁免读会话侧 `freezeSide.controlOf`
      // —— 缺省分档在 freeze-side 单源，⛔ 本文件不自立缺省。
      const orderCtx: FreezeOrderContext = {
        ...this.readOrderContextSafe(),
        sessionControl: (sid) => this.controlOfSession(sid),
        // 已冻跳过同走会话侧单源（读源改道，与唤醒腿同一判据面）。
        sessionFrozen: (sid) => (sid !== undefined && sid !== '' ? this.freezeSide.frozenOf(sid) : null),
      }
      const rows: FreezeRow[] = Object.entries(file.tasks).map(([taskRef, record]) => ({ taskRef, record }))
      const ordered = freezeOrder(rows, attention, declaredScopes, orderCtx)
      const take = deepValve ? ordered : ordered.slice(0, 1)
      const frozen: string[] = []
      for (const taskRef of take) {
        const record = file.tasks[taskRef]
        const sessionId = record.session?.id ?? ''
        // 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
        // 记录生命周期（老 E7 `cellFor` + isFreezeEligible 的 state 资格）不再挡
        // 自动冻 —— 准入只剩「有绑定会话」+ §6.2 权限表/档位豁免（豁免恒前置不变）。
        if (sessionId === '') continue
        const reason = `内存让路：FreeMB ${Math.round(free / MB)} < 进场线 ${Math.round(ENTER_LINE_BYTES / MB)}M（mem-floor watcher${deepValve ? '·深线阀' : ''}）`
        // 冻结态单源 = 会话侧（一记整值；机冻不带档位参数 ⇒ 不动三态）。
        // tick 是同步面 ⇒ 写面 fire-and-forget，失败响亮留痕、下拍再判。
        this.writeFreezeSide(
          `freeze taskRef=${taskRef} sessionId=${sessionId}`,
          this.freezeSide.freeze(sessionId, reason, undefined, 'mem-reclaim'),
        )
        // Phase A（摘镜像写, freeze-out-fsm-1216, 2026-12-16）: ⛔ 本腿不再改写
        // record.session / record.cause、不再 store.save（queue 字段已随
        // fsm-carrier-split-1214 S3 整体退场）—— 显示读者
        // 已改读会话侧键（freezeSummary B2 换源 + fail-open 兜底），FSM 文件对
        // 冻结链只留绑定（record.session.id）。冻结只落会话侧单源。
        frozen.push(taskRef)
      }
      // 镜像写已摘: 本腿零 store.save（写面只有 freezeSide.fire-and-forget）。
      // 档2 kill (D7 K=3 / D12 每杀回读=下一拍水位 / #4 白名单 / #15 自账池)：
      // armed（档1 信号在 ∧ 持续满轴）与预算判定都在 reclaimKillTick 内——每拍
      // 至多 1 杀，连 3 杀未回进场线 → 停手升级（§5.4 审计留痕）。本文件零 spawn。
      const kill = this.killTick({
        free,
        now: at,
        dshHome: this.dshHome,
        pidTable: this.orderCaches.pidTable,
        tier1Path: this.tier1Path,
        zoneHeldMs,
        timeAxisMs: this.timeAxisMs,
        enterLineBytes: ENTER_LINE_BYTES,
        state: this.killState,
        // intent-before-kill 座位（kill-preaudit-1204）：单账本 env 覆盖同款解析，
        // 写账 fail-open、不入本文件 spawn 面（本文件仍零子进程）。
        killAuditPath: resolveKillAuditPath(),
      })
      this.killState = kill.state
      return this.emit({ ...base, free, total, readMs, zoneHeldMs, verdict: 'below-enter', frozen })
    }

    // ——— ④ 唤醒线之上（持续满轴）→ 会话侧置醒（⛔ E4 零发射；只放机冻行、非人工冻结锁行）———
    // 每拍取头 1 个（D3）；行序 = 同一 §6.6.3 键（持闸者优先醒 —— 先放行全机唯一大鼠）。
    const wakeTargets: FreezeRow[] = Object.entries(file.tasks)
      .filter(([, record]) => {
        const sessionId = record.session?.id
        if (sessionId === undefined || sessionId === '') return false
        // 冻结态读源 = 会话侧 `frozenOf` 单源（读源改道：⛔ 记录镜像
        // `record.session.mode` 不作判据——镜像与会话侧脱钩的行（2026-12-15
        // save 丢写实证）按镜像筛会被永远跳过 =「冻得进醒不出」病灶）。
        const frozen = this.freezeSide.frozenOf(sessionId)
        if (frozen === null || (frozen.mode !== 'frozen' && frozen.mode !== 'locked')) return false
        // 冻结来源过滤（Phase A, freeze-out-fsm-1216）: 取代原记录维 cause
        // （quota-wait 标签）判据 —— 镜像写已摘, cause 不再产生、本腿零读取。
        // `by` = 冻结时登记的来源 actor: 机冻（mem-floor watcher）= 'mem-reclaim'
        // 才由内存线自动醒; 人冻（web-ui 等）在下一行 control 问兜底。
        // 遗留行（by 缺席 = 本字段上线前冻结）→ 放行, 由 control 问兜底
        // （human-freeze 挡住人冻, 存量机冻保自动解冻）。
        if (frozen.by !== undefined && frozen.by !== 'mem-reclaim') return false
        return this.controlOfSession(sessionId) !== 'human-freeze' // §6.4 三态: 只有人能解（会话侧读口）
      })
      .map(([taskRef, record]) => ({ taskRef, record }))
    const orderedWake = wakeOrder(wakeTargets, this.readOrderContextSafe())
    const woken: string[] = []
    for (const taskRef of orderedWake.slice(0, 1)) {
      const record = file.tasks[taskRef]
      const sessionId = record.session?.id ?? ''
      // 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
      // 老 E4 `cellFor` 撤除 —— 醒的准入就是上面 wakeTargets 的三问
      // （会话侧 frozen/locked ∧ by 来源〔会话侧, Phase A 新增〕∧ 非 human-freeze
      // 〔会话侧〕，冻结态两问读 `frozenOf` 单源 = 读源改道），与任务生命周期
      // 解耦；⛔ 记录镜像不再改写 record.state（与冻腿对称，防「冻得进醒不出」）。
      if (sessionId === '') continue
      // 置醒单源 = 会话侧清冻（幂等）。
      // Phase A（摘镜像写）: ⛔ 不再改写 record.session.mode/cause、不重算 queue、
      // 不 store.save —— 显示读者已改读会话侧键。
      this.writeFreezeSide(
        `wake taskRef=${taskRef} sessionId=${sessionId}`,
        this.freezeSide.setFrozen(sessionId, null),
      )
      woken.push(taskRef)
    }
    // 镜像写已摘: 本腿零 store.save（写面只有 freezeSide.fire-and-forget）。
    return this.emit({ ...base, free, total, readMs, zoneHeldMs, verdict: 'above-wake', woken })
  }

  /**
   * §6.4 三态读口（分期 3 读源改道, 单源 = 会话侧 `freezeSide.controlOf`，
   * 永不 `undefined`）: no subject (undefined / `''`) answers `undefined` so the
   * caller-side guard stays exact — ⛔ no `?? 'auto'` default is ever written
   * here (分档缺省 lives in `defaultFreezeControl`, one function, freeze-side;
   * 记录侧残值兜底 `?? record.freezeControl` 已随 Wave 2 下岗 = 偏离④).
   * @param sessionId - the row's session id (any spelling) or undefined.
   * @returns the row's control, or undefined when there is no subject.
   */
  private controlOfSession(sessionId: string | undefined): FreezeControl | undefined {
    return typeof sessionId === 'string' && sessionId !== ''
      ? this.freezeSide.controlOf(sessionId)
      : undefined
  }

  /**
   * One session-side write behind the synchronous tick face (分期 3 停发后的
   * 写面): the session side is the authority, the tick never awaits it, and a
   * refused / thrown write is logged loud and retried by the next tick's
   * decision — the record mirror stays either way (it is what today's
   * badge / composer readers see).
   * @param context - what was being written (warn line prefix).
   * @param write - the freeze-side promise already in flight.
   */
  private writeFreezeSide(context: string, write: Promise<FreezeWriteResult>): void {
    void (async () => {
      try {
        const result = await write
        if (!result.ok) console.warn(`[task-fsm] mem-floor freeze-side write REFUSED ${context}: ${result.reason}`)
      } catch (error) {
        console.warn(`[task-fsm] mem-floor freeze-side write FAILED ${context}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
  }

  /**
   * 三信号只读读数（分期4）: a throwing reader answers `{}` — readings are
   * observability, never a reason to fail or delay the tick.
   */
  private readSignalsSafe(): FreezeSignalReadings {
    try {
      return this.readSignals()
    } catch {
      return {}
    }
  }

  /**
   * §6.6.3 排序数据面: a throwing reader answers the empty context —
   * ordering degrades to taskRef order, it never fails or blocks the tick.
   */
  private readOrderContextSafe(): FreezeOrderContext {
    try {
      return this.readOrderContext()
    } catch {
      return EMPTY_ORDER_CONTEXT
    }
  }

  /**
   * 占空去重的红拍告警（B 腿, freeze-tier1-nofire-1217）: fires on a *state
   * change* only — a 10s tick repeating the same broken state must not flood
   * the host log, and a successful red tick clears the state so a later,
   * different failure warns again.
   */
  private redWarnState = ''

  private warnRed(state: string, message: string): void {
    if (this.redWarnState === state) return
    this.redWarnState = state
    console.warn(`[task-fsm] mem-floor 档1 红拍异常（fail-open，下拍重试）：${message}`)
  }

  /**
   * §5.4 留痕 for ONE red tick — every red tick appends exactly one line:
   * `stop-red` when the cancel actually ran, `stop-red-skip` when it did not
   * (seam absent / no running / seam throw, `detail` names which). 零足迹 =
   * 归因盲区（freeze-tier1-nofire-1217 A 腿）：红腿即使什么也没做也必须可读。
   * @param free - this tick's free reading (bytes).
   * @param action - `stop-red` (ran) or `stop-red-skip` (did not run).
   * @param targets - session ids the cancel targeted (empty on a skip).
   * @param detail - skip/error discriminator for the 复盘 read.
   */
  private auditRed(
    free: number,
    action: 'stop-red' | 'stop-red-skip',
    targets: readonly string[],
    detail?: string,
  ): void {
    recordReclaimAudit(this.dshHome, {
      ts: new Date(this.now()).toISOString(),
      action,
      reason: 'mem-reclaim:hard-floor',
      tier: 'tier1-red',
      freeMb: Math.round(free / MB),
      targets,
      ...(detail === undefined ? {} : { detail }),
    })
  }

  /**
   * 档1 红（当拍即红）: cancel every session with an open turn, once per tick
   * while free sits under the enter line. Best-effort by construction — no
   * seam configured / no running turn / a throwing seam all fail open (next
   * tick retries), and each of those branches now leaves its own §5.4 line
   * (A 腿) plus a state-change-deduped console warn (B 腿), so 「红拍到底做
   * 了什么」 is answerable from the audit alone.
   * @param free - this tick's free reading (bytes, for the audit payload).
   */
  private fireRedCancel(free: number): void {
    const cancel = this.cancelRunning
    if (cancel === undefined) {
      // 降级面（无缝）也是一次红拍 → 留痕，不再静默 return。
      this.auditRed(free, 'stop-red-skip', [], 'skip=cancel-seam-absent')
      return
    }
    let running: string[]
    try {
      // 直读（不走 readOrderContextSafe）：读面抛错要与「真没有在跑」分开记，
      // 否者两者都塌缩成 skip=no-running，归因面又是一片白。
      running = [...this.readOrderContext().running]
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.auditRed(free, 'stop-red-skip', [], `error=read-order-context: ${message}`)
      this.warnRed(`order-context:${message}`, `读排序数据面抛错：${message}`)
      return
    }
    if (running.length === 0) {
      // 生产命中面（R1）：running 恒空 → 早退，但这一拍仍然留痕。
      this.auditRed(free, 'stop-red-skip', [], 'skip=no-running')
      return
    }
    try {
      cancel(running)
      this.auditRed(free, 'stop-red', running)
      this.redWarnState = ''
    } catch (error) {
      // fail-open: a synchronous seam throw never breaks the tick; next tick retries.
      const message = error instanceof Error ? error.message : String(error)
      this.auditRed(free, 'stop-red-skip', [], `error=cancel-seam: ${message}`)
      this.warnRed(`cancel:${message}`, `cancel 缝同步抛错：${message}`)
    }
  }

  private emit(info: MemFloorTickInfo): MemFloorTickInfo {
    this.onTick?.(info)
    return info
  }
}
