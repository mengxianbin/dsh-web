/**
 * `~/.dsh/task-fsm-state.json` schema — the machine-authoritative store of
 * the pure-worker design (§2.6, 回执 `state-file-name` selected 2026-11-23:
 * flat single file with a `task-` prefix, taskbot-state 同构, never a
 * directory). The file is host-owned; the board row stays the human ledger
 * face (§3.4 双面分工). This module is pure: no filesystem, no clock.
 * @module @linxin666/dsh-task-fsm/core/schema
 */

import z from 'schemastery'
import type { EventId, State } from './table.ts'
import { EVENTS, STATES } from './table.ts'

/** D 机看态 (§2.2): active / ❄️ frozen / 🔒 locked. */
export type SessionMode = 'active' | 'frozen' | 'locked'

/**
 * 冻结控制态（§6.4 三态，裁定 #16）: per-session machine-authority pin.
 *   · `auto`（缺省 = 自动托管）— 机器按 §6.2 权限表 + 双阈值该冻冻该醒醒;
 *   · `human-freeze`（人工冻结）— 人冻的，机器自动醒一律跳过（只有人能解）;
 *   · `human-thaw`（人工解冻）— 人保的豁免期，机器自动冻一律跳过（可撤回 auto）.
 * ⚠️ 活值已迁会话侧（freeze-exit-fsm-1203 分期 3：`host/freeze-side.ts` 的
 * `freezeControl` 投影键，单源 = 会话日志）。**读口已下岗**（Wave 2 读口改接毕，
 * `sessionControlOf` 已删）—— 本类型现只为**残值字段 = 迁移机械**
 * （freeze-side boot 迁移读残值 + 清残值用）与 `TaskRecord.freezeControl`
 * 的类型面服务 —— ⛔ 没有任何写面置位记录侧字段（两本账反例）。
 */
export type FreezeControl = 'auto' | 'human-freeze' | 'human-thaw'

/**
 * Rebind pseudo-events (fsm-rebind-1126, 设计 §3.1 换绑原子事件): history-only
 * marks — NOT transition-table events. The six-state matrix stays
 * closed (⛔ 非 E22), and these never join `EVENTS` / `EVENT_LABELS`.
 */
export type RebindEvent = 'rebind-in' | 'rebind-out'

/** The two rebind history events (schema validation face). */
export const REBIND_EVENTS: readonly RebindEvent[] = ['rebind-in', 'rebind-out']

/**
 * Retired transition events (freeze-reclaim-phase2-1127 分期4, 裁定 #19):
 * E2「开工核验过」lost its premise (核验前置到派发, 设计 §6.5) and was deleted
 * from the transition table — but existing ledgers still carry E2 history
 * entries and `parseFsmFile` fail-closes on unknown events, so the READ face
 * keeps tolerating them exactly like the rebind marks: history-only, never
 * in `EVENTS` / `EVENT_LABELS`, and unfirable (the transition route rejects
 * them through `isEventId`).
 */
export type RetiredEvent = 'E2'

/** The retired history events (schema validation face). */
export const RETIRED_EVENTS: readonly RetiredEvent[] = ['E2']

/**
 * `session-attach` pseudo-event (event-axis-attach-1127, 设计 §2 案B): the
 * attach handler's structural write (session.id backfill) leaves this audit
 * trail entry — history-face only, same pattern as the rebind marks. NOT a
 * transition-table event: from = to = current state, it never joins `EVENTS`
 * / `EVENT_LABELS`, and it carries no `cellFor` cell (⛔ 非 E22).
 */
export type SessionAttachEvent = 'session-attach'

/** The session-attach history event (schema validation face). */
export const ATTACH_EVENTS: readonly SessionAttachEvent[] = ['session-attach']

/**
 * `claim-takeover` pseudo-event (task-share-gate-impl-1212, 母档 B2/N2): the
 * same-task claim handover (POST /api/task-fsm/takeover) leaves this audit
 * trail entry — history-face only, same pattern as the rebind marks /
 * session-attach. NOT a transition-table event: from = to = current state, it
 * never joins `EVENTS` / `EVENT_LABELS`, and it carries no `cellFor` cell.
 * Always recorded (人显式动作必须留机械痕); `kind:'forced'` + `reason` ride
 * along when the seal-check was bypassed with force.
 */
export type ClaimTakeoverEvent = 'claim-takeover'

/** The claim-takeover history event (schema validation face). */
export const TAKEOVER_EVENTS: readonly ClaimTakeoverEvent[] = ['claim-takeover']

/**
 * 行级三灯判据事件（fsm-carrier-split-1214 S3 · 裁定丙「E8/E17 留判据可达处」
 * 的零断实现）：`history` 写面整体停写后**只留这仨**——与 m-note
 * `scripts/guard/stage-event-map.json` 三规则（立行落账→E1 / 门绿→E8 /
 * 落点头→E17）同源。它们是板行【分期】三格的唯一生产证据：腿A
 * （turnend-nudge）与 fsm-accept 逐格核读 history 事件集作路线2证据。
 * E1 为实测同源第三灯（2026-12-19 施工实读：审计「只有 E8/E17 有读者」漏计
 * 经映射表的 E1 间接读点），随三灯一并留写 = 判读源真零断。
 * ⛔ 其余事件（E3–E7 / E9–E16 / E18–E22 / rebind·attach·takeover 伪事件）写面停写。
 */
export const ROW_LIGHT_EVENTS: readonly EventId[] = ['E1', 'E8', 'E17']

/** One history entry — 过程账已整体迁出（裁定丙），现只承载行级三灯（`ROW_LIGHT_EVENTS`）。 */
export interface HistoryEntry {
  event: EventId | RebindEvent | RetiredEvent | SessionAttachEvent | ClaimTakeoverEvent
  from: State
  to: State
  at: string
  /** rebind 强制切留痕（§3.2 force 分支）：`kind:'forced'` 时 `forceReason` 非空。 */
  kind?: 'forced'
  forceReason?: string
  /**
   * 分期证据（legA-stage-overreach-1203，设计档 lega-stage-evidence-design-1203 §2）：
   * 本事件为板行第 `i` 格（格名 `n`）作证——腿A 逐格核的读方事实。双键都要：
   * 只按 i 会在板行中段插格后错位翻格（错翻 = 假绿），只按 n 在改名后丢证
   * （宁留 `[ ]` 不误绿）。append-only，随事件追加、永不改写。
   */
  stage?: { i: number; n: string }
}

/** Session node of one task record (D axis + hover freeze reason source). */
export interface SessionNode {
  id: string
  mode: SessionMode
  /** 冻结原因（hover 源, §3.1）；空串 = 无原因。 */
  reason: string
}

/**
 * One persisted ARCHIVE-HELD intent (archive-held-race-1214): the archive leg
 * was handed this session at E8/E17 but the POST is pending (no E17 yet) or
 * may have failed open — the intent rides the record so the archive side's
 * turn-end net-bottom can still find it after a new fire rebound the record.
 */
export interface HeldArchiveEntry {
  /** The session waiting to be archived (canonical `session-` id). */
  sessionId: string
  /** When the hold was recorded (ISO 8601). */
  at: string
}

/** One task's FSM record (§2.6 shape). */
export interface TaskRecord {
  version: 1
  taskRef: string
  scope: string
  state: State
  /** 任务标题（会话行预立用, §3.1 名字 = 任务标题）。 */
  title?: string
  /** G1 证据：任务书 worktree 预案（create 时落，E1 过闸读此字段）。 */
  worktreePlan?: string
  /** 根 worker 标记（§5 归档分层：只有根做终态通知）。 */
  root?: boolean
  /** 父任务 taskRef（§5 子 worker 父归）。 */
  parent?: string
  /** B/C 轴机器原因 id — deriveQueue 的输入（如 prereq-unruled / autofix-blowout）。 */
  cause?: string
  /** `[x] 待查收` 子注（E18/E19, §5）。 */
  pendingAck?: boolean
  /**
   * 冻结控制态（§6.4 三态，裁定 #16）；缺省 = 自动托管。
   *
   * ⚠️ **残值字段 = 迁移机械（freeze-exit-fsm-1203 分期 3，读口已下岗）**：
   * 活值已迁**会话侧**（`host/freeze-side.ts` 的 `freezeControl` 投影键，单源 =
   * 会话日志），`sessionControlOf` 读口已随 Wave 2 读口改接删除。本字段字段本体
   * ⛔ 保留 —— 只剩**启动迁移**一个用途（`FreezeSide.migrateLegacyLedger` →
   * `applyLegacyStrip` 首读把绑定记录的值搬走并清除，freeze-side boot 迁移读+清），
   * 是反两本账的数据面安全网。⛔ 任何写面不再置位本字段（两本账反例）。
   * 会话未绑定记录的残值不可迁（本地 0 案例）、迁后无读者，保留供回滚可读。
   */
  freezeControl?: FreezeControl
  session?: SessionNode
  /**
   * ARCHIVE-HELD 押后意图持久化（archive-held-race-1214）：E8/E17 交归档腿时
   * 押后（no-E17-yet）或 POST fail-open 的会话记在记录本体上，归档侧轮 end
   * 网底（janitor `releaseDeferred`）在 done 行缺席（记录被新 fire 重绑的
   * 竞态窗口）时据此补归。sticky 不主动清（台账幂等兜重复放行）；同会话去重、
   * 上限 8 条防长寿记录无限增长。
   */
  heldArchive?: HeldArchiveEntry[]
}

/** 人开 scope 声明（§8.2 必填项的机器载体）。 */
export interface ScopeDecl {
  intent: string
  prio: 'red' | 'yellow'
  wake?: 'quota-first' | 'prereq-first'
  declaredAt: string
}

/**
 * `history` 的运行面读口（fsm-carrier-split-1214 S3）：TaskRecord 类型面已出
 * `history`（类型面 0），但 zod 声明仍在位（`RecordSchema.history` +
 * `default([])` 注入）→ 运行面键恒在、存量数据透传。**判据读者（E17 归档
 * preflight / E8 验收维 / subreason 末条标签 / 三灯映射表）一律经本读口，
 * ⛔ 不直读字段**（类型面没有该字段）。
 * @param record - 已过 schema 的任务记录。
 * @returns history 数组（键缺席时回 `[]`，与读方 `?? []` 语义同）。
 */
export function historyOf(record: TaskRecord): HistoryEntry[] {
  const history = (record as TaskRecord & { history?: unknown }).history
  return Array.isArray(history) ? history as HistoryEntry[] : []
}

/**
 * 解析面 / 转移面的诚实窄型（fsm-carrier-split-1214 S3）：`TaskRecord` 本体
 * 不再声明 `history`（类型面 0），但两条面**运行面恒有键**——① 过 schema 解析
 * （`RecordSchema.history` + `default([])` 注入）② `applyTransition` 返回
 * （fsm.ts 显式置键）。故 `FsmFile.tasks` / 转移成功出参 / store 读面用本窄型
 * 直读；**手造无键夹具与不确定面一律走 `historyOf`**。⛔ 不是记录形状声明——
 * 形状单源仍是 `TaskRecord`（无 history 行）。
 */
export type TaskRecordWithHistory = TaskRecord & { history: HistoryEntry[] }

/** The whole file (flat: one JSON document, keyed maps inside). */
export interface FsmFile {
  version: 1
  scopes: Record<string, ScopeDecl>
  tasks: Record<string, TaskRecordWithHistory>
}

const StateSchema = z.union(STATES.map((s) => z.const(s)) as [ReturnType<typeof z.const>, ...ReturnType<typeof z.const>[]])
// 解析容忍面（见 RecordSchema.queue 注）：只校验存量残键，无 default、写面零置位。
const QueueSchema = z.union([z.const('none'), z.const('red'), z.const('yellow')])
const ModeSchema = z.union([z.const('active'), z.const('frozen'), z.const('locked')])

/** E1, E3–E22 plus the rebind / session-attach / claim-takeover pseudo-events and retired E2 (history face only). */
const HistoryEventSchema = z.union([
  ...EVENTS.map((e) => z.const(e)),
  ...REBIND_EVENTS.map((e) => z.const(e)),
  ...ATTACH_EVENTS.map((e) => z.const(e)),
  ...TAKEOVER_EVENTS.map((e) => z.const(e)),
  ...RETIRED_EVENTS.map((e) => z.const(e)),
] as [ReturnType<typeof z.const>, ...ReturnType<typeof z.const>[]])

const HistorySchema = z.object({
  event: HistoryEventSchema,
  from: StateSchema,
  to: StateSchema,
  at: z.string(),
  kind: z.const('forced'),
  forceReason: z.string(),
  // 分期证据（legA-stage-overreach-1203）：必须套一层单成员 union——裸 z.object 会被
  // schemastery 在构造时注入 meta.default={}（index.mjs:595），缺键会被替换成 stage:{}
  // 落进解析结果（实测）；union 外壳无 default，缺键→键不出现，合法→透传，在位坏形
  // →THROW fail-closed 拒整账。写入侧（routes transition payload 白名单）先校验形状，
  // 正常写方到不了坏形。
  stage: z.union([z.object({ i: z.number(), n: z.string() })]),
})

const SessionSchema = z.object({
  id: z.string(),
  mode: ModeSchema,
  reason: z.string().default(''),
})

const RecordSchema = z.object({
  version: z.const(1),
  taskRef: z.string(),
  scope: z.string().default(''),
  state: StateSchema,
  // `queue` 出型不出 schema（fsm-carrier-split-1214 S3 去存储化）：TaskRecord 类型面
  // 已删、写面停写（fsm.ts/create），读面全走 `deriveQueue`（queue.ts 单源）；本声明
  // 只为**存量 444 条残键的解析容忍**保留——① 键位留在 dict 原位 = 段 memo 的
  // JSON.stringify 键序与存量字节逐位一致（store-write-validate 首存快径合同；
  // 转未知键会被 merge 挪到键尾 → 全量重验，实测 445 段）② 坏值 fail-closed 照旧。
  // ⛔ 生产写面永不再置位本键（新记录缺键照常解析 = 无 default 不注入）。
  queue: QueueSchema,
  title: z.string(),
  worktreePlan: z.string(),
  root: z.boolean(),
  parent: z.string(),
  cause: z.string(),
  pendingAck: z.boolean(),
  // §6.4 三态（裁定 #16）：缺省缺位 = 自动托管；在位则必须是三值之一（fail-closed）。
  // ⚠️ 残值字段 = 迁移机械（分期 3，读口已下岗）：活值在会话侧 `freezeControl`
  // 投影键；本声明只为老账残值照常解析 + 坏值 fail-closed（freeze-side boot 迁移
  // 读+清仍要读本字段），⛔ 写面永不再置位。`controlAudit` 声明已删（分期 3）：
  // 老账残值按未知键透传，由启动迁移逐条 zod 校验后搬走再清 —— 解析层不再
  // `.default([])` 注入，数据面才真正归零。
  freezeControl: z.union([z.const('auto'), z.const('human-freeze'), z.const('human-thaw')]),
  session: SessionSchema,
  // `attempts` 出型不出 schema（fsm-carrier-split-1214 S3 随 FSM 退场）：TaskRecord
  // 类型面已删、计数写面停写（fsm.ts counters/redisp-blowout 段摘）、读者同批摘
  // （queue.ts autofix 分支 / routes depsFor）。本声明只为**存量残键解析容忍**保留
  // （queue 同款）：键位留 dict 原位 = 段 memo 键序与存量字节一致（store-write-validate
  // 首存快径合同），坏值 fail-closed 照旧；⛔ 生产写面永不再置位。
  attempts: z.object({ redisp: z.number().default(0), autofix: z.number().default(0) }),
  // `history` 出型不出 schema（fsm-carrier-split-1214 S3 · 裁定丙）：TaskRecord 类型面
  // 已删（读口 = `historyOf`），本声明只为 ① 存量 6695 行数据解析透传（⛔ 裁定丙
  // 不删数据；转未知键会被 merge 挪到键尾 → 段 memo 键序与存量字节错位 → 首存快径
  // 失效全量重验，queue 同款实测）② 写面只留行级三灯（`ROW_LIGHT_EVENTS`）时新条目
  // 照常校验、坏值 fail-closed。`default([])` = 新记录缺键注入空数组（键位固定 =
  // 键序合同不破）。⛔ 过程事件（其余 E* / 伪事件）写面已停。
  history: z.array(HistorySchema).default([]),
  // ARCHIVE-HELD 押后意图（archive-held-race-1214）：可选、真缺位 —— schemastery
  // 裸数组缺键会注入 []（3.18 实测），必须 `.default(undefined)` 才保住「解析层
  // 不改写老账」：否则冷读 memo 键的是无键 raw、save 校验的是带注键对象，首笔
  // save 全账 revalidate（store-write-validate-1211 实证会红）。在位则逐条
  // fail-closed 校验形状；null 透传由消费侧 Array.isArray / ?? [] 兜。
  // 类型面 `default(value: T)` 不收 undefined（schemastery index.d.ts），`as never`
  // 只过编译；运行面 default(undefined) = 真缺位（3.18 实证，见上）。
  heldArchive: z.array(z.object({ sessionId: z.string(), at: z.string() })).default(undefined as never),
})

const ScopeSchema = z.object({
  intent: z.string().default(''),
  prio: z.union([z.const('red'), z.const('yellow')]),
  wake: z.union([z.const('quota-first'), z.const('prereq-first')]),
  declaredAt: z.string(),
})

/**
 * Nameable output shape of the file schema — an explicit annotation keeps
 * declaration emit portable (TS2883: the inferred type would otherwise name
 * cosmokit's `Dict` through the dict schema).
 */
export interface FsmFileShape {
  version: 1
  scopes: Record<string, ScopeDecl>
  tasks: Record<string, TaskRecordWithHistory>
}

/** Schema-level parse (structure + enum domains). Throws on violation. */
export const FsmFileSchema: z<FsmFileShape> = z.object({
  version: z.const(1),
  scopes: z.dict(ScopeSchema, z.string()).default({}),
  tasks: z.dict(RecordSchema, z.string()).default({}),
  // 分期 3：A案会话档位键（顶层）已退役 —— schema 不再声明。老账遗留键由
  // schemastery 按未知键透传（实测），启动迁移读它、清它（见 freeze-side）。
}) as z<FsmFileShape>

/** Structural narrowing shared by both parse entry points. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Semantic checks first (loud, specific messages), then the structural
 * schema: a record must live under its own taskRef key, its state must be
 * one of the six, and history events must be E1, E3–E22 (plus rebind marks
 * and retired E2 — read-face tolerance, see `RETIRED_EVENTS`). The structural layer
 * is permissive about missing keys (schemastery object semantics), so this
 * layer carries the invariants the machine depends on.
 *
 * This layer is **shared verbatim** by `parseFsmFile` and
 * `parseFsmFileSegmented` (fsm-write-validate-1211) — the two entry points
 * must never disagree about what fail-closed means.
 * @param raw - a document already narrowed to a non-array object.
 * @throws Error when a key/state/event invariant is violated.
 */
function checkTaskSemantics(raw: Record<string, unknown>): void {
  const tasks = raw.tasks
  if (isRecord(tasks)) {
    for (const [key, value] of Object.entries(tasks)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`task-fsm-state: task "${key}" is not an object`)
      }
      const record = value as { taskRef?: unknown; state?: unknown; history?: unknown }
      if (record.taskRef !== key) {
        throw new Error(`task-fsm-state: task "${key}" holds taskRef "${String(record.taskRef)}" (key/record mismatch)`)
      }
      if (typeof record.state !== 'string' || !STATES.includes(record.state as State)) {
        throw new Error(`task-fsm-state: task "${key}" has unknown state "${String(record.state)}"`)
      }
      if (Array.isArray(record.history)) {
        for (const entry of record.history) {
          const event = (entry as { event?: unknown } | null)?.event
          const known = typeof event === 'string'
            && ((EVENTS as readonly string[]).includes(event)
              || (REBIND_EVENTS as readonly string[]).includes(event)
              || (ATTACH_EVENTS as readonly string[]).includes(event)
              || (TAKEOVER_EVENTS as readonly string[]).includes(event)
              || (RETIRED_EVENTS as readonly string[]).includes(event))
          if (!known) {
            throw new Error(`task-fsm-state: task "${key}" history holds unknown event "${String(event)}"`)
          }
        }
      }
    }
  }
}

/**
 * The authoritative full-document parse: loud semantic layer, then one
 * recursive `FsmFileSchema` walk over the whole ledger.
 * @param raw - unknown JSON value.
 * @returns the validated file.
 * @throws Error / ValidationError when checks fail.
 */
export function parseFsmFile(raw: unknown): FsmFile {
  if (!isRecord(raw)) {
    throw new Error('task-fsm-state: document must be an object')
  }
  checkTaskSemantics(raw)
  // Input cast: the schema still validates every field at runtime (its call
  // signature is the nameable FsmFileShape for declaration-emit portability).
  return FsmFileSchema(raw as unknown as FsmFileShape) as FsmFile
}

/** One memoized segment: the exact input it was validated from. */
interface SegmentEntry<T> {
  /** `JSON.stringify` of the raw segment as last validated through its schema. */
  id: string
  /** The schema-normalized value for exactly that input. */
  value: T
}

/**
 * Per-segment validation memo for the **write path** (fsm-write-validate-1211).
 *
 * The write path re-validates the whole ledger on every `save()` — on the
 * production document (965 kB / ~283 tasks) that recursive schemastery walk
 * measured **2983–3045 ms median** (2026-12-11, `.tmp/bench-write.ts`) and was
 * what the event-loop sampler kept catching as a ≥2000 ms dump. Almost none of
 * the document changes on a transition (one record, one history append), so the
 * memo keeps the previous generation's *normalized* result per task key / scope
 * key and re-runs the schema only for the segments whose **content** changed.
 *
 * Keys are the document's own keys (`taskRef` / scope name), the identity is
 * the segment's canonical JSON — so two different keys holding identical bytes
 * still get their own object (no aliasing to mutate through), and a hit is
 * exactly "this input validated to this output last time".
 *
 * The memo is **rebuilt on every successful parse** (fresh maps, carried-over
 * values), so it is bounded by the current document and can never accumulate
 * stale segments. Failures never reach it: the maps are assigned only after
 * every segment validated.
 *
 * ⛔ This is *not* `ce7543517`'s file-fingerprint memo — that one keyed on
 * dev/ino/size/mtimeNs/birthtimeNs and `save()`'s temp+rename changed the inode
 * every write, so it never hit. This one keys on **content** and is fed by the
 * write itself; there is no filesystem stat in the loop.
 */
export interface FsmSegmentMemo {
  tasks: Map<string, SegmentEntry<TaskRecordWithHistory>>
  scopes: Map<string, SegmentEntry<ScopeDecl>>
  /** Machine-checkable engagement counters (observability only). */
  stats: { fast: number; fallback: number; revalidated: number }
}

/** A fresh, empty segment memo. */
export function createFsmSegmentMemo(): FsmSegmentMemo {
  return { tasks: new Map(), scopes: new Map(), stats: { fast: 0, fallback: 0, revalidated: 0 } }
}

// Schemastery schemas are callable; the object/dict wrappers type their input
// as the output shape, which the write path cannot promise before validating.
const validateRecord = RecordSchema as unknown as (value: unknown) => TaskRecordWithHistory
const validateScope = ScopeSchema as unknown as (value: unknown) => ScopeDecl

/** `__proto__` would hit the setter on `Object.prototype` instead of becoming a key. */
const UNSAFE_KEY = '__proto__'

/**
 * The segmented walk itself — same loud semantic layer, same per-segment
 * schemas, but each record/scope is validated only when its content is not
 * already memoized. Reproduces `FsmFileSchema`'s top-level shape by hand:
 * `z.const(1)` on `version`, `z.dict(...).default({})` on `scopes`/`tasks`,
 * unknown top-level keys passed through untouched (the retired gear key must
 * stay readable — see the schema-retirement specs).
 * @param raw - unknown JSON value.
 * @param memo - segment memo to read from and (on success) replace.
 * @returns the validated file.
 * @throws on any violation — the caller falls back to the full walk.
 */
function segmentParse(raw: unknown, memo: FsmSegmentMemo): FsmFile {
  if (!isRecord(raw)) {
    throw new Error('task-fsm-state: document must be an object')
  }
  // `z.const(1)`: a missing or non-1 version is not ours to interpret.
  if (raw.version !== 1) {
    throw new Error(`task-fsm-state: version must be 1 (got ${String(raw.version)})`)
  }
  const scopesRaw = raw.scopes === undefined ? {} : raw.scopes
  const tasksRaw = raw.tasks === undefined ? {} : raw.tasks
  if (!isRecord(scopesRaw)) throw new Error('task-fsm-state: scopes must be an object')
  if (!isRecord(tasksRaw)) throw new Error('task-fsm-state: tasks must be an object')

  // Same order as parseFsmFile: loud messages first, schema second.
  checkTaskSemantics(raw)

  const prevScopes = memo.scopes
  const prevTasks = memo.tasks
  const nextScopes = new Map<string, SegmentEntry<ScopeDecl>>()
  const nextTasks = new Map<string, SegmentEntry<TaskRecordWithHistory>>()
  const scopes: Record<string, ScopeDecl> = {}
  const tasks: Record<string, TaskRecordWithHistory> = {}
  let revalidated = 0

  for (const [key, value] of Object.entries(scopesRaw)) {
    if (key === UNSAFE_KEY) throw new Error('task-fsm-state: unsupported scope key')
    const id = JSON.stringify(value)
    const hit = prevScopes.get(key)
    const entry = hit !== undefined && hit.id === id
      ? hit
      : (revalidated += 1, { id, value: validateScope(value) })
    nextScopes.set(key, entry)
    scopes[key] = entry.value
  }
  for (const [key, value] of Object.entries(tasksRaw)) {
    if (key === UNSAFE_KEY) throw new Error('task-fsm-state: unsupported task key')
    const id = JSON.stringify(value)
    const hit = prevTasks.get(key)
    const entry = hit !== undefined && hit.id === id
      ? hit
      : (revalidated += 1, { id, value: validateRecord(value) })
    nextTasks.set(key, entry)
    tasks[key] = entry.value
  }

  // Unknown top-level keys pass through untouched (the retired gear key and
  // any other legacy residue the boot migration still reads).
  const out: Record<string, unknown> = { version: 1, scopes, tasks }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'version' || key === 'scopes' || key === 'tasks') continue
    if (key === UNSAFE_KEY) throw new Error('task-fsm-state: unsupported top-level key')
    out[key] = value
  }

  // Publish only once everything validated: a throw anywhere above leaves the
  // previous generation intact (fail-closed never caches a partial result).
  memo.scopes = nextScopes
  memo.tasks = nextTasks
  memo.stats.revalidated += revalidated
  return out as unknown as FsmFile
}

/**
 * Write-path parse: the segmented walk, falling back to the authoritative
 * full `parseFsmFile` whenever it cannot answer.
 *
 * The fallback is what keeps this strictly no worse than before:
 * a genuine schema violation reproduces the **exact same throw** from the full
 * walk (same message, fail-closed, on-disk ledger untouched), and anything the
 * segmented walk cannot express is answered by the full walk instead of being
 * guessed. The dangerous direction — the segmented walk accepting something the
 * full walk would reject — is ruled out by construction: it runs the same
 * semantic layer and the same `RecordSchema` / `ScopeSchema` per segment, and
 * by the equivalence specs in `tests/store-write-validate.spec.ts`.
 *
 * `memo.stats.fast` / `.fallback` make "did the reduction actually engage"
 * machine-checkable rather than a claim.
 * @param raw - unknown JSON value (typically `JSON.parse` of the bytes to write).
 * @param memo - segment memo owned by one store instance.
 * @returns the validated file; **the task/scope objects inside it are memo
 *   owned** — treat the result as immutable (every caller clones before use).
 * @throws exactly what `parseFsmFile` would throw for the same input.
 */
export function parseFsmFileSegmented(raw: unknown, memo: FsmSegmentMemo): FsmFile {
  try {
    const file = segmentParse(raw, memo)
    memo.stats.fast += 1
    return file
  } catch {
    memo.stats.fallback += 1
    return parseFsmFile(raw)
  }
}

/**
 * An empty file document (store creation default).
 * @returns `{ version: 1, scopes: {}, tasks: {} }`.
 */
export function emptyFsmFile(): FsmFile {
  return { version: 1, scopes: {}, tasks: {} }
}
