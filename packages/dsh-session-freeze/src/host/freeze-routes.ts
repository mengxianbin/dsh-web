/**
 * `/api/task-fsm/freeze` + `/api/task-fsm/wake` — the human freeze/thaw
 * endpoints extracted from dsh-task-fsm's routes.ts (freeze-out-fsm-1216
 * Phase B). The fsm host entry mounts these next to `makeTaskFsmRoutes` with
 * the SAME paths (client contract zero-change).
 *
 * Why a deps bag instead of imports: every helper these handlers touch
 * (loopback fence, body reader, JSON writer, queue derive, dual-form key
 * regex, 404 hint) is owned by dsh-task-fsm and shared with the routes that
 * stayed behind — injecting them keeps ONE source per contract string while
 * the runtime edge stays one-way old→new (dsh-session-freeze declares no
 * dsh-task-fsm dependency; only type-only name imports travel back, through
 * tsconfig `paths`).
 * @module dsh-session-freeze/host/freeze-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { FsmStore } from 'dsh-task-fsm/src/host/store.ts'
import type { TaskRecord } from 'dsh-task-fsm/src/core/schema.ts'
import type { FreezeSide } from './freeze-side.ts'

/** Everything the two handlers need from the fsm host package (see header). */
export interface FreezeRouteDeps {
  /** `TASK_FSM_API_PREFIX` — paths stay under /api/task-fsm (client contract). */
  apiPrefix: string
  store: FsmStore
  /** Session-side freeze face — always concrete (NULL fallback applied by the assembler). */
  freezeSide: FreezeSide
  /** Freeze master switch (freeze-master-switch-1128 分期3): false → both entries 403. */
  freezeEnabled: boolean
  fenced: (req: IncomingMessage, res: ServerResponse) => boolean
  isObject: (value: unknown) => Record<string, unknown> | undefined
  writeJson: typeof import('dsh-task-fsm/src/host/http.ts').writeJson
  readBoundedJson: typeof import('dsh-task-fsm/src/host/http.ts').readBoundedJson
  CharsetError: typeof import('dsh-task-fsm/src/host/http.ts').CharsetError
  writeBodyReadError: typeof import('dsh-task-fsm/src/host/http.ts').writeBodyReadError
  writeErrorText: (raw: string) => string
  deriveQueue: typeof import('dsh-task-fsm/src/core/queue.ts').deriveQueue
  /** Dual-form key regex (裁定 B) — shared with the write endpoints that stayed. */
  sessionIdRe: RegExp
  /** 404 body hint (fsm-seam-archive-1125 方案A) — one string, both faces. */
  hintUnknownTaskref: string
  bodyMaxBytes: number
}

/**
 * Build the two route objects. Bodies are byte-parity moves from
 * routes.ts (Phase A state: zero record-mirror writes, session-side
 * authority, by-source thaw judgement).
 */
export function makeSessionFreezeRoutes(deps: FreezeRouteDeps): WebRoute[] {
  const {
    apiPrefix, store, freezeSide, freezeEnabled, fenced, isObject,
    writeJson, readBoundedJson, CharsetError, writeBodyReadError,
    writeErrorText, deriveQueue, sessionIdRe, hintUnknownTaskref, bodyMaxBytes,
  } = deps

  const wake: WebRoute = {
    kind: 'exact',
    path: `${apiPrefix}/wake`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (freezeEnabled === false) {
        // 总闸关态 (freeze-master-switch-1128 分期3): 人解面同键拒绝 — loud,
        // zero动作 (机检③ 关态三面全拒). Checked before the body so the
        // refusal does not depend on payload shape.
        console.warn('[task-fsm] wake REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, bodyMaxBytes)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const trigger = body?.trigger
      // 人解单写 (session-write-serialize-1209): 可选 `control: 'human-thaw'` 把
      // 档位折进**这一记** —— 服务端 freezeSide.wake 一记同落 frozen→null +
      // control→human-thaw + 审计（/freeze 的镜像, §6.4 动作即置态）。缺席 =
      // 旧语义逐字不变（只清 frozen 维, 档位不动 —— badge/旧调用面零破坏）。
      // actor 规则与 /freeze 同: 缺省 `web-ui`; 在场但非法（非串/空白/>64）=
      // 400 fail-closed, 不静默改写。
      const rawControl: unknown = body?.control
      if (rawControl !== undefined && rawControl !== 'human-thaw') {
        writeJson(res, 400, { ok: false, error: "body.control must be 'human-thaw' when present" }); return
      }
      const control = rawControl === 'human-thaw' ? 'human-thaw' as const : undefined
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || actor === undefined || (trigger !== 'prereq-terminal' && trigger !== 'quota-free')) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, trigger: prereq-terminal|quota-free, control? human-thaw, actor? non-blank ≤64 }' }); return
      }
      try {
        // 分期 3 (freeze-exit-fsm-1203): 置活单源在会话侧 —— ⛔ 不再 applyTransition
        // （零 E4/E6 发射），记录侧零写（Phase A 摘镜像写 = freeze-out-fsm-1216）。
        // 双形键解析（裁定 B）: 会话形 → 本尊 + 按会话找记录；记录形 → 记录 +
        // 键 = record.session.id；非会话形查无 → 404 + hint（语义不变）。
        // 会话形无记录 → 会话侧直判放行（2026-12-05「依赖记录 = 旧判据」）。
        const file = store.load()
        const resolved = sessionIdRe.test(taskRef)
          ? { sessionId: taskRef, record: Object.values(file.tasks).find((r) => r.session?.id === taskRef) }
          : { sessionId: file.tasks[taskRef]?.session?.id ?? '', record: file.tasks[taskRef] }
        const bound = resolved.record
        const sessionId = resolved.sessionId
        if (bound === undefined) {
          // 放行 (2026-12-05 用户裁定「依赖记录 = 旧判据」): 会话形无记录 →
          // 会话侧直判——置活单源本就在会话侧 (裁定 B), 记录格判只是老 E4/E6
          // 的记录面遗留; 无记录 = 无生命周期可格, 判「冻着才许醒」即可。
          // 非会话形查无仍 404 (语义与 hint 不变)。
          if (sessionIdRe.test(taskRef)) {
            if (freezeSide.frozenOf(taskRef) === null) {
              console.warn(`[task-fsm] wake REFUSED status=409 taskRef=${taskRef} trigger=${trigger} detail=not frozen (nothing to wake)`)
              writeJson(res, 409, { ok: false, error: 'not frozen (nothing to wake)' })
              return
            }
            // 单写 (session-write-serialize-1209): human-thaw 一记同落 frozen→null
            // + 档位 + 审计; 旧 wake（不带 control）只清 frozen 维（档位面零改）。
            const thawed = control !== undefined
              ? await freezeSide.wake(taskRef, actor)
              : await freezeSide.setFrozen(taskRef, null)
            if (!thawed.ok) {
              console.warn(`[task-fsm] wake freeze-side write FAILED taskRef=${taskRef} sessionId=${taskRef} reason=${thawed.reason}`)
              writeJson(res, 500, { ok: false, error: writeErrorText(`freeze-side write failed: ${thawed.reason}`) })
              return
            }
            writeJson(res, 200, { ok: true, woke: true, sessionId: taskRef, record: null })
            return
          }
          console.warn(`[task-fsm] wake REFUSED status=404 taskRef=${taskRef} trigger=${trigger} detail=unknown taskRef`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: hintUnknownTaskref })
          return
        }
        // 409 = 没冻着 —— 只看会话侧（裁定 B：⛔ 不回落记录 mode；记录镜像已随
        // Phase A 摘除 = freeze-out-fsm-1216，watcher/路由双侧零记录写）。
        if (freezeSide.frozenOf(sessionId) === null) {
          console.warn(`[task-fsm] wake REFUSED status=409 taskRef=${taskRef} trigger=${trigger} detail=not frozen (nothing to wake)`)
          writeJson(res, 409, { ok: false, error: 'not frozen (nothing to wake)' })
          return
        }
        // 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
        // 记录生命周期格判（老 E4/E6 `cellFor`）从 wake 撤除 —— 置活单源本就在会话侧,
        // 醒的全部准入就是上面那一问「冻着才许醒」; 有记录与无记录自此同一问。
        // Phase A 摘镜像写后记录面零写（生命周期归任务事件面）。
        // 会话侧置活（权威写, 一记整值清 frozen 维度；幂等零写也算成功）。
        // 单写 (session-write-serialize-1209): human-thaw 一记同落 frozen→null +
        // 档位 + 审计（旧 wake 不带 control = 只清 frozen 维, 档位面零改）。
        const thawed = control !== undefined
          ? await freezeSide.wake(sessionId, actor)
          : await freezeSide.setFrozen(sessionId, null)
        if (!thawed.ok) {
          console.warn(`[task-fsm] wake freeze-side write FAILED taskRef=${taskRef} sessionId=${sessionId} reason=${thawed.reason}`)
          writeJson(res, 500, { ok: false, error: writeErrorText(`freeze-side write failed: ${thawed.reason}`) })
          return
        }
        // Phase A（摘镜像写, freeze-out-fsm-1216）: ⛔ 本腿不再改写 record.session /
        // cause / queue、不再 store.update —— 会话侧已是权威（上面 thaw 一记整值），
        // 显示读者改读会话侧键（freezeSummary B2 换源）；记录面只留绑定，响应
        // 回传 bound（未镜像原形）。遗留行的 cause='quota-wait' 残值不再由本腿
        // 清理（标签面随 FSM 废弃走人，档位缺省同为「不入」零档差）。
        writeJson(res, 200, { ok: true, woke: true, sessionId, record: bound })
      } catch (error) {
        // 错误面 (session-write-serialize-1209): 原始抛错（如存储层写柄占用
        // `already owned by an active write handle`）过去原样透传 = 用户看到
        // 裸英文 + 路由零日志。现在: 日志恒留痕（原始句）+ UI 一句中文。
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[task-fsm] wake FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  /**
   * 分期 3 (freeze-exit-fsm-1203) 人冻腿 —— 老 transition E7 整腿迁此（byte-parity
   * 逐字同源）: 冻结态单源在会话侧（`freezeSide.freeze` 一记整值），⛔ 不再
   * applyTransition（零事件发射）；记录侧零写（Phase A 摘镜像写 =
   * freeze-out-fsm-1216：session.mode / cause / queue 镜像整体摘除，显示读者
   * 改读会话侧键）。随腿同迁: 403 总闸（关态三面全拒）、双形键解析（裁定 B）、会话侧
   * 写失败 500 响亮。body = `{taskRef, reason?, actor?}` ——
   * 老 E7 payload 的 reason 形（缺省 = 记录 session.reason）+ 分期④ 审计留痕的
   * 调用面（缺省 `web-ui`），零破坏。
   *
   * 人冻半开态修复 (freeze-halfopen-1207 ①): 行尾三态下拉的人冻现在只打**这一记**
   * —— `freezeSide.freeze(…, 'human-freeze', actor)` 单次 writeState 同落
   * `frozen` + `freezeControl` + 审计，客户端先行的 `freeze-control` 撤除；因此
   * 总闸关 (403) / 查无 (404) / 已冻 (409) 全部落在**任何一写之前** = 失败零残留
   * （宁不同落不半开）。
   *
   * 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
   * 记录形的 E7 格判（`cellFor`）撤除 —— 有记录与无记录统一会话侧直判
   * 「没冻着才许冻」，与任务生命周期解耦；FSM 事件语义（E7 retired、transition
   * 拦）零改。
   */
  const freeze: WebRoute = {
    kind: 'exact',
    path: `${apiPrefix}/freeze`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (freezeEnabled === false) {
        // 总闸关态 (freeze-master-switch-1128 分期3): 人冻面同键拒绝 — loud,
        // zero动作 (机检③ 关态三面全拒), before the body so no payload shape
        // can slip past a closed switch（原 transition E7 403 随腿迁此）。
        console.warn('[task-fsm] freeze REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, bodyMaxBytes)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      // 分期④ 审计留痕 (who = 调用面): 人冻链既已在这一记里同落 control + frozen,
      // 调用面就随本体走 —— 规则与 /freeze-control 同: 缺省 `web-ui`（兼容未带
      // actor 的旧调用方）; 在场但非法（非串/空白/>64）= 400 拒（fail-closed，
      // 不静默改写）。⛔ 与 E7 格判无关，只多读一个可选字段。
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, reason?, actor? non-blank ≤64 }' }); return
      }
      try {
        // 双形键解析（裁定 B，与老 E7 腿逐字同源）: 记录形 → 键 = 记录 session.id；
        // 会话形 → 键 = 本尊 + 按会话找记录（格判与回执都要记录）；非会话形查无 →
        // 404+hint。会话形无记录 → 会话侧直判放行（2026-12-05「依赖记录 = 旧判据」）。
        const file = store.load()
        const own = file.tasks[taskRef]
        const resolved = own !== undefined
          ? { sessionId: own.session?.id ?? '', record: own as TaskRecord | undefined }
          : sessionIdRe.test(taskRef)
            ? { sessionId: taskRef, record: Object.values(file.tasks).find((r) => r.session?.id === taskRef) }
            : { sessionId: '', record: undefined as TaskRecord | undefined }
        const bound = resolved.record
        const sessionId = resolved.sessionId
        if (bound === undefined) {
          // 放行 (2026-12-05 用户裁定「依赖记录 = 旧判据」): 会话形无记录 →
          // 会话侧直判——冻结态单源本就在会话侧 (裁定 B), 记录格判只是老 E7
          // 的记录面遗留; 无记录 = 无生命周期可格, 判「没冻着才许冻」即可。
          // 非会话形查无仍 404 (语义与 hint 不变)。
          if (sessionIdRe.test(taskRef)) {
            if (freezeSide.frozenOf(taskRef) !== null) {
              console.warn(`[task-fsm] freeze REFUSED status=409 taskRef=${taskRef} detail=already frozen`)
              writeJson(res, 409, { ok: false, kind: 'not-applicable', detail: 'already frozen (nothing to freeze)' })
              return
            }
            const bareReason = typeof body?.reason === 'string' ? body.reason : ''
            const direct = await freezeSide.freeze(taskRef, bareReason, 'human-freeze', actor)
            if (!direct.ok) {
              console.warn(`[task-fsm] freeze freeze-side write FAILED taskRef=${taskRef} sessionId=${taskRef} reason=${direct.reason}`)
              writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${direct.reason}` })
              return
            }
            writeJson(res, 200, { ok: true, record: null, queue: null })
            return
          }
          console.warn(`[task-fsm] freeze REFUSED status=404 taskRef=${taskRef} detail=unknown taskRef`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: hintUnknownTaskref })
          return
        }
        if (sessionId === '' || sessionId === 'session-') {
          // 记录没绑会话 = 冻结无主体 —— 与 freeze-control 同一口径（400 字面直说）。
          console.warn(`[task-fsm] freeze REFUSED status=400 taskRef=${taskRef} kind=session-scoped`)
          writeJson(res, 400, { ok: false, error: 'freeze control is session-scoped: record has no session id' })
          return
        }
        // 格判退役 (freeze-gate-retire-1209, 判据源 = ask `retire-e7-gate`「全退」):
        // 记录生命周期格判（老 E7 `cellFor`）撤除 —— 有记录与无记录统一走会话侧
        // 直判「没冻着才许冻」（2026-12-05 放行给无记录会话的同一问，这次有记录
        // 也问）；已冻再冻 409 语义与会话形分支逐字同。
        if (freezeSide.frozenOf(sessionId) !== null) {
          console.warn(`[task-fsm] freeze REFUSED status=409 taskRef=${taskRef} detail=already frozen`)
          writeJson(res, 409, { ok: false, kind: 'not-applicable', detail: 'already frozen (nothing to freeze)' })
          return
        }
        // reason 缺省 = 记录侧 session.reason（老 E7 payload.reason 同形）。
        const reason = typeof body.reason === 'string' ? body.reason : bound.session?.reason ?? ''
        const frozen = await freezeSide.freeze(sessionId, reason, 'human-freeze', actor)
        if (!frozen.ok) {
          console.warn(`[task-fsm] freeze freeze-side write FAILED taskRef=${taskRef} sessionId=${sessionId} reason=${frozen.reason}`)
          writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${frozen.reason}` })
          return
        }
        // Phase A（摘镜像写, freeze-out-fsm-1216）: ⛔ 老 E7 的记录面效果
        // （session.mode frozen + cause quota-wait + 队列重 derive）整体摘除 ——
        // 冻结只落会话侧单源；queue 随记录面停更（active 缺省档本就是「不入」，
        // quota-wait 只改标签不改档）。响应回传 bound（未镜像原形）+ 派生 queue。
        writeJson(res, 200, { ok: true, record: bound, queue: deriveQueue(bound) })
      } catch (error) {
        // 错误面批3 (session-write-serialize-1209): raw throws (写柄占用 busy
        // 抛错正落此) — log the original, translate for the UI.
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[task-fsm] freeze FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  return [wake, freeze]
}
