/**
 * `/api/session-freeze/*` — the freeze face's post-FSM home
 * (fsm-retire-closeout-1219 L8b 批1; 落点裁定 = tcard2-freeze-home 乙「迁
 * dsh-session-freeze 且改路径名」, 新前缀缺省 `/api/session-freeze/*`).
 *
 * This half is fully SELF-HELD: the legacy twin (`freeze-routes.ts`, riding
 * fsm's deps bag under `/api/task-fsm/*`) died with 批4 — the client moved
 * onto this half in 批3d —; this half owns everything it needs — loopback
 * fence, bounded body
 * reader and JSON writer come from this package's own sync-shared copies
 * (`./loopback.ts`, `./http.ts`), and the record side of the dual-form key
 * resolution (裁定 B) is replaced by the NATIVE session face:
 *
 *   · session-form key (`SESSION_ID_RE`) → direct, byte-parity with legacy;
 *   · record-form key (`content/…#slug`) → `GET /api/session.query?meta.taskRef=`
 *     → bound session row id; no row = 404 + hint (the legacy 400
 *     「record has no session id」 is unreachable here: a native row IS a
 *     binding).
 *
 * Response shapes keep the legacy KEYS with the record faces nulled
 * (`record: null`, `queue: null`) so old callers degrade instead of break;
 * `GET /session`'s view drops the record-only fields (title/state/queue/
 * subreasons/pendingAck — their single source dies with the FSM file) and
 * keeps `{taskRef, session, freezeControl, frozen, freezeEnabled}`. The
 * exact-404 stop rule rides the same answers: a missing / archived session
 * is `found:false` (rows are re-filtered for `archived` here so the contract
 * holds whether or not the native face lists them).
 *
 * The event spelling `plugin:dsh-task-fsm/freeze` is NOT renamed here — it is
 * a historical event type read by dsh-session-revive's tracker (保拼写,
 * freeze-side.ts header).
 * @module dsh-session-freeze/host/freeze-api
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { CharsetError, readBoundedJson, writeBodyReadError, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import type { FreezeSide } from './freeze-side.ts'

/** The post-FSM prefix (tcard2-freeze-home 乙; 施工时可打回). */
export const FREEZE_API_PREFIX = '/api/session-freeze'

/** Transition/evidence bodies carry evidence blocks; 64 KiB is ample (legacy parity). */
export const BODY_MAX_BYTES = 64 * 1024

/**
 * 会话 id 形（双形键解析, 裁定 B）— byte-parity with the legacy const in
 * fsm's routes.ts: taskRef values that ARE a session id address themselves;
 * everything else goes through the native face.
 */
export const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 404 body hint (post-E1 wording): the legacy hint told operators to run the
 * E1 seam — that seam dies with the FSM file, so the answer names the native
 * question instead (one string, all three write endpoints).
 */
export const HINT_UNKNOWN_TASKREF = 'no session bound to this taskRef (GET /api/session.query?meta.taskRef= answered no row)'

/**
 * Upper bound on one `?ids=` batch: the native face caps `ids` at 64
 * (`SESSION_QUERY_IDS_MAX`, harness session-query routes) — a larger ask is a
 * caller bug, loud at the door instead of a silently truncated view set.
 */
const BATCH_IDS_MAX = 64

/** One native session row — the subset this face consumes. */
export interface FreezeNativeRow {
  readonly id: string
  readonly running: boolean
  readonly archived: boolean
  readonly extensions: Readonly<Record<string, string>>
}

/**
 * The native session face behind the record-side resolution (structural —
 * tests inject fakes, production wires the loopback fetch in `native-source.ts`).
 */
export interface FreezeNativeSource {
  /** `session.query?meta.taskRef=` → the bound session id (`undefined` = no row). */
  idForTaskRef(taskRef: string): Promise<string | undefined>
  /** `session.query?ids=a,b,c` → the rows that exist (archived included; routes re-filter). */
  rowsByIds(ids: readonly string[]): Promise<readonly FreezeNativeRow[]>
}

/** Everything `makeFreezeApiRoutes` needs — no fsm surface, by design. */
export interface FreezeApiDeps {
  /** Session-side freeze face — always concrete (NULL fallback applied by the assembler). */
  freezeSide: FreezeSide
  /** Freeze master switch (freeze-master-switch-1128 分期3): false → the three write entries 403. */
  freezeEnabled: boolean
  /** The native session face (record-side resolution + `GET /session` rows). */
  native: FreezeNativeSource
}

/** Loopback fence (legacy byte-parity: 403 `{ok:false,error:'loopback only'}`). */
function fenced(req: IncomingMessage, res: ServerResponse): boolean {
  if (!isLoopbackRequest(req)) {
    writeJson(res, 403, { ok: false, error: 'loopback only' })
    return false
  }
  return true
}

function isObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 控制态白名单（row-perm-triaxis-1221 二值化）：`auto` | `human`，legacy `human-freeze`/`human-thaw` 归一为 `human`（读入兼容，外部调用面不因收窄而 400；裁定 #16 三值域就此收窄）。 */
function toFreezeControl(value: unknown): 'auto' | 'human' | undefined {
  if (value === 'auto') return 'auto'
  if (value === 'human' || value === 'human-freeze' || value === 'human-thaw') return 'human'
  return undefined
}

/**
 * 人面写错误中文化 — byte-parity with fsm's `writeErrorText` (one string per
 * storage-layer condition; the log side always keeps the raw sentence).
 */
export const writeErrorText = (raw: string): string => {
  if (raw.includes('already owned by an active write handle')) return '会话正被其他写入方占用，请稍后重试'
  if (raw.includes('session-not-found')) return '会话不存在或已被清理'
  if (raw.includes('no session write surface')) return '会话写面不可用（sessionPersistence 缺席）'
  return raw
}

/**
 * Build the four post-FSM freeze routes under {@link FREEZE_API_PREFIX}:
 * `POST /wake`, `POST /freeze`, `POST /freeze-control`, `GET /session`
 * (single `?id=` + batch `?ids=`).
 * @param deps - freeze face, master switch and the native session face.
 * @returns the route objects (registered by the freeze plugin host entry).
 */
export function makeFreezeApiRoutes(deps: FreezeApiDeps): WebRoute[] {
  const { freezeSide, freezeEnabled, native } = deps

  /**
   * Dual-form key resolution (裁定 B, native replacement): session-form
   * answers itself; a record-form key asks the native face for its binding.
   * A native face failure THROWS (legacy `store.load()` throw parity → the
   * caller's catch answers 500 loud; ⛔ never a silent 404).
   */
  const resolveSessionId = async (taskRef: string): Promise<string | undefined> =>
    SESSION_ID_RE.test(taskRef) ? taskRef : native.idForTaskRef(taskRef)

  const wake: WebRoute = {
    kind: 'exact',
    path: `${FREEZE_API_PREFIX}/wake`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (freezeEnabled === false) {
        // 总闸关态 (freeze-master-switch-1128 分期3): 人解面同键拒绝 — loud,
        // zero动作 (机检③ 关态三面全拒). Checked before the body so the
        // refusal does not depend on payload shape (legacy byte-parity).
        console.warn('[session-freeze] wake REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const trigger = body?.trigger
      // 人解单写 (session-write-serialize-1209): optional `control: 'human'`
      // folds the gear into THIS one record; absent = legacy semantics (clear
      // the frozen dim only). Legacy spellings `human-thaw` / `human-freeze`
      // stay accepted and normalize to `human` (row-perm-triaxis-1221 二值化 —
      // 外部调用面如 session-profile.mjs 不因收窄而 400). actor rules
      // byte-parity with /freeze.
      const rawControl: unknown = body?.control
      if (rawControl !== undefined && rawControl !== 'human' && rawControl !== 'human-thaw' && rawControl !== 'human-freeze') {
        writeJson(res, 400, { ok: false, error: "body.control must be 'human' (legacy 'human-thaw'/'human-freeze' also accepted) when present" }); return
      }
      const control = rawControl !== undefined ? 'human' as const : undefined
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || actor === undefined || (trigger !== 'prereq-terminal' && trigger !== 'quota-free')) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, trigger: prereq-terminal|quota-free, control? human, actor? non-blank ≤64 }' }); return
      }
      try {
        const sessionId = await resolveSessionId(taskRef)
        if (sessionId === undefined) {
          console.warn(`[session-freeze] wake REFUSED status=404 taskRef=${taskRef} trigger=${trigger} detail=unknown taskRef`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF })
          return
        }
        // 409 = 没冻着 — 只看会话侧（裁定 B：⛔ 不回落记录 mode；记录面已随 FSM 退场）。
        if (freezeSide.frozenOf(sessionId) === null) {
          console.warn(`[session-freeze] wake REFUSED status=409 taskRef=${taskRef} trigger=${trigger} detail=not frozen (nothing to wake)`)
          writeJson(res, 409, { ok: false, error: 'not frozen (nothing to wake)' })
          return
        }
        // 单写 (session-write-serialize-1209): human-thaw 一记同落 frozen→null
        // + 档位 + 审计; 旧 wake（不带 control）只清 frozen 维（档位面零改）。
        const thawed = control !== undefined
          ? await freezeSide.wake(sessionId, actor)
          : await freezeSide.setFrozen(sessionId, null)
        if (!thawed.ok) {
          console.warn(`[session-freeze] wake freeze-side write FAILED taskRef=${taskRef} sessionId=${sessionId} reason=${thawed.reason}`)
          writeJson(res, 500, { ok: false, error: writeErrorText(`freeze-side write failed: ${thawed.reason}`) })
          return
        }
        // `record` stays null: the record face dies with the FSM file (legacy
        // callers read the key, never a non-null record here for session-form).
        writeJson(res, 200, { ok: true, woke: true, sessionId, record: null })
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[session-freeze] wake FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  const freeze: WebRoute = {
    kind: 'exact',
    path: `${FREEZE_API_PREFIX}/freeze`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (freezeEnabled === false) {
        // 总闸关态: 人冻面同键拒绝 — loud, zero动作, before the body
        // (legacy byte-parity; the legacy 403 moved with the E7 leg).
        console.warn('[session-freeze] freeze REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch (error) {
        if (error instanceof CharsetError) { writeBodyReadError(res, error); return }
      }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      // 分期④ 审计留痕 (who = 调用面): 人冻链既已在这一记里同落 control +
      // frozen, 调用面就随本体走 — 缺省 `web-ui`; 在场但非法 = 400 拒
      // (fail-closed, 不静默改写; legacy byte-parity).
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, reason?, actor? non-blank ≤64 }' }); return
      }
      try {
        const sessionId = await resolveSessionId(taskRef)
        if (sessionId === undefined) {
          console.warn(`[session-freeze] freeze REFUSED status=404 taskRef=${taskRef} detail=unknown taskRef`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF })
          return
        }
        if (freezeSide.frozenOf(sessionId) !== null) {
          console.warn(`[session-freeze] freeze REFUSED status=409 taskRef=${taskRef} detail=already frozen`)
          writeJson(res, 409, { ok: false, kind: 'not-applicable', detail: 'already frozen (nothing to freeze)' })
          return
        }
        // reason 缺省 = '' (legacy record path defaulted to the record's
        // session.reason — the record face dies with the FSM file).
        const reason = typeof body.reason === 'string' ? body.reason : ''
        const frozen = await freezeSide.freeze(sessionId, reason, 'human', actor)
        if (!frozen.ok) {
          console.warn(`[session-freeze] freeze freeze-side write FAILED taskRef=${taskRef} sessionId=${sessionId} reason=${frozen.reason}`)
          writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${frozen.reason}` })
          return
        }
        // record/queue keys kept with null payloads (legacy callers read the
        // keys; their record source dies with the FSM file).
        writeJson(res, 200, { ok: true, record: null, queue: null })
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[session-freeze] freeze FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  const freezeControl: WebRoute = {
    kind: 'exact',
    path: `${FREEZE_API_PREFIX}/freeze-control`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' }); return }
      if (freezeEnabled === false) {
        // 总闸关态: 三态写面同键拒绝 — loud, zero动作, before the body
        // (legacy byte-parity).
        console.warn('[session-freeze] freeze-control REFUSED status=403 gate=sessionFreezeEnabled=false')
        writeJson(res, 403, { ok: false, error: 'freeze master switch off (sessionFreezeEnabled=false)' })
        return
      }
      let body: Record<string, unknown> | undefined
      try { body = isObject(await readBoundedJson(req, BODY_MAX_BYTES)) } catch { /* fallthrough (legacy byte-parity) */ }
      const taskRef = typeof body?.taskRef === 'string' ? body.taskRef : ''
      const rawControl: unknown = body?.control
      const control = toFreezeControl(rawControl)
      // 分期④ 审计留痕: who = 调用面 actor。缺省 `web-ui`; 在场但非法 = 400 拒
      // (fail-closed, 不静默改写; legacy byte-parity).
      const rawActor: unknown = body?.actor
      const actor = rawActor === undefined ? 'web-ui'
        : typeof rawActor === 'string' && rawActor.trim() !== '' && rawActor.length <= 64 ? rawActor.trim()
        : undefined
      if (body === undefined || taskRef === '' || control === undefined || actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'body needs { taskRef, control: auto|human (legacy human-freeze/human-thaw accepted), actor? non-blank ≤64 }' }); return
      }
      try {
        // 双形键解析（裁定 B, 只读 —— 档位不落文件）: 会话形 → 本尊; 记录形 →
        // native 绑定行; 查无 → 404 + hint (legacy 400「record has no session
        // id」 unreachable here: a native row IS a binding).
        const key = await resolveSessionId(taskRef)
        if (key === undefined) {
          console.warn(`[session-freeze] freeze-control REFUSED status=404 taskRef=${taskRef}`)
          writeJson(res, 404, { ok: false, error: 'unknown taskRef', hint: HINT_UNKNOWN_TASKREF })
          return
        }
        // 会话侧单源写（整值记录 + 审计; 同值重写 = 幂等零写不追加）。
        const outcome = await freezeSide.setControl(key, control, actor)
        if (!outcome.ok) {
          console.warn(`[session-freeze] freeze-control freeze-side write FAILED status=500 taskRef=${taskRef} key=${key} reason=${outcome.reason}`)
          writeJson(res, 500, { ok: false, error: `freeze-side write failed: ${outcome.reason}` })
          return
        }
        writeJson(res, 200, { ok: true, record: null })
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        console.warn(`[session-freeze] freeze-control FAILED taskRef=${taskRef}: ${raw}`)
        writeJson(res, 500, { ok: false, error: writeErrorText(raw) })
      }
    },
  }

  /**
   * The freeze projection read (legacy `GET /api/task-fsm/session` shape):
   * single `?id=` and batch `?ids=`. `found` = the session EXISTS on the
   * native face (legacy = a record bound it); the view carries the faces that
   * survive the FSM — binding + the three freeze keys + the master switch —
   * and drops the record-only fields (title/state/queue/subreasons/pendingAck).
   * The exact-404 stop rule rides `found:false` (missing id, empty id, and
   * archived rows — re-filtered here so the contract holds either way).
   */
  const session: WebRoute = {
    kind: 'exact',
    path: `${FREEZE_API_PREFIX}/session`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') { writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' }); return }
      const url = new URL(req.url ?? '', 'http://localhost')
      const idsRaw = url.searchParams.get('ids')
      try {
        if (idsRaw !== null) {
          // 批量读面: ONE native call serves the whole set (legacy collapsed
          // the per-row fan-out the same way with one load+parse).
          const ids: string[] = []
          const seen = new Set<string>()
          for (const piece of idsRaw.split(',')) {
            const id = piece.trim()
            if (id === '' || seen.has(id)) continue
            seen.add(id)
            ids.push(id)
            if (ids.length > BATCH_IDS_MAX) break
          }
          if (ids.length === 0) { writeJson(res, 400, { ok: false, error: 'ids needs at least one session id' }); return }
          if (ids.length > BATCH_IDS_MAX) { writeJson(res, 400, { ok: false, error: `ids capped at ${BATCH_IDS_MAX} per request` }); return }
          const rows = await native.rowsByIds(ids)
          const byId = new Map<string, FreezeNativeRow>()
          for (const row of rows) {
            if (row.archived) continue // exact-404 stop rule: archived = gone
            byId.set(row.id, row)
          }
          const results = ids.map((id) => {
            const row = byId.get(id)
            if (row === undefined) return { id, found: false as const }
            return { id, found: true as const, view: { ...viewOf(id, row, freezeSide), freezeEnabled } }
          })
          writeJson(res, 200, { ok: true, results })
          return
        }
        const id = url.searchParams.get('id') ?? ''
        // Binding-gap read-side seal (freeze-bind-button-1126): an empty id
        // must never resolve (legacy byte-parity).
        if (id === '') { writeJson(res, 404, { ok: false, found: false }); return }
        const rows = await native.rowsByIds([id])
        const row = rows.find((candidate) => candidate.id === id && !candidate.archived)
        if (row === undefined) {
          writeJson(res, 404, { ok: false, found: false })
          return
        }
        writeJson(res, 200, { ok: true, found: true, view: { ...viewOf(id, row, freezeSide), freezeEnabled } })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }

  return [wake, freeze, freezeControl, session]
}

/**
 * One session's post-FSM view: the binding + the three freeze faces. The
 * record-only fields (title/state/queue/subreasons/pendingAck) died with the
 * FSM file — their consumers read row rendering from `session/list`
 * (freeze-out-fsm-1216 already swapped the summary reads).
 * @param id - the session id (view key + freeze face subject).
 * @param row - the native row carrying the binding.
 * @param freezeSide - the session-side freeze face.
 * @returns the view object (freezeEnabled rides at the route layer).
 */
function viewOf(id: string, row: FreezeNativeRow, freezeSide: FreezeSide) {
  const frozen = freezeSide.frozenOf(id)
  return {
    taskRef: row.extensions.taskRef ?? '',
    session: { id },
    freezeControl: freezeSide.controlOf(id),
    ...(frozen != null ? { frozen } : {}),
  }
}
