/**
 * The dsh-session-archive host service. Owns the archive-time ledger, the
 * batch archive/restore/physical-delete pipelines, the automatic policy
 * cycles, and the scheduler. Mutating operations serialize through one
 * operation lock; every per-session step is failure-isolated so one broken
 * session never aborts a batch; physical deletion follows the strict order
 * archive markers -> workspace rows -> storage (rdb rows, files) -> projection
 * cache -> ledger, so an interrupted batch can only ever leave a session
 * present-but-unlisted (retryable), never half-deleted.
 * @module @linxin666/dsh-session-archive/host/janitor
 */

import { existsSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  autoArchiveCandidates,
  autoDeleteSeedCandidates,
} from '../core/auto-rules.ts'
import { planDelete } from '../core/cascade.ts'
import { resolveAutoConfig, type ResolvedAutoConfig } from '../core/config.ts'
import type {
  ArchivePatchEntry,
  ArchivePatchResponse,
  ArchiveSessionRow,
  AutoPreviewView,
  AutoStateView,
  BatchResponse,
  HandoffMode,
  HandoffReading,
  InventoryView,
  ManagedStateRow,
  OpResult,
  RunStats,
  SealRef,
  SealCheckResult,
  SessionPreviewView,
} from '../core/types.ts'
import { buildInventory, ledgerEntryFor, readProjcacheIndex, type BuiltInventory, type InventorySources, type ProjcacheFileEntry, type ProjcacheIndex } from './inventory.ts'
import {
  capEntries,
  deserializeAutoState,
  deserializeLedger,
  normalizeOverrideReason,
  writeJsonAtomic,
  type AutoStateDocument,
  type LedgerDocument,
  type LedgerEntry,
  type LedgerSource,
} from './ledger.ts'
import { analyzeSeal, isGreenSeal, isStaleSeal, sealMarker, type AnalyzeSealOptions } from './seal.ts'
import { actorSessionId, mayArchive, readDutyFlags, readIdentityTable, resolveActorClass, type IdentityClass, type IdentityRowsSource } from './identity.ts'
import { readManaged, resolveManaged, writeManaged, type ManagedDocument, type ManagedMode } from './managed-store.ts'
import { createSealStateSync, type SealStateOptions, type SealStateSync } from './seal-state.ts'
import { createManagedProjection, type ManagedProjection } from './managed-projection.ts'
import { computeFourTuple, createVerdictSources, fetchSessionQueryRows, fourTupleRefOf, handoffFingerprint, sessionQueryRowShared, unresolvedReadings, type ArchiveVerdict, type FourTuple, type SessionQueryRow, type VerdictMemo, type VerdictSources } from './archive-verdict.ts'
import { buildHandoffState, codesOfReadings, handoffStateOfExtensions, recordMaterializeSkip, verdictRowOfState, writeHandoffState, type HandoffState } from './handoff-state.ts'
import { HANDOFF_DEFAULT, HANDOFF_ENFORCE_DEFAULT, assembleHandoff, lineRedCountOf, readHandoff, runHandoffReader, sessionVerdictOf, type HandoffRunner } from './handoff.ts'
import { DirIndexCache } from './dir-index-cache.ts'
import { AsyncTtlMemo } from './ttl-memo.ts'
import { InventoryResponseCache, type InventoryResponseServe } from './inventory-response-cache.ts'
import { canonicalSessionId, deleteRdbSession, indexSessionDirs, isSessionRdb, rdbDbPaths, removeSessionDir, resolveSessionDirs } from './session-files.ts'
import { dshHome as resolveDshHome } from '../dsh-home.ts'
import { archiveSession, removeFromWorkspaceRows, unarchiveSessions, unarchiveSeamAvailable } from './workspace-store.ts'
import { appendJournal, type JournalEvent } from './journal.ts'
import { REAP_SCAN_INTERVAL_MS, runReapCycle } from './reaper.ts'

/** Thrown when the caller's expected delete total disagrees with the host plan. */
export class PlanMismatchError extends Error {
  readonly plan: ReturnType<typeof planDelete>
  constructor(plan: ReturnType<typeof planDelete>) {
    super('delete plan mismatch')
    this.plan = plan
  }
}

/** Thrown when another mutating operation holds the lock. */
export class BusyError extends Error {
  constructor() {
    super('another archive operation is running')
  }
}

/** Optional face of the live session store (`ctx.sessions`), used defensively. */
interface LiveStoreFace {
  list?(): unknown[]
  get?(id: string): unknown
}

export interface ArchiveServiceOptions {
  dshHome?: string
  /**
   * The turn-end seal compute seam (seal-light-host-state-1109 护栏 ②): specs
   * inject a deterministic fake; production defaults to the four-tuple
   * computation both lamp legs share (lamp-wiring-1126).
   */
  sealCompute?: SealStateOptions['compute']
  /**
   * The four-tuple dimension sources (lamp-wiring-1126): specs inject fakes
   * so any dimension can be driven pass / fail / unreadable independently;
   * production defaults to the loopback + m-note subprocess sources.
   */
  verdictSources?: VerdictSources
  /**
   * The session-local handoff reader spawn seam (批2, archive-seal-criteria-
   * 1205): specs inject fakes (a RED answer, a hang, garbage) so the
   * fail-closed paths are covered without python; production defaults to the
   * bounded spawn of `scripts/dsh/handoff-check.py` in the workspace root.
   */
  handoffReader?: HandoffRunner
  /**
   * The identity-gate row source (session-attention-ext-1228): canonical ids
   * → `session.query` rows carrying `extensions.attention`. Specs inject an
   * in-memory map (or `null` for the unreadable face); production defaults
   * to the loopback batch fetch of `GET /api/session.query?ids=`.
   */
  identityRows?: IdentityRowsSource
}

/**
 * Options for {@link ArchiveService.sealCheck}: the wire's legacy `recheck`
 * flag plus the 批2 handoff switches (both additive — the four-tuple fields
 * and the 可归档公式 are untouched).
 */
export interface SealCheckOptions extends AnalyzeSealOptions {
  /**
   * Ask for the session-local handoff readings on every row. Default **off**
   * ({@link HANDOFF_DEFAULT}): the row-light's polling pulls never ask, so a
   * panel open / running flip pays no reader spawn and the 5s seal-check
   * budget is unchanged; the archive dialog asks at click time.
   */
  readonly handoff?: boolean
  /**
   * `report` (default) = 交接读数只报不拦, the row keeps its four-tuple
   * verdict; `block` = 交接红并入拦截 — **本批为占位，行为与 report 完全
   * 等价**（只落类型 + 参数 + 回显；待 T2 拍定「什么算拦」后另开一腿实现，
   * ⛔ 本批不改可归档公式）。
   */
  readonly handoffMode?: HandoffMode
}

/**
 * The archive seal gate (contract C2): passed by `POST /archive` (manual) and
 * the managed legs — and, since session-row-build-1202 §九③ 补门接口化, by the
 * janitor sweep's automatic cycle too (`runAutoCycle` passes `{}`; force stays
 * human-only, ⛔ an automatic cycle never forces). Every leg folds through the
 * same `sealGateVerdict`. Absent gate = historical behaviour, no seal reads at all.
 */
export interface ArchiveGate {
  /**
   * Forced pass-through for the whole batch. The route validates that a
   * `force:true` request carries a non-empty reason before this exists, so
   * the reason here is always real words (裁定③: force 一视同仁 + 真实理由).
   */
  force?: { readonly reason: string }
  /**
   * Enforcement switch for the handoff readings (执行面,
   * archive-handoff-gate-1206). Absent = {@link HANDOFF_ENFORCE_DEFAULT}
   * (**OFF** = 只报不拦: the seal-required decision walks the four-tuple
   * path byte-identically, zero reader spawn). ON = **formula 乙分层**
   * (T2 裁定, callId `call_00dda47be4f24dd1ad78fba1`「3. Q1 乙」): the
   * admission decision reads the **session-layer** verdict — 会话级 GREEN
   * admits, 会话级 RED and UNKNOWN (fail-closed) refuse with
   * `seal-required`; 线级 red is report-only (`lineRedCount`) and never
   * blocks — computed through the SAME {@link HandoffRunner} seam and spawn
   * the readings face uses (⛔ no new spawn point; it runs only on a row that
   * is about to pass the four-tuple gate). `force` still overrides
   * everything (the human channel), and the four-tuple
   * `verdict`/`detail`/行灯/台账/stopTurn paths stay read-only consumers
   * (foldFourTuple 语义零改).
   */
  readonly handoffEnforce?: boolean
  /**
   * 串行放行专用（archive-abort-save-1202 ①）：`true` = 本次归档**永不** order
   * `stopActivity`。deferred 归档在轮 end 重放时带上它 —— 放行那一刻可能已有新轮
   * 起跑，串行语义要求「归档绝不打断轮」；语义零改（四元组 / stopTurn 判据本体不动，
   * 只在派生处与本位与运算）。缺省 = 原行为。
   */
  readonly noStopTurn?: boolean
}

/** The actionable receipt for a handoff-red refusal (执行面, archive-handoff-gate-1206); UNKNOWN carries no remedy (查不清不是动作能修的), same doctrine as the four-tuple receipt. */
const HANDOFF_REMEDY = '交接会话级读数红（S1–S4 五清/ctx/交接块/转录任一 fail）：按弹窗 criteria 逐维补齐交接后重试；确需强归走 force+reason。'

/**
 * 串行放行的 actor（archive-abort-save-1202 ①）：`serial-release` 是渠道名
 * （identity.ts 渠道名分支 → `human` 级授权），与 archive-leg 的 `fsm-host` 同款。
 * 只在 deferred 重放的原 actor 缺席、或 FSM 终态网底补归时使用。
 */
const SERIAL_ACTOR = 'serial-release'

/**
 * The `seal-required` receipt for a refusal the handoff verdict decided
 * (执行面, archive-handoff-gate-1206): the four-tuple grouping stays the
 * receipt for every refusal the four-tuple itself explains (its
 * `TUPLE_REMEDIES` remedy rides along untouched); a row the
 * four-tuple would have ADMITTED gets this receipt instead — the refusing
 * face mapped onto the C2 vocabulary (RED → `UNSEALED`, UNKNOWN →
 * `UNKNOWN`, fail-closed) with machine details no `TUPLE_REMEDIES` key
 * matches (⚠️ deliberate: that table stays four-tuple-only data, 零改).
 * Formula 乙 (callId `call_00dda47be4f24dd1ad78fba1`): the argument is the
 * **session-layer** verdict — 线级红只报不拦 never reaches this receipt.
 * @param sessionVerdict - the session-layer verdict that refused.
 * @returns the receipt the caller surfaces on `skipped / seal-required`.
 */
function handoffRefOf(sessionVerdict: HandoffReading['verdict']): SealRef {
  return sessionVerdict === 'RED'
    ? { verdict: 'UNSEALED', detail: 'handoff-red', remedy: HANDOFF_REMEDY }
    : { verdict: 'UNKNOWN', detail: 'handoff-unknown' }
}

/** One row of the `POST /archive-override` response: the entry as written (contract C4). */
export interface ArchiveOverrideRow {
  readonly id: string
  readonly status: 'ok'
  readonly archivedAt: number
  readonly source: LedgerSource
  readonly reason?: string
  readonly seal?: string
}

const PREVIEW_MESSAGE_CAP = 6
const PREVIEW_TEXT_CAP = 400

/**
 * How long one sessions-root directory scan may be reused. The panel loads the
 * inventory, then issues one batch request per chunk (each rebuilding the
 * inventory), then refreshes; every one of those passes re-walked the same
 * unchanged tree. The window covers that burst without letting a scan go stale
 * enough to matter for the sizes and directory map it supplies, and the
 * service invalidates the cache itself after a physical delete.
 */
const DIR_INDEX_TTL_MS = 2_000

/**
 * How long one parse of the projection-cache index may be reused. The index is
 * re-read and re-parsed in full by every inventory pass, and one action issues
 * several passes, so the same burst window as the directory scan applies; once
 * the walk is reused the parse is what is left of a warm pass. The service
 * invalidates the memo itself after the delete pipeline rewrites the index.
 */
const PROJCACHE_INDEX_TTL_MS = 2_000

/**
 * How long one whole inventory response may be served as fresh before a
 * background refresh runs (stale reads keep answering verbatim — see
 * `inventory-response-cache.ts`).
 *
 * Sized by the taskbot cadence, not the panel's: `archive-janitor` polls
 * every 10 minutes behind a 10-second HTTP timeout, and one rebuild costs
 * 11–21 s warm (up to 35 s, 500 at the 30 s route timeout — forensics
 * `archive-lag-forensics-1110.md` §八), so a window shorter than the poll
 * interval makes every other janitor round pay a rebuild it cannot survive.
 * 15 minutes covers two full janitor intervals with margin; mutations still
 * invalidate explicitly, so this plugin's own archive/restore/delete results
 * are refreshed behind the very next read. State changed by anything other
 * than this plugin (feed activity, another client) surfaces on GET within
 * the window plus one rebuild; mutating routes never read this cache.
 */
const INVENTORY_RESPONSE_TTL_MS = 15 * 60_000

/**
 * How long a retained structured inventory may back restore/delete/auto
 * planning and preview before the consumer must pay a fresh pass
 * (archive-inline-inventory-1111 方向② 新鲜度上限). Archive/restore never
 * read this memo for their decisions — they take targeted per-id state — so
 * the cap only bounds staleness for the whole-row consumers.
 */
const FRESH_BUILT_TTL_MS = 15_000

/**
 * Boot prewarm cadence (#inventory-first-open-1120): the first attempt runs
 * this long after start() so the catch-up auto tick (also armed near boot)
 * gets the event loop first, and while the session-feed face is not answering
 * yet the attempt retries on {@link PREWARM_RETRY_MS} — a full-corpus build
 * taken without the feed would cache a disk-only snapshot (every row flagged
 * `unreadable`) for a whole TTL window, which is worse than no prewarm at
 * all. After {@link PREWARM_MAX_ATTEMPTS} attempts the prewarm gives up and
 * the first open pays the rebuild inline, exactly as before.
 */
export const PREWARM_DELAY_MS = 5_000
/** Retry cadence while the session-feed face is still mounting. */
export const PREWARM_RETRY_MS = 1_000
/** Attempts the boot prewarm makes before leaving the first open to pay. */
export const PREWARM_MAX_ATTEMPTS = 30

/**
 * Subscription-registration warns are once-per-distinct-message: the "no
 * event surface" branch fires for every fixture-built service (dozens per
 * suite), and repeating it would drown the one real registration failure it
 * exists to surface — loud once, never silent.
 */
const warnedWorkspaceEventIssues = new Set<string>()

/** Warn about a workspace-archive subscription problem exactly once per message. */
function warnWorkspaceEventIssue(message: string): void {
  if (warnedWorkspaceEventIssues.has(message)) return
  warnedWorkspaceEventIssues.add(message)
  console.warn(message)
}

/**
 * Per-target state for archive/restore decisions (方向① targeted read): what
 * one id needs from the inventory — existence, archived flag, the
 * harness-native spelling, and the sessions-root directory the seal gate
 * reads. Nothing here requires a whole-inventory rebuild.
 */
interface TargetState {
  /** Canonical session id. */
  id: string
  /** Whether any authoritative source lists the session (existence). */
  found: boolean
  /** Whether the archive set already contains it. */
  archived: boolean
  /** Feed-reported running flag; only populated when a whole-row source answered. */
  running?: boolean
  /** Harness-native id spelling when it differs from the canonical form. */
  nativeId?: string
  /** Absolute sessions-root directory, when one exists (seal-gate input). */
  dir?: string
  /**
   * Legacy bare-layout directory basename (canonical id = `session-<x>`,
   * directory = `<x>`). It equals the stored header id — what the harness's
   * `sessionKnown` keys on — but the feed's spelling wins whenever the feed
   * answers, so this is only used as the backstop when no feed row exists.
   */
  dirSpelling?: string
}

export class ArchiveService {
  private readonly ctx: Context
  private readonly dshHome: string
  private readonly ledgerPath: string
  private readonly statePath: string
  /** Append-only event journal path (B′, archive-audit-journal-1114). */
  private readonly journalPath: string
  /** Last journal batch timestamp; keeps journal batches strictly ordered in-process. */
  private lastBatchAt = 0
  /**
   * Last subagent-reaper scan (archive-cascade-reap-1114): in-memory 24h
   * throttle, never persisted — a restart scans again, idempotent by design
   * (design §四 频率). Set only after a fully successful cycle.
   */
  private lastReapAt = 0

  private ledger: LedgerDocument = { version: 1, entries: {} }
  private autoState: AutoStateDocument = { version: 1 }
  private config: ResolvedAutoConfig = resolveAutoConfig(undefined)
  /** Per-session projection-cache file facts, memoized across inventory passes. */
  private readonly projcacheFiles = new Map<string, ProjcacheFileEntry | null>()
  /**
   * Sessions-root directory index reused across nearby inventory passes. The
   * scan is the dominant cost of a pass, and one user action triggers several
   * (a chunk per batch request plus the refresh that follows). Invalidation
   * after a physical delete keeps the reuse from reporting removed storage.
   */
  private readonly dirIndex = new DirIndexCache({
    ttlMs: DIR_INDEX_TTL_MS,
    scan: () => indexSessionDirs(join(this.dshHome, 'sessions')),
  })
  /**
   * Parsed projection-cache index reused across nearby inventory passes. The
   * harness file only changes when another writer touches it, while every pass
   * re-reads and re-parses the whole document; the delete pipeline invalidates
   * the memo after it rewrites the index, so a removed session's facts cannot
   * resurface from memory. Async since 0.4.12: the read+parse yields the event
   * loop instead of holding it, and concurrent passes coalesce into one parse.
   */
  private readonly projcacheIndex = new AsyncTtlMemo<ProjcacheIndex>({
    ttlMs: PROJCACHE_INDEX_TTL_MS,
    load: () => readProjcacheIndex(this.dshHome),
  })
  /**
   * The cached whole inventory response the route serves. Mutating operations
   * invalidate it when they release the operation lock (every one of them
   * changes archive state, or may have changed it partially before failing),
   * so the next GET rebuilds; reads that start during an operation serve the
   * pre-operation snapshot until it ends.
   */
  private readonly responseCache = new InventoryResponseCache({
    ttlMs: INVENTORY_RESPONSE_TTL_MS,
    build: async (signal) => {
      // Captured before the pass, same reason as inventory(): the retained
      // bytes must never advertise a revision their rows have not caught up
      // with. A change landing mid-build bumps archiveRev AND the cache
      // generation, so this payload is discarded either way — capturing first
      // only matters for the uncached callers, and keeps the rule uniform.
      const rev = this.archiveRev
      const built = await this.buildFull(signal)
      return { payload: JSON.stringify(this.viewOf(built, rev)), generatedAt: Date.now() }
    },
  })
  /**
   * The most recent structured full inventory, retained inside
   * {@link FRESH_BUILT_TTL_MS} so nearby whole-row consumers (preview, the
   * response-cache rebuild it shares its source with) skip a duplicate pass,
   * and patched in place by archive/restore instead of dropped (方向③ 定向
   * 更新, hooked at the same lock-release point as the SWR invalidation).
   * Guarded by {@link stateGen}: a pass retains its result only if no
   * mutation landed while it ran.
   */
  private freshBuilt: { built: BuiltInventory; at: number } | undefined
  /** Mutation generation, bumped on every operation-lock release (方向③). */
  private stateGen = 0

  private loaded = false
  private disposed = false
  /** Fail-fast flag: mutating operations reject with BusyError while held. */
  private lockHeld = false
  /** Sessions currently inside an archive/restore/delete pipeline. */
  private readonly busy = new Set<string>()
  /**
   * 件1（archive-driver-single-source-1230 §5.1 账绑事实）：本插件**自己发起**的
   * 归档/解档在调 registry **之前**登记 `<op>:<canonicalId>`；事实事件
   * （`workspace/session-archived` / `session-unarchiving`）到达时命中即让路——
   * 由发起方用更富的 `source/seal/actor/reason` 落账，**一次状态转移 = 一行台账
   * + 一行 journal**。未命中 = 外部驱动（原生 UI / better-sidebar / remote-bridge /
   * agent 工具），由事件腿补账。台账与 journal 从此只从 {@link recordArchiveFact} 出。
   */
  private readonly selfRecording = new Set<string>()
  private cycleRunning = false
  private schedulerTimer: ReturnType<typeof setTimeout> | undefined
  /** Boot prewarm retry timer ({@link PREWARM_DELAY_MS}); cleared on stop. */
  private prewarmTimer: ReturnType<typeof setTimeout> | undefined
  /** Prewarm attempts made so far, readiness retries included. */
  private prewarmAttempts = 0
  /** The turn-end seal sync, alive exactly while this service is mounted. */
  private sealState: SealStateSync | undefined
  /**
   * The `managed` projection mount (managed-inventory-1130 分期②, 缝 =
   * 插件贡献字段): carries the effective 托管档 on `session/list` rows.
   * Lifecycle rides the service exactly like `sealState` (mounted ⇔ registered).
   */
  private managedProjection: ManagedProjection | undefined
  /**
   * 串行闸的待归账（archive-abort-save-1202 ①）：本批被推迟的会话 → 原请求的
   * `source`/`actor`，轮 end 时按**原样**重放（source 决定 managed/identity 闸走哪条，
   * 不能改写）。进程内存态：重启丢失 = 该会话回到「等下一次归档触发/人工 force」，
   * 方向 = 宁晚归不误杀；每次登记与放行都 `console.warn` 留痕（不静默）。
   */
  private readonly deferredArchive = new Map<string, { readonly source: 'manual' | 'auto' | 'managed'; readonly actor?: string; readonly at: number }>()
  /**
   * Disposer for the harness `workspace/session-archived` /
   * `workspace/session-unarchiving` subscriptions (分期② 止血,
   * archive-inventory-refresh-1129). Armed by {@link start}, released by
   * {@link stop}; stays undefined when the context exposes no event surface
   * (a service-level fixture), which is a supported shape, not a failure.
   */
  private disposeWorkspaceEvents: (() => void) | undefined
  /**
   * Panel-facing listeners told that the inventory the response cache holds
   * is now known-stale (archive-inventory-refresh-1129 分期②). Fed only by
   * {@link invalidateForExternalChange}, cleared by {@link stop}: the browser
   * half subscribes for exactly as long as the archive section is mounted.
   */
  private readonly archiveEventSubscribers = new Set<() => void>()
  /**
   * Monotonic count of archive-set changes seen since this service booted
   * (分期③ 真·增量刷新, archive-inventory-refresh-1129). A panel remembers the
   * rev it last rendered and `GET /patch?rev=` answers with exactly the change
   * it missed — or refuses to guess when it has fallen more than one step
   * behind. Bumped by {@link noteArchiveChange} on **every** channel: this
   * plugin's own archive/unarchive goes through `registry.archiveSession`, so
   * it dispatches the very same harness event a native sidebar archive does —
   * one hook therefore keeps the revision honest for both, and a delta the
   * caller has already applied is a harmless no-op rather than a contradiction.
   *
   * Seeded with the boot instant rather than 0 so a restart cannot be mistaken
   * for "no change": a panel still holding the previous boot's revision is
   * then behind by a whole epoch, which {@link serveArchivePatch} answers with
   * `full` instead of a delta the fresh ledger cannot vouch for.
   */
  private archiveRev = Date.now()
  /**
   * The most recent archive-set change, held as a field-level delta so a panel
   * one step behind can be patched without a full pass (design §4.1a). Read at
   * request time, not event time: `workspace/session-unarchiving` is dispatched
   * **before** the registry's durable write, so registry and ledger only carry
   * the new truth once that write has landed. Overwritten, never accumulated —
   * a caller that missed two steps gets `full` rather than a merge neither
   * side can trust.
   */
  private archiveDelta:
    | { fromRev: number; toRev: number; sessionId: string; archived: boolean }
    | { fromRev: number; toRev: number; full: true }
    | undefined
  private readonly sealCompute: SealStateOptions['compute']
  /** The four-tuple dimension sources behind both lamp legs and the gate (lamp-wiring-1126). */
  private readonly verdictSources: VerdictSources
  /** The 批2 handoff reader spawn seam (specs inject fakes; production spawns python). */
  private readonly handoffReader: HandoffRunner
  /** The identity-gate row source (specs inject; production = loopback batch fetch). */
  private readonly identityRows: IdentityRowsSource | undefined

  constructor(ctx: Context, options: ArchiveServiceOptions = {}) {
    this.ctx = ctx
    this.dshHome = options.dshHome ?? resolveDshHome()
    this.sealCompute = options.sealCompute
    this.handoffReader = options.handoffReader ?? runHandoffReader
    this.identityRows = options.identityRows
    this.verdictSources = options.verdictSources ?? createVerdictSources({
      origin: () => this.origin(),
      workspacePath: (workspaceId) => this.workspacePath(workspaceId),
      workspaceOwner: (sessionId) => this.workspaceOwner(sessionId),
      // Third source leg 1 (archive-gate-fakegreen-1203 裁定 C): the dir index
      // face answers where a session's transcript lives; an index scan that
      // throws reads `null` (unreadable → fail-closed), a missing dir reads
      // `undefined` (definitive: nothing to grep).
      sessionDir: async (sessionId) => {
        try {
          return (await this.dirIndex.get()).byId.get(sessionId)
        } catch {
          return null
        }
      },
    })
    this.ledgerPath = join(this.dshHome, 'dsh-session-archive', 'archive-ledger.json')
    this.statePath = join(this.dshHome, 'dsh-session-archive', 'state.json')
    this.journalPath = join(this.dshHome, 'dsh-session-archive', 'archive-events.jsonl')
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  async start(): Promise<void> {
    const [rawLedger, rawState] = await Promise.all([
      this.readFile(this.ledgerPath),
      this.readFile(this.statePath),
    ])
    if (rawLedger !== undefined) {
      try {
        this.ledger = deserializeLedger(rawLedger)
      } catch {
        this.ledger = { version: 1, entries: {} }
      }
    }
    if (rawState !== undefined) {
      try {
        this.autoState = deserializeAutoState(rawState)
      } catch {
        this.autoState = { version: 1 }
      }
    }
    this.loaded = true
    this.armScheduler(true)
    // Turn-end seal sync (seal-light-host-state-1109 裁点1A): computes once
    // per turn end off the event loop, records the verdict, and lets the
    // `seal` projection carry it to the Host — soft-registered through
    // ctx.inject, so a host without the projection registry simply never
    // mounts the key.
    this.sealState = createSealStateSync(this.ctx, {
      resolveDir: async (id) => (await this.dirIndex.get()).byId.get(id),
      // lamp-wiring-1126: the Host push leg computes the SAME four-tuple the
      // C1 pull leg and the archive gate do — one source, both legs, so the
      // lamp can never disagree with the gate (seal-lamp-consistency-1114).
      compute: this.sealCompute ?? ((id) => this.sessionVerdict(id)),
      // 串行归档放行（archive-abort-save-1202 ①）：deferred 归档在轮 end 重放 ——
      // 挂 seal-state 既有 `session/event` 订阅 = 零新增订阅、零新增定时器。
      onTurnEnd: (sessionId) => {
        void this.releaseDeferred(sessionId)
      },
      // 停轮物化写腿（handoff-archive-unify-1223 G2）：四元组算完 → §四 九键 →
      // `extensions.handoffState`（载体 = handoff-state 单一 adapter；失败由
      // seal-state 响亮 warn，不物化的情形本回调静默跳过）。
      refreshState: (session, result) => this.refreshHandoffState(String(session.id), result),
    })
    this.sealState.start()
    // 托管档随清单带下 (managed-inventory-1130 分期②): soft-mount the
    // `managed` projection through the SAME inject seam as seal (no registry
    // → no key), then mirror the legacy overrides once — ONE boot read of
    // managed.json, per-id appends only where a record is missing
    // (class-projection's backfill shape; sessions already gone stat-skip).
    this.managedProjection = createManagedProjection(this.ctx)
    await this.managedProjection.mount()
    const managedDoc = await readManaged(this.dshHome)
    if (managedDoc !== null && Object.keys(managedDoc.entries).length > 0) {
      void this.managedProjection.backfill(managedDoc.entries).catch((error: unknown) => {
        console.warn(`[dsh-session-archive] managed projection backfill failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    // External-change visibility (分期② 止血, archive-inventory-refresh-1129):
    // a native archive never takes the operation lock, so the trio above would
    // otherwise only ever run for this plugin's own writes.
    this.armWorkspaceEventSubscriptions()
    // First-open prewarm (#inventory-first-open-1120): the first panel open
    // after a restart otherwise pays the whole 11–35 s rebuild inline, because
    // the response cache starts cold at boot. One background build with no
    // reader waiting turns that open into a hit; a failure, or a feed face
    // that never answers, is left to the first real reader.
    this.schedulePrewarm(PREWARM_DELAY_MS)
  }

  stop(): void {
    this.disposed = true
    this.sealState?.stop()
    this.sealState = undefined
    this.managedProjection?.dispose()
    this.managedProjection = undefined
    // Release the harness archive/unarchive subscriptions first: no listener
    // may outlive the service it invalidates for.
    const disposeEvents = this.disposeWorkspaceEvents
    this.disposeWorkspaceEvents = undefined
    if (disposeEvents !== undefined) {
      try {
        disposeEvents()
      } catch {
        // The event fiber may already be gone during shutdown.
      }
    }
    this.archiveEventSubscribers.clear()
    // Start a fresh boot epoch: a panel still holding this service's previous
    // revision must be told `full`, never handed a delta from a ledger whose
    // changes it never saw.
    this.archiveRev = Date.now()
    this.archiveDelta = undefined
    if (this.schedulerTimer !== undefined) clearTimeout(this.schedulerTimer)
    this.schedulerTimer = undefined
    if (this.prewarmTimer !== undefined) clearTimeout(this.prewarmTimer)
    this.prewarmTimer = undefined
  }

  /**
   * The {@link withLock} release trio, replayed for archive/unarchive events
   * this plugin did not issue itself (分期② 止血,
   * archive-inventory-refresh-1129). The harness emits
   * `workspace/session-archived` / `workspace/session-unarchiving` on **every**
   * channel — native sidebar UI, mobile remote bridge, automation — and a
   * native archive never takes this service's operation lock, so without this
   * the cached whole response keeps answering pre-archive bytes until the TTL
   * window expires. Same three notices in the same order as the lock release,
   * so an in-flight rebuild refuses to retain pre-mutation rows
   * ({@link stateGen}) and the untimed per-session file memo cannot pin a
   * title-less entry.
   *
   * Never throws: `workspace/session-unarchiving` is dispatched **before** the
   * registry's durable write and outside the harness's own try/catch, so a
   * listener that throws would fail the user's unarchive. A failure warns and
   * leaves the cache to its TTL — the same loud-but-non-blocking shape as the
   * journal append (C4).
   */
  private invalidateForExternalChange(): void {
    try {
      this.responseCache.invalidate()
      this.stateGen += 1
      this.projcacheFiles.clear()
    } catch (error) {
      console.warn(`[dsh-session-archive] external archive invalidation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.notifyArchiveChanged()
  }

  /**
   * Tell every mounted panel that the cached inventory is known-stale, so its
   * own reload can ask for a rebuild instead of waiting out the TTL. Each
   * listener is detached if it throws: this runs on the harness unarchive path
   * (pre-write, outside its try/catch) and must never reach the caller.
   */
  private notifyArchiveChanged(): void {
    // oxlint-disable-next-line unicorn/no-useless-spread -- 抄表迭代：listener() 内可能增删订阅，防遍历中变更（形态清账，语义保真）
    for (const listener of [...this.archiveEventSubscribers]) {
      try {
        listener()
      } catch {
        this.archiveEventSubscribers.delete(listener)
      }
    }
  }

  /**
   * Subscribe one browser-half listener to external archive/unarchive changes
   * (分期②, archive-inventory-refresh-1129). Returns its disposer; {@link stop}
   * detaches whatever is still attached.
   * @param listener - runs after the response cache has been invalidated.
   * @returns an idempotent disposer.
   */
  subscribeArchiveEvents(listener: () => void): () => void {
    this.archiveEventSubscribers.add(listener)
    let attached = true
    return () => {
      if (!attached) return
      attached = false
      this.archiveEventSubscribers.delete(listener)
    }
  }

  /**
   * Record one archive-set change and advance {@link archiveRev}
   * (分期③ 真·增量刷新, archive-inventory-refresh-1129, design §4.1a).
   *
   * Never throws, by construction: the body is an integer increment and two
   * assignments, and it runs on `workspace/session-unarchiving`, which the
   * harness dispatches **before** the registry's durable write and outside its
   * own try/catch — a throw here would fail the user's unarchive.
   *
   * @param sessionId - the row the change moves; absent only for a bare
   *   dispatch, which is remembered as "cannot name the row" so the next patch
   *   request answers `full` instead of guessing.
   * @param archived - the state the change moves the row **to**.
   */
  private noteArchiveChange(sessionId: string | undefined, archived: boolean): void {
    const fromRev = this.archiveRev
    this.archiveRev = fromRev + 1
    this.archiveDelta = sessionId === undefined
      ? { fromRev, toRev: this.archiveRev, full: true }
      : { fromRev, toRev: this.archiveRev, sessionId, archived }
  }

  /**
   * The archive columns one row would carry after this change, computed on
   * demand for a single id (design §4.1a). Mirrors `buildInventory`'s archive
   * block (inventory.ts) field for field — host stamp first, ledger as
   * fallback, source only alongside a real time, reason/seal only while
   * archived — **without** running that pass: the pass builds every row from a
   * directory + feed scan, which is exactly the second full sweep §5.2 rules
   * out.
   *
   * Read at request time rather than event time because
   * `workspace/session-unarchiving` fires before the registry write and the
   * ledger entry may only exist once the caller's mutation has landed.
   *
   * @param sessionId - event payload; canonicalised to the row's own spelling.
   * @param archived - target state from the event, not re-read from the
   *   registry: for an unarchive the registry has not been written yet.
   */
  private archivePatchEntry(sessionId: string, archived: boolean): ArchivePatchEntry {
    const id = canonicalSessionId(sessionId)
    if (!archived) return { id, archived: false }
    const registry = this.serviceFace<{ archivedAtById?: Record<string, number | undefined> }>('workspaceRegistry')
    const stamps = registry?.archivedAtById
    // The registry map is keyed by raw spellings while `buildInventory`
    // canonicalises on read; try both forms directly instead of walking it.
    const archivedAt = stamps === undefined ? undefined : (stamps[id] ?? stamps[sessionId])
    const entry = ledgerEntryFor(this.ledger, id, sessionId)
    const resolvedAt = archivedAt ?? entry?.archivedAt
    return {
      id,
      archived: true,
      ...(resolvedAt !== undefined ? { archivedAt: resolvedAt } : {}),
      ...(resolvedAt !== undefined && entry?.source !== undefined ? { archivedAtSource: entry.source } : {}),
      ...(entry?.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry?.seal !== undefined ? { seal: entry.seal } : {}),
    }
  }

  /**
   * Answer one panel's delta request (分期③, design §4.2).
   *
   * Three outcomes, and the caller must treat them differently:
   * - `patch: []` — the caller is current; nothing to do.
   * - `patch: [entry]` — the caller missed exactly one change; apply it.
   * - `full: true` — the caller is not exactly one step behind (a restart put
   *   it in another epoch, it missed two changes, or it named no row), so a
   *   field-wise patch cannot be trusted and it must take a whole inventory.
   *
   * A caller one step behind may be handed a change its own full reload has
   * already applied; re-applying an archive column is idempotent, which is what
   * makes the "own operations also bump the revision" rule safe.
   *
   * @param rev - the revision the caller last rendered; `undefined` when it
   *   has none, which is answered `full` (it cannot claim to be current).
   */
  serveArchivePatch(rev: number | undefined): ArchivePatchResponse {
    const current = this.archiveRev
    if (rev === undefined || !Number.isInteger(rev) || rev < 0 || rev > current) {
      return { rev: current, full: true }
    }
    if (rev === current) return { rev: current, patch: [] }
    const delta = this.archiveDelta
    if (rev !== current - 1 || delta === undefined || delta.fromRev !== rev || 'full' in delta) {
      return { rev: current, full: true }
    }
    return { rev: current, patch: [this.archivePatchEntry(delta.sessionId, delta.archived)] }
  }

  /**
   * Arm the harness archive/unarchive subscriptions. Fail-open on
   * registration: a service-level fixture context serves no cordis event
   * surface (no `on`), and a host that cannot dispatch must still boot the
   * archive service — the cache then keeps today's TTL-only behaviour instead
   * of refusing to start, and the loud warn names the degraded contract.
   */
  private armWorkspaceEventSubscriptions(): void {
    // Feature-detect first: a service-level fixture context serves no cordis
    // event surface at all, and start() must not throw for it.
    const face = this.ctx as unknown as { on?: unknown }
    if (typeof face.on !== 'function') {
      warnWorkspaceEventIssue('[dsh-session-archive] workspace archive event subscription unavailable (context exposes no event surface); native archives will only reach the panel after TTL expiry')
      return
    }
    try {
      // The payload is read defensively: the harness always carries
      // `sessionId`, but a bare dispatch must degrade to `full` (a guessed row
      // is worse than a reload), never to a throw on the user's archive path.
      const disposeArchived = this.ctx.on(
        'workspace/session-archived',
        (payload: { sessionId?: string; source?: string } | undefined) => {
          this.noteArchiveChange(payload?.sessionId, true)
          // 件1 账绑事实：外部通道的归档在这里补账（本插件发起的由 selfRecording 让路）
          // 件2 归因：payload.source = 发起腿自报（老 harness 不发 = 缺场）
          this.recordExternalFact(payload?.sessionId, true, payload?.source)
          this.invalidateForExternalChange()
        },
      )
      const disposeUnarchiving = this.ctx.on(
        'workspace/session-unarchiving',
        (payload: { sessionId?: string; source?: string } | undefined) => {
          this.noteArchiveChange(payload?.sessionId, false)
          // 件1 账绑事实：外部通道的解档在这里补账（写前台账即清，防死条目）
          this.recordExternalFact(payload?.sessionId, false, payload?.source)
          this.invalidateForExternalChange()
        },
      )
      this.disposeWorkspaceEvents = () => {
        for (const dispose of [disposeArchived, disposeUnarchiving]) {
          try {
            dispose()
          } catch {
            // Its fiber may already be gone during shutdown.
          }
        }
      }
    } catch (error) {
      this.disposeWorkspaceEvents = undefined
      warnWorkspaceEventIssue(`[dsh-session-archive] workspace archive event subscription failed; native archives will only reach the panel after TTL expiry: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Arm one prewarm attempt in `delayMs` (a no-op once disposed). */
  private schedulePrewarm(delayMs: number): void {
    if (this.disposed) return
    if (this.prewarmTimer !== undefined) clearTimeout(this.prewarmTimer)
    this.prewarmTimer = setTimeout(() => {
      this.prewarmTimer = undefined
      this.prewarm()
    }, delayMs)
  }

  /**
   * One boot-prewarm attempt: wait for the session-feed face (a build taken
   * without it caches a disk-only snapshot — every row flagged `unreadable`
   * — for a whole TTL window), then let the response cache kick its single
   * background build. Failures stay swallowed there; the first real reader
   * retries them.
   */
  private prewarm(): void {
    if (this.disposed) return
    if (this.serviceFace('sessionController') === undefined) {
      if (this.prewarmAttempts < PREWARM_MAX_ATTEMPTS) {
        this.prewarmAttempts += 1
        this.schedulePrewarm(PREWARM_RETRY_MS)
      }
      return
    }
    this.responseCache.prewarm()
  }

  applyConfig(raw: unknown): void {
    this.config = resolveAutoConfig(raw as ResolvedAutoConfig)
    if (this.loaded) this.armScheduler(false)
  }

  get autoConfig(): ResolvedAutoConfig {
    return this.config
  }

  /** Read-only ledger view for tests and diagnostics. */
  ledgerSnapshot(): LedgerDocument {
    return this.ledger
  }

  // ------------------------------------------------------------------
  // Persistence helpers
  // ------------------------------------------------------------------

  private readFile(path: string): Promise<string | undefined> {
    return import('node:fs/promises').then((fs) => fs.readFile(path, 'utf8')).catch(() => undefined)
  }

  private async flushLedger(): Promise<void> {
    if (!this.loaded) return
    await writeJsonAtomic(this.ledgerPath, this.ledger).catch(() => {})
  }

  private async flushState(): Promise<void> {
    if (!this.loaded) return
    await writeJsonAtomic(this.statePath, this.autoState).catch(() => {})
  }

  /**
   * Batch timestamp for journal rows: wall clock, nudged +1ms on an
   * in-process same-ms collision so journal batches stay strictly ordered
   * (design §二). Ledger timestamps are untouched — the nudge only lands on
   * the side log.
   */
  private nextBatchAt(): number {
    const now = Date.now()
    this.lastBatchAt = now > this.lastBatchAt ? now : this.lastBatchAt + 1
    return this.lastBatchAt
  }

  /**
   * Best-effort journal append (B′, archive-audit-journal-1114): never
   * throws — a failed write only warns, so the archive/unarchive result is
   * never flipped (fail-open, same loud-but-non-blocking shape as C4).
   */
  private async journal(events: readonly JournalEvent[]): Promise<void> {
    if (events.length === 0) return
    try {
      await appendJournal(this.journalPath, events)
    } catch (error) {
      console.warn(`[dsh-session-archive] journal append failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ------------------------------------------------------------------
  // 件1 单一账务写者（archive-driver-single-source-1230 §5.1 账绑事实）
  // ------------------------------------------------------------------

  /**
   * 台账条目与 journal 行的**唯一写口**（archive-driver-single-source-1230 §5.1）。
   * 归档/解档事实——本插件发起、外部通道（原生 UI / better-sidebar / remote-bridge /
   * agent 工具）发起——都经这里落账；**别处只许调用，⛔ 不许再直接改
   * `this.ledger.entries`**。台账 = 状态事实的投影：`archivedAt` 取 host 时刻
   * （`archivedAtById`），与状态同刻 → 双账 by construction 恒等。
   *
   * @param fact - `op:'archive'` 幂等落条目；`op:'unarchive'` 两种拼写一并清除，
   *   被删条目快照进 journal（B′ 语义保留）。`journal:false` = 只动台账
   *   （转录删除清账：状态未变，不造归档转移事实）
   * @returns 应入 journal 的行；`undefined` = 本次不落 journal
   */
  private recordArchiveFact(fact: {
    id: string
    op: 'archive' | 'unarchive'
    journalAt: number
    archivedAt?: number
    source?: LedgerSource
    reason?: string
    seal?: string
    actor?: string
    /** 件2 归因：发起腿身份（harness `ArchiveDriverSource` 自报值）。 */
    by?: string
    /** 另一种 id 拼写（目录段 vs `session-` 全形），删除时一并清除。 */
    altId?: string
    journal?: boolean
  }): JournalEvent | undefined {
    const canonical = canonicalSessionId(fact.id)
    if (fact.op === 'archive') {
      this.ledger.entries[canonical] = {
        archivedAt: fact.archivedAt ?? Date.now(),
        source: fact.source ?? 'observed',
        ...(fact.reason !== undefined ? { reason: fact.reason } : {}),
        ...(fact.seal !== undefined ? { seal: fact.seal } : {}),
        ...(fact.actor !== undefined ? { actor: fact.actor } : {}),
        ...(fact.by !== undefined ? { by: fact.by } : {}),
      }
      if (fact.journal === false) return undefined
      return {
        id: canonical,
        op: 'archive',
        at: fact.journalAt,
        ...(fact.actor !== undefined ? { actor: fact.actor } : {}),
        entry: { ...this.ledger.entries[canonical] },
      }
    }
    const erased = this.ledger.entries[canonical]
      ?? (fact.altId !== undefined ? this.ledger.entries[fact.altId] : undefined)
    delete this.ledger.entries[canonical]
    if (fact.altId !== undefined && fact.altId !== canonical) delete this.ledger.entries[fact.altId]
    if (fact.id !== canonical) delete this.ledger.entries[fact.id]
    if (fact.journal === false) return undefined
    return {
      id: canonical,
      op: 'unarchive',
      at: fact.journalAt,
      ...(erased !== undefined ? { entry: { ...erased } } : {}),
    }
  }

  /**
   * 事实事件腿（件1）：`workspace/session-archived` / `session-unarchiving` 到达时
   * 补账——**账从此绑在事实出口上**，任何通道归档都留痕（17 条双账漂移的根因洞）。
   *
   * 让路：本插件自己发起的转移已登记 {@link selfRecording}（发起方随后用更富的
   * `source/seal/actor/reason` 落账），命中即消费标记返回 → 一次状态转移 = 一行台账
   * + 一行 journal，不重不漏。
   *
   * `session-unarchiving` 在 durable write **之前**、harness try/catch 之外派发 →
   * 本方法**永不抛**（失败只 warn，账面交给下次对账；与缓存失效同款 loud-but-
   * non-blocking 形态）。
   */
  private recordExternalFact(nativeId: string | undefined, archived: boolean, by?: string): void {
    if (nativeId === undefined || nativeId === '') return
    const canonical = canonicalSessionId(nativeId)
    try {
      if (this.selfRecording.delete((archived ? 'archive:' : 'unarchive:') + canonical)) return
      // 幂等护栏：同一转移的重复事件不重记（既不把发起方写好的富条目冲成
      // `observed`，也不给 journal 造第二行）。判据 = 台账已记且时刻与 host 同刻
      // （±60s，发起方用自己钟、host 用归档同刻，两者只差毫秒级）。
      const existing = this.ledger.entries[canonical]
      if (archived) {
        if (existing !== undefined
          && Math.abs(existing.archivedAt - this.hostArchivedAt(nativeId)) <= 60_000) return
      } else if (existing === undefined) {
        return // 解档事实已清过账（或本就无账）→ 不重复落 journal
      }
      const event = this.recordArchiveFact({
        id: canonical,
        op: archived ? 'archive' : 'unarchive',
        journalAt: this.nextBatchAt(),
        ...(archived ? { archivedAt: this.hostArchivedAt(nativeId) } : {}),
        // 件2 归因：事件带哪条腿就记哪条腿；老 harness 不发 = 缺场（身份不明）
        ...(archived && by !== undefined ? { by } : {}),
      })
      if (event === undefined) return
      void this.flushLedger()
      void this.journal([event])
    } catch (error) {
      console.warn(`[dsh-session-archive] archive fact record failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** host 侧归档时刻（`archivedAtById`，archive-at-host-time-1114 权威）；缺场退当前钟。 */
  private hostArchivedAt(nativeId: string): number {
    const registry = this.serviceFace<{ archivedAtById?: Record<string, number | undefined> }>('workspaceRegistry')
    const stamped = registry?.archivedAtById?.[nativeId]
    return typeof stamped === 'number' && stamped > 0 ? stamped : Date.now()
  }

  // ------------------------------------------------------------------
  // Observed-archive backfill
  // ------------------------------------------------------------------

    // ------------------------------------------------------------------
  // Sources and protection
  // ------------------------------------------------------------------

  private async sources(): Promise<InventorySources> {
    const feed = this.serviceFace<{ list(request: unknown, signal: AbortSignal): Promise<{ items?: unknown[] }> }>('sessionController')
    const registry = this.serviceFace<{ list(): unknown[]; archivedSessionIds: readonly string[]; archivedAtById?: Record<string, number> }>('workspaceRegistry')
    return {
      feed: feed as never,
      registry: registry as never,
      dshHome: this.dshHome,
      ledger: this.ledger,
      projcacheFiles: this.projcacheFiles,
      dirIndex: await this.dirIndex.get(),
      // Awaited here (not in buildInventory): the memo's derivation is async
      // since the projection-cache index stopped being read synchronously.
      projcacheIndex: await this.projcacheIndex.get(),
    }
  }

  private serviceFace<T>(name: string): T | undefined {
    try {
      return (this.ctx as unknown as { get(name: string): unknown }).get(name) as T | undefined
    } catch {
      return undefined
    }
  }

  /** Live session ids (attached in this host process) — treated as in-use. */
  private liveSessionIds(): Set<string> {
    const store = this.serviceFace<LiveStoreFace>('sessions')
    const ids = new Set<string>()
    if (store === undefined || typeof store.list !== 'function') return ids
    try {
      for (const session of store.list() ?? []) {
        const id = (session as { id?: unknown })?.id
        if (typeof id === 'string') ids.add(canonicalSessionId(id))
      }
    } catch {
      // A failing store read degrades to feed-only protection.
    }
    return ids
  }

  /** Protection map shared by manual delete and auto cycles. */
  private protectedReason(currentSessionId: string | undefined, rows?: readonly ArchiveSessionRow[]): Map<string, string> {
    const map = new Map<string, string>()
    // Live-store members are held open by the running harness process even
    // when the feed reports them idle — a distinct, honest skip reason.
    for (const id of this.liveSessionIds()) map.set(id, 'attached')
    // Feed-reported running agents are protected even when the live store
    // lookup fails or lags.
    if (rows !== undefined) {
      for (const row of rows) {
        if (row.running && !map.has(row.id)) map.set(row.id, 'running')
      }
    }
    // The client reports the current session in the harness's native spelling;
    // rows are canonical.
    if (currentSessionId !== undefined && currentSessionId !== '') map.set(canonicalSessionId(currentSessionId), 'current')
    for (const id of this.busy) map.set(id, 'in-flight')
    return map
  }

  private statsFrom(results: readonly OpResult[], at: number): RunStats {
    let ok = 0
    let skipped = 0
    let failed = 0
    const entries: OpResult[] = []
    for (const result of results) {
      if (result.status === 'ok') ok += 1
      else if (result.status === 'skipped') {
        skipped += 1
        entries.push(result)
      } else {
        failed += 1
        entries.push(result)
      }
    }
    return { at, total: results.length, ok, skipped, failed, entries: capEntries(entries) }
  }

  // ------------------------------------------------------------------
  // Inventory
  // ------------------------------------------------------------------

  async inventory(): Promise<InventoryView> {
    // Captured before the pass, never after: a change landing mid-build bumps
    // archiveRev while the rows it would rewrite are still being assembled, so
    // a post-build read would advertise a revision this payload does not hold.
    // Reading it first keeps 整包.rev ≤ the rows' own state, which is the
    // direction §5.4's arbitration needs (a client may safely re-apply a delta
    // it already has; it may not skip one it never saw).
    const rev = this.archiveRev
    return this.viewOf(await this.buildFull(), rev)
  }

  /**
   * The wire view of one built inventory (serialized by the response cache).
   * @param rev - the archive revision captured **before** the pass that
   *   produced `built`; see {@link inventory} for why it is a parameter.
   */
  private viewOf(built: BuiltInventory, rev: number): InventoryView {
    return {
      generatedAt: Date.now(),
      rev,
      rows: built.rows,
      workspaces: built.workspaces,
      archivedSessionIds: built.archivedSessionIds,
      auto: this.autoView(),
    }
  }

  /**
   * One whole-inventory pass, retained as the structured fresh source
   * (方向②). This is now the ONLY full-rebuild call site in the service, and
   * it is never invoked inside {@link withLock}: mutating routes either take
   * targeted per-id state (方向①) or call this before acquiring the lock,
   * time-capped by the same 30 s abort the pass always had.
   */
  private async buildFull(signal?: AbortSignal): Promise<BuiltInventory> {
    const generation = this.stateGen
    const abort = signal === undefined
      ? AbortSignal.timeout(30_000)
      : AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    const built = await buildInventory(await this.sources(), abort)
    // Retain only when no mutation landed while this pass ran: a pre-mutation
    // snapshot must not answer post-mutation consumers.
    if (generation === this.stateGen) this.freshBuilt = { built, at: Date.now() }
    return built
  }

  /** The retained structured inventory while inside its freshness cap (方向②). */
  private peekFreshBuilt(maxAgeMs: number = FRESH_BUILT_TTL_MS): BuiltInventory | undefined {
    const retained = this.freshBuilt
    if (retained === undefined) return undefined
    const age = Date.now() - retained.at
    if (age < 0 || age > maxAgeMs) return undefined
    return retained.built
  }

  /**
   * Flip the archive state of exactly the ids one successful batch touched,
   * in the retained inventory (方向③ 定向失效受影响子集). The payload cache
   * still whole-invalidates through the SWR layer untouched; this only keeps
   * the structured memo honest so the next nearby consumer skips a rebuild.
   * Each touched row is rewritten the way a fresh pass would assemble it
   * (rows are immutable value objects): archive time prefers the host's
   * durable stamp over the ledger entry the batch just wrote, attribution
   * (source/reason/seal) rides that entry, and an unarchive drops every one
   * of those fields — the ledger entries are already deleted by the time
   * this runs — with `no-archive-time` following the same archived-only rule.
   */
  private patchFreshBuiltArchived(ids: readonly string[], archived: boolean, at: number): void {
    const retained = this.freshBuilt
    if (retained === undefined || ids.length === 0) return
    const wanted = new Set(ids.map((id) => canonicalSessionId(id)))
    // Host archive stamps, canonicalized the same way buildInventory does;
    // an absent face degrades to ledger-only times, never to a fabricated one.
    let hostTimes: Map<string, number> | undefined
    const registry = this.serviceFace<{ archivedAtById?: Record<string, number> }>('workspaceRegistry')
    if (archived && registry?.archivedAtById !== undefined) {
      try {
        hostTimes = new Map(Object.entries(registry.archivedAtById).map(([id, stamped]) => [canonicalSessionId(id), stamped]))
      } catch {
        hostTimes = undefined
      }
    }
    const rows = retained.built.rows
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (!wanted.has(row.id)) continue
      // Destructure the four archive-attribution fields away so a stale
      // override reason/seal can never survive an entry that lacks them.
      const { archivedAt: _archivedAt, archivedAtSource: _source, reason: _reason, seal: _seal, ...rest } = row
      const issues = row.issues.includes('no-archive-time')
        ? row.issues.filter((issue) => issue !== 'no-archive-time')
        : row.issues
      if (archived) {
        const nativeId = retained.built.nativeIds[row.id]
        const entry = this.ledger.entries[row.id] ?? (nativeId !== undefined ? this.ledger.entries[nativeId] : undefined)
        const archivedAt = hostTimes?.get(row.id) ?? entry?.archivedAt ?? at
        rows[index] = {
          ...rest,
          archived: true,
          archivedAt,
          ...(entry !== undefined ? { archivedAtSource: entry.source } : {}),
          ...(entry?.reason !== undefined ? { reason: entry.reason } : {}),
          ...(entry?.seal !== undefined ? { seal: entry.seal } : {}),
          issues,
        }
      } else {
        rows[index] = { ...rest, archived: false, issues }
      }
    }
    const list = retained.built.archivedSessionIds
    for (const id of ids) {
      const canonical = canonicalSessionId(id)
      const index = list.findIndex((entry) => canonicalSessionId(entry) === canonical)
      if (archived && index === -1) list.push(id)
      if (!archived && index !== -1) list.splice(index, 1)
    }
  }

  /**
   * Per-target archive state from targeted reads — the direction①
   * replacement for a whole-inventory rebuild on the archive/restore request
   * path. Existence matches `buildInventory` exactly: archive set ∪ session
   * directories ∪ feed rows, where the feed is consulted only for ids
   * neither the registry nor a directory already answered (a bare-layout
   * directory also waits on the feed to confirm its spelling). The
   * harness-native spelling resolves the way a full pass harvested it: the
   * archive set, then the feed — `sessionKnown` keys on the stored header
   * id, which production shows equals the directory basename in both
   * layouts (sampled 2026-11-15), so the directory basename is only the
   * backstop for a session no feed row lists.
   */
  private async targetStates(ids: readonly string[]): Promise<Map<string, TargetState>> {
    const states = new Map<string, TargetState>()
    for (const raw of new Set(ids)) {
      const id = canonicalSessionId(raw)
      states.set(id, { id, found: false, archived: false })
    }
    // 1. The archive set (in-memory): archived state + its native spelling.
    const registry = this.serviceFace<{ archivedSessionIds: readonly string[] }>('workspaceRegistry')
    try {
      for (const raw of registry?.archivedSessionIds ?? []) {
        const state = states.get(canonicalSessionId(raw))
        if (state === undefined) continue
        state.archived = true
        state.found = true
        if (raw !== state.id) state.nativeId = raw
      }
    } catch {
      // A failing registry read degrades to directory/feed discovery below.
    }
    // 2. Targeted directory stat: existence + seal-gate dir. A basename that
    //    differs from the canonical id is the legacy bare layout; hold it
    //    back from `nativeId` until the feed has had its say (a full pass
    //    took native ids from the feed first, and the fixture pairs a
    //    stripped directory with a prefixed feed id).
    const dirs = resolveSessionDirs(join(this.dshHome, 'sessions'), [...states.keys()])
    for (const [id, dir] of dirs) {
      const state = states.get(id)
      if (state === undefined) continue
      state.found = true
      state.dir = dir
      const base = basename(dir)
      if (base !== id && canonicalSessionId(base) === id) state.dirSpelling = base
    }
    // 3. Feed discovery for ids still without existence, plus bare-layout
    //    directories whose spelling the feed can confirm. Thin first (fast),
    //    subagent scope only if something is still missing.
    const want = new Set(
      [...states.values()]
        .filter((state) => !state.found || (state.dirSpelling !== undefined && state.nativeId === undefined))
        .map((state) => state.id),
    )
    if (want.size > 0) {
      const feed = this.serviceFace<{ list(request: unknown, signal: AbortSignal): Promise<{ items?: readonly { sessionId?: string }[] }> }>('sessionController')
      if (feed !== undefined) {
        const absorb = (items: readonly { sessionId?: string }[] | undefined): void => {
          for (const item of items ?? []) {
            if (typeof item.sessionId !== 'string' || item.sessionId === '') continue
            const state = states.get(canonicalSessionId(item.sessionId))
            if (state === undefined || !want.has(state.id)) continue
            state.found = true
            if (state.nativeId === undefined && item.sessionId !== state.id) state.nativeId = item.sessionId
            want.delete(state.id)
          }
        }
        try {
          absorb((await feed.list({}, AbortSignal.timeout(30_000))).items)
          if (want.size > 0) absorb((await feed.list({ includeSubagents: true }, AbortSignal.timeout(30_000))).items)
        } catch {
          // A failing feed leaves the remaining ids not-found — the same
          // degraded outcome a whole pass produces when its feed call dies.
        }
      }
    }
    // 4. Backstop: an id the feed never answered (still in `want`) that has
    //    a bare-layout directory resolves to its stored header id — what
    //    `sessionKnown` keys on, and the case a full pass could not answer
    //    either. An id the feed DID answer keeps the feed's decision: its
    //    nativeId stays undefined exactly when the feed spelling is already
    //    canonical. Archived ids are excluded: their archive-set spelling
    //    already answered, or the registry holds the canonical form the
    //    restore verb matches against.
    for (const state of states.values()) {
      if (want.has(state.id) && !state.archived && state.dirSpelling !== undefined) {
        state.nativeId = state.dirSpelling
      }
    }
    return states
  }

  /** Whole-row source for the automatic path: rows → per-target state (方向②). */
  private statesFromBuilt(built: BuiltInventory, ids: readonly string[]): Map<string, TargetState> {
    const byId = new Map(built.rows.map((row) => [row.id, row]))
    const states = new Map<string, TargetState>()
    for (const raw of new Set(ids)) {
      const id = canonicalSessionId(raw)
      const row = byId.get(id)
      const native = built.nativeIds[id]
      const dir = built.dirIndex.byId.get(id)
      states.set(id, {
        id,
        found: row !== undefined,
        archived: row?.archived === true,
        ...(row !== undefined ? { running: row.running } : {}),
        ...(native !== undefined ? { nativeId: native } : {}),
        ...(dir !== undefined ? { dir } : {}),
      })
    }
    return states
  }

  /**
   * The inventory document as the route serves it: one rebuild serialized
   * once, then the same bytes served verbatim inside the TTL window
   * ({@link InventoryResponseCache}). Mutating operations invalidate the
   * window; `hit`/`ageMs` travel to the wire as `x-dsh-inventory-cache` and
   * `age` so a cache hit is observable without parsing the body.
   */
  inventoryCached(): Promise<InventoryResponseServe> {
    return this.responseCache.serve()
  }

  /**
   * The panel's explicit refresh (#inventory-first-open-1120): drop the
   * title-file memo — the only memo with no TTL of its own, so a title that
   * lands on disk after a pass would stay invisible until the next mutation
   * clears it — plus the two 2 s index memos, then pay the rebuild for THIS
   * reader instead of answering with the retained bytes. Plain GETs keep the
   * stale-while-revalidate path untouched: the taskbot's 10 s poll must
   * never queue behind a refresh click.
   */
  async inventoryFresh(): Promise<InventoryResponseServe> {
    this.projcacheFiles.clear()
    this.dirIndex.invalidate()
    this.projcacheIndex.invalidate()
    return this.responseCache.rebuild()
  }

  /**
   * Whole-response rebuilds the response cache performed; diagnostics for
   * tests (the boot prewarm must issue one with no reader having asked).
   */
  get inventoryBuilds(): number {
    return this.responseCache.builds
  }

  autoView(): AutoStateView {
    return {
      ...(this.autoState.lastArchiveRun !== undefined ? { lastArchiveRun: this.autoState.lastArchiveRun } : {}),
      ...(this.autoState.lastDeleteRun !== undefined ? { lastDeleteRun: this.autoState.lastDeleteRun } : {}),
      ...(this.autoState.nextCheckAt !== undefined ? { nextCheckAt: this.autoState.nextCheckAt } : {}),
      cycleRunning: this.cycleRunning,
    }
  }

  // ------------------------------------------------------------------
  // handoff-state 读写面 (handoff-archive-unify-1223 G2)
  // ------------------------------------------------------------------

  /**
   * 停轮物化写腿：四元组算完 → §四 十一键状态（v3，含 `tm` 转录戳）→ `extensions.handoffState`
   * （载体只经 {@link writeHandoffState} 单一 adapter，判据点③ = 选项 A 事件
   * 载体，G1 在 harness `wt/handoff-archive-unify-1223` 落 `updateExtensions`）。
   *
   * 两清一留（archive-seal-fastpath-1224，判据源 = 用户「【不可物化】两清 一留」裁定；
   * v3 收窄 = archive-verdict-hotspot-1226 命中率腿）：
   * - 任一维 `unreadable` / third-source 命中 → **写码**（两清①，尝试在场
   *   可审计）：`transcript-taskref` → `bind:'t'`、`task-commits-unreadable`
   *   → `push:'ax'`/`debt.n:-2`（v3 可服务，读者以 `tm` 转录戳把门），其余
   *   仍写 `u`/`-1`，读者拒 `u` 回落现算（fail-closed 语义与旧跳过一致）
   *   + `dim-u:*` 响亮计数；
   * - 无四元组 / 行读不到 → **保留旧 state**（留）+ `retain:*` 响亮计数
   *   （{@link recordMaterializeSkip}，⛔ 不再静默 return）；
   * - 旧账行读不到 → **粘性优先**：`debt.adj` 是收口裁决，读不到旧值就绝不
   *   写新值（adj=[]，codesOfReadings 已保证其余维可表）。
   *
   * 写失败（adapter 缺缝 / 追加 rejection / 超 500 预算）向上抛 →
   * seal-state 响亮 warn（session id + 原因）。
   * @param sessionId - 停轮回调带回的会话 id。
   * @param result - 本轮 compute 的四元组结果（非四元组则保留旧账 + 计数）。
   */
  private async refreshHandoffState(sessionId: string, result: SealCheckResult): Promise<void> {
    // 生产 compute 缝 = sessionVerdict → ArchiveVerdict（带 readings/taskRef）；
    // 注入缝或 UNKNOWN 兜底的裸 SealCheckResult 没有 readings → 保留旧账 + 计数。
    const verdict = result as ArchiveVerdict
    const readings = verdict.readings
    if (readings === undefined) {
      recordMaterializeSkip('retain:no-readings')
      return
    }
    const codes = codesOfReadings(readings)
    const id = canonicalSessionId(sessionId)
    const row = await this.sessionQueryRow(id)
    if (row === null) {
      recordMaterializeSkip('retain:row-unreadable')
      return
    }
    const previous = handoffStateOfExtensions(row.extensions)
    const taskRef = this.rowTaskRef(row)
    // 半物化先记账（两清①：u 码落盘前响亮，⛔ 不静默）。
    if (codes.bind === 'u') recordMaterializeSkip('dim-u:contract')
    if (codes.e8 === 'u') recordMaterializeSkip('dim-u:e8')
    if (codes.push === 'u') recordMaterializeSkip('dim-u:push')
    if (codes.debtN === -1) recordMaterializeSkip('dim-u:debt')
    // 写后取值序（修法 A③）：fp 成分 = 板行行级 hash + ref 锚，均不受本次
    // `session/extensions` 追加影响（v2 已无 transcript mtime 分量），紧贴写前
    // 取值 = 「存进去的 = 下次读出来的」。
    const fp = await this.handoffFingerprintOf(id, taskRef)
    const fly = await this.flyCountOf(id)
    const arch = this.archivedBitOf(id) ? 1 : 0
    const tm = await this.transcriptStampOf(id)
    const state = buildHandoffState({
      fp,
      e8: codes.e8,
      push: codes.push,
      debtN: codes.debtN,
      adj: previous?.debt.adj ?? [],
      bind: codes.bind,
      fly,
      arch,
      ref: taskRef ?? '-',
      tm,
    })
    await writeHandoffState(this.ctx, id, state)
  }

  /**
   * The session's transcript content stamp (`mtimeMs:size`, `''` when the
   * source seam is absent or the transcript cannot be stat'ed) — the `tm` key
   * of the v3 state and the serve gate of its 可服务三码
   * (archive-verdict-hotspot-1226). `''` is fail-closed: a state written
   * without a readable stamp simply never serves those codes.
   * @param sessionId - canonical session id.
   */
  private async transcriptStampOf(sessionId: string): Promise<string> {
    const read = this.verdictSources.transcriptStamp
    if (read === undefined) return ''
    try {
      return await read.call(this.verdictSources, sessionId)
    } catch {
      return ''
    }
  }

  /**
   * 读面（列表灯 + seal-check 共用，one source both legs）：纯读
   * `row.extensions.handoffState`（O(1)，不再逐行现算）。`null` =
   * 缺字段 / JSON 坏 / 指纹失配 / 归档位漂移 / **ref 锚漂移**（两清② 绑定
   * 漂移清零）/ **通用 `u` 码**（两清① 半物化不服务；v3 可服务三码改由
   * transcript stamp 把门）/ 行读不到 →
   * 调用方一律 **回落现算兜底**（fail-closed 方向，⛔ 不许因为读不到就翻绿）。
   * @param sessionId - 会话 id（任意拼写，内部归一）。
   * @param memo - 单次请求去重（行 fetch 与板行指纹各一跳）。
   * @returns 新鲜状态 + 行上的 taskRef 锚，或 `null` = 请现算。
   */
  async readHandoffState(
    sessionId: string,
    memo?: VerdictMemo,
  ): Promise<{ readonly state: HandoffState; readonly taskRef?: string } | null> {
    const id = canonicalSessionId(sessionId)
    const row = await this.sessionQueryRow(id, memo)
    if (row === null) return null
    const state = handoffStateOfExtensions(row.extensions)
    if (state === null) return null
    // 归档位漂移防线：state 与行的 archived 不一致 → 现算（contract 维会翻红）。
    if ((state.arch === 1) !== (row.archived === true)) return null
    const taskRef = this.rowTaskRef(row)
    // 绑定锚漂移防线（两清②）：换绑 / 绑定增删 → ref 对不上 → 现算。
    if (state.ref !== (taskRef ?? '-')) return null
    // 半物化不服务（两清①，v3 收窄 = archive-verdict-hotspot-1226 命中率腿）:
    // 通用 `u`/`-1` 照拒；v3 可服务三码（`bind:'t'` / `push:'ax'` /
    // `debt.n:-2`）改由 transcript 内容戳把门 —— 写入后转录若被追加/改动，
    // stamp 对不上 → 现算（⛔ 永不拿旧转录证据当新结论）。
    if (state.e8 === 'u' || state.push === 'u' || state.bind === 'u' || state.debt.n === -1) return null
    if (state.bind === 't' || state.push === 'ax' || state.debt.n === -2) {
      const stamp = await this.transcriptStampOf(id)
      if (stamp === '' || state.tm !== stamp) return null
    }
    const fp = await this.handoffFingerprintOf(id, taskRef, memo)
    if (fp !== state.fp) return null
    return { state, ...(taskRef === undefined ? {} : { taskRef }) }
  }

  /**
   * One id's seal-check row — 读面换源（handoff-archive-unify-1223 G2）：
   * 新鲜状态纯读 O(1)；缺/坏/失配回落 {@link sessionVerdict} 现算。
   * 归档准入闸（C2）不走这里 —— 它直接调 `sessionVerdict` 现算，零改
   * （⛔ 归档准入 waterfall 本体不动）。
   */
  private async sealCheckRow(id: string, memo: VerdictMemo): Promise<ArchiveVerdict> {
    const served = await this.readHandoffState(id, memo)
    if (served !== null) return verdictRowOfState(id, served.state, served.taskRef)
    return this.sessionVerdict(id, memo)
  }

  /** One session's `session.query` row through the loopback face (`null` = 读不到/查无), deduped per request. */
  private async sessionQueryRow(sessionId: string, memo?: VerdictMemo): Promise<SessionQueryRow | null> {
    const origin = this.origin()
    if (origin === undefined) return null
    const id = canonicalSessionId(sessionId)
    // Shares the ONE per-request row fetch with the binding leg (`qrow:<id>`):
    // a seal-check that falls through from readHandoffState to sessionVerdict
    // pays one loopback ask, not two (archive-verdict-hotspot-1226 ①).
    // 查无 (`undefined`) and 读挂 (`null`) both fold to `null` here — this
    // caller's contract keeps them together (fail-closed either way).
    return (await sessionQueryRowShared(origin, id, memo)) ?? null
  }

  /** The row's taskRef anchor — the S0 dual-read (`extensions.taskRef ?? taskRef`). */
  private rowTaskRef(row: SessionQueryRow): string | undefined {
    const fromExtensions = row.extensions?.taskRef
    if (typeof fromExtensions === 'string' && fromExtensions !== '') return fromExtensions
    return row.taskRef
  }

  /**
   * The §四 input fingerprint for one session (v2 = 行级板行 block
   * sha1[:12]), deduped per request. Degrades to `b-` rather than throwing —
   * a component one side cannot read and the other can then mismatches,
   * which is exactly the fail-closed drift direction. Cross-repo contract =
   * m-note `task-status.py _handoff_state_fp_ok`（v2，golden vector 双侧钉）,
   * see {@link handoffFingerprint}.
   */
  private async handoffFingerprintOf(sessionId: string, taskRef: string | undefined, memo?: VerdictMemo): Promise<string> {
    const id = canonicalSessionId(sessionId)
    const compute = async (): Promise<string> => {
      let root: string | undefined
      try {
        const owner = this.verdictSources.workspaceOf(id)
        root = owner === undefined || owner === null ? undefined : this.verdictSources.workspaceRoot(owner)
      } catch {
        root = undefined
      }
      return handoffFingerprint({ root, taskRef })
    }
    if (memo === undefined) return compute()
    const key = `handoff-fp:${id}`
    const hit = memo.get(key)
    if (hit !== undefined) return hit as Promise<string>
    const pending = compute()
    memo.set(key, pending)
    return pending
  }

  /**
   * 在飞计数 = 归档准入 waterfall 同源（`workspace/session-activity` 的
   * turn/job/subagent/schedule 四族监听器各报一条）。face 缺席/读挂 → 0：
   * state 的 `fly` 是渲染位，归档门自身仍在写入时 fail-closed 现算
   * （设计 R5①），此处的 0 永不翻绿。
   */
  private async flyCountOf(sessionId: string): Promise<number> {
    try {
      const face = this.ctx as unknown as {
        waterfall?: (name: string, request: unknown, next: () => Promise<unknown[]>) => Promise<unknown[]>
      }
      if (typeof face.waterfall !== 'function') return 0
      const activity = await face.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      return Array.isArray(activity) ? activity.length : 0
    } catch {
      return 0
    }
  }

  /** 已归档位（§四 `arch`）：registry 面 O(1) 读；读挂 → 0（读面有 arch 漂移防线兜底）。 */
  private archivedBitOf(sessionId: string): boolean {
    const registry = this.serviceFace<{ archivedSessionIds?: readonly string[] }>('workspaceRegistry')
    try {
      const id = canonicalSessionId(sessionId)
      return registry?.archivedSessionIds?.some((sid) => canonicalSessionId(String(sid)) === id) === true
    } catch {
      return false
    }
  }

  /**
   * The six-value seal grouping for a batch of ids — the single implementation
   * behind both archive channels (contract C1: 分组实现全插件仅此一份): the
   * native dialog consumes it through `POST /seal-check`, the REST hard gate
   * calls {@link sessionVerdict} directly through {@link archive}. Since
   * lamp-wiring-1126 the grouping is the four-tuple structured recomputation
   * (可归档 = 回合约态 ∧ 验收E8 ∧ 产出入仓 ∧ 欠账显式化, §8.4) — never a
   * transcript read: a red dimension answers `UNSEALED` with the failing dim
   * named, an unresolvable source or id answers `UNKNOWN` (fail-closed, never
   * a silent pass), all four dimensions green answers `DONE`. `recheck` stays
   * on the wire for compatibility and no longer re-probes anything — the git
   * re-probe belonged to the retired transcript layer.
   *
   * 读面换源（handoff-archive-unify-1223 G2）：每 id 先纯读
   * `extensions.handoffState`（O(1)），新鲜即服务；缺字段/JSON 坏/指纹失配
   * → 回落现算兜底（fail-closed，⛔ 读不到不翻绿）。
   *
   * Sources dedup across the batch through one memo (one bindings fetch, one
   * FSM fetch, one debt scan per root, one save-status run per distinct
   * task), and the ids resolve in parallel: every leg is IO-bound.
   */
  async sealCheck(ids: readonly string[], options?: SealCheckOptions): Promise<ArchiveVerdict[]> {
    // 批2 handoff switches: `recheck` stays a wire-compatibility no-op for the
    // four-tuple (no memo stamp to re-probe); the handoff leg is opt-in and
    // additive — it never touches a four-tuple field or the 可归档公式.
    void options?.recheck
    const asked = options?.handoff ?? HANDOFF_DEFAULT
    const mode: HandoffMode = options?.handoffMode === 'block' ? 'block' : 'report'
    const states = await this.targetStates(ids)
    const memo: VerdictMemo = new Map()
    const rows = await Promise.all(ids.map((id): Promise<ArchiveVerdict> => {
      const state = states.get(id)
      if (state === undefined || !state.found) {
        // No existence answer = nothing to compute against: the same
        // fail-closed UNKNOWN tier the transcript layer used for a missing dir.
        return Promise.resolve({ id, verdict: 'UNKNOWN', detail: 'session-not-found', readings: unresolvedReadings(id) })
      }
      // G2 读面换源：新鲜 state 纯读服务，否则回落现算（sealCheckRow 内）。
      return this.sealCheckRow(id, memo)
    }))
    if (!asked) return rows
    // The handoff leg runs per row, in parallel with the others: each row is
    // bounded by the reader's own timeout and answers fail-closed on its own,
    // so one broken session can neither stall the batch nor green-wash it.
    // It attaches to EVERY row — including `session-not-found` (批2 测试③:
    // a missing id still gets a reading, never an absent field). 批3 归位:
    // the reading is assembled from the reader answer + this row's four-tuple
    // (§⑦ — 四元组降为 Q1/Q2/Q4 数据源, verdict = 两层二值 AND; row.verdict 不动).
    // 执行面只报面 (archive-handoff-gate-1206): the flat report fields ride
    // the reading — `handoffVerdict` = 两层 AND mirror, `handoffSessionVerdict`
    // + `wouldBlock` = 会话级 slice (formula 乙分层, callId
    // `call_00dda47be4f24dd1ad78fba1` — wouldBlock = session RED/UNKNOWN),
    // `lineRedCount` = 线级红计数（只报不拦）. All pure functions of the
    // reading, ⛔ never read back by the gate (default OFF = 只报不拦), so a
    // `wouldBlock: true` row still archives on today's four-tuple path.
    // oxlint-disable-next-line oxc/no-map-spread -- 行级字段增补（不可变拷贝），批2 既有形态（形态清账，语义零改）
    return Promise.all(rows.map(async (row): Promise<ArchiveVerdict> => {
      const handoff = await this.readHandoffFor(row, mode)
      const sessionVerdict = sessionVerdictOf(handoff)
      const reported: ArchiveVerdict = {
        ...row,
        handoff,
        handoffVerdict: handoff.verdict,
        handoffSessionVerdict: sessionVerdict,
        wouldBlock: sessionVerdict !== 'GREEN',
        lineRedCount: lineRedCountOf(handoff),
      }
      return reported
    }))
  }

  /**
   * One row's handoff reading: resolve the session's workspace root (the
   * reader's cwd = `workspace.path`, the m-note checkout), then run the
   * reader through the seam and merge its answer with the row's four-tuple
   * by the 归位表 (批3 §⑦) — `readHandoff` itself never throws and folds every
   * broken leg to a fail-closed raw answer; {@link assembleHandoff} then
   * renders the merged face (4 + 6×N rows, `question`/`sources`, 两层 AND).
   * @param row - the seal-check row (its `readings`/`taskRef` anchor the merge).
   * @param mode - the report/block switch the row was asked under.
   * @returns the reading to attach.
   */
  private async readHandoffFor(row: ArchiveVerdict, mode: HandoffMode): Promise<HandoffReading> {
    let root: string | undefined
    try {
      const workspaceId = this.verdictSources.workspaceOf(row.id)
      root = workspaceId === undefined || workspaceId === null
        ? undefined
        : this.verdictSources.workspaceRoot(workspaceId)
    } catch {
      root = undefined
    }
    const raw = await readHandoff(row.id, root, mode, this.handoffReader)
    return assembleHandoff(raw, { fourTuple: row.readings, taskRef: row.taskRef })
  }

  /** Loopback origin of this host; `undefined` before listen = every loopback source unreadable (fail-closed). */
  private origin(): string | undefined {
    const face = this.serviceFace<{ getOrigin?(): string }>('webServer')
    try {
      return typeof face?.getOrigin === 'function' ? face.getOrigin() : undefined
    } catch {
      return undefined
    }
  }

  /** Registry path of one workspace — the m-note root the two script legs run in. */
  private workspacePath(workspaceId: string): string | undefined {
    const registry = this.serviceFace<{ list(): readonly { id: string; path: string }[] }>('workspaceRegistry')
    try {
      return registry?.list().find((workspace) => workspace.id === workspaceId)?.path
    } catch {
      return undefined
    }
  }

  /**
   * The workspace whose durable `sessionIds` account holds a session — the
   * root key for an FSM-fallback binding (archive-reliable-managed-1128 子任务A
   * ③): the dispatch quick-ledger may have no record for the session, but the
   * registry row still owns it. `undefined` = no owner, `null` = the registry
   * face could not be read (both fold to `no-root` unreadable below).
   */
  private workspaceOwner(sessionId: string): string | undefined | null {
    const registry = this.serviceFace<{ list(): readonly { id: string; sessionIds?: readonly unknown[] }[] }>('workspaceRegistry')
    try {
      const list = registry?.list()
      if (!Array.isArray(list)) return null
      const wanted = canonicalSessionId(sessionId)
      const hit = list.find((workspace) =>
        Array.isArray(workspace.sessionIds)
        && (workspace.sessionIds as readonly unknown[]).some((sid) => typeof sid === 'string' && canonicalSessionId(sid) === wanted))
      return hit?.id
    } catch {
      return null
    }
  }

  /**
   * The four-tuple verdict for one session — THE single computation behind
   * both lamp legs and the archive gate (lamp-wiring-1126): same inputs, same
   * output, whatever the channel (先例 seal-lamp-consistency-1114).
   * @param id - canonical session id.
   * @param memo - per-request source dedup (see `VerdictMemo`); never crosses
   *   a request — every request recomputes from live sources (门 = 现算).
   */
  async sessionVerdict(id: string, memo?: VerdictMemo): Promise<ArchiveVerdict> {
    return computeFourTuple(id, this.verdictSources, memo)
  }

  /**
   * 串行闸判据（archive-abort-save-1202 ①）：这一刻该不该**推迟**这次归档。
   * 两条任一命中即延后（延后 = 不 abort + 登记待归 + 留痕，⛔ 不是拒绝）：
   *  ① **活轮在跑** —— 归档 abort 掉正在 save 收尾的轮 = 四起实证的病灶本体
   *     （`E8→E18→ArchiveLeg` <10s 打断 push/merge，代码困死 worktree）。全 source
   *     通吃、零 spawn：时序问题只看活轮，与判据无关。
   *  ② **交接两层判据非 GREEN** —— 判据单源 = 交接双层结构（用户 2026-12-09 裁定
   *     「可归档判据 = 最新的交接双层结构」），读取走 `readHandoffFor` 既有 seam
   *     （⛔ 不新造 spawn 点、⛔ 不改四元组判据、⛔ 不翻 `handoffEnforce` 全局闸
   *     —— 那个默认位是 T2 归用户的翻闸位，本单只借它的读取缝）。
   *     **全 source 通吃（裁定点 = 用户 2026-12-09 选丙）**：判据不分触发源，
   *     人工点按 / 自动 / 托管一视同仁；`force` 仍旁路（人已给真理由 = 老会话、
   *     无交接块的归档通道）。读取**只在四元组绿档之后**（非绿档照旧出
   *     `seal-required` 旧回执，且不付 spawn = 可用性②「红档不重复付费」）。
   * fail-closed：判据读不到 → `UNKNOWN` → 同样延后（宁晚归不误杀）。
   * @param id - canonical session id.
   * @param running - 该会话此刻是否有活轮（feed 读数）。
   * @param memo - 四元组 per-request 去重（与 seal gate 同一 memo，不重复现算）。
   * @returns 延后因（`undefined` = 放行继续走 seal gate）。
   */
  private async serialDeferReason(
    id: string,
    running: boolean,
    memo: VerdictMemo | undefined,
  ): Promise<string | undefined> {
    if (running) return 'turn-running（活轮在跑：归档排到轮 end，不 abort）'
    const seal = await this.sessionVerdict(id, memo)
    if (!isGreenSeal(seal.verdict)) return undefined
    const handoff = await this.handoffReading(seal, 'block', memo)
    const verdict = sessionVerdictOf(handoff)
    if (verdict !== 'GREEN') return `handoff-${verdict}（交接两层判据非 GREEN：排到轮 end 重算）`
    return undefined
  }

  /**
   * One id's handoff reading, paid ONCE per request: the serial gate and the
   * enforce leg (archive-handoff-gate-1206) fold the SAME answer out of the
   * per-request `VerdictMemo`, so a green row under `handoffEnforce: ON`
   * spawns the reader once, not twice (可用性②: spawn 只在即将放行的判定点、
   * 一次请求一付费；⛔ 不新造 spawn 点 —— 读取仍走 `readHandoffFor` 原缝)。
   * @param seal - the four-tuple row the reading is anchored to.
   * @param mode - the report/block switch the row is asked under.
   * @param memo - the caller's per-request memo (`undefined` = compute once, no cache).
   * @returns the merged handoff reading.
   */
  private async handoffReading(seal: ArchiveVerdict, mode: HandoffMode, memo: VerdictMemo | undefined): Promise<HandoffReading> {
    if (memo === undefined) return this.readHandoffFor(seal, mode)
    const key = `handoff:${mode}:${seal.id}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached as Promise<HandoffReading>
    const pending = this.readHandoffFor(seal, mode)
    memo.set(key, pending)
    return pending
  }

  /**
   * The archive seal gate for ONE id — THE single fold behind every gated
   * caller (contract C2: the manual `POST /archive` leg, the managed legs,
   * and — since session-row-build-1202 §九③ 补门接口化 — the janitor sweep's
   * automatic cycle). The four-tuple verdict stays `sessionVerdict`'s
   * (门 = 现算): this helper only FOLDS it, so a standard change upstream
   * lands on every leg at once — ⛔ no imported judge, no copied criterion.
   * Enforcement leg (archive-handoff-gate-1206): with `handoffEnforce` ON
   * the green-tier admission additionally reads the **session-layer**
   * handoff verdict (formula 乙分层 — 线级只报不拦, see the branch below);
   * OFF (default) walks the four-tuple path untouched.
   * @param id - canonical session id.
   * @param gate - the {@link ArchiveGate} the caller passed (may carry `force`).
   * @param memo - per-request source dedup (never crosses a request).
   * @returns a refusal receipt (the caller surfaces `skipped / seal-required`)
   *   or the ledger attribution + stop-turn the verdict implies.
   */
  private async sealGateVerdict(
    id: string,
    gate: ArchiveGate,
    memo: VerdictMemo | undefined,
  ): Promise<
    // Discriminated on `refused`: the refusal receipt carries the full
    // `SealRef` grouping the wire expects (`OpResult.seal`), while a pass
    // carries the LEDGER marker string (`sealMarker` / `stale`) — the two
    // consumers below narrow on the discriminant, so the field is never
    // one type forced onto both (typecheck fix: SealRef vs string).
    | { readonly refused: true; readonly seal: SealRef }
    | { readonly refused: false; readonly forced: boolean; readonly reason?: string; readonly seal?: string; readonly stopTurn: boolean }
  > {
    const seal = await this.sessionVerdict(id, memo)
    if (gate.force !== undefined) {
      // Forced pass: the whole batch archives under the caller's stated
      // reason, each entry carrying the seal judgement it overrode.
      return { refused: false, forced: true, reason: gate.force.reason, seal: sealMarker(seal), stopTurn: false }
    }
    if (isGreenSeal(seal.verdict)) {
      // Enforcement leg (执行面, archive-handoff-gate-1206): the switch
      // resolves ON → the ADMISSION decision reads the **session-layer**
      // verdict (formula 乙分层, callId `call_00dda47be4f24dd1ad78fba1`):
      // 会话级 GREEN admits, 会话级 RED refuses, 会话级 UNKNOWN fail-closed
      // refuses; 线级 red is report-only (`lineRedCount`) and never blocks.
      // The spawn runs only HERE (a row about to be admitted) through the
      // readings face's own seam/runner — ⛔ no new spawn point; OFF
      // (default) skips this block entirely, so the four-tuple path is
      // untouched. The four-tuple verdict stays the read-only source below
      // for stopTurn, the ledger marker and the行灯 — foldFourTuple 语义零改.
      if ((gate.handoffEnforce ?? HANDOFF_ENFORCE_DEFAULT) === true) {
        const handoff = await this.handoffReading(seal, 'block', memo)
        const sessionVerdict = sessionVerdictOf(handoff)
        if (sessionVerdict !== 'GREEN') return { refused: true, seal: handoffRefOf(sessionVerdict) }
      }
      // Green tier: archives exactly as before — no seal field.
      // 串行放行（archive-abort-save-1202 ①）：`noStopTurn` 只与本位 AND，判据本体零改。
      const stopTurn = gate.noStopTurn !== true && (seal.verdict === 'DONE' || seal.verdict === 'N_A')
      return { refused: false, forced: false, stopTurn }
    }
    if (isStaleSeal(seal)) {
      // Stale tier (裁定①): unreachable for four-tuple verdicts; the branch
      // stays for the six-value vocabulary's pass-through shape.
      return { refused: false, forced: false, seal: 'stale', stopTurn: false }
    }
    // Red (UNSEALED) and UNKNOWN: refuse this id with its grouping — the
    // receipt names the failing dimension (§8.4 缺因归因), and an unreadable
    // source is never fixed by an action (no remedy).
    return { refused: true, seal: fourTupleRefOf(seal) }
  }

  /**
   * 串行放行（archive-abort-save-1202 ①）：轮 end 时把 deferred 归档按**原样**重放。
   * 这就是「完全串行」的落点 —— 轮已结束 = save 与收尾都完成（面A 死前落盘完成，
   * handoff-design-1202 §4 时序不变式①），归档此刻才可能执行；重放带 `noStopTurn`，
   * 即便此刻已有新起的轮也**绝不** order stop。
   * L8b 批3b：FSM 文件网底（done 行 / ARCHIVE-HELD 意图补归 archive-held-race-
   * 1214）随 dsh-task-fsm 退役 —— 存量核销 2026-12-21 读数 = held 57/57 已归档、
   * done 腿 alive 未归档 0 → 摘除零损失；deferred 重放（上方）与台账幂等照旧。
   * 全程自带 try：放行失败只留痕，绝不打断轮尾 seal 投影。
   * @param id - 会话 id（`session/event` 原样带回的拼写，内部归一 canonical）。
   */
  private async releaseDeferred(id: string): Promise<void> {
    if (this.disposed) return
    const canonical = canonicalSessionId(id)
    try {
      const rec = this.deferredArchive.get(canonical) ?? this.deferredArchive.get(id)
      if (rec !== undefined) {
        this.deferredArchive.delete(canonical)
        this.deferredArchive.delete(id)
        const response = await this.archive([canonical], rec.source, undefined, rec.actor ?? SERIAL_ACTOR, { noStopTurn: true })
        console.warn(`[dsh-session-archive] SERIAL-RELEASE id=${canonical} source=${rec.source} → ${JSON.stringify(response.results)}`)
      }
    } catch (error) {
      console.warn(`[dsh-session-archive] SERIAL-RELEASE-FAILED id=${canonical} ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`)
    }
  }

  /**
   * The identity table for a set of ids (session-attention-ext-1228): one
   * batch read off the native `session.query` row face — `extensions.attention`
   * carries the class the dispatch plugin wrote into each Session's own
   * extension area. The device-level account file is gone from this path;
   * an unreadable face (no origin, non-200, malformed body) reads as an
   * EMPTY table — every target counts `human`, every session actor is
   * denied (fail toward refusing automation, same direction the absent file
   * had). `identityRows` is the spec seam; production resolves the loopback
   * origin at call time.
   * @param ids - canonical ids the caller needs (targets plus the session-shaped actor).
   * @returns identity classes keyed by canonical session id.
   */
  private async identityTable(ids: readonly string[]): Promise<Map<string, IdentityClass>> {
    const source: IdentityRowsSource = this.identityRows ?? (async (want) => {
      const origin = this.origin()
      if (origin === undefined || origin.trim() === '') return null
      return fetchSessionQueryRows(origin, want)
    })
    return readIdentityTable(source, ids)
  }

  /**
   * 托管档 query (2026-11-28, B-⑦ read face): the effective mode of each id —
   * override when set, else the 类型缺省 (row-perm-triaxis-1221: 冻结档位推导
   * 层已切除, 归档轴与冻结轴独立, 缺省 = 类型二分 human→非托管 / bot-*→托管).
   * The mode store itself is unreadable only when the whole read fails, which
   * the route turns into a loud 500 (fail-closed: the UI must not render a
   * default as if it were a fact).
   */
  async managedState(ids: readonly string[]): Promise<ManagedStateRow[]> {
    const doc = await readManaged(this.dshHome)
    if (doc === null) throw new Error('managed mode store unreadable')
    const identity = await this.identityTable(ids)
    return ids.map((id) => {
      const reading = resolveManaged(doc, id, identity.get(id))
      return { id, mode: reading.mode, source: reading.source, sessionType: identity.get(id) ?? 'human' }
    })
  }

  /**
   * 托管档 write (2026-11-28, B-⑦ override face): `mode` sets/clears the
   * per-session override — `'default'` removes it so the type default
   * applies again. Single-process read-modify-write like archiveOverride;
   * the store is written atomically (fsync + rename) by writeManaged.
   * Audit (managed-inventory-1130 分期①): each true change is journaled to
   * the shared `archive-events.jsonl` (`op: 'managed'`, from→to), best-effort
   * fail-open — see the body.
   */
  async setManaged(ids: readonly string[], mode: ManagedMode | 'default'): Promise<ManagedStateRow[]> {
    const doc = await readManaged(this.dshHome)
    if (doc === null) throw new Error('managed mode store unreadable')
    // managed-inventory-1130 分期① (审计令): every TRUE per-id change joins the
    // shared `archive-events.jsonl` journal as `op: 'managed'` with the
    // from→to pair; an id already holding the target value (or a clear with
    // no override) writes NOTHING — same-value writes stay silent. The
    // append rides the existing best-effort `this.journal()` channel
    // (fail-open: a journal failure warns and never blocks the override
    // write, same policy as the archive rows) and the batch timestamp comes
    // from the same `nextBatchAt()` clock — no new file, no new channel.
    let at: number | undefined
    const events: JournalEvent[] = []
    let changed = false
    for (const id of ids) {
      const from = doc.entries[id] ?? 'default'
      if (mode === 'default') {
        if (doc.entries[id] !== undefined) {
          delete doc.entries[id]
          changed = true
          at ??= this.nextBatchAt()
          events.push({ id, op: 'managed', at, from, to: 'default' })
        }
      } else if (doc.entries[id] !== mode) {
        doc.entries[id] = mode
        changed = true
        at ??= this.nextBatchAt()
        events.push({ id, op: 'managed', at, from, to: mode })
      }
    }
    if (changed) {
      await writeManaged(this.dshHome, doc)
      await this.journal(events)
      // 分期②: carry each TRUE-change id into the row payload — a record
      // append the `managed` projection folds into `session/list`. Best-effort
      // by contract (failures warn inside and self-heal at the next boot's
      // backfill; ⛔ no retry timers — availability four questions).
      for (const event of events) {
        const target = event.to === 'managed' || event.to === 'non-managed' ? event.to : null
        this.managedProjection?.syncById(event.id, target)
      }
    }
    return this.managedState(ids)
  }

  /**
   * Half-state reconciliation retired with dsh-task-fsm (L8b 批3b): the
   * report keyed on the FSM `done` scan had no successor 判据 (板行收口判据 =
   * 大改, 设计弃 = 最小案退役), and the held-intent heal died with the L4
   * heldArchive reader. 存量核销读数 (2026-12-21) proved the backlog empty.
   */

  // ------------------------------------------------------------------
  // Archive / unarchive
  // ------------------------------------------------------------------

  /** Fail-fast mutual exclusion: concurrent mutating callers get BusyError. */
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.lockHeld) return Promise.reject(new BusyError())
    this.lockHeld = true
    const run = (async () => fn())()
    const release = (): void => {
      this.lockHeld = false
      // Every locked operation changes archive state (or changed it partially
      // before failing), so the cached whole response is dropped here, once,
      // and the next inventory GET rebuilds. Reads that started during the
      // operation keep serving the pre-operation snapshot until it ends.
      this.responseCache.invalidate()
      // The structured memo rides the same notification (方向③ 复用 SWR 失效
      // 通知): bump the generation so any pass still in flight refuses to
      // retain its pre-mutation rows.
      this.stateGen += 1
      // The per-session projection-cache file memo rides it too (扩面并入
      // 2026-11-16, archive-title-memo-1116): unlike its TTL'd siblings it
      // has no expiry of its own, so a session whose title lands after one
      // pass already cached its title-less entry would keep showing
      // `no-title` until process restart. Every locked operation drops the
      // whole file memo — mutations are rare, the next pass pays one cold
      // re-read, and the stale-title window closes with this notification.
      this.projcacheFiles.clear()
    }
    run.then(release, release)
    return run
  }

  /**
   * Archive a batch of sessions. Every call passes the triclass identity
   * gate first (user ruling, 2026-10-29): the actor resolves against the
   * attention ledger and each target decides on its own — a denied id gets
   * `skipped / identity-denied` with both classes in `detail`, the rest of
   * the batch proceeds (no taint). The actor is persisted into every ledger
   * entry it archives, so attribution reads from the ledger instead of
   * transcript archaeology. When a seal gate is passed, it decides per id
   * after the identity gate (contract C2: green/stale archive, true red and
   * UNKNOWN refuse with `seal-required`, no batch contagion either).
   * @param ids - canonical session ids.
   * @param source - ledger source tag (`manual` from the REST route;
   * `managed` = 托管档 automatic archive, which additionally refuses ids
   * whose effective mode is non-managed or whose mode store is unreadable).
   * @param currentSessionId - caller's currently open session (auto path protection).
   * @param actor - who ordered this archive (deciding session id or channel
   * name); absent resolves to no identity, which the gate always refuses —
   * the route 400s before this can happen.
   * @param gate - archive seal gate (contract C2); absent = no seal reads.
   */
  async archive(ids: readonly string[], source: 'manual' | 'auto' | 'managed', currentSessionId?: string, actor?: string, gate?: ArchiveGate): Promise<BatchResponse> {
    // Manual archives decide from targeted per-id state (方向①) — no whole
    // inventory rebuild anywhere on this request path. The automatic path is
    // candidate-grade (its caller hands ids chosen from whole rows), so it
    // builds its own fresh inventory OUTSIDE the lock (方向②, fail-fast when
    // the lock is already held) and re-verifies each target inside it.
    if (source === 'auto' && this.lockHeld) throw new BusyError()
    const built = source === 'auto' ? await this.buildFull() : undefined
    // 托管档 (2026-11-28): read the mode store ONCE per batch. `null` =
    // unreadable — fail-closed, every id in this batch skips with
    // `managed-state-unreadable` (档位读失败拒绝自动化, 可用性门 §二).
    // `undefined` = source is not `managed`, the gate does not apply.
    const managedDoc: ManagedDocument | null | undefined = source === 'managed' ? await readManaged(this.dshHome) : undefined
    return this.withLock(async () => {
      const results: OpResult[] = []
      const events: JournalEvent[] = []
      const journalAt = this.nextBatchAt()
      const now = Date.now()
      const states = built === undefined ? await this.targetStates(ids) : this.statesFromBuilt(built, ids)
      // Identity gate, resolved once per batch from each Session's own
      // `extensions.attention` record (session-attention-ext-1228: batch read
      // over `GET /api/session.query?ids=`). The session-shaped actor joins
      // the batch — it is the decider, not a target, so it would otherwise
      // never be asked for — and an unrecorded actor must still resolve to
      // "denied".
      const actorId = actorSessionId(actor)
      const identity = await this.identityTable(actorId === undefined ? ids : [...ids, actorId])
      const actorClass = resolveActorClass(actor, identity)
      // Scoped duty exemption (duty-flag-guard-1121, ruling 2026-12-14): a
      // target with `duty: true` in $DSH_HOME/duty-flags.json may be
      // archived by a boss even when its class is human; an unreadable
      // ledger yields no exemption (fail toward refusing automation).
      const dutyIds = await readDutyFlags(this.dshHome)
      // Protection for the automatic path only: live-store/current/in-flight
      // come from in-memory state, the target's running flag rides its row.
      const protectedBase = source === 'auto' ? this.protectedReason(currentSessionId) : undefined
      // The four-tuple sources dedup across THIS batch only (门 = 现算): one
      // bindings fetch, one FSM fetch, one debt scan per root, one
      // save-status run per distinct task — never cached across requests.
      const gateMemo: VerdictMemo | undefined = gate === undefined ? undefined : new Map()
      const okIds: string[] = []
      for (const id of ids) {
        const state = states.get(id)
        if (state === undefined || !state.found) {
          results.push({ id, status: 'skipped', reason: 'not-found' })
          continue
        }
        const targetClass: IdentityClass = identity.get(id) ?? 'human'
        if (!mayArchive(actorClass, targetClass, dutyIds.has(id))) {
          results.push({
            id,
            status: 'skipped',
            reason: 'identity-denied',
            detail: `actor ${actorClass ?? 'unclassified'} cannot archive ${targetClass} session`,
          })
          continue
        }
        if (state.archived) {
          results.push({ id, status: 'skipped', reason: 'already-archived' })
          continue
        }
        if (protectedBase !== undefined) {
          const reason = protectedBase.get(id) ?? (state.running === true ? 'running' : undefined)
          if (reason !== undefined) {
            results.push({ id, status: 'skipped', reason: reason as OpResult['reason'] })
            continue
          }
        }
        // 托管档 (2026-11-28, B-⑧): only `source:'managed'` enforces it — a
        // human's manual archive works regardless of mode (非托管 = 等人工,
        // not 禁人工). Unreadable mode store → fail-closed skip for every id.
        if (source === 'managed') {
          // `undefined` is unreachable here (source is `managed`); `== null`
          // keeps TS's narrowing honest without a cast.
          if (managedDoc == null) {
            results.push({ id, status: 'skipped', reason: 'managed-state-unreadable' })
            continue
          }
          const reading = resolveManaged(managedDoc, id, identity.get(id))
          if (reading.mode !== 'managed') {
            results.push({ id, status: 'skipped', reason: 'not-managed', detail: `effective mode ${reading.mode} (${reading.source})` })
            continue
          }
        }
        // 串行闸（archive-abort-save-1202 ①）：与 seal gate 同位、逐 id、
        // manual/managed/auto 全 source 通吃 —— 裁定点 B：闸挂端点本身、不分触发源
        // （实证 3/4 = 用户手点 `entry:archive`、实证 1 = managed 自动腿，只挂 E18
        // 自动腿防不住手点）。force 旁路（人已给真理由，且 force 本就恒不 stopTurn
        // = 不产生 abort）。延后 ≠ 拒绝：登记待归 + 留痕，轮 end 由 `onTurnEnd` 放行。
        if (gate?.force === undefined) {
          const deferReason = await this.serialDeferReason(id, state.running === true, gateMemo)
          if (deferReason !== undefined) {
            this.deferredArchive.set(id, { source, ...(actor !== undefined ? { actor } : {}), at: Date.now() })
            results.push({ id, status: 'skipped', reason: 'deferred', detail: deferReason })
            console.warn(`[dsh-session-archive] SERIAL-DEFER id=${id} source=${source} ${deferReason}（登记待归，轮 end 放行）`)
            continue
          }
        }
        // Seal gate (contract C2 + lamp-wiring-1126 四元组): decided per id
        // after the existence checks, so one refused session never drags its
        // batch down (批内不连坐). The verdict is the structured four-tuple
        // recomputed live on this request — this chain never reads a
        // transcript (§8.4 机读现算,门永不用缓存). The fold itself lives in
        // `sealGateVerdict` — one implementation shared with the auto leg.
        let entrySource: LedgerSource = source
        let entryReason: string | undefined
        let entrySeal: string | undefined
        // C′ 归档即停轮 (2026-11-19 裁定, 加固B): only a **fresh-green** verdict
        // may order the archive with `stopActivity` — since lamp-wiring-1126
        // that is the four-tuple DONE the gate recomputed just now (N_A stays
        // in the branch for wire vocabulary; the tuple never emits it), so an
        // in-turn self-archive lands and its own turn stops after the write.
        // Force overrides the verdict but not this decision (the human channel
        // for stopping a live turn stays the native stop-and-archive dialog);
        // red and UNKNOWN never reach here — they refuse below.
        let stopTurn = false
        if (gate !== undefined) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- the gate folds the four dimensions fail-closed for THIS id before moving on: a sequential per-id compute is the design (each refusal must name its first red).
          const outcome = await this.sealGateVerdict(id, gate, gateMemo)
          if (outcome.refused) {
            results.push({ id, status: 'skipped', reason: 'seal-required', seal: outcome.seal })
            continue
          }
          if (outcome.forced) {
            entrySource = 'override'
            entryReason = outcome.reason
            entrySeal = outcome.seal
          } else {
            entrySeal = outcome.seal
            stopTurn = outcome.stopTurn
          }
        }
        this.busy.add(id)
        // 件1：先登记「本方即将落账」，事实事件到达时让路（一次转移 = 一行台账 + 一行 journal）
        this.selfRecording.add('archive:' + canonicalSessionId(id))
        try {
          // The registry records the harness's native id spelling; rows and
          // ledger keys stay canonical. `stopTurn` reaches the wrapper's 加固A
          // activity check (turn family alone) before any stop is ordered.
          // oxlint-disable-next-line eslint/no-await-in-loop -- 逐 id 顺序归档（busy 登记 → 归档 → 台账写入按 id 串行是设计；批内不连坐由上层判据保证）
          await archiveSession(this.ctx, state.nativeId ?? id, { stopTurn, source: 'plugin' })
          const fact = this.recordArchiveFact({
            id,
            op: 'archive',
            journalAt,
            archivedAt: now,
            source: entrySource,
            reason: entryReason,
            seal: entrySeal,
            actor,
            by: 'plugin',
          })
          if (fact !== undefined) events.push(fact)
          results.push({ id, status: 'ok' })
          okIds.push(id)
        } catch (error) {
          results.push({ id, status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        } finally {
          this.busy.delete(id)
          this.selfRecording.delete('archive:' + canonicalSessionId(id))
        }
      }
      await this.flushLedger()
      this.patchFreshBuiltArchived(okIds, true, now)
      await this.journal(events)
      return { results, freedBytes: 0 }
    })
  }

  async unarchive(ids: readonly string[]): Promise<BatchResponse> {
    return this.withLock(async () => {
      const results: OpResult[] = []
      const events: JournalEvent[] = []
      const journalAt = this.nextBatchAt()
      // Targeted per-id state (方向①): existence and archived-ness come from
      // the in-memory archive set and a directory stat — no full rebuild.
      const states = await this.targetStates(ids)
      const toUnarchive: string[] = []
      for (const id of ids) {
        const state = states.get(id)
        if (state === undefined || !state.found) {
          results.push({ id, status: 'skipped', reason: 'not-found' })
          continue
        }
        if (!state.archived) {
          results.push({ id, status: 'skipped', reason: 'not-archived' })
          continue
        }
        toUnarchive.push(id)
      }
      // 件1：先登记「本方即将落账」，事实事件到达时让路（一次转移 = 一行台账 + 一行 journal）
      for (const id of toUnarchive) this.selfRecording.add('unarchive:' + canonicalSessionId(id))
      try {
        // The registry records the harness's native id spelling; rows and
        // ledger keys stay canonical.
        await unarchiveSessions(this.ctx.workspaceRegistry, toUnarchive.map((id) => states.get(id)?.nativeId ?? id))
        for (const id of toUnarchive) {
          // B′ 快照语义由单一写者保留：被删条目原样进 journal
          const fact = this.recordArchiveFact({
            id,
            op: 'unarchive',
            journalAt,
            altId: states.get(id)?.nativeId,
          })
          if (fact !== undefined) events.push(fact)
          results.push({ id, status: 'ok' })
        }
        // 成功路径兜底：事件没派发的 id（registry 判定无变化）清残留标记，防集合膨胀
        for (const id of toUnarchive) this.selfRecording.delete('unarchive:' + canonicalSessionId(id))
      } catch (error) {
        for (const id of toUnarchive) {
          // 事件没走到的 id：清标记，别把「本方即将落账」留给下一次误判
          this.selfRecording.delete('unarchive:' + canonicalSessionId(id))
          results.push({ id, status: 'failed', reason: 'missing-seam', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        }
      }
      await this.flushLedger()
      this.patchFreshBuiltArchived(toUnarchive.filter((id) => results.find((r) => r.id === id)?.status === 'ok'), false, Date.now())
      await this.journal(events)
      return { results, freedBytes: 0 }
    })
  }

  // ------------------------------------------------------------------
  // Native-channel write-back (archive-override)
  // ------------------------------------------------------------------

  /**
   * Native-channel ledger write-back (contract C4). `mode: "force"` ends the
   * entry in `source: "override"` with its reason (blank/missing is rejected
   * up front with the same wording as `POST /archive` — force must state why,
   * force-reason-required-1128), the seal judgement, and — when the dialog
   * carried them — the gate's audit half `detail` + `readings`
   * (archive-dialog-detail-1230, 直存: the route validated the shape, this
   * layer stores it verbatim beside the seal marker); `mode:
   * "note"` adds the pinned `seal: "stale"` marker of the stale pass-through
   * tier without touching an existing entry's source. Both modes are idempotent
   * write-ups: an existing `archivedAt` is never reset (a write-back must not
   * refresh the 30-day retention countdown), and repeated identical calls
   * write nothing. Rows that already carry an archive time — the host's stamp
   * or a ledger entry — keep it, so write-back and the host stamp leave
   * exactly one entry (contract C5).
   *
   * Deliberately lock-free: one ledger document, atomic whole-file writes,
   * single-process read-modify-write.
   *
   * Targeted read (方向①, archive-override-noscan-1117): the native channel
   * always travels with its own seal and `note` never judges one, so the full
   * sessions-root index is only needed to *compute* a seal when a force
   * write-back carries none — that case probes just the named ids (the lookup
   * `sealCheck` already uses, equal to the full index restricted to them),
   * instead of re-walking the whole tree on every write-back (warm walk ran
   * ~1.3 s, cold ~14.5 s on a 2127-session root — the cost the native UI's
   * 5 s abort used to trip over).
   */
  async archiveOverride(
    ids: readonly string[],
    mode: 'force' | 'note',
    options: { reason?: string; seal?: string; detail?: string; readings?: FourTuple } = {},
  ): Promise<{ results: readonly ArchiveOverrideRow[] }> {
    const now = Date.now()
    // Front-loaded rejection (force-reason-required-1128): a force write-back
    // must state why. The route answers 400 before this method is reached;
    // here the guard fails closed for direct service callers, before any entry
    // is mutated, instead of normalizing blank into `override:no-reason`.
    const forcedReason = mode === 'force' ? normalizeOverrideReason(options.reason) : undefined
    const providedSeal = typeof options.seal === 'string' && options.seal.trim() !== '' ? options.seal.trim() : undefined
    // archive-dialog-detail-1230: the gate's audit half rides a force
    // write-back verbatim (直存 — the route validated the shape on the way in,
    // this layer never re-judges it). `note` never carries a seal judgement,
    // so it never carries one's detail/readings either.
    const forcedDetail = mode === 'force' && options.detail !== undefined ? options.detail : undefined
    const forcedReadings = mode === 'force' && options.readings !== undefined ? options.readings : undefined
    // Only a seal-less force needs transcript dirs at all; nothing else in
    // this method reads the sessions tree.
    const dirs = mode === 'force' && providedSeal === undefined
      ? resolveSessionDirs(join(this.dshHome, 'sessions'), ids)
      : undefined
    const results: ArchiveOverrideRow[] = []
    let changed = false
    for (const id of ids) {
      const existing = this.ledger.entries[id]
      let next: LedgerEntry
      if (mode === 'force') {
        next = {
          archivedAt: existing?.archivedAt ?? now,
          source: 'override',
          reason: forcedReason,
          seal: providedSeal ?? sealMarker(analyzeSeal(id, dirs?.get(id), { recheck: true })),
          ...(forcedDetail !== undefined ? { detail: forcedDetail } : {}),
          ...(forcedReadings !== undefined ? { readings: forcedReadings } : {}),
        }
      } else {
        next = existing !== undefined
          ? { ...existing, seal: 'stale' }
          : { archivedAt: now, source: 'observed', seal: 'stale' }
      }
      if (JSON.stringify(existing) !== JSON.stringify(next)) {
        // 件1 边界注记：这是 `op:'managed'` 的**元数据覆写**（seal/source 就地改），
        // 不是归档状态转移 → 不走 recordArchiveFact（那只收 `archive`/`unarchive`
        // 转移事实）；转移事实的唯一写口在该函数，本处属同插件内的第三类账。
        this.ledger.entries[id] = next
        changed = true
      }
      const entry = this.ledger.entries[id] as LedgerEntry
      results.push({
        id,
        status: 'ok',
        archivedAt: entry.archivedAt,
        source: entry.source,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...(entry.seal !== undefined ? { seal: entry.seal } : {}),
      })
    }
    if (changed) await this.flushLedger()
    return { results }
  }

  // ------------------------------------------------------------------
  // Physical delete
  // ------------------------------------------------------------------

  /**
   * Plan and execute one physical-delete batch. The plan is computed from a
   * fresh inventory with the full protection map; `expectedTotal` (the number
   * the user confirmed) must match or the whole batch aborts with a plan
   * mismatch so the UI can re-confirm.
   */
  async deleteSessions(ids: readonly string[], options: { currentSessionId?: string; expectedTotal?: number; source?: 'manual' | 'auto' } = {}): Promise<BatchResponse> {
    // Whole-row plan (cascade children, sizes, protection) needs a full
    // pass; it now runs OUTSIDE the lock (方向②) so a slow rebuild never
    // blocks concurrent archive/restore behind BusyError — the lock covers
    // plan verification and execution only. Always a fresh pass, never the
    // retained memo: cascade-child discovery must see rows this very moment
    // (recorded deviation from direction②'s reuse clause — a ≤15 s-old memo
    // could miss a child born inside the window and leak it past the delete).
    if (this.lockHeld) throw new BusyError()
    const built = await this.buildFull()
    return this.withLock(async () => {
      const protectedMap = this.protectedReason(options.currentSessionId, built.rows)
      const plan = planDelete(built.rows, ids, protectedMap)
      // A mismatch only matters when the host would delete MORE than the user
      // confirmed. Fewer targets mean the host protected sessions the client
      // did not know about — those surface as skipped results, never as an
      // error that blocks the whole batch.
      if (typeof options.expectedTotal === 'number' && plan.targets.length > options.expectedTotal) {
        throw new PlanMismatchError(plan)
      }
      if (!unarchiveSeamAvailable(this.ctx.workspaceRegistry)) {
        return {
          results: plan.targets.map((id) => ({ id, status: 'failed' as const, reason: 'missing-seam' as const, detail: 'workspace registry seam unavailable' })),
          freedBytes: 0,
        }
      }
      for (const id of plan.targets) this.busy.add(id)
      try {
        const response = await this.executeDelete(plan, built, options.source ?? 'manual')
        // Rows left storage: the retained memo cannot answer for them again.
        this.freshBuilt = undefined
        return response
      } finally {
        for (const id of plan.targets) this.busy.delete(id)
      }
    })
  }

  /**
   * The deletion pipeline, in the crash-safe order: archive markers, then
   * workspace rows, then per-session storage (rdb rows and files), then the
   * projection cache, then the archive ledger. A crash between steps leaves
   * the session unlisted but present — a retry finishes the job; it never
   * leaves a half-deleted session behind.
   */
  private async executeDelete(
    plan: ReturnType<typeof planDelete>,
    built: Awaited<ReturnType<typeof buildInventory>>,
    source: 'manual' | 'auto',
  ): Promise<BatchResponse> {
    const results = new Map<string, OpResult>()
    const targets = plan.targets
    const sizeById = new Map(built.rows.map((row) => [row.id, row.sizeBytes]))

    // 1. Archive markers (one public verb call per target).
    try {
      await unarchiveSessions(this.ctx.workspaceRegistry, targets.map((id) => built.nativeIds[id] ?? id))
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : String(error)
      return { results: targets.map((id) => ({ id, status: 'failed' as const, reason: 'missing-seam' as const, detail })), freedBytes: 0 }
    }

    // 2. Workspace rows.
    try {
      await removeFromWorkspaceRows(this.ctx.workspaceRegistry, targets)
    } catch {
      // Row cleanup failure does not stop storage deletion; the projection
      // already drops ids whose header is gone, and the next retry cleans up.
    }

    // 3. Storage: rdb rows and/or the session directory.
    const rdbPaths = rdbDbPaths(this.dshHome).filter((path) => isSessionRdb(path))
    const rowById = new Map(built.rows.map((row) => [row.id, row]))
    const deleted = new Set<string>()
    for (const id of targets) {
      try {
        const native = built.nativeIds[id]
        for (const dbPath of rdbPaths) {
          deleteRdbSession(dbPath, id)
          if (native !== undefined && native !== id) deleteRdbSession(dbPath, native)
        }
        const dir = built.dirIndex.byId.get(id)
        if (dir !== undefined) {
          removeSessionDir(dir, join(this.dshHome, 'sessions'))
        } else if (rdbPaths.length === 0 && rowById.get(id)?.issues.includes('no-data') !== true) {
          // The feed still lists this session but no storage answered —
          // refusing keeps the feed and the disk consistent.
          results.set(id, { id, status: 'failed', reason: 'unreadable', detail: 'no session storage found' })
          continue
        }
        deleted.add(id)
        results.set(id, { id, status: 'ok' })
      } catch (error) {
        results.set(id, { id, status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
      }
    }

    // The directories this batch removed are gone from here on; a later
    // inventory pass must re-walk rather than reuse the batch's own scan.
    if (deleted.size > 0) this.dirIndex.invalidate()

    // 4. Projection cache (index entry + per-session file), both spellings.
    await this.scrubProjcache(deleted, built.nativeIds)

    // 5. Archive ledger, both spellings（件1：台账只从单一写者出；转录删除 = 清账，
    //    状态未发生归档转移 → journal:false，不造转移事实）
    for (const id of deleted) {
      this.recordArchiveFact({
        id,
        op: 'unarchive',
        journalAt: this.nextBatchAt(),
        altId: built.nativeIds[id],
        journal: false,
      })
    }
    await this.flushLedger()

    let freedBytes = 0
    for (const id of deleted) {
      const size = sizeById.get(id)
      if (typeof size === 'number') freedBytes += size
    }
    void source
    // Protected members never entered the target set; surface their skip
    // reasons next to the per-target results.
    return { results: [...plan.skipped, ...targets.map((id): OpResult => results.get(id) ?? { id, status: 'failed', reason: 'error' })], freedBytes }
  }

  /** Best-effort projection-cache scrub; a stale cache entry is cosmetic. */
  private async scrubProjcache(ids: ReadonlySet<string>, nativeIds: Record<string, string> = {}): Promise<void> {
    const indexPath = join(this.dshHome, 'storages', 'session_projcache.json')
    // The index this pass rewrites is the memo's input: drop the retained parse
    // first, so a pass that follows a physical delete cannot answer with the
    // removed sessions' facts even while the window is still open.
    if (ids.size > 0) this.projcacheIndex.invalidate()
    // The index read is async since 0.4.12: the document is multi-megabyte,
    // and this scrub runs inside the delete pipeline on the shared event
    // loop — a synchronous read+parse here stalled every request while a
    // batch deleted. Missing (undefined) and corrupt both leave it alone.
    const raw = await this.readFile(indexPath)
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw) as { tables?: { sessions?: Record<string, unknown> } }
        const sessions = parsed.tables?.sessions
        if (sessions !== undefined) {
          for (const id of ids) {
            delete sessions[id]
            const native = nativeIds[id]
            if (native !== undefined && native !== id) delete sessions[native]
          }
          // Awaited so the scrub lands on disk before deleteSessions reports
          // success; a fire-and-forget write raced the caller's readers.
          await writeJsonAtomic(indexPath, parsed)
        }
      } catch {
        // A corrupt index is left alone; the harness owns it.
      }
    }
    const perSessionDir = join(this.dshHome, 'storages', 'session_projcache', 'sessions')
    try {
      for (const id of ids) {
        for (const spelling of [id, nativeIds[id]]) {
          if (spelling === undefined) continue
          const file = join(perSessionDir, `${spelling}.json`)
          if (existsSync(file)) unlinkSync(file)
        }
      }
    } catch {
      // Same best-effort contract.
    }
  }

  // ------------------------------------------------------------------
  // Automatic policies
  // ------------------------------------------------------------------

  async autoPreview(): Promise<AutoPreviewView> {
    const built = await this.buildFull()
    const now = Date.now()
    const protectedSet = new Set(this.protectedReason(undefined, built.rows).keys())
    const archiveCandidates = this.config.autoArchiveEnabled
      ? autoArchiveCandidates(built.rows, { days: this.config.autoArchiveDays, now, protectedIds: protectedSet })
      : []
    // A preview never writes: rows already carry their archive time (host
    // stamp first, ledger fallback — archive-at-host-time-1114), so these
    // candidates are the ones the next real cycle will compute.
    const deleteSeeds = this.config.autoDeleteEnabled
      ? autoDeleteSeedCandidates(built.rows, { retainDays: this.config.autoDeleteDays, now, runStartedAt: now, protectedIds: protectedSet })
      : []
    const plan = planDelete(built.rows, deleteSeeds.map((seed) => seed.id), this.protectedReason(undefined, built.rows))
    let deleteBytes = 0
    for (const id of plan.targets) {
      const size = built.rows.find((row) => row.id === id)?.sizeBytes
      if (typeof size === 'number') deleteBytes += size
    }
    return {
      archiveCandidates,
      deleteCandidates: plan.targets
        // oxlint-disable-next-line oxc/no-map-spread -- 条件字段增补（不可变拷贝），预览行构造既有形态（形态清账，语义保真）
        .map((id) => {
          const row = built.rows.find((entry) => entry.id === id)
          return { id, archivedAt: row?.archivedAt ?? 0, ...(row?.sizeBytes !== undefined ? { sizeBytes: row.sizeBytes } : {}) }
        }),
      deleteBytes,
    }
  }

  /**
   * Run one automatic cycle now (scheduler tick or manual trigger). The two
   * policies are independent: archive seeds from last-activity, delete seeds
   * from the recorded archive time strictly before this cycle started, so a
   * session archived by this very cycle is never deleted in it.
   */
  async runAutoCycle(kind: 'archive' | 'delete', currentSessionId?: string): Promise<RunStats> {
    // Candidate selection is inherently a whole-row scan; the pass runs
    // OUTSIDE the lock (方向②, fail-fast when already held) so a cycle never
    // holds the operation lock through an 11–21 s rebuild, and the ids it
    // chose are re-verified against live archive state inside the lock.
    if (this.lockHeld) throw new BusyError()
    const built = await this.buildFull()
    return this.withLock(async () => {
      this.cycleRunning = true
      const startedAt = Date.now()
      try {
        if (kind === 'archive') {
          const protectedSet = new Set(this.protectedReason(currentSessionId, built.rows).keys())
          const candidates = autoArchiveCandidates(built.rows, { days: this.config.autoArchiveDays, now: startedAt, protectedIds: protectedSet })
          // Targeted re-verify (方向②): a manual archive that landed while
          // this cycle's pass ran must not be re-stamped with a fresh ledger
          // entry (the harness verb is idempotent; the ledger clock is not).
          const liveArchived = new Set(
            (this.serviceFace<{ archivedSessionIds: readonly string[] }>('workspaceRegistry')?.archivedSessionIds ?? [])
              .map((id) => canonicalSessionId(id)),
          )
          const fresh = candidates.filter((entry) => !liveArchived.has(canonicalSessionId(entry.id)))
          // 归档门 (session-row-build-1202 §九③ 补门接口化, §六 接线现状的 C6
          // 收口): the auto leg now passes the SAME ArchiveGate the manual and
          // managed legs pass — no force (force 归人), red/UNKNOWN refuse per id.
          const response = await this.archiveInternal(fresh.map((entry) => entry.id), 'auto', built.nativeIds, {})
          const stats = this.statsFrom(response.results, startedAt)
          this.autoState.lastArchiveRun = stats
          await this.flushState()
          return stats
        }
        const protectedMap = this.protectedReason(currentSessionId, built.rows)
        const protectedSet = new Set(protectedMap.keys())
        // Rows carry their archive time from the host stamp (ledger fallback),
        // so planning starts straight from them; the existing
        // `archivedAt >= runStartedAt` rule still keeps anything stamped at or
        // after this cycle's start out of this cycle's delete set.
        const seeds = autoDeleteSeedCandidates(built.rows, { retainDays: this.config.autoDeleteDays, now: startedAt, runStartedAt: startedAt, protectedIds: protectedSet })
        // `lastDeleteRun` is a DELETION record: an archive time is not a
        // deleted session, and counting it as an `ok` entry would report
        // "N sessions cleaned up" for a run that removed nothing. That number is
        // also the field users read to tell whether auto-delete works at all, so
        // inflating it would fake the very signal issue #1908 was diagnosed with.
        if (seeds.length === 0) {
          const stats: RunStats = { at: startedAt, total: 0, ok: 0, skipped: 0, failed: 0, entries: [] }
          this.autoState.lastDeleteRun = stats
          await this.flushState()
          return stats
        }
        const plan = planDelete(built.rows, seeds.map((seed) => seed.id), protectedMap)
        const response = await this.executeDelete(plan, built, 'auto')
        this.freshBuilt = undefined
        const stats = this.statsFrom(response.results, startedAt)
        this.autoState.lastDeleteRun = stats
        await this.flushState()
        return stats
      } finally {
        this.cycleRunning = false
      }
    })
  }

    /** Archive without re-acquiring the lock (used inside cycles). */
  private async archiveInternal(
    ids: readonly string[],
    source: 'manual' | 'auto',
    nativeIds: Readonly<Record<string, string>>,
    gate?: ArchiveGate,
  ): Promise<BatchResponse> {
    const results: OpResult[] = []
    const events: JournalEvent[] = []
    const journalAt = this.nextBatchAt()
    const now = Date.now()
    const okIds: string[] = []
    // 归档门 (session-row-build-1202 §九③ 补门接口化): the sweep's auto leg
    // runs the SAME ArchiveGate fold the manual/managed legs pass — one
    // `sealGateVerdict`, red/UNKNOWN refuses THIS id only (批内不连坐).
    const gateMemo: VerdictMemo | undefined = gate === undefined ? undefined : new Map()
    // 串行闸（archive-abort-save-1202 ①）: the sweep's automatic leg folds the
    // SAME gate as `archive()` — the candidate snapshot is built OUTSIDE the
    // lock, so a turn that started after the pass must not be aborted here
    // either (四起实证的病灶腿之一 = 自动归档打断 save 收尾). The live feed
    // answer is read once per cycle, only when the gate can actually defer.
    const serialStates = gate !== undefined && gate.force === undefined ? await this.targetStates(ids) : undefined
    for (const id of ids) {
      let entrySource: LedgerSource = source
      let entryReason: string | undefined
      let entrySeal: string | undefined
      let stopTurn = false
      // 串行闸同位（延后 ≠ 拒绝：登记待归 + 留痕，轮 end 由 `onTurnEnd` 放行）。
      if (gate !== undefined && gate.force === undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- 与 archive() 同款逐 id 顺序折叠：每条延后各自留痕。
        const deferReason = await this.serialDeferReason(id, serialStates?.get(id)?.running === true, gateMemo)
        if (deferReason !== undefined) {
          this.deferredArchive.set(id, { source, at: Date.now() })
          results.push({ id, status: 'skipped', reason: 'deferred', detail: deferReason })
          console.warn(`[dsh-session-archive] SERIAL-DEFER id=${id} source=${source} ${deferReason}（登记待归，轮 end 放行）`)
          continue
        }
      }
      if (gate !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the same sequential per-id fold as archive(): each refusal must name its first red.
        const outcome = await this.sealGateVerdict(id, gate, gateMemo)
        if (outcome.refused) {
          results.push({ id, status: 'skipped', reason: 'seal-required', seal: outcome.seal })
          continue
        }
        if (outcome.forced) {
          entrySource = 'override'
          entryReason = outcome.reason
          entrySeal = outcome.seal
        } else {
          entrySeal = outcome.seal
          stopTurn = outcome.stopTurn
        }
      }
      this.busy.add(id)
      // 件1：先登记「本方即将落账」，事实事件到达时让路（一次转移 = 一行台账 + 一行 journal）
      this.selfRecording.add('archive:' + canonicalSessionId(id))
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- 逐 id 顺序归档（与 archive() 同款：busy → 归档 → 台账按 id 串行是设计）
        await archiveSession(this.ctx, nativeIds[id] ?? id, { stopTurn, source: 'plugin' })
        const fact = this.recordArchiveFact({
          id,
          op: 'archive',
          journalAt,
          archivedAt: now,
          source: entrySource,
          reason: entryReason,
          seal: entrySeal,
          by: 'plugin',
        })
        if (fact !== undefined) events.push(fact)
        results.push({ id, status: 'ok' })
        okIds.push(id)
      } catch (error) {
        results.push({ id, status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
      } finally {
        this.busy.delete(id)
        this.selfRecording.delete('archive:' + canonicalSessionId(id))
      }
    }
    await this.flushLedger()
    this.patchFreshBuiltArchived(okIds, true, now)
    await this.journal(events)
    return { results, freedBytes: 0 }
  }

  // ------------------------------------------------------------------
  // Scheduler
  // ------------------------------------------------------------------

  private armScheduler(catchUp: boolean): void {
    if (this.schedulerTimer !== undefined) clearTimeout(this.schedulerTimer)
    if (this.disposed) return
    const intervalMs = Math.max(15, this.config.checkIntervalMin) * 60_000
    const due = this.autoState.nextCheckAt
    // Catch-up: a persisted next check in the past fires shortly after boot.
    const delay = catchUp && due !== undefined && due <= Date.now()
      ? 2_000
      : Math.max(2_000, due === undefined ? intervalMs : due - Date.now())
    this.autoState.nextCheckAt = Date.now() + delay
    void this.flushState()
    this.schedulerTimer = setTimeout(() => {
      void this.tick()
    }, delay)
  }

  /**
   * One throttled subagent-reaper + cascade-ledger-reconcile pass
   * (archive-cascade-reap-1114, design §四/§五). Public for tests, like
   * `runAutoCycle`; `tick` is the production caller. Runs under the operation
   * lock like every other ledger-writing archive path (design §四 串行与失败
   * 形态): a held lock skips this round with `BusyError` and leaves the 24h
   * throttle unset; anything else propagates to `tick`, which logs loud and
   * still arms the next check. `lastReapAt` is set only after a fully
   * successful cycle (feed read → both passes → ledger flush), so a failure
   * retries on the next tick instead of waiting a day.
   */
  async reapIdleSubagents(): Promise<void> {
    const now = Date.now()
    if (now - this.lastReapAt < REAP_SCAN_INTERVAL_MS) return
    const feed = this.serviceFace<{ list(request: unknown, signal: AbortSignal): Promise<{ items?: unknown[] }> }>('sessionController')
    const registry = this.serviceFace<{ archivedSessionIds: readonly string[]; archivedAtById?: Record<string, number> }>('workspaceRegistry')
    if (feed === undefined) throw new Error('sessionController face unavailable')
    if (registry === undefined) throw new Error('workspaceRegistry face unavailable')
    await this.withLock(() => runReapCycle({
      now: Date.now,
      // inventory.ts 同款请求形 (design §四 扫描数据源): direct face, never
      // `sources()` — that would pull dirIndex/projcache, the banned big heads.
      listFeed: () => feed.list({ includeArchived: true, includeSubagents: true, trimHeavyProjections: true }, AbortSignal.timeout(30_000)),
      archivedSessionIds: () => registry.archivedSessionIds,
      archivedAtById: () => registry.archivedAtById,
      // Built inside the lock: live+busy at scan time; `running` rides each feed row.
      protectedIds: new Set(this.protectedReason(undefined).keys()),
      ledger: this.ledger,
      archive: (nativeId) => archiveSession(this.ctx, nativeId, { source: 'plugin' }),
      // Rejecting on purpose (unlike the silent `flushLedger` helper): a flush
      // failure must leave the throttle unset so the next tick retries it.
      flushLedger: async () => {
        if (!this.loaded) return
        await writeJsonAtomic(this.ledgerPath, this.ledger)
      },
    }))
    this.lastReapAt = Date.now()
  }

  private async tick(): Promise<void> {
    if (this.disposed) return
    const anythingEnabled = this.config.autoArchiveEnabled || this.config.autoDeleteEnabled
    if (anythingEnabled) {
      // runAutoCycle serializes through the lock; a held lock (manual batch)
      // delays this cycle without failing it — catch-up happens next tick.
      const currentSessionId = undefined
      try {
        if (this.config.autoArchiveEnabled) await this.runAutoCycle('archive', currentSessionId)
      } catch (error) {
        if (!(error instanceof BusyError)) {
          this.autoState.lastArchiveRun = {
            at: Date.now(),
            total: 0, ok: 0, skipped: 0, failed: 1,
            entries: [{ id: 'cycle', status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) }],
          }
          await this.flushState()
        }
      }
      // The delete cycle backfills on its own, inside its own lock and against
      // the rows it plans with, so this step exists for the deployment that
      // enables the backfill but not auto-delete: the list still shows the
      // recorded times. Running it here (never inside a cycle) keeps a single
      // lock acquisition in flight.
      try {
        if (this.config.autoDeleteEnabled) await this.runAutoCycle('delete', currentSessionId)
      } catch (error) {
        if (!(error instanceof BusyError)) {
          this.autoState.lastDeleteRun = {
            at: Date.now(),
            total: 0, ok: 0, skipped: 0, failed: 1,
            entries: [{ id: 'cycle', status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) }],
          }
          await this.flushState()
        }
      }
    }
    // Subagent reaper + cascade-ledger reconcile (archive-cascade-reap-1114,
    // design §四/§五): runs every tick regardless of the two cycle gates
    // above; a held lock skips this round (BusyError), anything else logs
    // loud and fails open — the schedule below still arms.
    try {
      await this.reapIdleSubagents()
    } catch (error) {
      if (!(error instanceof BusyError)) {
        console.error(`[dsh-session-archive] reaper cycle failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.autoState.nextCheckAt = Date.now() + Math.max(15, this.config.checkIntervalMin) * 60_000
    await this.flushState()
    this.armScheduler(false)
  }

  // ------------------------------------------------------------------
  // Preview
  // ------------------------------------------------------------------

  async preview(id: string): Promise<SessionPreviewView> {
    const controller = this.serviceFace<{ inspect?(sessionId: string, signal?: AbortSignal): Promise<{ meta?: { createdAt?: number; cwd?: string }; events?: readonly unknown[] }> }>('sessionController')
    // Structured fresh source first (方向②③): a memo hit skips the whole
    // pass; a memo miss for THIS id falls back to a fresh pass before
    // declaring not-found, so a session born inside the window never 404s.
    const retained = this.peekFreshBuilt()
    let built = retained ?? await this.buildFull()
    let row: ArchiveSessionRow | undefined = built.rows.find((entry) => entry.id === id)
    if (row === undefined && retained !== undefined) {
      built = await this.buildFull()
      row = built.rows.find((entry) => entry.id === id)
    }
    if (row === undefined) {
      throw new Error('session not found')
    }
    let meta = { createdAt: row.createdAt, cwd: row.cwd }
    let excerpt: SessionPreviewView['excerpt'] = []
    let messageCount = 0
    if (controller !== undefined && typeof controller.inspect === 'function') {
      try {
        // The harness knows the session under its native id spelling.
        const inspect = await controller.inspect(built.nativeIds[id] ?? id, AbortSignal.timeout(15_000))
        if (meta.createdAt === undefined && inspect.meta?.createdAt !== undefined) meta = { ...meta, createdAt: inspect.meta.createdAt }
        if (meta.cwd === undefined && inspect.meta?.cwd !== undefined) meta = { ...meta, cwd: inspect.meta.cwd }
        const messages = extractMessages(inspect.events ?? [])
        messageCount = messages.total
        excerpt = messages.excerpt
      } catch {
        // Preview failure keeps the basic-info view; the UI offers a retry.
      }
    }
    return {
      id,
      ...(row.title !== undefined ? { title: row.title } : {}),
      ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(row.sizeBytes !== undefined ? { sizeBytes: row.sizeBytes } : {}),
      messageCount,
      excerpt,
    }
  }
}

/**
 * Tolerant message extraction from session events: user/assistant message
 * events with string or block-array content. Unknown shapes are ignored, so
 * a malformed event never breaks the preview.
 */
export function extractMessages(events: readonly unknown[]): { total: number; excerpt: { role: string; text: string }[] } {
  const excerpt: { role: string; text: string }[] = []
  let total = 0
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    const record = event as { type?: unknown; data?: unknown }
    if (typeof record.type !== 'string') continue
    if (record.type !== 'user/message' && record.type !== 'assistant/message') continue
    const text = messageText(record.data)
    if (text === undefined) continue
    total += 1
    if (excerpt.length < PREVIEW_MESSAGE_CAP) {
      excerpt.push({ role: record.type === 'user/message' ? 'user' : 'assistant', text: text.length > PREVIEW_TEXT_CAP ? `${text.slice(0, PREVIEW_TEXT_CAP)}…` : text })
    }
  }
  return { total, excerpt }
}

function messageText(data: unknown): string | undefined {
  if (typeof data === 'string') return data
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as { text?: unknown; content?: unknown; message?: unknown }
  if (typeof record.text === 'string') return record.text
  const content = record.content ?? record.message
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string') {
        parts.push((block as { text: string }).text)
      }
    }
    const joined = parts.join('\n').trim()
    return joined === '' ? undefined : joined
  }
  return undefined
}
