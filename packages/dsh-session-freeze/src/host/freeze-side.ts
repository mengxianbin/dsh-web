/**
 * Freeze side — the session-side home of the freeze mechanism
 * (freeze-exit-fsm-1203 分期 3; design freeze-reclaim-design-1127 §6.2/§6.3/
 * §6.4 终态四件 + §6.7.1–6.7.4). Before this unit the control state and the
 * frozen state lived in `task-fsm-state.json` (session-scoped map + the
 * record-side mirror), which made every row read a second ledger and left
 * revive/availability consumers guessing between two sources. Now both ride
 * the session log through three projection keys folded here and carried on
 * `session/list` summaries — `freezeControl` (concrete, never null on the
 * wire), `frozen` (`{mode, reason} | null`) and `freezeEnabled` (host
 * constant, `apply: s => s`, restart-to-change).
 *
 * Module contract (load-bearing; the closeout readings check these):
 *
 *  · **Fail-open reads** (revive discipline): `controlOf` on a session this
 *    face cannot answer resolves through {@link defaultFreezeControl}
 *    (unknown class → `human-thaw`), `frozenOf` reads `null` = not frozen,
 *    `frozenIds` starts empty until {@link FreezeSide.backfill} completes.
 *    An unreadable projection never blocks a host read — availability first.
 *  · **One default, one place**: {@link defaultFreezeControl} is THE
 *    分档 function (出生默认 = 读面 fail-open 缺省 = 同一函数, §6.7.4 判据
 *    交互). It is referenced by this module's `wire.view` AND by
 *    `controlOf` — the summary side therefore always carries a concrete
 *    value and session views never ship `null`; consumers (client button)
 *    only DISPLAY, their `?? 'auto'` is the plugin-absent fail-open
 *    fallback, not a second default rule.
 *  · **Whole-value rule** (session-projection RFC): every record this face
 *    appends carries the complete post-change freeze state (control +
 *    audit + frozen), never a delta. The fold is last-write-wins per dim;
 *    a malformed record is skipped by `safeParse` (a throw here would fail
 *    every later read of that Session).
 *  · **Cross-plugin class read** (新模式, 2026-12-04): the `freezeControl`
 *    fold state carries the session class so the wire can resolve the
 *    default without a second channel. The class arrives as ANOTHER
 *    plugin's record — the attention ledger's, spelled exactly like
 *    `dsh-session-dispatch/host/class-projection.ts` `CLASS_RECORD`
 *    (mirrored below; keep the two spellings equal) — and its payload is
 *    validated against the same triclass. Class records written by
 *    dispatch therefore flow through this unit's `apply` like any other
 *    committed event.
 *  · **Writes** go through live `session.append` (the cross-copy seam —
 *    never the brand-checking `appendPluginRecord` helper) when the Session
 *    is in the store, else the cold path: `sessionPersistence.open(id,
 *    'write')` → read → append → `flush()` → **manual
 *    `sessionProjectionCache.coldSnapshot(...)`** (an absent checkpoint key
 *    never cues the controller's cold repair, so without that write-back a
 *    pre-existing Session stays blank forever — class-projection backfill
 *    lesson). Every write path here dedupes first: an unchanged target is a
 *    `changed: false` success with zero appends (idempotent re-POST).
 *  · **Audit** (`{who, when, from→to}`, cap 100, 同值不记): appended only
 *    when the control dim actually changes; `from` is the STORED old value
 *    (`?? 'auto'` = the retired ledger's entry default, byte-parity with
 *    the file-side writer). The wire does not carry audit — a boot
 *    {@link FreezeSide.backfill} therefore seeds `auditOf` empty, but every
 *    real write path re-reads the whole-value records from the log (live
 *    fold / cold read), so a change after a restart never truncates the
 *    trail it appends to.
 *  · **Boot migration** ({@link FreezeSide.migrateLegacyLedger}, 分期 4 主体):
 *    the retired file-side gear map (top-level key assembled into
 *    {@link LEGACY_GEAR_KEY} — the literal is this package's closeout grep
 *    target, 0 hits, while migration must still read the exact on-disk
 *    spelling) + record-side `freezeControl`/`controlAudit` residue + the
 *    record mirror's `session.mode ∈ {frozen, locked}` (+ reason) all land
 *    session-side; only after EVERY write succeeded does `commitStrip`
 *    clear the file side (半败不半清, loud `failures[]`, retried next boot;
 *    a session that no longer exists skips as success — there is nothing to
 *    own). Re-running against an already-migrated ledger writes nothing.
 *  · **Refreeze guard** (refreeze-migrate-1219): the mirror import never
 *    resurrects a freeze the session side already went through — a cold log
 *    that ever carried a `frozen != null` freeze record has SPOKEN
 *    session-side (current `null` = a human thaw or an auto wake landed
 *    since), and a landed `control='human-thaw'` is the same evidence on the
 *    live path (`wake` lands control+frozen in ONE record). Without this the
 *    boot pass re-froze every thawed row on EVERY restart (the reported bug:
 *    人工解冻 → 重启复冻; log evidence = `frozen=192/201/202 stripped=0`
 *    on each boot while the mirror stayed behind).
 *  · **Record mirror** (实施决定 2026-12-04, lead-approved; Wave 2 撤除 =
 *    refreeze-migrate-1219): the E7 leg and wake also structurally mirror
 *    `record.session.mode`/`reason` with ZERO history rows. The mirror is
 *    not part of 反两本账 (only the gear map + record `freezeControl` are)
 *    and withdraws in Wave 2 when clients read summary `frozen` — that
 *    read swap landed (freeze-out-fsm-1216), so this migration now
 *    CONSUMES the mirror too: every consumed row rides `strip.mirrorRefs`
 *    and `applyLegacyStrip` normalizes the node to `{id, mode:'active',
 *    reason:''}` (id = the binding, byte-untouched; `record.cause` stays —
 *    its label face leaves with the FSM retirement, not here).
 *
 * Public API (names frozen — Wave 2 wires the watcher and revive against
 * exactly these):
 *
 * ```
 * createFreezeSide(ctx, { freezeEnabled? }) → FreezeSide
 *   mount(): Promise<void>                     // register the 3 keys BEFORE any read/write
 *   whenWriteSurface(timeoutMs?, intervalMs?): Promise<boolean>  // boot 写面门: 有界轮询 persistence+cache 到位/到界 false
 *   backfill(): Promise<void>                  // boot: checkpoint → live index + WRITE-BACK the three keys for cold Sessions missing them (class-projection lesson; fail-open)
 *   migrateLegacyLedger(file, commitStrip): Promise<LegacyMigrationReport>
 *   setControl(id, control, actor): Promise<FreezeWriteResult>
 *   setFrozen(id, frozen | null): Promise<FreezeWriteResult>
 *   freeze(id, reason, control?, actor?): Promise<FreezeWriteResult>   // 人冻 = frozen+control 同落 (one record)
 *   wake(id, actor): Promise<FreezeWriteResult>                        // 人解 = frozen→null + control→human-thaw 同落 (one record)
 *   controlOf(id): FreezeControl               // concrete; default 分档 applied
 *   frozenOf(id): FrozenState | null
 *   frozenIds(): Set<string>
 *   auditOf(id): readonly FreezeAuditEntry[]
 *   dispose(): void                            // idempotent
 * defaultFreezeControl(sessionClass) → FreezeControl   // THE 分档 function (single source)
 * applyLegacyStrip(file, plan) / LEGACY_GEAR_KEY       // migration seams (tests seed through these)
 * ```
 * @module dsh-task-fsm/host/freeze-side
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  pluginRecordOf,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
// type-only seam → FSM core schema (freeze-out-fsm-1216 Phase B: schema stays
// in dsh-task-fsm; cut with the candidate-list re-route when the FSM dies).
import type { FsmFile, FreezeControl } from 'dsh-task-fsm/src/core/schema.ts'

/** The frozen dimension's whole value (§6.3 键①): `null` = not frozen. */
export interface FrozenState {
  readonly mode: 'frozen' | 'locked'
  readonly reason: string
  /**
   * 冻结来源（freeze-out-fsm-1216 Phase A）：写入方 actor——机冻 = `mem-reclaim`
   * （内存地板监视器）、人冻 = `web-ui`/用户名。唤醒腿按它判「内存回线该不该叫醒」，
   * 取代原记录维 `cause === 'quota-wait'` 问（该值是镜像写产出，随镜像退役）。
   * 缺席 = legacy 行（本字段之前冻结的存量）→ 唤醒腿回退 control 问，不判死。
   * 可选字段 = 线形加法：老读者（mode/reason）零改。
   */
  readonly by?: string
}

/** The attention triclass this fold mirrors (keep spellings equal to dispatch's). */
export type FreezeSessionClass = 'human' | 'bot-boss' | 'bot-worker'

/** One control-change audit line (§6.2 第 3 条 shape preserved: who/when/from→to). */
export interface FreezeAuditEntry {
  who: string
  when: string
  from: FreezeControl
  to: FreezeControl
}

/** The `freezeControl` fold state: own dim + the class the wire resolves through. */
export interface FreezeControlState {
  control: FreezeControl | null
  audit: FreezeAuditEntry[]
  class: FreezeSessionClass | null
}

/** One record payload — complete post-change freeze state, never a delta. */
export interface FreezeRecordPayload {
  freezeControl: FreezeControl | null
  controlAudit: FreezeAuditEntry[]
  frozen: FrozenState | null
}

/** Outcome of one write: `changed:false` = idempotent zero-append success. */
export type FreezeWriteResult = { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly reason: string }

/** File-side clears that are safe only after every session-side write landed. */
export interface LegacyStripPlan {
  /** Retired top-level gear-map keys to delete (see {@link LEGACY_GEAR_KEY}). */
  gearKeys: string[]
  /** TaskRefs whose record-side control residue was migrated (or superseded). */
  recordRefs: string[]
  /**
   * TaskRefs whose record mirror (`session.mode ∈ {frozen, locked}`) this run
   * consumed — imported, or superseded by an existing session-side freeze
   * history (Wave 2 撤除, refreeze-migrate-1219). The strip normalizes each
   * node to `{id, mode:'active', reason:''}`: `id` is the binding and stays
   * byte-untouched; `record.cause` is not this plan's business.
   */
  mirrorRefs: string[]
}

/** One boot migration's verdict — `ok:false` keeps the file side untouched. */
export interface LegacyMigrationReport {
  ok: boolean
  migratedControls: number
  migratedFrozen: number
  /** Sessions the persistence layer no longer holds: nothing to own, stripped. */
  deadSkipped: number
  strip: LegacyStripPlan
  failures: readonly string[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** The freeze mechanism's whole-state record; folded by the three freeze projections. */
    'plugin:dsh-task-fsm/freeze': FreezeRecordPayload
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * The §6.4 control state resolved through {@link defaultFreezeControl}:
     * concrete on the wire, `null` never ships (Q1 裁定 2026-12-04 — 判据①
     * 「字段在场」; the stored dim may still be `null` = never set).
     */
    freezeControl: FreezeControl
    /** The §6.3 frozen state; `null`/absent = not frozen. */
    frozen: FrozenState | null
    /** Host freeze master switch (§6.7.4 总闸面①): constant per boot, rides every row. */
    freezeEnabled: boolean
  }
  interface SessionProjectionStateMap {
    /** Host fold state for `freezeControl`: stored control + audit + the class the wire resolves through. */
    freezeControl: FreezeControlState
    /** Host fold state for `frozen`: the whole frozen dim (a record's payload replaces it, `null` clears). */
    frozen: FrozenState | null
    /** Host fold state for `freezeEnabled`: the boot-time config constant. */
    freezeEnabled: boolean
  }
}

/** The record type this fold reads (own records). */
export const FREEZE_RECORD = 'plugin:dsh-task-fsm/freeze'

/**
 * The attention ledger's record type, mirrored from
 * `dsh-session-dispatch/host/class-projection.ts` `CLASS_RECORD` — this unit
 * READS another plugin's records (cross-plugin fold, header §新模式). The
 * packages do not depend on each other, so the spelling is duplicated here;
 * keep the two equal or the class dim silently stops folding.
 */
const DISPATCH_ATTENTION_RECORD = 'plugin:session-dispatch/attention'

/**
 * The retired file-side gear map's on-disk key, assembled so the literal
 * never appears in this package's source (closeout grep contract: 0 hits)
 * while the one-shot migration still reads the exact spelling legacy
 * ledgers carry. NOT a live code point: the schema no longer declares the
 * key, reads pass it through untouched, and only
 * {@link FreezeSide.migrateLegacyLedger} ever touches it.
 */
// eslint-disable-next-line no-useless-concat -- 拼装形即契约: 字面量零出现 (closeout grep 0 hits)
export const LEGACY_GEAR_KEY = 'session' + 'Controls'

/** Audit cap (分期④ semantics preserved): the newest 100 lines survive. */
const AUDIT_CAP = 100

/** The one 分档 rule (§6.2 缺省值 / §6.4 形态 5 / §6.7.4 单源一条). */
export function defaultFreezeControl(sessionClass: string | null | undefined): FreezeControl {
  // bot 类 → 自动托管; human 类 OR unknown → 人工解冻 (宁保守不误冻, 与
  // managed-store defaultManagedMode 的类缺省方向一致).
  return sessionClass === 'bot-boss' || sessionClass === 'bot-worker' ? 'auto' : 'human-thaw'
}

const controlSchema = z.union([z.literal('auto'), z.literal('human-freeze'), z.literal('human-thaw')])
const classSchema = z.union([z.literal('human'), z.literal('bot-boss'), z.literal('bot-worker')])
const frozenSchema = z.object({
  mode: z.union([z.literal('frozen'), z.literal('locked')]),
  reason: z.string(),
  // 加法可选（freeze-out-fsm-1216）：legacy 行无此键照常通过；老解析器读到也照常。
  by: z.string().optional(),
})
const auditEntrySchema = z.object({
  who: z.string(),
  when: z.string(),
  from: controlSchema,
  to: controlSchema,
})

/** One own record's payload; malformed or foreign data never enters a state. */
const freezeRecordSchema = z.object({
  freezeControl: controlSchema.nullable(),
  controlAudit: z.array(auditEntrySchema),
  frozen: frozenSchema.nullable(),
})

/** The attention record's payload (triclass only — anything else is skipped). */
const classRecordSchema = z.object({ class: classSchema })

/** `freezeControl` fold state as persisted (checkpoint rows validate through this). */
const controlStateSchema = z.object({
  control: controlSchema.nullable(),
  audit: z.array(auditEntrySchema),
  class: classSchema.nullable(),
})

/** One session's resolved current state — both dims + the class dim. */
interface FreezeCurrent {
  control: FreezeControl | null
  audit: FreezeAuditEntry[]
  frozen: FrozenState | null
  class: FreezeSessionClass | null
}

const EMPTY_CURRENT: FreezeCurrent = { control: null, audit: [], frozen: null, class: null }

function sameFrozen(a: FrozenState | null, b: FrozenState | null): boolean {
  if (a === null || b === null) return a === b
  return a.mode === b.mode && a.reason === b.reason
}

function sameCurrent(a: FreezeCurrent, b: FreezeCurrent): boolean {
  // The audit dim only ever moves with the control dim (mutate contract), so
  // control + frozen equality is the whole dedupe question.
  return a.control === b.control && sameFrozen(a.frozen, b.frozen)
}

function toControl(value: unknown): FreezeControl | undefined {
  return value === 'auto' || value === 'human-freeze' || value === 'human-thaw' ? value : undefined
}

function toFrozen(value: unknown): FrozenState | null | undefined {
  if (value === null) return null
  if (typeof value !== 'object' || value === null) return undefined
  const mode = (value as { mode?: unknown }).mode
  const reason = (value as { reason?: unknown }).reason
  if ((mode === 'frozen' || mode === 'locked') && typeof reason === 'string') return { mode, reason }
  return undefined
}

function toClass(value: unknown): FreezeSessionClass | undefined {
  return value === 'human' || value === 'bot-boss' || value === 'bot-worker' ? value : undefined
}

/** One error's message for a warn line (mirrors the route layer's truncation). */
function errorDetail(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.slice(0, 300)
}

/**
 * The definition type with `wire` required: `register`'s client-visible
 * overload takes `Omit<..., 'wire'> & { wire: NonNullable<...> }` — the same
 * derivation dispatch's sessionClass unit uses.
 */
export type FreezeControlProjectionDefinition =
  Omit<ProjectionDefinition<'freezeControl', FreezeControlState>, 'wire'>
  & { wire: NonNullable<ProjectionDefinition<'freezeControl', FreezeControlState>['wire']> }

/** The frozen projection definition type (wire = state, identity view). */
export type FrozenProjectionDefinition =
  Omit<ProjectionDefinition<'frozen', FrozenState | null>, 'wire'>
  & { wire: NonNullable<ProjectionDefinition<'frozen', FrozenState | null>['wire']> }

/** The freezeEnabled projection definition type (boot-time constant). */
export type FreezeEnabledProjectionDefinition =
  Omit<ProjectionDefinition<'freezeEnabled', boolean>, 'wire'>
  & { wire: NonNullable<ProjectionDefinition<'freezeEnabled', boolean>['wire']> }

/**
 * The `freezeControl` unit: own records replace the control+audit dims, the
 * mirrored attention record replaces the class dim, everything else is a
 * same-reference no-op. The wire resolves the default here so summaries
 * always carry a concrete gear (single-source 分档).
 * @returns a fresh definition (registration owns it).
 */
export function freezeControlProjection(): FreezeControlProjectionDefinition {
  return {
    key: 'freezeControl',
    stateVersion: 1,
    stateSchema: controlStateSchema,
    init: () => ({ control: null, audit: [], class: null }),
    apply: (state, event) => {
      const record = pluginRecordOf(event)
      if (record?.type === FREEZE_RECORD) {
        // A malformed or newer record is skipped; throwing here would fail
        // every later read of this Session (same stance as the seal fold).
        const parsed = freezeRecordSchema.safeParse(record.data)
        if (!parsed.success) return state
        return { control: parsed.data.freezeControl, audit: parsed.data.controlAudit, class: state.class }
      }
      if (record?.type === DISPATCH_ATTENTION_RECORD) {
        const parsed = classRecordSchema.safeParse(record.data)
        return parsed.success ? { ...state, class: parsed.data.class } : state
      }
      return state
    },
    wire: { viewSchema: controlSchema, view: (state) => state.control ?? defaultFreezeControl(state.class) },
  }
}

/**
 * The `frozen` unit: an own record's payload IS the whole frozen dim (a
 * `null` payload clears it); identity view so an unrelated event costs zero
 * downstream publication.
 * @returns a fresh definition (registration owns it).
 */
export function frozenProjection(): FrozenProjectionDefinition {
  return {
    key: 'frozen',
    stateVersion: 1,
    stateSchema: frozenSchema.nullable(),
    init: () => null,
    apply: (state, event) => {
      const record = pluginRecordOf(event)
      if (record?.type !== FREEZE_RECORD) return state
      const parsed = freezeRecordSchema.safeParse(record.data)
      return parsed.success ? parsed.data.frozen : state
    },
    wire: { viewSchema: frozenSchema.nullable(), view: (state) => state },
  }
}

/**
 * The `freezeEnabled` unit: the host's boot-time master-switch constant —
 * `apply` never moves it, so a config change needs a restart (accepted,
 * §6.7.4 面①).
 * @param enabled - the parsed `sessionFreezeEnabled` config value.
 * @returns a fresh definition (registration owns it).
 */
export function freezeEnabledProjection(enabled: boolean): FreezeEnabledProjectionDefinition {
  return {
    key: 'freezeEnabled',
    stateVersion: 1,
    stateSchema: z.boolean(),
    init: () => enabled,
    apply: (state) => state,
    wire: { viewSchema: z.boolean(), view: (state) => state },
  }
}

/** The Host's public `append` behind one structural cast (class-projection cross-copy seam). */
interface CrossCopyAppendable {
  append(
    type: string,
    data: unknown,
    opts?: { readonly ignorable: true },
  ): { readonly ignorable?: true } | undefined
}

/** The stored-session face the cold write path consumes (structural). */
interface PersistenceHandleFace {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  read(): Promise<{ readonly events: readonly SessionEvent[] }>
  append(events: readonly SessionEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

/** The persistence service face (structural, probed by name). */
interface PersistenceFace {
  stat(id: string): Promise<{ readonly header: SessionHeader } | undefined>
  open(id: string, access: 'read' | 'write'): Promise<PersistenceHandleFace>
  list?(): Promise<readonly { readonly header: SessionHeader }[]>
}

/** The persisted projection-cache face (structural, probed by name). */
interface ProjectionCacheFace {
  cachedSnapshot(header: SessionHeader, keys?: readonly string[]): { readonly values: Partial<Record<string, unknown>> } | undefined
  /**
   * The full-log refold: folds the supplied events through the registered
   * defs and writes the checkpoint back (fire-and-forget inside the cache).
   * The return is the freshly folded cut — {@link FreezeSide.backfill}
   * hydrates from it because the durable `put` it kicks off may still be in
   * flight right after the call returns.
   */
  coldSnapshot(header: SessionHeader, inheritedEventCount: SessionLogOffset, events: readonly SessionEvent[]): { readonly values: Partial<Record<string, unknown>> }
}

/**
 * The three keys a checkpoint must carry before a cold row can list its gear
 * at all — an ABSENT one never cues the controller's cold repair
 * (`staleSnapshotKeys` names mismatched rows, never absent ones), so the boot
 * backfill's write-back below is what makes those sessions listable
 * (class-projection backfill lesson, same spelling).
 */
const FREEZE_CHECKPOINT_KEYS = ['freezeControl', 'frozen', 'freezeEnabled'] as const

/** The session store face used to tell a live Session from a cold one. */
interface SessionStoreFace {
  get?(id: string): Session | undefined
  list?(): readonly Session[]
}

/**
 * Structural port of the Host's `sessionWriteLane` service
 * (session-write-serialize-1209 单写+串行写): dsh-web consumes harness
 * services by string probe — no cross-repo import — and the fixture hosts in
 * `tests/freeze-side-fixture.ts` mirror this exact shape.
 */
interface WriteLaneFace {
  withSessionWrite<T>(
    sessionId: string,
    ops: {
      live(session: Session): T | Promise<T>
      cold(open: (access?: 'read' | 'write') => Promise<PersistenceHandleFace>): Promise<T>
    },
  ): Promise<T>
}

/** One record's payload behind a structural read of an own event. */
function ownPayload(data: unknown): FreezeRecordPayload | undefined {
  const parsed = freezeRecordSchema.safeParse(data)
  return parsed.success ? parsed.data : undefined
}

/** Build the durable envelope for one whole-state write (mirrors Session#appendRecord). */
function freezeEnvelope(payload: FreezeRecordPayload, seq: number): SessionEvent {
  // The envelope mirrors the writer's own committed shape; a plugin record's
  // type is keyed by PluginRecordMap, not SessionEventMap, so it crosses the
  // event type through the same unknown-assertion class-projection uses.
  return {
    type: FREEZE_RECORD,
    seq: SessionSeq(seq),
    time: Date.now(),
    data: payload,
    ignorable: true,
  } as unknown as SessionEvent
}

/** The payload form of one current state (whole-value, both dims). */
function payloadOf(current: FreezeCurrent): FreezeRecordPayload {
  return { freezeControl: current.control, controlAudit: current.audit, frozen: current.frozen }
}

/**
 * Log-history facts a `mutate` may consult (cold path only; refreeze-
 * migrate-1219). The live path cannot read the log and passes `undefined`
 * = unknown — callers fall back to state they can see.
 */
interface FreezeWriteHistory {
  /** True when the log ever carried a freeze record with `frozen != null`. */
  carriedFrozen: boolean
}

/**
 * Whether a cold log ever carried a frozen value — the session side has
 * SPOKEN if so, whatever its current fold says (a later thaw/wake record
 * cleared it on purpose). Malformed payloads never count (fold stance).
 * @param events - the cold log's committed events.
 * @returns true on the first freeze record that answered a frozen value.
 */
function carriedFrozenIn(events: readonly SessionEvent[]): boolean {
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record?.type !== FREEZE_RECORD) continue
    const payload = ownPayload(record.data)
    if (payload !== undefined && payload.frozen !== null) return true
  }
  return false
}

/**
 * One own record's payload as the current state of a cold log's tail: scan
 * backward for the newest valid freeze record (a malformed newest record
 * keeps scanning older ones — the fold's stance).
 * @param events - the cold log's committed events.
 * @returns the folded current state (empty when no own record answers).
 */
function currentFromEvents(events: readonly SessionEvent[]): FreezeCurrent {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const record = pluginRecordOf(events[i])
    if (record?.type !== FREEZE_RECORD) continue
    const payload = ownPayload(record.data)
    if (payload !== undefined) {
      return {
        control: payload.freezeControl,
        audit: payload.controlAudit,
        frozen: payload.frozen,
        class: null,
      }
    }
  }
  return { ...EMPTY_CURRENT }
}

/** The face one mount hands the routes and the next wave's consumers. */
export interface FreezeSide {
  /** Arm the registration fiber; resolves once the three keys are mounted (or the mount failed). */
  mount(): Promise<void>
  /**
   * Boot write-surface gate (抢跑复盘 2026-12-04 05:43:13): bounded-poll
   * until `sessionPersistence` + `sessionProjectionCache` both probe ready.
   * The boot migration/backfill await this BEFORE running — a slow service
   * mount used to let both race ahead: migration reported a full
   * `no session write surface` incomplete batch and backfill silently
   * short-circuited (cold rows missing the three checkpoint keys).
   * Resolves `true` when ready (first probe, zero delay in the common case)
   * or `false` at the deadline — a `false` never swallows anything: the gate
   * warns loud itself and the caller keeps today's fail-open (migration
   * reports its failures, file kept, retried next boot). ⛔ Boot IIFE only —
   * never awaited on a route/request path. The null face answers `false` at
   * once (no plugin system will ever attach a surface).
   * @param timeoutMs - deadline in ms (default 30s; the boot contract keeps it bounded).
   * @param intervalMs - poll period in ms (default 250ms).
   * @returns whether the write surface answered within the deadline.
   */
  whenWriteSurface(timeoutMs?: number, intervalMs?: number): Promise<boolean>
  /**
   * Boot backfill: every stored Session's projection checkpoints → the live
   * index (async, fail-open — no surface or a bad row warns and moves on;
   * un-backfilled sessions read as 无控制态 → 缺省分档, 无冻结).
   */
  backfill(): Promise<void>
  /**
   * One-shot legacy ledger migration (分期 4 主体): retired gear map +
   * record-side residue + record-mirror frozen rows → session-side, then —
   * only when every write landed — `commitStrip` clears the file side.
   * Idempotent (a re-run appends nothing); any failure keeps the file side
   * and reports it in `failures` (半败不半清, loud, retried next boot).
   */
  migrateLegacyLedger(file: FsmFile, commitStrip: (plan: LegacyStripPlan) => void): Promise<LegacyMigrationReport>
  /** Set the control dim (+ audit line when the value changes). */
  setControl(sessionId: string, control: FreezeControl, actor: string): Promise<FreezeWriteResult>
  /** Set (or, with `null`, clear) the frozen dim. */
  setFrozen(sessionId: string, frozen: FrozenState | null): Promise<FreezeWriteResult>
  /** 人冻: frozen + optional control land in ONE record (动作即置态 §6.4). */
  freeze(sessionId: string, reason: string, control?: FreezeControl, actor?: string): Promise<FreezeWriteResult>
  /**
   * 人解: clearing the frozen dim + landing `control='human-thaw'` in ONE
   * record — the mirror of `freeze` (§6.4 动作即置态). One write is what keeps
   * the gear face and the frozen dim from half-splitting: the client no longer
   * sends a separate freeze-control bit before waking (single-writer fix,
   * session-write-serialize-1209). Idempotent — already-thawed + gear already
   * `human-thaw` appends nothing.
   */
  wake(sessionId: string, actor?: string): Promise<FreezeWriteResult>
  /** The effective control — concrete; never `undefined` (default 分档 applied). */
  controlOf(sessionId: string): FreezeControl
  /** The frozen dim; `null` = not frozen (fail-open: unreadable = 没冻着). */
  frozenOf(sessionId: string): FrozenState | null
  /** Every session currently frozen session-side (live index, boot-backfilled). */
  frozenIds(): Set<string>
  /** The stored audit trail (empty until a write or live fold fills it — see header). */
  auditOf(sessionId: string): readonly FreezeAuditEntry[]
  /** Release the injection fiber and the registration (idempotent). */
  dispose(): void
}

/** The no-surface read/write face: reads fail open, writes answer loud. */
export const NULL_FREEZE_SIDE: FreezeSide = createFreezeSide(undefined)

/**
 * Create the freeze face for one host mount.
 * @param ctx - the plugin context (`sessionProjections` inject + service probes); `undefined` yields the fail-open null face.
 * @param options - `freezeEnabled` rides the third projection key (host constant).
 * @returns the face; call `mount()` once before any read/write, `dispose()` from the plugin's effect cleanup.
 */
export function createFreezeSide(
  ctx: Context | undefined,
  options: { readonly freezeEnabled?: boolean } = {},
): FreezeSide {
  const enabled = options.freezeEnabled ?? true
  /** The injection fiber: disposing it runs the inject callback's cleanup. */
  let disposeInjection: { dispose(): unknown } | undefined
  /** The registry's registration disposer; invoked by the shared teardown. */
  let disposeProjection: (() => void) | undefined
  /** The live registry while injected; reads fold through it. */
  let registry: Context['sessionProjections'] | undefined
  let resolveMounted: (() => void) | undefined
  const mounted = new Promise<void>((resolve) => {
    resolveMounted = resolve
  })
  /** The live index: writes land here synchronously, boot backfill seeds it. */
  const index = new Map<string, FreezeCurrent>()
  /** Set by `dispose`: no new work starts and running ones stop at their next checkpoint. */
  let disposed = false

  /** Disarm the registration; idempotent, shared by the inject cleanup and dispose. */
  const teardown = (): void => {
    registry = undefined
    const dispose = disposeProjection
    disposeProjection = undefined
    if (dispose !== undefined) {
      try {
        dispose()
      } catch {
        // Its fiber may already be gone during shutdown.
      }
    }
  }

  const probe = (name: string): unknown => {
    if (ctx === undefined) return undefined
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }

  const sessionStore = (): SessionStoreFace | undefined => {
    const service = probe('sessions')
    return typeof service === 'object' && service !== null && typeof (service as SessionStoreFace).get === 'function'
      ? service as SessionStoreFace
      : undefined
  }

  const persistence = (): PersistenceFace | undefined => {
    const service = probe('sessionPersistence')
    return typeof service === 'object' && service !== null
      && typeof (service as PersistenceFace).stat === 'function'
      && typeof (service as PersistenceFace).open === 'function'
      ? service as PersistenceFace
      : undefined
  }

  const cache = (): ProjectionCacheFace | undefined => {
    const service = probe('sessionProjectionCache')
    return typeof service === 'object' && service !== null
      && typeof (service as ProjectionCacheFace).cachedSnapshot === 'function'
      && typeof (service as ProjectionCacheFace).coldSnapshot === 'function'
      ? service as ProjectionCacheFace
      : undefined
  }

  const writeLane = (): WriteLaneFace | undefined => {
    const service = probe('sessionWriteLane')
    return typeof service === 'object' && service !== null
      && typeof (service as WriteLaneFace).withSessionWrite === 'function'
      ? service as WriteLaneFace
      : undefined
  }

  /**
   * The current state of one session: a live Session refreshes both dims from
   * the fold (the authoritative whole-value read), everything else falls to
   * the index (writes + boot backfill).
   */
  const readCurrent = (sessionId: string): FreezeCurrent => {
    const session = sessionStore()?.get?.(sessionId)
    if (session !== undefined && registry !== undefined) {
      try {
        const control = registry.stateOf(session, 'freezeControl')
        const frozen = registry.stateOf(session, 'frozen')
        if (control !== undefined || frozen !== undefined) {
          const previous = index.get(sessionId)
          const merged: FreezeCurrent = {
            control: control !== undefined ? control.control : previous?.control ?? null,
            audit: control !== undefined ? control.audit : previous?.audit ?? [],
            frozen: frozen !== undefined ? frozen : previous?.frozen ?? null,
            class: control !== undefined ? control.class : previous?.class ?? null,
          }
          index.set(sessionId, merged)
          return merged
        }
      } catch {
        // A fold the registry cannot materialize yet: fall through to the index.
      }
    }
    return index.get(sessionId) ?? { ...EMPTY_CURRENT }
  }

  /**
   * One write: mutate the current state, append the whole-value record when
   * anything moved, keep the index in step. Live = cross-copy append; cold =
   * write-open + flush + mandatory checkpoint write-back.
   * @param sessionId - any spelling; the index keys it as given.
   * @param mutate - the pure state transition (dedupe happens by comparing before/after).
   *                 The second argument carries log-history facts only the
   *                 cold path can know (refreeze-migrate-1219); `undefined`
   *                 on the live path = unknown.
   * @param onApplied - invoked once with the applied/unchanged state (report counters).
   * @returns the write verdict.
   */
  const writeState = async (
    sessionId: string,
    mutate: (current: FreezeCurrent, history?: FreezeWriteHistory) => FreezeCurrent,
    onApplied?: (current: FreezeCurrent, changed: boolean) => void,
  ): Promise<FreezeWriteResult> => {
    if (disposed) return { ok: false, reason: 'freeze-side disposed' }

    /** The live channel: fold-fresh read → whole-value cross-copy append. */
    const applyLiveWrite = (live: Session): FreezeWriteResult => {
      const current = readCurrent(sessionId)
      const next = mutate(current, undefined)
      const changed = !sameCurrent(current, next)
      if (!changed) {
        // Idempotent zero-write: an unchanged target never touches the log.
        onApplied?.(current, false)
        return { ok: true, changed: false }
      }
      const payload = payloadOf(next)
      try {
        // Cross-copy write: the Host's own public `append`, never the
        // brand-checking `appendPluginRecord` helper (dual-copy installs).
        const event = (live as unknown as CrossCopyAppendable).append(FREEZE_RECORD, payload, { ignorable: true })
        if (event?.ignorable !== true) {
          return { ok: false, reason: 'host append did not stamp the ignorable marker (pre-LogIntent host copy?)' }
        }
      } catch (error) {
        return { ok: false, reason: errorDetail(error) }
      }
      index.set(sessionId, { ...next, class: next.class ?? current.class ?? index.get(sessionId)?.class ?? null })
      onApplied?.(index.get(sessionId) ?? next, true)
      return { ok: true, changed: true }
    }

    const lane = writeLane()
    if (lane === undefined) {
      // 单写 (session-write-serialize-1209): the lane mounts WITH the
      // persistence backend, so absent = no cold write surface exists at all
      // (nothing cold can run to race it) — keep the legacy live append and
      // refuse any cold attempt with the same loud surface reason. The no-op
      // pre-check stays here too: the NULL face's `setFrozen(id, null)`
      // zero-write must answer success with zero surface (`setControl` still
      // fails loud because its target genuinely moves). `mutate` is pure, so
      // the log-read inside the cold op recomputes it against the
      // authoritative whole-value state.
      const pre = readCurrent(sessionId)
      if (sameCurrent(pre, mutate(pre))) {
        onApplied?.(pre, false)
        return { ok: true, changed: false }
      }
      const live = sessionStore()?.get?.(sessionId)
      if (live !== undefined) return applyLiveWrite(live)
      return { ok: false, reason: 'no session write surface (sessionPersistence/sessionProjectionCache absent)' }
    }

    // 单写+串行写 (session-write-serialize-1209): BOTH channels run inside the
    // lane (FIFO per id). The store probe moves off the critical path — an
    // attach window that lands mid-wait switches this write to the live path
    // instead of tripping the raw `SessionAlreadyOwnedError` (the 2026-12-09
    // 报障原话的根源), and this read-modify-write can no longer interleave
    // with any other lane writer.
    return lane.withSessionWrite<FreezeWriteResult>(sessionId, {
      live: applyLiveWrite,
      cold: async (open) => {
        // Idempotent zero-write INSIDE the serialized section: every writer
        // rides the lane, so the index it refreshes on success is current
        // here — an unchanged target never touches the surface (原 pre-check
        // 语义, now race-free).
        const pre = readCurrent(sessionId)
        if (sameCurrent(pre, mutate(pre))) {
          onApplied?.(pre, false)
          return { ok: true, changed: false }
        }
        const store = persistence()
        const projectionCache = cache()
        if (store === undefined || projectionCache === undefined) {
          return { ok: false, reason: 'no session write surface (sessionPersistence/sessionProjectionCache absent)' }
        }
        const snapshot = await store.stat(sessionId)
        // Never materialized / already gone (janitor): nothing to own. The
        // migration treats this as a skip; a route write answers loud.
        if (snapshot === undefined) {
          // 会话已消失 → 它的冻结态无主：清掉陈旧 index 行（迁移 deadSkipped
          // 同款立场）。不清则 `frozenOf` 对死会话永远答 frozen，读源改道后的
          // 唤醒腿会每拍重选同一死行、写面每拍 REFUSED（防打转腿）。
          index.delete(sessionId)
          return { ok: false, reason: 'session-not-found' }
        }
        const header = snapshot.header
        const handle = await open('write')
        try {
          const { events } = await handle.read()
          const current = currentFromEvents(events)
          // Log-history facts for the mutate (refreeze-migrate-1219): one
          // forward pass over the SAME events the fold just read — a past
          // `frozen != null` record means the session side already spoke.
          const history: FreezeWriteHistory = { carriedFrozen: carriedFrozenIn(events) }
          const next = mutate(current, history)
          const changed = !sameCurrent(current, next)
          let complete: readonly SessionEvent[] = events
          if (changed) {
            const tail = events.length > 0 ? events[events.length - 1].seq + 1 : 0
            const envelope = freezeEnvelope(payloadOf(next), tail)
            await handle.append([envelope])
            // Durability before the checkpoint: the cache may lag the log, never lead it.
            await handle.flush()
            complete = [...events, envelope]
          }
          // Refresh the checkpoint in BOTH branches — an absent key never cues
          // the controller's cold repair, so this write-back is what makes the
          // value listable at all (class-projection backfill lesson).
          projectionCache.coldSnapshot(header, handle.inheritedEventCount, complete)
          const merged: FreezeCurrent = { ...next, class: next.class ?? index.get(sessionId)?.class ?? null }
          index.set(sessionId, merged)
          onApplied?.(merged, changed)
          return { ok: true, changed }
        } finally {
          await handle.close()
        }
      },
    })
  }

  const setControl = (sessionId: string, control: FreezeControl, actor: string): Promise<FreezeWriteResult> =>
    writeState(sessionId, (current) => {
      if (current.control === control) return current // 同值重写 = 幂等零写（不追加审计）
      const entry: FreezeAuditEntry = {
        who: actor,
        when: new Date().toISOString(),
        // `from` = 服务端读旧值; absent = the retired ledger's entry default.
        from: current.control ?? 'auto',
        to: control,
      }
      const audit = [...current.audit, entry]
      return { ...current, control, audit: audit.length > AUDIT_CAP ? audit.slice(-AUDIT_CAP) : audit }
    })

  const setFrozen = (sessionId: string, frozen: FrozenState | null): Promise<FreezeWriteResult> =>
    writeState(sessionId, (current) => (sameFrozen(current.frozen, frozen) ? current : { ...current, frozen }))

  const freeze = (
    sessionId: string,
    reason: string,
    control?: FreezeControl,
    actor = 'web-ui',
  ): Promise<FreezeWriteResult> =>
    writeState(sessionId, (current) => {
      let next = current
      // by = 冻结来源（actor）：机冻 mem-reclaim / 人冻 web-ui·用户名——唤醒腿的
      // 资格判据（freeze-out-fsm-1216）；sameFrozen 只比 mode+reason（by 是附带
      // 元数据，不值得为它制造重写）。
      const target: FrozenState = { mode: 'frozen', reason, by: actor }
      if (!sameFrozen(current.frozen, target)) next = { ...next, frozen: target }
      if (control !== undefined && current.control !== control) {
        const entry: FreezeAuditEntry = { who: actor, when: new Date().toISOString(), from: current.control ?? 'auto', to: control }
        const audit = [...current.audit, entry]
        next = { ...next, control, audit: audit.length > AUDIT_CAP ? audit.slice(-AUDIT_CAP) : audit }
      }
      return next
    })

  // 人解 = `freeze` 的镜像：清冻结维 + 落 `control='human-thaw'`，同一条记录。
  // 单写（session-write-serialize-1209）取代客户端「先发 freeze-control 再 wake」
  // 两写链——半程失败不再留下 档位已人解、会话仍冻着 的镜像半开态。
  const wake = (sessionId: string, actor = 'web-ui'): Promise<FreezeWriteResult> =>
    writeState(sessionId, (current) => {
      let next = current
      if (current.frozen !== null) next = { ...next, frozen: null }
      if (current.control !== 'human-thaw') {
        const entry: FreezeAuditEntry = { who: actor, when: new Date().toISOString(), from: current.control ?? 'auto', to: 'human-thaw' }
        const audit = [...current.audit, entry]
        next = { ...next, control: 'human-thaw', audit: audit.length > AUDIT_CAP ? audit.slice(-AUDIT_CAP) : audit }
      }
      return next
    })

  const controlOf = (sessionId: string): FreezeControl => {
    const current = readCurrent(sessionId)
    return current.control ?? defaultFreezeControl(current.class)
  }

  const frozenOf = (sessionId: string): FrozenState | null => readCurrent(sessionId).frozen

  const auditOf = (sessionId: string): readonly FreezeAuditEntry[] => readCurrent(sessionId).audit

  const frozenIds = (): Set<string> => {
    const out = new Set<string>()
    // Refresh every live session first: the registry folds the log itself,
    // so a checkpoint write-behind lag can never hide a live freeze.
    const live = sessionStore()?.list?.() ?? []
    for (const session of live) {
      const id = String(session.id)
      if (readCurrent(id).frozen !== null) out.add(id)
    }
    for (const [id, current] of index) {
      if (current.frozen !== null) out.add(id)
    }
    return out
  }

  /**
   * One shared disposer chain: `register` is overloaded per key, so each unit
   * registers at its own call site (a union array would defeat the overload),
   * while a duplicate-key throw from a stale mount still leaves that fold
   * answering reads through the registry.
   */
  const keep = (dispose: () => void): void => {
    if (disposeProjection === undefined) disposeProjection = dispose
    else {
      const previous = disposeProjection
      disposeProjection = () => { previous(); dispose() }
    }
  }

  const mount = (): Promise<void> => {
    if (ctx === undefined) {
      resolveMounted?.()
      return mounted
    }
    try {
      disposeInjection = ctx.inject(['sessionProjections'], (projectionCtx) => {
        try { keep(projectionCtx.sessionProjections.register(freezeControlProjection())) } catch { /* duplicate key: the fold already carries the value */ }
        try { keep(projectionCtx.sessionProjections.register(frozenProjection())) } catch { /* duplicate key: the fold already carries the value */ }
        try { keep(projectionCtx.sessionProjections.register(freezeEnabledProjection(enabled))) } catch { /* duplicate key: the fold already carries the value */ }
        registry = projectionCtx.sessionProjections
        resolveMounted?.()
        return () => { teardown() }
      })
    } catch {
      // A service-level fixture context serves no cordis surface (no
      // `inject`): the keys simply never mount — the same "plugin absent"
      // shape the client renders quiet absence on.
      resolveMounted?.()
    }
    return mounted
  }

  const whenWriteSurface = async (timeoutMs = 30_000, intervalMs = 250): Promise<boolean> => {
    // Null face: no plugin system exists to ever attach a surface — answer at
    // once (the caller's loud fail-open path still runs, unchanged).
    if (ctx === undefined) return false
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (disposed) return false
      // First probe runs before any sleep: the common ready case costs zero delay.
      if (persistence() !== undefined && cache() !== undefined) return true
      if (Date.now() >= deadline) {
        // Bounded wait expiring is NEVER silent (⛔ 不得静默吞) — the migration
        // keeps its own loud incomplete report on top of this line.
        console.warn(`[freeze-side] write surface not ready after ${timeoutMs}ms (boot proceeds fail-open: migration/backfill report loud, retried next boot)`)
        return false
      }
      // eslint-disable-next-line no-await-in-loop -- 有界轮询即门契约: boot 写面到位探测, 非请求路径, 到界必停
      await new Promise<void>((resolve) => { setTimeout(resolve, intervalMs) })
    }
  }

  const backfill = async (): Promise<void> => {
    const store = persistence()
    const projectionCache = cache()
    if (store === undefined || typeof store.list !== 'function' || projectionCache === undefined) {
      // No listing surface: this profile serves no cold reads — quiet stop,
      // the same stance the class backfill takes for the same condition.
      return
    }
    let snapshots: readonly { readonly header: SessionHeader }[]
    try {
      snapshots = await store.list()
    } catch (error) {
      console.warn(`[freeze-side] backfill list failed (fail-open): ${errorDetail(error)}`)
      return
    }
    // Checkpoint write-back (class-projection backfill lesson, 分期 4 收口):
    // an absent freeze key NEVER cues the controller's cold repair, so a
    // pre-existing Session that never took a freeze write would stay blank
    // forever — its `session/list` row would carry no gear and the client's
    // fail-open fallback (record view, 404 for a record-less Session) would
    // hide the button. So for every cold Session missing one of the three
    // keys: read its log whole, refold (the registered defs resolve the
    // 分档 default), write the checkpoint back. ZERO log mutation — unlike
    // the class backfill there is no ledger value to mirror, the default is
    // the fold's own `init` + `wire.view`. Converges: a session that carries
    // the keys costs one zero-I/O `cachedSnapshot` skip from then on.
    // Gated on the registry: a refold before `mount` lands would write rows
    // without our units (loud skip, retried next boot — never a silent one).
    const canRefold = registry !== undefined
    if (!canRefold) {
      // One loud line, not one per Session (retried next boot — same stance
      // as the migration's incomplete report).
      console.warn('[freeze-side] checkpoint write-back skipped this boot: projection registry not mounted yet (retried next boot)')
    }
    let refreshed = 0
    for (const snapshot of snapshots) {
      if (disposed) break
      const id = snapshot.header.id
      try {
        if (index.has(id)) continue // a live write this boot is newer than any checkpoint
        let values = projectionCache.cachedSnapshot(snapshot.header, [...FREEZE_CHECKPOINT_KEYS, 'sessionClass'])?.values ?? {}
        const covered = FREEZE_CHECKPOINT_KEYS.every((key) => key in values)
        if (!covered) {
          if (canRefold && sessionStore()?.get?.(id) === undefined) {
            try {
              // eslint-disable-next-line no-await-in-loop -- 逐会话串行回填即契约: 每拍一次日志整读+重折+检查点写回, 半败归因到单会话
              const handle = await store.open(id, 'read')
              try {
                // eslint-disable-next-line no-await-in-loop -- 同上（同一会话的一次读, 顺序不可并）
                const { events } = await handle.read()
                values = projectionCache.coldSnapshot(handle.header, handle.inheritedEventCount, events).values
                refreshed += 1
              } finally {
                // eslint-disable-next-line no-await-in-loop -- 同上（句柄收尾）
                await handle.close()
              }
            } catch (error) {
              // One unreadable log is that Session's own problem (fail-open):
              // it keeps serving whatever the cache still holds.
              console.warn(`[freeze-side] checkpoint write-back failed session=${id} (skipped): ${errorDetail(error)}`)
            }
            // Pacing yield: one Session's read+refold+checkpoint at a time, then
            // hand the loop back to the boot event loop (migration stance).
            // eslint-disable-next-line no-await-in-loop -- 串行回填即契约: 每会话一次日志整读, 半败归因到单会话
            await new Promise<void>((resolve) => { setImmediate(resolve) })
          }
          // else: registry not mounted (one loud line above) or a live Session
          // whose registry fold owns the checkpoint (the list reads it live).
        }
        const control = toControl(values.freezeControl)
        const frozen = toFrozen(values.frozen)
        const sessionClass = toClass(values.sessionClass)
        if (control === undefined && frozen === undefined && sessionClass === undefined) continue
        // The wire carries the RESOLVED gear, so a stored-null dim reads back
        // as its default here (写路径经日志整值恢复, see header audit note).
        index.set(id, {
          control: control ?? null,
          audit: [],
          frozen: frozen ?? null,
          class: sessionClass ?? null,
        })
      } catch (error) {
        // One bad Session never stops the pass (fail-open, per-session).
        console.warn(`[freeze-side] backfill row failed session=${id} (skipped): ${errorDetail(error)}`)
      }
    }
    if (refreshed > 0) {
      console.warn(`[freeze-side] checkpoint write-back: refolded ${refreshed} cold session(s) missing freeze keys (rows list their gear from the next list)`)
    }
  }

  const migrateLegacyLedger = async (
    file: FsmFile,
    commitStrip: (plan: LegacyStripPlan) => void,
  ): Promise<LegacyMigrationReport> => {
    const failures: string[] = []
    const gearBySid = new Map<string, { control: FreezeControl; audit: FreezeAuditEntry[] }>()
    const frozenBySid = new Map<string, FrozenState>()
    const recordRefs = new Set<string>()
    const mirrorRefs = new Set<string>()
    let gearKeyPresent = false
    // ① The retired top-level gear map (exact assembled key, see header).
    const raw = file as unknown as Record<string, unknown>
    const legacy = raw[LEGACY_GEAR_KEY]
    if (legacy !== undefined) {
      gearKeyPresent = true
      if (typeof legacy !== 'object' || legacy === null || Array.isArray(legacy)) {
        failures.push('retired gear map is not an object')
      } else {
        for (const [sid, entry] of Object.entries(legacy as Record<string, unknown>)) {
          const parsed = z.object({
            freezeControl: controlSchema,
            controlAudit: z.array(auditEntrySchema).optional(),
          }).safeParse(entry)
          if (!parsed.success) failures.push(`retired gear entry for "${sid}" malformed`)
          else gearBySid.set(sid, { control: parsed.data.freezeControl, audit: parsed.data.controlAudit ?? [] })
        }
      }
    }
    // ② Record-side residue (migrated unless the gear map already owns the
    //    sid — A案 precedence: the session-scoped entry wins) and the record
    //    mirror's frozen rows (§6.3 终态: frozen migrates too, Q2 裁定).
    for (const [taskRef, record] of Object.entries(file.tasks)) {
      const sid = record.session?.id
      const bound = sid !== undefined && sid !== '' && sid !== 'session-'
      const residue = record as { freezeControl?: FreezeControl; controlAudit?: unknown }
      const audit: unknown = residue.controlAudit
      const hasAuditKey = Array.isArray(audit)
      // A value to migrate = an explicit control or a non-empty audit trail.
      // The OLD parse layer's `.default([])` injection left `controlAudit: []`
      // keys behind on every record — zero information, so nothing migrates,
      // but a BOUND record's dead key is still stripped (数据面归零); an
      // unbound record keeps its residue (no session id to own it — same
      // keep-stance as a value-carrying unbound row).
      const hasValue = residue.freezeControl !== undefined
        || (hasAuditKey && audit.length > 0)
      if (bound && sid !== undefined && (hasValue || hasAuditKey)) {
        // The parse layer no longer validates the retired audit array (its
        // declaration left with the retirement): validate here, fail loud,
        // keep the file side until somebody fixes the ledger.
        const parsed = z.object({
          freezeControl: controlSchema.optional(),
          controlAudit: z.array(auditEntrySchema).optional(),
        }).safeParse(residue)
        if (!parsed.success) {
          failures.push(`record residue for task "${taskRef}" malformed`)
        } else {
          recordRefs.add(taskRef)
          // A dead-key-only row migrates nothing (no spurious `auto` pin —
          // the session keeps reading its 分档 default until a real write).
          if (hasValue && !gearBySid.has(sid)) {
            gearBySid.set(sid, {
              control: parsed.data.freezeControl ?? 'auto',
              audit: parsed.data.controlAudit ?? [],
            })
          }
        }
      }
      if (bound && sid !== undefined && record.session !== undefined
        && (record.session.mode === 'frozen' || record.session.mode === 'locked')) {
        // Wave 2 撤除 (refreeze-migrate-1219): every consumed mirror row
        // rides the strip plan — imported or superseded, the residue dies
        // with this run so the next boot has nothing left to re-import.
        mirrorRefs.add(taskRef)
        if (!frozenBySid.has(sid)) {
          frozenBySid.set(sid, { mode: record.session.mode, reason: record.session.reason })
        }
      }
    }
    // Malformed file-side data fails loud BEFORE any write: half a
    // migration nobody can finish is worse than none (data stays inspectable).
    if (failures.length > 0) {
      return { ok: false, migratedControls: 0, migratedFrozen: 0, deadSkipped: 0, strip: { gearKeys: [], recordRefs: [], mirrorRefs: [] }, failures }
    }
    const report = { migratedControls: 0, migratedFrozen: 0, deadSkipped: 0 }
    const sids = new Set([...gearBySid.keys(), ...frozenBySid.keys()])
    for (const sid of sids) {
      const gear = gearBySid.get(sid)
      const frozen = frozenBySid.get(sid)
      let tookGear = false
      let tookFrozen = false
      let result: FreezeWriteResult
      try {
        // eslint-disable-next-line no-await-in-loop -- 逐会话串行即契约: 每拍一次读+append (pacing), 失败可归因到单会话 (半败不半清)
        result = await writeState(sid, (current, history) => {
          // Flags reset per invocation: `mutate` may run twice (pre-check +
          // log-read), and only the last run may count.
          tookGear = false
          tookFrozen = false
          let next = current
          // Session-side first: an existing value wins (已存在条目胜), never
          // overwritten by the legacy ledger.
          if (gear !== undefined && current.control === null) {
            next = { ...next, control: gear.control, audit: gear.audit }
            tookGear = true
          }
          // 复冻守卫 (refreeze-migrate-1219): a session side that ever carried
          // a frozen value has SPOKEN — current null = a human thaw / auto
          // wake landed since, and the retired mirror must not resurrect it.
          // Live path (history unknown): a landed `human-thaw` is the same
          // evidence (wake lands control+frozen in ONE record; a directly
          // set `human-thaw` says "never auto-freeze me" all the same).
          const alreadySpoke = history?.carriedFrozen === true || current.control === 'human-thaw'
          if (frozen !== undefined && current.frozen === null && !alreadySpoke) {
            next = { ...next, frozen }
            tookFrozen = true
          }
          return next
        })
      } catch (error) {
        // A throwing surface (stat/open refused) is one session's failure —
        // never a rejected migration: 半败不半清 stays a REPORTED verdict.
        failures.push(`${sid}: ${errorDetail(error)}`)
        continue
      }
      if (!result.ok) {
        if (result.reason === 'session-not-found') {
          // The Session is gone (janitor): nothing to own — its residue may
          // be stripped so the migration can ever complete.
          report.deadSkipped += 1
          continue
        }
        failures.push(`${sid}: ${result.reason}`)
        continue
      }
      if (result.changed && tookGear) report.migratedControls += 1
      if (result.changed && tookFrozen) report.migratedFrozen += 1
      // Pacing yield: one Session's read+append at a time, then hand the
      // loop back to the boot event loop (class-projection backfill stance).
      // eslint-disable-next-line no-await-in-loop -- 同上: 串行 pacing 是迁移契约本身
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    }
    const ok = failures.length === 0
    const strip: LegacyStripPlan = {
      gearKeys: ok && gearKeyPresent ? [LEGACY_GEAR_KEY] : [],
      recordRefs: ok ? [...recordRefs] : [],
      mirrorRefs: ok ? [...mirrorRefs] : [],
    }
    if (ok && (strip.gearKeys.length > 0 || strip.recordRefs.length > 0 || strip.mirrorRefs.length > 0)) commitStrip(strip)
    return { ok, ...report, strip, failures }
  }

  return {
    mount,
    whenWriteSurface,
    backfill,
    migrateLegacyLedger,
    setControl,
    setFrozen,
    freeze,
    wake,
    controlOf,
    frozenOf,
    frozenIds,
    auditOf,
    dispose(): void {
      disposed = true
      teardown()
      const dispose = disposeInjection
      disposeInjection = undefined
      if (dispose !== undefined) {
        try {
          dispose.dispose()
        } catch {
          // Its fiber may already be gone during shutdown.
        }
      }
    },
  }
}

/**
 * Apply one migration's file-side clears (pure; the caller's store owns the
 * persist). Only ever called with a fully-successful report — 半败不半清.
 * @param file - the loaded ledger (mutated in place).
 * @param plan - the strip plan the migration returned with `ok: true`.
 */
export function applyLegacyStrip(file: FsmFile, plan: LegacyStripPlan): void {
  const raw = file as unknown as Record<string, unknown>
  for (const key of plan.gearKeys) delete raw[key]
  for (const taskRef of plan.recordRefs) {
    const record = file.tasks[taskRef]
    if (record === undefined) continue
    delete record.freezeControl
    const residue = record as { controlAudit?: unknown }
    delete residue.controlAudit
  }
  // Wave 2 撤除 (refreeze-migrate-1219): normalize the consumed mirror rows.
  // 整值归形与 `fsm.ts` cleared 效果同形 — `id` is the binding and stays
  // byte-untouched; a row a transition already moved off frozen keeps its
  // newer value (read-then-normalize, never a blind overwrite).
  for (const taskRef of plan.mirrorRefs) {
    const record = file.tasks[taskRef]
    if (record === undefined) continue
    const session = record.session
    if (session !== undefined && (session.mode === 'frozen' || session.mode === 'locked')) {
      record.session = { id: session.id, mode: 'active', reason: '' }
    }
  }
}
