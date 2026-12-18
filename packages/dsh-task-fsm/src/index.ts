/**
 * dsh-task-fsm host entry — mounts the FSM routes on the web server and
 * keeps the machine authority at `~/.dsh/task-fsm-state.json` (§2.6, 回执
 * `state-file-name`). Host-side only at the node level; the browser half is
 * served from lib/client.js. A corrupt state file refuses transitions
 * per-request (route 500, fail-closed) — it never takes the host down
 * (可用性评估 ④: 保护 dsh host 可用性).
 * @module dsh-task-fsm
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from 'schemastery'
import { mountOnce } from './mount-once.ts'
import { resolveDshHome } from './dsh-home.ts'
import { FsmStore, defaultFsmPath } from './host/store.ts'
import { freezeRouteDeps, makeTaskFsmRoutes } from './host/routes.ts'
import { ArchiveLeg } from './host/archive-leg.ts'
// freeze-out-fsm-1216 Phase B: the freeze chain lives in dsh-session-freeze
// (one-way runtime edge old→new; mounted here next to the fsm routes).
import {
  applyLegacyStrip, createFreezeSide,
  buildPidSessionTable, fetchShellEntries,
  DEFAULT_TIME_AXIS_MS, DEFAULT_WATCH_PERIOD_MS,
  MemFloorWatcher, makeSessionFreezeRoutes,
  reclaimKillTick,
} from 'dsh-session-freeze'

/**
 * Structural view of the host session controller's list face — the §6.6.3
 * 「回合运行中」 source (same envelope dsh-session-revive's sweep consumes;
 * declared structurally so this leaf plugin takes no dependency on the
 * session package).
 */
interface SessionListLike {
  list(request: { includeArchived: boolean; includeSubagents: boolean; trimHeavyProjections: boolean }): Promise<{
    readonly items: readonly { readonly sessionId?: unknown; readonly running?: unknown }[]
  }>
}

export const name = 'dsh-task-fsm'
export const inject = ['webServer']

/**
 * 「回合运行中」读面降级告警（C 腿, freeze-tier1-nofire-1217）: `loadRunning`
 * answering the empty set is a *degradation*, and a permanently silent one is
 * how 档1 红拍 ended up with `stop-red-skip=no-running` and zero footprint.
 * State-change dedupe only — the watcher ticks every 10s, so a constant state
 * must not flood the host log; an empty message clears the state (recovery
 * re-arms the next distinct warning).
 * @param message - degradation reason, or `''` to mark the face healthy again.
 */
let runningFaceState = ''
function warnRunningFace(message: string): void {
  if (message === '') {
    runningFaceState = ''
    return
  }
  if (runningFaceState === message) return
  runningFaceState = message
  console.warn(`[task-fsm] loadRunning 读面降级（fail-open，返回空集）：${message}`)
}

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
  /** Master switch for the FSM routes (default true). */
  enabled?: boolean
  /** G5 redisp circuit-breaker cap (design §6.1 N 建议初值 3, 判据归人). */
  maxRedisp?: number
  /**
   * Freeze master switch (freeze-master-switch-1128 分期3; renamed from
   * memFloorWatcher — a watcher is one sub-part of the feature, not the
   * feature itself, and "floor" never named it): one key gates the three
   * faces 同开同关 — human-freeze entry, human-thaw (wake) entry and the
   * §6.4 dual-threshold watcher. Default on; the profile pins false until
   * all three land together (攒窗).
   */
  sessionFreezeEnabled?: boolean
  /** Watcher period ms — clamped to ≥10s regardless of config (判据③ + D1 拍频 10s). */
  memFloorPeriodMs?: number
  /** §6.4 时间轴 ms — a zone must hold before the watcher acts (default 30s, 裁定 #17). */
  memFloorTimeAxisMs?: number
  /** S2 archive execution leg — auto E18 on root done + archive POSTs (default on, fsm-seam-archive-build-1125). */
  archiveLeg?: boolean
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  maxRedisp: z.number().default(3),
  sessionFreezeEnabled: z.boolean().default(true),
  memFloorPeriodMs: z.number().default(DEFAULT_WATCH_PERIOD_MS),
  memFloorTimeAxisMs: z.number().default(DEFAULT_TIME_AXIS_MS),
  archiveLeg: z.boolean().default(true),
})

export const apply = mountOnce('dsh-task-fsm', (ctx: Context, config?: Config): void => {
  const parsed = Config(config)
  if (parsed.enabled === false) return
  ctx.effect(() => {
    const dshHome = resolveDshHome()
    const store = new FsmStore(defaultFsmPath(dshHome))
    // 分期 3 (freeze-exit-fsm-1203): 会话侧冻结面 —— 三个投影键
    // （freezeControl 具体值 / frozen 整值 / freezeEnabled 常量）的注册与
    // 读写单源。mount 先于路由（读面经 face取值），boot 迁移先于回填
    // （写路径读日志整值，回填读的是 wire 检查点 —— 先迁移才不会把
    // 「存 null + 分档」误当已设值跳过老账）。
    const freezeSide = createFreezeSide(ctx, { freezeEnabled: parsed.sessionFreezeEnabled ?? true })
    void freezeSide.mount()
    void (async () => {
      // 写面就绪门 (boot 抢跑复盘 2026-12-04 05:43:13): sessionPersistence /
      // sessionProjectionCache 晚挂时，本 IIFE 曾抢跑 —— 迁移整批撞
      // 「no session write surface」incomplete、回填静默短路（冷行缺三键）。
      // 有界轮询（≤30s/250ms，单源在 freeze-side）等写面到位再跑；到界仍缺 =
      // 现状 fail-open（门内响亮 warn，迁移照跑报账、文件保留下轮重试），
      // ⛔ 不静默吞、不无限等。⛔ 只挂本 boot IIFE —— 路由/请求路径零等待。
      await freezeSide.whenWriteSurface()
      // One-shot 老账迁移（半败不半清）: 顶层档位键 + 记录侧残值 + 记录镜像
      // 冻结行 → 会话侧；全部写成功才清文件侧（applyLegacyStrip），失败留
      // 文件下轮重试（loud）。干净账 = 零写零日志。
      try {
        const report = await freezeSide.migrateLegacyLedger(store.load(), (plan) => {
          store.update((f) => { applyLegacyStrip(f, plan); return true })
        })
        if (!report.ok) {
          console.error(`[task-fsm] freeze ledger migration incomplete (file kept, retried next boot): ${report.failures.join('; ')}`)
        } else if (report.migratedControls > 0 || report.migratedFrozen > 0 || report.deadSkipped > 0 || report.strip.gearKeys.length > 0 || report.strip.recordRefs.length > 0 || report.strip.mirrorRefs.length > 0) {
          console.warn(`[task-fsm] freeze ledger migrated: controls=${report.migratedControls} frozen=${report.migratedFrozen} deadSkipped=${report.deadSkipped} stripped=${report.strip.gearKeys.length + report.strip.recordRefs.length + report.strip.mirrorRefs.length}`)
        }
      } catch (error) {
        console.error(`[task-fsm] freeze ledger migration failed (fail-open, file kept): ${error instanceof Error ? error.message : String(error)}`)
      }
      // Boot 回填（fail-open, 每 Session 独立）: 检查点 → live index，
      // 未回填会话读面 = 缺省分档 / 无冻（读面 fail-open 同义）。
      try {
        await freezeSide.backfill()
      } catch (error) {
        console.error(`[task-fsm] freeze-side backfill failed (fail-open): ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
    // S2 归档执行腿 (fsm-seam-archive-build-1125 §3.2): 事件驱动三触发的 HTTP 半
    // （触发① E18 在 transition 路由内原子补发，触发②③ 走本腿 POST archive；
    // actor = 渠道名 fsm-host、seal 红不 force、失败留痕不回滚）。
    const leg = parsed.archiveLeg === false ? undefined : new ArchiveLeg()
    const services = { store, dshHome, maxRedisp: parsed.maxRedisp ?? 3, freezeEnabled: parsed.sessionFreezeEnabled ?? true, freezeSide, ...(leg === undefined ? {} : { leg }) }
    // freeze-out-fsm-1216 Phase B: the two human endpoints mount from
    // dsh-session-freeze (same /api/task-fsm/* paths — client zero-change).
    const routes = [...makeTaskFsmRoutes(services), ...makeSessionFreezeRoutes(freezeRouteDeps(services))]
    const disposers = routes.map((route) => ctx.webServer.register({ ...route, auth: 'anonymous' }))
    // §6.4 双阈值扳机 (freeze-reclaim-phase2-1127 + Phase-3 细化批 §6.6):
    // bounded watcher; period clamped ≥10s inside the class (D1 拍频), reads
    // are os.freemem-class (zero subprocess) and every anomaly fails open.
    // 进场 800M 冻结（§6.6.3 序每拍 1, D4）/ 深线 400M 当拍全冻（D5）/ 中带死区 /
    // 唤醒 1600M 放行每拍 1（D3）, each line held ≥30s (memFloorTimeAxisMs).
    // The two loaders refresh the §6.6.3 data face before a tick (async; the
    // tick itself only reads the caches — a failed refresh keeps the stale one).
    const watcher = parsed.sessionFreezeEnabled === false ? null : new MemFloorWatcher({
      store,
      dshHome,
      maxRedisp: parsed.maxRedisp ?? 3,
      // 分期 3 写/读面单源（freeze-exit-fsm-1203）: 两腿写会话侧 +
      // 三态读口 controlOf 都走同一个 face（⛔ watcher 内不自立缺省）。
      freezeSide,
      periodMs: parsed.memFloorPeriodMs,
      timeAxisMs: parsed.memFloorTimeAxisMs,
      // D15 表: the shells introspection route (loopback origin read per
      // attempt — it may bind late), the direct pid→session source.
      loadPidTable: async () => {
        const origin = ctx.webServer.getOrigin?.()
        if (origin === undefined || origin === '') return buildPidSessionTable([], [])
        const shells = await fetchShellEntries(`${origin}/api/win-bash/shells`)
        return buildPidSessionTable(shells, [])
      },
      // 回合运行中: sessionController.list running rows (soft read — an
      // unmounted controller answers the empty set, ordering degrades only).
      // 缺席/抛错必须响亮（C 腿）: 恒空读面正是红拍 skip=no-running 的生产命中面。
      loadRunning: async () => {
        const controller = (ctx as unknown as { sessionController?: SessionListLike }).sessionController
        if (controller === undefined) {
          warnRunningFace('sessionController 未注入（inject 只声明 webServer → list 面缺席）')
          return new Set<string>()
        }
        try {
          const listed = await controller.list({ includeArchived: false, includeSubagents: true, trimHeavyProjections: true })
          const running = new Set<string>()
          for (const row of listed.items) {
            if (row.running === true && typeof row.sessionId === 'string' && row.sessionId !== '') running.add(row.sessionId)
          }
          warnRunningFace('')
          return running
        } catch (error) {
          warnRunningFace(`sessionController.list 抛错：${error instanceof Error ? error.message : String(error)}`)
          return new Set<string>()
        }
      },
      // 档1 红（§5.2, 裁定 red-trigger「越 800M 当拍即红」）: loopback POST
      // session-stop（actor=mem-reclaim — 路由侧 console 审计 + watcher 侧
      // §5.4 留痕双通道）。每拍 best-effort、失败下拍重试（fail-open）。
      // origin 未绑 = 缝做不了事 → **抛**给 watcher 记 `error=cancel-seam`
      // （freeze-tier1-nofire-1217）：静默 return 会让账上写成「已停」的假成功。
      cancelRunning: (sessionIds) => {
        const origin = ctx.webServer.getOrigin?.()
        if (origin === undefined || origin === '') {
          throw new Error('webServer.getOrigin 未绑定（loopback POST 无法发出）')
        }
        for (const sessionId of sessionIds) {
          void fetch(`${origin}/api/session-stop`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, actor: 'mem-reclaim' }),
          }).catch(() => undefined)
        }
      },
      // 档2 kill（§6.6.6, D7 K=3 / D12 每杀回读 / #4 白名单 / #15 自账池）:
      // 生产接线位——测试/降级面 killTick 缺省 = no-op（真执行器会读真机
      // history 池，绝不做类内默认值）。
      killTick: reclaimKillTick,
    })
    watcher?.start()
    return () => {
      watcher?.stop()
      freezeSide.dispose()
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // Route fiber already gone during shutdown.
        }
      }
    }
  }, 'dsh-task-fsm: routes')
})
