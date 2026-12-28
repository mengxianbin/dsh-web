/**
 * dsh-session-freeze plugin entry — the freeze chain's own host mount
 * (fsm-retire-closeout-1219 L8b 批1; 挂载切换点 = 批4, 在此之前本入口只
 * 落码 + 测试, roster 零改动 = 双挂零风险).
 *
 * What moved here from `dsh-task-fsm/src/index.ts` (批4 同窗切换):
 *   · `createFreezeSide` + `mount()` + the write-surface gate + `backfill`
 *     boot IIFE — MINUS the legacy-ledger migration (`migrateLegacyLedger`
 *     + `applyLegacyStrip`): that one-shot ran its course under
 *     refreeze-migrate-1219 Wave 2 (file side stripped; closeout grep =
 *     0 hits), and its腿 died with the FSM file by 卡②乙 ruling;
 *   · route registration — the four `/api/session-freeze/*` endpoints
 *     (freeze-api.ts); the fsm-mounted `/api/task-fsm/{wake,freeze,
 *     freeze-control,session}` half died with the package (client migrated
 *     批3d);
 *   · (批4, ASK-L8b-1 甲) the §6.4 dual-threshold MemFloorWatcher — kill leg
 *     + wake leg only (the auto-freeze leg retired), wake candidates from
 *     the native session face (`GET /api/session.query` list mode); loaders
 *     and seams moved verbatim from the fsm host entry. Production never ran
 *     two watchers: this mounts only after the roster switch kills fsm's.
 *
 * Config rides zod (Standard Schema — cordis `resolveConfig` validates
 * through `Config['~standard']`, fiber.ts:50-53, and zod v4 implements it).
 * The three freeze keys keep their fsm-era names so the profile's roster
 * config migrates by renaming the plugin id only (批4 风险 R4).
 * @module dsh-session-freeze/host/plugin
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import { mountOnce } from '../mount-once.ts'
import { resolveDshHome } from '../dsh-home.ts'
import { createFreezeSide } from './freeze-side.ts'
import { FREEZE_API_PREFIX, makeFreezeApiRoutes } from './freeze-api.ts'
import { createNativeSource } from './native-source.ts'
import {
  DEFAULT_TIME_AXIS_MS, DEFAULT_WATCH_PERIOD_MS, MemFloorWatcher,
} from './mem-floor-watcher.ts'
import { buildPidSessionTable, fetchShellEntries } from './pid-session-map.ts'
import { reclaimKillTick } from './reclaim-kill.ts'
import type { FreezeRow } from './freeze-order.ts'

/**
 * Structural view of the host session controller's list face — the §6.6.3
 * 「回合运行中」 source (same envelope dsh-session-revive's sweep consumes;
 * declared structurally so this leaf plugin takes no dependency on the
 * session package). Moved from the fsm host entry with the watcher (批4).
 */
interface SessionListLike {
  list(request: { includeArchived: boolean; includeSubagents: boolean; trimHeavyProjections: boolean }): Promise<{
    readonly items: readonly { readonly sessionId?: unknown; readonly running?: unknown }[]
  }>
}

/**
 * 「回合运行中」读面降级告警（C 腿, freeze-tier1-nofire-1217）: `loadRunning`
 * answering the empty set is a *degradation*, and a permanently silent one is
 * how 档1 红拍 ended up with `stop-red-skip=no-running` and zero footprint.
 * State-change dedupe only — the watcher ticks every 10s, so a constant state
 * must not flood the host log; an empty message clears the state (recovery
 * re-arms the next distinct warning). Moved from the fsm host entry (批4).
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
  console.warn(`[session-freeze] loadRunning 读面降级（fail-open，返回空集）：${message}`)
}

/**
 * 读数状态线（auto-freeze-restore-1228）: 空 ↔ 非空 才落一行（状态去重，
 * 10s 拍不刷屏）——非空行带 running 计数 = 重启后红拍判据（stop-red 依赖
 * running 非空）的生产可读证据面。
 * @param running - this reading's running-set size.
 */
let runningReadingState = ''
function logRunningReading(running: number): void {
  const state = running === 0 ? 'empty' : 'non-empty'
  if (runningReadingState === state) return
  runningReadingState = state
  console.info(`[session-freeze] loadRunning 读数（状态变化）：${state} running=${String(running)}`)
}

export const name = 'dsh-session-freeze'
export const inject = ['webServer']

/** Plugin config (keys named for their fsm-era roster home; see header). */
export interface Config {
  /** Plugin master switch (default true). */
  enabled?: boolean
  /**
   * Freeze master switch (freeze-master-switch-1128 分期3): one key gates the
   * three faces 同开同关 — the freeze-permission write face, the wake entry
   * and the §6.4 dual-threshold watcher. Default on.
   */
  sessionFreezeEnabled?: boolean
  /** Watcher period ms — clamped to ≥10s regardless of config (判据③ + D1 拍频 10s). */
  memFloorPeriodMs?: number
  /** §6.4 时间轴 ms — a zone must hold before the watcher acts (default 30s, 裁定 #17). */
  memFloorTimeAxisMs?: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  sessionFreezeEnabled: z.boolean().default(true),
  memFloorPeriodMs: z.number().default(DEFAULT_WATCH_PERIOD_MS),
  memFloorTimeAxisMs: z.number().default(DEFAULT_TIME_AXIS_MS),
})

export const apply = mountOnce('dsh-session-freeze', (ctx: Context, config?: z.input<typeof Config>): void => {
  const parsed = Config.parse(config ?? {})
  if (parsed.enabled === false) return
  const freezeEnabled = parsed.sessionFreezeEnabled ?? true
  ctx.effect(() => {
    // 分期 3 (freeze-exit-fsm-1203): 会话侧冻结面 —— 三个投影键
    // （freezeControl 具体值 / frozen 整值 / freezeEnabled 常量）的注册与
    // 读写单源。mount 先于路由（读面经 face 取值），回填在写面就绪门后
    // （检查点 → live index；写路径读日志整值）。
    const freezeSide = createFreezeSide(ctx, { freezeEnabled })
    void freezeSide.mount()
    void (async () => {
      // 写面就绪门 (boot 抢跑复盘 2026-12-04): 有界轮询（≤30s/250ms,
      // 单源在 freeze-side）等写面到位再回填；到界仍缺 = fail-open
      // （门内响亮 warn），⛔ 不静默吞、不无限等。⛔ 只挂本 boot IIFE ——
      // 路由/请求路径零等待。老账迁移腿已随 FSM 文件退役（卡②乙）。
      await freezeSide.whenWriteSurface()
      try {
        await freezeSide.backfill()
      } catch (error) {
        console.error(`[session-freeze] freeze-side backfill failed (fail-open): ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
    // Record-side resolution + row reads ride the native session face
    // (native-source.ts loopback fetch; the origin binds with the webserver).
    const native = createNativeSource({ getOrigin: () => ctx.webServer.getOrigin?.() })
    const routes = makeFreezeApiRoutes({ freezeSide, freezeEnabled, native })
    const disposers = routes.map((route) => ctx.webServer.register({ ...route, auth: 'anonymous' }))
    console.info(`[session-freeze] mounted ${routes.length} routes under ${FREEZE_API_PREFIX} (freezeEnabled=${String(freezeEnabled)})`)
    // §6.4 双阈值扳机 (freeze-reclaim-phase2-1127 + Phase-3 细化批 §6.6):
    // bounded watcher; period clamped ≥10s inside the class (D1 拍频), reads
    // are os.freemem-class (zero subprocess) and every anomaly fails open.
    // 进场 800M → 自动冻 + 档2 kill（auto-freeze-restore-1228 恢复冻腿）/
    // 中带死区 / 唤醒 1600M 放行每拍 1（D3）, each line held ≥30s (memFloorTimeAxisMs).
    // The three loaders refresh the §6.6.3 data face + the wake candidate set
    // before a tick (async; the tick itself only reads the caches — a failed
    // refresh keeps the stale one, per-loader fail-open).
    // session.query 单次读（同拍共享）: loadNativeRows 与 loadRunning 共用
    // 一次 loopback fetch（两 loader 同步起跑 ⇒ 同一 in-flight promise）——
    // running 面取自 2026-12-28 实测 running:true 恒在的同源行（`running` =
    // agents.status==='running' 同一读法），作为 controller.list 的并集面。
    let sqInFlight: Promise<readonly Record<string, unknown>[] | null> | null = null
    const readSessionQueryRows = (): Promise<readonly Record<string, unknown>[] | null> => {
      if (sqInFlight !== null) return sqInFlight
      const pending = (async (): Promise<readonly Record<string, unknown>[] | null> => {
        const origin = ctx.webServer.getOrigin?.()
        if (origin === undefined || origin === '') return null // origin 未绑 = 无行（fail-open 空）
        const response = await fetch(`${origin}/api/session.query`)
        if (!response.ok) throw new Error(`session.query HTTP ${String(response.status)}`)
        const body = await response.json() as { ok?: unknown; rows?: unknown }
        if (body.ok !== true || !Array.isArray(body.rows)) throw new Error('session.query 畸形响应（ok≠true 或 rows 非数组）')
        return body.rows as readonly Record<string, unknown>[]
      })()
      sqInFlight = pending
      const clear = (): void => { if (sqInFlight === pending) sqInFlight = null }
      void pending.then(clear, clear)
      return pending
    }
    const watcher = freezeEnabled ? new MemFloorWatcher({
      dshHome: resolveDshHome(),
      // 分期 3 写/读面单源（freeze-exit-fsm-1203）: 醒腿写会话侧 +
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
      // 回合运行中: 双面并集 —— 面 A = session.query（loopback, 已证 running 行
      // 恒在; 归因 auto-freeze-restore-1228: 单靠面 B 的 list 在运行时恒产出
      // 空集、红拍全史 skip=no-running）；面 B = sessionController.list（原腿,
      // C 腿告警面保留）。任一面失败都响亮（状态去重）；两面全败 = 空集降级。
      loadRunning: async () => {
        const running = new Set<string>()
        const failures: string[] = []
        try {
          const rows = await readSessionQueryRows()
          if (rows !== null) {
            for (const row of rows) {
              const id = row.id
              if (row.running === true && typeof id === 'string' && id !== '') running.add(id)
            }
          }
        } catch (error) {
          failures.push(`session.query 读面抛错：${error instanceof Error ? error.message : String(error)}`)
        }
        const controller = (ctx as unknown as { sessionController?: SessionListLike }).sessionController
        if (controller === undefined) {
          failures.push('sessionController 未注入（inject 只声明 webServer → list 面缺席）')
        } else {
          try {
            const listed = await controller.list({ includeArchived: false, includeSubagents: true, trimHeavyProjections: true })
            for (const row of listed.items) {
              if (row.running === true && typeof row.sessionId === 'string' && row.sessionId !== '') running.add(row.sessionId)
            }
          } catch (error) {
            failures.push(`sessionController.list 抛错：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (failures.length > 0) warnRunningFace(failures.join('；'))
        else {
          warnRunningFace('')
          // 读数状态线（空↔非空 去重）: 生效读数挂账面（重启后红拍判据可读）。
          logRunningReading(running.size)
        }
        return running
      },
      // 醒腿候选 (批4 换源): list mode of `GET /api/session.query` (the
      // loopback fence is the route's own) — rows carrying `extensions.taskRef`
      // are the task-bound seats the wake pass ranks. The route pre-excludes
      // archived ids at enumeration (running-archived stays visible =
      // online), so this sees exactly the online corpus. fail-open: a throw
      // keeps the previous cache inside the watcher.
      loadNativeRows: async (): Promise<readonly FreezeRow[]> => {
        // 同拍共享读（见上 readSessionQueryRows）: throw 语义与旧实现逐字同
        // （!ok / 畸形 → throw → watcher 保留旧缓存; origin 未绑 → []）。
        const bodyRows = await readSessionQueryRows()
        if (bodyRows === null) return []
        const rows: FreezeRow[] = []
        for (const raw of bodyRows) {
          const row = raw as { id?: unknown; extensions?: Record<string, unknown> }
          const taskRef = row.extensions?.taskRef
          if (typeof row.id === 'string' && row.id !== '' && typeof taskRef === 'string' && taskRef !== '') {
            rows.push({ taskRef, sessionId: row.id })
          }
        }
        return rows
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
    }) : null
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
  }, 'dsh-session-freeze: routes')
})
