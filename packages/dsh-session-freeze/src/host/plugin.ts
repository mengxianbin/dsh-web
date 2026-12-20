/**
 * dsh-session-freeze plugin entry — the freeze chain's own host mount
 * (fsm-retire-closeout-1219 L8b 批1; 挂载切换点 = 批4, 在此之前本入口只
 * 落码 + 测试, roster 零改动 = 双挂零风险).
 *
 * What moves here from `dsh-task-fsm/src/index.ts` (批4 同窗切换):
 *   · `createFreezeSide` + `mount()` + the write-surface gate + `backfill`
 *     boot IIFE — MINUS the legacy-ledger migration (`migrateLegacyLedger`
 *     + `applyLegacyStrip`): that one-shot ran its course under
 *     refreeze-migrate-1219 Wave 2 (file side stripped; closeout grep =
 *     0 hits), and its腿 dies with the FSM file by 卡②乙 ruling;
 *   · route registration — the four `/api/session-freeze/*` endpoints
 *     (freeze-api.ts), replacing the fsm-mounted `/api/task-fsm/{wake,freeze,
 *     freeze-control,session}` half once clients migrate (批3d);
 *   · (批4) the §6.4 dual-threshold MemFloorWatcher with its native
 *     candidate source — deferred behind ASK-L8b-1 (scope 门裁定) and the
 *     roster switch so production never runs two watchers.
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
import { createFreezeSide } from './freeze-side.ts'
import { FREEZE_API_PREFIX, makeFreezeApiRoutes } from './freeze-api.ts'
import { createNativeSource } from './native-source.ts'
import { DEFAULT_TIME_AXIS_MS, DEFAULT_WATCH_PERIOD_MS } from './mem-floor-watcher.ts'

export const name = 'dsh-session-freeze'
export const inject = ['webServer']

/** Plugin config (keys named for their fsm-era roster home; see header). */
export interface Config {
  /** Plugin master switch (default true). */
  enabled?: boolean
  /**
   * Freeze master switch (freeze-master-switch-1128 分期3): one key gates the
   * three faces 同开同关 — human-freeze entry, human-thaw (wake) entry and
   * the §6.4 dual-threshold watcher. Default on.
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
    return () => {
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
