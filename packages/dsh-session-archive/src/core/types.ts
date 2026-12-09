/**
 * Wire and view types shared by the host half and the browser half of
 * dsh-session-archive. Pure data — no runtime imports on either side.
 * @module @linxin666/dsh-session-archive/core/types
 */

/** Result status of one session inside a batch operation. */
export type OpStatus = 'ok' | 'skipped' | 'failed'

/**
 * Stable machine reason codes for skip/fail results. The client localizes
 * these; `detail` carries unlocalized context (an OS error, a path) when present.
 */
export type OpReason =
  | 'running'
  | 'attached'
  | 'current'
  | 'in-flight'
  | 'not-found'
  | 'already-archived'
  | 'not-archived'
  | 'family-protected'
  | 'unreadable'
  | 'missing-seam'
  | 'busy'
  | 'seal-required'
  // 串行闸（archive-abort-save-1202 ①）：活轮在跑 / 交接两层判据非 GREEN →
  // 不 abort、登记待归，归档排到该会话下一个轮 end 再放行（detail 带具体因）。
  | 'deferred'
  | 'identity-denied'
  | 'not-managed'
  | 'managed-state-unreadable'
  | 'error'

/** One row of the 托管档 query (`POST /managed` without mode) / write result. */
export interface ManagedStateRow {
  readonly id: string
  /** Effective mode: the override when set, else the session-type default. */
  readonly mode: 'managed' | 'non-managed'
  /** Where the effective mode came from: a human override or the type default. */
  readonly source: 'override' | 'default'
  /** Session type behind the default: unrecorded = human. */
  readonly sessionType: 'human' | 'bot-boss' | 'bot-worker'
}

/**
 * Seal (收口) verdict — the six-value grouping of the archive seal gate
 * (contract C1). The vocabulary is copied from the m-note preflight scanner
 * `scripts/dsh/session-sentinel-scan.mjs`; `DONE`/`N_A`/`NEUTRAL`/`LEGACY`
 * are green (archive as usual), `UNSEALED` and `UNKNOWN` are refused by the
 * REST hard gate unless forced, and `sentinel-stale` inside `UNSEALED` is the
 * degraded pass-through tier that archives with `seal: "stale"` recorded.
 */
export type SealVerdict = 'DONE' | 'N_A' | 'UNSEALED' | 'NEUTRAL' | 'LEGACY' | 'UNKNOWN'

/** Machine detail codes an `UNSEALED` verdict may carry (contract C1). */
export type SealUnsealedDetail =
  | 'sentinel-pending'
  | 'save-tail-no-sentinel'
  | 'save-trace-no-sentinel'
  | 'sentinel-stale'
  | 'work-trace-no-sentinel'

/**
 * One archive-blocking criterion, judged this run (archive-seal-criteria-1205).
 *
 * The rule tool owns every word on the wire: `name` / `expected` / `actual`
 * are Chinese text produced by the judgement itself and `actual` is the
 * reading taken **at judgement time** (实读末行、事件数、followUpCount、mtime)
 * — the dialog renders these four slots verbatim and interprets nothing, so a
 * criteria wording change ships in this package alone with zero UI change.
 */
export interface SealCriterion {
  readonly id: 'readable' | 'sentinel' | 'endorsement' | 'stale' | 'era'
  /** Dimension name (中文, tool-side single source). */
  readonly name: string
  /** 预期 — what the dimension requires (中文, tool-side single source). */
  readonly expected: string
  /** 现状 — the reading taken when this verdict was judged (computed, never canned). */
  readonly actual: string
  readonly state: 'pass' | 'fail' | 'na'
}

/**
 * One criterion of the handoff readings face (批2 数据面 + 批3 结构归位;
 * spec = m-note `content/tech/ai/dsh/handoff-standard-twolevel-1205.md` §五,
 * reader = `scripts/dsh/handoff-check.py`; 归位表 = m-note
 * `content/tech/ai/dsh/archive-handoff-gate-brief-1205.md` §⑦ 结构裁定,
 * 2026-12-06 T2 用户拍定「按两层总纲归位」).
 *
 * The first five fields are **name-identical** to {@link SealCriterion} — the
 * reader and this gate share one shape, so the dialog renders both through the
 * same slots (契约对照 = the spec's §五 table, reproduced in this file's
 * {@link HandoffReading} docs). `state` widens the seal vocabulary by
 * `unreadable` — the fail-closed value, which folds to verdict `UNKNOWN` and
 * never passes.
 *
 * 批3 结构归位增量（§⑦ 归位表）:
 * - `question` — the 总纲 slot this row answers: `s1`–`s4` = session-level
 *   constant items, `q1`–`q6` = the six questions per line. Every row on the
 *   wire carries exactly one; the merged face is **4 session + 6×N line rows,
 *   zero duplicates** (多算自查: `e8`/`pushed`/`contract`/`debt` never appear
 *   as their own rows — they ride Q1/Q2/Q4 as data sources, counted once).
 * - `sources` — machine-checkable source anchors (`bindings` / `fsm` /
 *   `save-status` / `debt-scan` / `handoff-check` / `grep-presence` …).
 * - `layer` — `session` vs `line` (line rows carry `lineRef`), and `lineRef`
 *   (the taskRef a line-level row judges).
 */
export interface HandoffCriterion {
  readonly id: string
  /** 维度名（中文，读取器单源；fail-closed 合成行 = 门侧口径）。 */
  readonly name: string
  /** 预期（中文，读取器单源；fail-closed 合成行 = 门侧口径）。 */
  readonly expected: string
  /** 现状（判定当刻现算读数；线级归位行含四元组并入读数）。 */
  readonly actual: string
  readonly state: 'pass' | 'fail' | 'na' | 'unreadable'
  /** The 总纲 slot (§⑦ 归位表): `s1`–`s4` 会话级常数项, `q1`–`q6` 线级六问。 */
  readonly question: HandoffQuestion
  /** Machine-checkable source anchors this reading came from (§⑦ 归位表 数据源列). */
  readonly sources: readonly string[]
  /** `session` = 会话级常数项; `line` = 线级六问（该行才有 `lineRef`）。 */
  readonly layer?: 'session' | 'line'
  /** 线级才有：本条判的 taskRef（复合键 = `layer` + `lineRef` + `question`）。 */
  readonly lineRef?: string
}

/** The 总纲 question slots (§⑦ 归位表): 会话级 S1–S4 常数项 + 线级六问 Q1–Q6. */
export type HandoffQuestion =
  | 's1'
  | 's2'
  | 's3'
  | 's4'
  | 'q1'
  | 'q2'
  | 'q3'
  | 'q4'
  | 'q5'
  | 'q6'

/**
 * The handoff verdict switch on `POST /seal-check` (批2,留位两态):
 * `report` (default) = 交接读数只报不拦 — the row keeps its four-tuple
 * `verdict` whatever the handoff says.
 *
 * ⚠️ **`block` is a placeholder in this batch**: it is parsed, echoed back on
 * the row and typed, but behaves EXACTLY like `report`. What a handoff red
 * would block is the pending T2 ruling (判据本体归用户, ask 已出) — until it
 * lands, the 可归档公式 is deliberately untouched and `block` must not be
 * read as "this can already refuse an archive". 拍定后另开一腿实现 block.
 *
 * 落点更新 (archive-handoff-gate-1206): the 拍定 landed as the archive
 * gate's `handoffEnforce` switch (default **OFF**) — enforcement lives on
 * the gate's admission decision, not on this request echo, so `block` keeps
 * echoing report on the seal-check face while the gate decides separately.
 */
export type HandoffMode = 'report' | 'block'

/**
 * The handoff readings appended to one `POST /seal-check` row (批2 数据面 +
 * 批3 结构归位). The reader's JSON travels through `sessionId`; `criteria` is
 * the **merged 归位 face** (§⑦, 2026-12-06 T2 拍定) — 会话级 4 问 (s1–s4) +
 * 每线 6 问 (q1–q6) × N, zero duplicates, every row carrying `question` +
 * `sources`; `verdict` is the **两层二值 AND**: 会话级全 AND ∧ (每线六问
 * AND) ∧ 各线 AND — 二值、不做分级 (分级否决判据源 = 2026-12-03).
 *
 * 归位 mapping: the four-tuple readings stay computed (`SealCheckResult.
 * readings`) but act **only as data sources** — `contract`→Q1, `e8 ∧ pushed`
 * (二值 AND, 只计一次)→Q2, `debt ∧ handoff-Q4`→Q4; `4t-*` no longer feeds
 * this face directly, and `4t-non-task` 的空转绿在本面作废 (N=0 只走会话级,
 * 仍能红). `mode` echoes the switch; `error` carries the fail-closed reason
 * when the reader itself could not be trusted (absent on a normal answer).
 *
 * Fail-closed by construction: a spawn failure, a timeout, a non-JSON or a
 * shape-invalid answer becomes `verdict: 'UNKNOWN'` with the 4 session rows
 * all `unreadable` — ⛔ never a green, never an omitted field.
 *
 * ⚠️ 批3 (A) 定案 (2026-12-06): this face is **report-only**; the four-tuple
 * `SealCheckResult.verdict` + `4t-*` detail + the archive 拒收面 are NOT
 * touched by the restructure (公式本体 = T2, (B) 接线列入待拍清单).
 */
export interface HandoffReading {
  readonly sessionId: string
  /** 两层二值 AND (§⑦ 聚合式): RED = 任一 fail, UNKNOWN = 无 fail 有 unreadable, GREEN = 全 pass|na 且会话级 ≥1 pass. */
  readonly verdict: 'GREEN' | 'RED' | 'UNKNOWN'
  /** 归位 face: 4 + 6×N rows, each carrying `question`/`sources`; zero duplicates. */
  readonly criteria: readonly HandoffCriterion[]
  readonly mode: HandoffMode
  /** Why this reading is synthetic (reader failed / timed out / bad shape); absent on a real answer. */
  readonly error?: string
}

/** One row served by `POST /seal-check` (contract C1). */
export interface SealCheckResult {
  readonly id: string
  readonly verdict: SealVerdict
  readonly detail: string
  /** Chat messages after the last sentinel-bearing message; stale rows only. */
  readonly followUpCount?: number
  /**
   * The newest last-turn assistant message's last non-empty line, as the gate
   * read it (seal-remedy-1119, 2026-11-19). Absent when no transcript could
   * be decoded far enough to have a last line; truncated for the wire.
   */
  readonly lastLine?: string
  /**
   * The five judging dimensions of this verdict (archive-seal-criteria-1205),
   * in fixed order readable → sentinel → endorsement → stale → era. Present
   * on every verdict this package derives — green tiers and `UNKNOWN` too —
   * with no tally: the caller counts `state` for 几维/几通过. Existing fields
   * (`verdict / detail / followUpCount / lastLine`) keep their semantics
   * untouched; rows produced by a caller that derives its own grouping may
   * omit the field, so consumers treat it as optional.
   */
  readonly criteria?: readonly SealCriterion[]
  /**
   * The session-local handoff readings for this row (批2 数据面,
   * archive-seal-criteria-1205): present only on `POST /seal-check` rows that
   * asked for them (`handoff: true` — the row-light pulls never ask, so they
   * pay no reader spawn; see {@link HandoffMode} for the report/block switch).
   * Additive: the four-tuple fields above keep their exact semantics, and the
   * the archive gate never reads this field (it computes its own reading
   * through the same seam when `handoffEnforce` resolves ON —
   * archive-handoff-gate-1206; the default OFF keeps the 可归档公式 on the
   * four-tuple exactly as before).
   */
  readonly handoff?: HandoffReading
  /**
   * Report-only mirror of {@link HandoffReading.verdict} on the row itself
   * (archive-handoff-gate-1206, 只报不拦): present exactly when `handoff`
   * is, so a consumer reads the flat verdict without digging into the
   * reading. Pure copy — the four-tuple `verdict`/`detail` above keep their
   * semantics untouched.
   */
  readonly handoffVerdict?: HandoffReading['verdict']
  /**
   * The session-layer slice of {@link handoff} (formula 乙分层,
   * callId `call_00dda47be4f24dd1ad78fba1`, archive-handoff-gate-1206):
   * the S1–S4 verdict folded from the face's `layer: 'session'` rows only —
   * the layer the enforcement leg hard-decides on when `handoffEnforce`
   * resolves ON. Report-only, present exactly when `handoff` is.
   */
  readonly handoffSessionVerdict?: HandoffReading['verdict']
  /**
   * Enforcement preview (report-only, formula 乙分层, callId
   * `call_00dda47be4f24dd1ad78fba1`): `true` exactly when the **session**
   * verdict is RED or UNKNOWN — i.e. the enforcement leg WOULD refuse this
   * row if `handoffEnforce` were ON. 线级 red does NOT set it (线级只报不拦,
   * see {@link lineRedCount}). A pure function of
   * {@link handoffSessionVerdict}; ⛔ the gate never reads it, so under the
   * default OFF a `wouldBlock: true` row still archives on the four-tuple
   * path (只报不拦, and a test pins that).
   */
  readonly wouldBlock?: boolean
  /**
   * How many line-layer (q1–q6) rows read `fail` (formula 乙, callId
   * `call_00dda47be4f24dd1ad78fba1`): 线级红只报不拦 — the report-only
   * carrier for line red, never an admission input. Present exactly when
   * `handoff` is; `0` when no line row failed.
   */
  readonly lineRedCount?: number
}

/**
 * The per-id seal attachment on a `seal-required` skip (contract C2).
 *
 * seal-remedy-1119 (2026-11-19, 甲「回执可执行化」裁定): a refused session
 * must receive an actionable receipt, not just the machine grouping — what
 * the gate read (`lastLine`), the shape its last line must take (`expected`)
 * and the one command that regenerates it (`remedy`) — so the caller can fix
 * its last line and retry instead of giving up (the receipt leg of C′'s
 * in-turn self-correction loop).
 */
export interface SealRef {
  readonly verdict: SealVerdict
  readonly detail: string
  /** The last line the gate actually read (the thing to fix). */
  readonly lastLine?: string
  /** The endorsement-line shape this verdict requires on the last line. */
  readonly expected?: string
  /** One-command remedy: regenerate the line, paste it whole, retry. */
  readonly remedy?: string
}

/** One per-session result inside a batch operation response. */
export interface OpResult {
  readonly id: string
  readonly status: OpStatus
  readonly reason?: OpReason
  readonly detail?: string
  /** Seal grouping for `seal-required` skips (contract C2). */
  readonly seal?: SealRef
}

/** Aggregate counters for one executed batch or automatic cycle. */
export interface RunStats {
  readonly at: number
  readonly total: number
  readonly ok: number
  readonly skipped: number
  readonly failed: number
  /** Failed and skipped entries with reasons, most recent first, capped. */
  readonly entries: readonly OpResult[]
}

/** Why a row is flagged in the quick "needs attention" filter. */
export type ArchiveIssueCode = 'no-title' | 'no-archive-time' | 'unreadable' | 'no-data'

/** One manageable session as rendered in the list. */
export interface ArchiveSessionRow {
  readonly id: string
  /** Absent means the title could not be determined. */
  readonly title?: string
  readonly createdAt?: number
  readonly cwd?: string
  /** Workspace records containing the session, empty when workspace-less. */
  readonly workspaceIds: readonly string[]
  readonly archived: boolean
  /** Present only when a reliable archive time exists (this plugin recorded it). */
  readonly archivedAt?: number
  /**
   * Where {@link archivedAt} came from; present only together with it.
   * `observed` marks a backfilled entry: the session was already archived when
   * this plugin first saw it, so the time is the observation moment, not the
   * real archive moment. `override` marks a forced archive carrying an
   * explicit reason (contract C3).
   */
  readonly archivedAtSource?: 'manual' | 'auto' | 'observed' | 'override' | 'managed'
  /**
   * Forced-archive reason from the ledger entry (`source: "override"`),
   * surfaced so the inventory can show why an archive was forced (contract C3).
   */
  readonly reason?: string
  /**
   * Seal marker from the ledger entry: `"stale"` for a degraded pass-through,
   * `"<VERDICT>:<detail>"` for a forced archive's seal judgement (contract C3).
   */
  readonly seal?: string
  /** Last activity from the authoritative session feed; absent when unknown. */
  readonly lastActivityAt?: number
  /** False when last activity could not be determined reliably. */
  readonly lastActivityReliable: boolean
  readonly sizeBytes?: number
  readonly running: boolean
  readonly blank: boolean
  readonly origin?: 'subagent'
  readonly parentId?: string
  readonly childIds: readonly string[]
  readonly childCount: number
  readonly issues: readonly ArchiveIssueCode[]
}

/** One workspace projection for filter chips and per-workspace selection. */
export interface WorkspaceView {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/** Full inventory document served to the browser half. */
export interface InventoryView {
  readonly generatedAt: number
  /**
   * The archive revision these rows were built as of (分期③,
   * archive-inventory-refresh-1129). Captured **before** the pass, so it is
   * never ahead of the rows it travels with — the client's §5.4 arbitration
   * (`整包.rev` vs the revision of the last applied patch) depends on that
   * direction: it may re-apply a delta it already holds, it may not skip one
   * it never saw.
   */
  readonly rev: number
  readonly rows: readonly ArchiveSessionRow[]
  readonly workspaces: readonly WorkspaceView[]
  readonly archivedSessionIds: readonly string[]
  /** Host-side current-session id when the feed exposes one. */
  readonly auto: AutoStateView
}

/**
 * One row's archive columns after a native archive/unarchive
 * (分期③ 真·增量刷新, archive-inventory-refresh-1129). A **field-level** delta,
 * not a whole row: the row's identity columns (title, cwd, activity, size) are
 * unchanged by an archive transition, and `inventory.ts` builds rows only inside
 * a full pass (`buildInventory`), so shipping a whole row would mean running
 * that pass on every event — the very full scan §5.2 forbids. Every field here
 * mirrors the archive columns of {@link ArchiveSessionRow}; the client replaces
 * them in place and drops the ones it omits.
 */
export interface ArchivePatchEntry {
  /** Row id as the inventory spells it (canonical form). */
  readonly id: string
  readonly archived: boolean
  readonly archivedAt?: number
  readonly archivedAtSource?: 'manual' | 'auto' | 'observed' | 'override' | 'managed'
  readonly reason?: string
  readonly seal?: string
}

/**
 * Answer to `GET /patch?rev=`. Either one step forward (`patch`, the single
 * archive-set change between the caller's rev and the host's) or a refusal to
 * guess (`full`: the caller is behind by more than one step, so its rows cannot
 * be patched field-wise and it must take a whole inventory instead).
 */
export type ArchivePatchResponse = { readonly rev: number; readonly patch: readonly ArchivePatchEntry[] } | { readonly rev: number; readonly full: true }

/** Automatic policy run status persisted across restarts. */
export interface AutoStateView {
  readonly lastArchiveRun?: RunStats
  readonly lastDeleteRun?: RunStats
  readonly nextCheckAt?: number
  readonly cycleRunning: boolean
}

/** Candidate preview for the automatic policies (no data modified). */
export interface AutoPreviewView {
  readonly archiveCandidates: readonly { id: string; lastActivityAt: number }[]
  readonly deleteCandidates: readonly { id: string; archivedAt: number; sizeBytes?: number }[]
  readonly deleteBytes: number
}

/** Delete plan preview: the confirm-dialog contract. */
export interface DeletePlanView {
  /** Ids the caller targeted directly. */
  readonly direct: readonly string[]
  /** Descendants pulled in by family cascade. */
  readonly descendants: readonly string[]
  /** Members (direct or descendant) skipped because they are protected, with reasons. */
  readonly skipped: readonly OpResult[]
  /** Final sessions the plan will delete. */
  readonly targets: readonly string[]
  readonly totalBytes: number
}

/** Request body for the batch routes. */
export interface BatchRequestBody {
  readonly ids: readonly string[]
  /** Client-declared current session; the host protects it defensively too. */
  readonly currentSessionId?: string
  /**
   * Who ordered this archive: the deciding session id (`session-…`) or a
   * human channel name (`manual`, …). Required by `POST /archive` (400
   * without it); the host resolves it against the attention identity table
   * and refuses ids the actor's class may not archive (triclass decision
   * table, 2026-10-29 ruling). It is also persisted into the archive ledger
   * entry as `actor`.
   */
  readonly actor?: string
  /**
   * Client-computed expected delete total (direct + descendants). When the
   * host plan disagrees the route answers 409 with the host plan so the UI
   * can re-confirm.
   */
  readonly expectedTotal?: number
}

/** Request body for `POST /seal-check` (contract C1). */
export interface SealCheckRequestBody {
  readonly ids: readonly string[]
}

/**
 * Request body for `POST /archive` once the seal gate exists (contract C2):
 * `force` only changes anything when it is exactly `true` together with a
 * non-empty `reason`; a non-boolean or absent `force` reads as "no force".
 */
export interface ArchiveGateBody extends BatchRequestBody {
  readonly force?: boolean
  readonly reason?: string
}

/**
 * Request body for `POST /archive-override` — the native-channel ledger
 * write-back (contract C4). `mode: "force"` records the forced archive with
 * a non-empty reason (blank/missing is refused with 400, the same judgement
 * and wording as `POST /archive`); `mode: "note"` records the stale
 * pass-through seal.
 */
export interface ArchiveOverrideBody {
  readonly ids: readonly string[]
  readonly mode: 'force' | 'note'
  readonly reason?: string
  readonly seal?: string
}

/** Batch route response. */
export interface BatchResponse {
  readonly results: readonly OpResult[]
  readonly freedBytes: number
}

/** Request body for the manual auto-cycle run route. */
export interface AutoRunBody {
  readonly kind: 'archive' | 'delete'
  readonly currentSessionId?: string
}

/** Session preview payload (basic info + content excerpt). */
export interface SessionPreviewView {
  readonly id: string
  readonly title?: string
  readonly createdAt?: number
  readonly cwd?: string
  readonly sizeBytes?: number
  readonly messageCount: number
  /** First messages, each truncated; role is 'user' | 'assistant'. */
  readonly excerpt: readonly { role: string; text: string }[]
}

/** Error body for plan mismatch (HTTP 409). */
export interface PlanMismatchBody {
  readonly error: 'plan-mismatch'
  readonly plan: DeletePlanView
}

/**
 * The archive-seal verdict this plugin computes at turn end and records for
 * the Host to carry (seal-light-host-state-1109 裁点1A): a structural payload
 * shaped to the Host's `SessionSealState` — the Host never interprets these
 * fields, it only shuttles them onto `api-session/status` frames and
 * `SessionSummary.projections.seal`.
 */
export interface SealVerdictPayload {
  /** The six-value group (contract C1 vocabulary). */
  readonly verdict: string
  /** Machine breakdown (contract C1 detail vocabulary). */
  readonly detail?: string
  /** Chat messages after the last sentinel; stale rows only. */
  readonly followUpCount?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Latest turn-end seal verdict; appended by the seal-state sync, folded by the `seal` projection. */
    'plugin:session-archive/seal': SealVerdictPayload
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * The archive-seal verdict folded from `plugin:session-archive/seal`
     * records: `null` until the turn-end compute lands one. Registered by
     * this plugin (裁点1A 插件算 host 持); the key rides Session summaries
     * (`wire.summary` default true) so `session/list` reconciles the pushed
     * status frame (裁点3A). Structurally identical to the Host's declaration
     * in session-controller types — keep the two shapes equal.
     */
    seal: SealVerdictPayload | null
  }
  interface SessionProjectionStateMap {
    /** Host fold state for `seal`: the latest payload, or `null` before the first record. */
    seal: SealVerdictPayload | null
  }
}
