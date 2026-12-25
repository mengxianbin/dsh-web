import z from 'schemastery'
import { HEARTBEAT_DEFAULT_PATH, STALL_HEARTBEAT_GRACE_MS, STALL_TURN_OPEN_MS } from './stall.ts'

/**
 * Plugin config shape. Schemastery validates shape only (absent keys pass
 * through); every default and clamp lives in {@link resolveConfig} so the
 * ruled values have exactly one home.
 */
export interface Config {
  /** Master switch for detection and logging (default true). */
  enabled?: boolean
  /** `shadow` logs decisions only; `live` also nudges (default shadow). */
  mode?: 'shadow' | 'live'
  /** Minimum spacing between planned revivals in ms (default and floor 10s). */
  staggerMs?: number
  /**
   * Replace the revive-class code list (拍板账⑨ 条件清单配置化). Absent keeps
   * the ruled {@link REVIVE_CODES} default. The whole list is replaced, never
   * merged: config only moves where the list lives — the ruling obligation
   * does not move, so changing values still requires a design §4.1 statistics
   * re-run before a new ruling. `STOP_CAUSES` is deliberately NOT configurable
   * (the design §7 triage ruling stays in code).
   */
  reviveCodes?: string[]
  /** Replace the wall-class code list (拍板账⑨); absent keeps the ruled {@link WALL_CODES} default. */
  wallCodes?: string[]
  /**
   * Stall probes on/off (pure-worker-migration-1123 §三 缺项①②, default true):
   * the owner-heartbeat and turnOpen death causes revive absorbed from the
   * retiring watchdog. `false` withdraws only the probes — the ruled
   * error-code account above is untouched either way.
   */
  stallWatch?: boolean
  /** Heartbeat staleness grace in ms (default 900_000 = watchdog `--grace-ms`). */
  stallHeartbeatGraceMs?: number
  /** Open-turn silence threshold in ms (default 1_800_000 = watchdog `--turn-open-stall-ms`). */
  stallTurnOpenMs?: number
  /** Taskbot checkpoint path (default `~/.dsh/taskbot-state.json`). */
  stallHeartbeatPath?: string
  /**
   * E13/E14 机械重派腿开关 (redispatch-killswitch-1211 停损, default **false**).
   *
   * The leg judged "unrevivable" from a bare 30-minute rescue-window timer
   * (`rescue-window-elapsed`), so a session parked on an unsettled ask — which
   * the nudge gate deliberately defers as design-intended waiting
   * (`ask-pending`, revive-askcard-skip-1127) — was chained into E13/E14 and
   * replaced by a second live session (2026-12-11 three-generation incident,
   * m-note `content/tech/ai/dsh/redispatch-liveness-criteria-1211.md` §一).
   * `false` withdraws ONLY this leg: the stall probes, the nudge account and
   * the E13/E14 transition API are untouched, and a human/event may still
   * post those events directly. `true` restores the leg verbatim; the ruled
   * "救不活" criteria fix (design §3) is a separate T2 change and must not be
   * smuggled in through this switch. Only meaningful when `mode: 'live'`.
   */
  redispatchEnabled?: boolean
}

export const Config: z<Config> = z.object({
  enabled: z.boolean(),
  mode: z.union([z.const('shadow'), z.const('live')]),
  staggerMs: z.number(),
  reviveCodes: z.array(z.string()),
  wallCodes: z.array(z.string()),
  stallWatch: z.boolean(),
  stallHeartbeatGraceMs: z.number(),
  stallTurnOpenMs: z.number(),
  stallHeartbeatPath: z.string(),
  redispatchEnabled: z.boolean(),
})

/**
 * The two configurable code lists (拍板账⑨): which codes classify as revive
 * vs wall. The code defaults are the ruled design values; profile config may
 * replace either list wholesale — config moves where the list lives, not the
 * ruling obligation behind it.
 */
export interface ConditionLists {
  revive: ReadonlySet<string>
  wall: ReadonlySet<string>
}

/** Fully resolved runtime config. */
export interface ResolvedConfig {
  enabled: boolean
  mode: 'shadow' | 'live'
  staggerMs: number
  /** Effective condition lists: profile config when present, else the ruled defaults. */
  conditions: ConditionLists
  /** Config keys that replaced a ruled default (empty = pure code defaults in force). */
  conditionOverrides: string[]
  /** Stall-probe tunables (stall.ts carries the ruled defaults; see {@link Config}). */
  stall: ResolvedStall
  /**
   * E13/E14 机械重派腿 armed (default **false** = 停损, redispatch-killswitch-1211).
   * Only `mode: 'live'` AND this flag mount the leg (see {@link Config}).
   */
  redispatchEnabled: boolean
}

/** Resolved stall-probe tunables (pure-worker-migration-1123 §三 缺项①②). */
export interface ResolvedStall {
  /** Probes armed (default true; `false` withdraws only the probes). */
  watch: boolean
  /** Heartbeat staleness grace (ms, default 900_000). */
  heartbeatGraceMs: number
  /** Open-turn silence threshold (ms, default 1_800_000). */
  turnOpenMs: number
  /** Taskbot checkpoint path (default `~/.dsh/taskbot-state.json`). */
  heartbeatPath: string
}

// ── Ruled parameters (design session-auto-revival-design-1102 §四; 实施不改值 —
// changing any of these requires re-running the statistics scan and a new ruling).
/** Rolling revival quota window: 4h per session chain (分罐不分池). */
export const QUOTA_WINDOW_MS = 4 * 60 * 60 * 1000
/** Revivals allowed per chain inside {@link QUOTA_WINDOW_MS}. */
export const QUOTA_MAX = 4
/** Revive -> die again within this window trips the session breaker. */
export const BREAKER_WINDOW_MS = 10 * 60 * 1000
/** Same-cause errors inside this window form one wave. */
export const WAVE_WINDOW_MS = 15 * 60 * 1000
/** No new same-cause error for this long releases the held sessions. */
export const WAVE_COOLDOWN_MS = 5 * 60 * 1000
/** Configurable stagger floor: below this a config value clamps up with a warn. */
export const STAGGER_MIN_MS = 10_000
/** Default revival stagger (design §四: 间隔可配，初值 10s). */
export const STAGGER_DEFAULT_MS = 10_000
/**
 * Context watermark: at or above this many tokens a session parks, never nudges.
 *
 * Raised from 300_000 to 1_000_000 on 2026-11-14 (user ruling): the 300k line
 * still parked sessions the compactor handles — the boot sweep on 2026-11-13
 * 23:56 held a 312,397-token orphan at `context-limit` while its surface was
 * only ~195k, and the session needed a manual attach to wake. Compaction owns
 * overflow at 300k (thresholdRatio 0.3 of the 1M window), so at the full 1M
 * window this line no longer fires in practice and every session the
 * compactor can handle wakes automatically; the literal stays as the
 * fail-safe for a genuinely full context. This is the one ruled parameter of
 * §四 that moved (150k -> 300k on 2026-11-13, -> 1M on 2026-11-14): the
 * ruling that froze the rest is the same clause, and each new ruling
 * supersedes it for this value alone.
 */
export const CONTEXT_LIMIT_TOKENS = 1_000_000

/**
 * Codes whose sessions are revived (design §4.2: 只计可复活类).
 *
 * `content_filter` and `MALFORMED_RESPONSE` joined this list on 2026-11-08
 * (拍板⑬ admission ruling): the corpus re-run behind it measured both as
 * continue-recoverable — a human continue completed the next turn in 6/8
 * content_filter sessions (55% event-level, same band as TRANSPORT's 59%)
 * and 6/8 MALFORMED_RESPONSE errors — while the wall premise ("a revival
 * would hit the same wall") does not hold for either: the same route
 * recovers on a plain re-send. `content_filter` never arrives as a harness
 * code (the harness folds it into `PI_AI_ERROR`), so {@link refineFailureCode}
 * materializes it from the failure message before classification.
 */
export const REVIVE_CODES: ReadonlySet<string> = new Set([
  'TRANSPORT',
  'TIMEOUT',
  'content_filter',
  'MALFORMED_RESPONSE',
])

/**
 * Message-level content-filter signature (2026-11-08 admission ruling): the
 * harness classifies a provider content-filter stop through
 * `classifyPiAiError`, whose text table has no content_filter arm, so the
 * cause only survives in the message (`Provider finish_reason: content_filter`)
 * under the catch-all `PI_AI_ERROR`. A match under that catch-all refines the
 * code to `content_filter`; every other code passes through untouched.
 * Scoped to `PI_AI_ERROR` because that is the bucket the corpus shows the
 * filter landing in (11/11 observed cases); HTTP-level rejections keep their
 * own codes and their own classification.
 */
export const CONTENT_FILTER_RE = /\bcontent_filter\b/i

/**
 * Message-level repetition-truncation signature (degrade-expand-1225 分期3
 * 甲案): the harness folds a provider `repetition_truncation` finish into
 * `PI_AI_ERROR` exactly like content_filter — the finish_reason only
 * survives in the message (`Provider finish_reason: repetition_truncation`)
 * under the catch-all. A match under that catch-all refines the code to
 * `repetition_truncation` (the finish_reason verbatim, same shape as
 * content_filter), so the death becomes statable: the coarse bucket is what
 * selflearn parks out of the statistics (its `NON_STAT_CODES`), which kept
 * 拍板⑭'s n≥10 ∧ rate≥0.55 auto-admission from ever seeing this cause.
 * This opens step ① only — classification, the ruled lists, and the
 * admission ring stay untouched and take over from here.
 */
export const REPETITION_TRUNCATION_RE = /\brepetition_truncation\b/i

/**
 * Refine a raw harness failure code with its message (2026-11-08 admission
 * ruling): `PI_AI_ERROR` + a content_filter message → `content_filter`;
 * `PI_AI_ERROR` + a repetition_truncation message → `repetition_truncation`
 * (degrade-expand-1225 分期3 甲案).
 * Classification stays entirely in the ruled lists — this only decides
 * which code they see.
 * @param code - the harness failure code.
 * @param message - the failure message, when present.
 * @returns the refined code to classify.
 */
export function refineFailureCode(code: string, message: string | undefined): string {
  if (code !== 'PI_AI_ERROR') return code
  if (message === undefined) return code
  if (CONTENT_FILTER_RE.test(message)) return 'content_filter'
  return REPETITION_TRUNCATION_RE.test(message) ? 'repetition_truncation' : code
}

/**
 * Stop causes folded into the revival flow by the 2026-11-07 triage ruling
 * (design session-auto-revival-design-1102 §7.2): `max-tokens` is a `turn/end`
 * reason whose turn produced output up to the ceiling — the provider answered,
 * only the response was truncated; `durability-flush` is the goal-round-driver
 * warn line when a checkpoint flush fails and the driver disarms. Both are
 * synthetic (not `LlmFailure.code`s), kept out of the ruled {@link REVIVE_CODES}
 * literal so the §4.2 accounting stays as ruled; they enter through
 * {@link classifyFailure} and consume the same 4h x 4 can, breaker, and wave as
 * network deaths. `MAX_TOKENS` (compaction, uppercase) must stay non-revive —
 * the sets are case-sensitive on purpose.
 */
export const STOP_CAUSES: ReadonlySet<string> = new Set(['max-tokens', 'durability-flush'])

/**
 * Warn-line signature emitted by goal-round-driver when a durability flush
 * fails; capture group 1 is the agent id, which equals the session id
 * (AgentRegistry.enter throws unless `agent.id === agent.session.id`).
 */
export const DURABILITY_WARN_RE = /durability checkpoint failed for agent "([^"]+)"/

/**
 * Turn-end markers that park as evidence only (design §7.1: session
 * resume/fork never auto-continues — they are lifecycle closers, not
 * failures). A set check rather than literal comparisons: the published
 * `dsh-session` types lag the harness repo and do not declare `forked` yet,
 * while the runtime event stream already carries it.
 */
export const PARKED_TURN_END_REASONS: ReadonlySet<string> = new Set(['interrupted', 'forked'])

/**
 * Wall codes (design §4.2 撞墙类): zero quota consumption, no revival, the
 * session suspends until `resetsAt`. The first entries are the design
 * literal list minus `MALFORMED_RESPONSE` and `content_filter` (both moved
 * to {@link REVIVE_CODES} by the 2026-11-08 admission ruling, 拍板⑬ — the
 * corpus re-run showed continue recovers them); the following blocks map its
 * `AUTH` and `模型配置` categories onto the concrete codes the harness emits.
 */
export const WALL_CODES: ReadonlySet<string> = new Set([
  // design §4.2 literal list (minus the two admit-class codes, 拍板⑬)
  'QUOTA',
  'AUTH',
  'INVALID_REQUEST',
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  // design `模型配置` category -> harness model-configuration codes
  'MODEL_UNSUPPORTED',
  'INVALID_CONFIG',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  // design `AUTH` category -> credential walls that carry their own codes
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
])

/** Failure classes of one `turn/end` error. */
export type FailureClass = 'revive' | 'wall' | 'other'

/** The ruled condition lists in force when profile config does not override them (设计裁定值 = 代码默认值). */
export const RULED_CONDITIONS: ConditionLists = { revive: REVIVE_CODES, wall: WALL_CODES }

/**
 * Classify an `LlmFailure.code` (or a synthetic stop cause): revive-class
 * enters the revival flow, wall-class records a zero-consumption suspension,
 * everything else is observed and logged but never revived (design §4.2
 * enumeration; stop causes added by design §7.2 — same chain, new causes).
 * `conditions` defaults to the ruled lists; the policy passes the effective
 * (possibly profile-overridden) lists. `STOP_CAUSES` folds regardless — the
 * §7 triage ruling stays in code and is not configurable.
 */
export function classifyFailure(code: string, conditions: ConditionLists = RULED_CONDITIONS): FailureClass {
  if (conditions.revive.has(code) || STOP_CAUSES.has(code)) return 'revive'
  if (conditions.wall.has(code)) return 'wall'
  return 'other'
}

/** Nudge text a live revival queues into the session — the human continue. */
export const NUDGE_TEXT = '继续'

/**
 * Cause-tagged nudge texts (design §7.2(4), 2026-11-07 ruling): stop causes
 * that disarm the goal-round-driver must tell the model to resume the goal
 * first — the nudge turn carries direct-human authority, so `update_goal
 * action=resume` passes `requireDirectHumanInput`. Network causes keep the
 * plain {@link NUDGE_TEXT}: their turns never touch the driver.
 */
export const NUDGE_TEXT_BY_CAUSE: Readonly<Record<string, string>> = {
  'max-tokens':
    '继续——上一轮输出达到 token 上限被截断了，请从中断处接着做完；若这是目标会话且目标已停轮，先 update_goal action=resume 再继续',
  'durability-flush':
    '继续——目标会话的进度检查点写入失败、目标已停轮，先 update_goal action=resume 恢复目标再从中断处继续',
}

/** Pick the nudge text for a revive decision's cause; unknown causes get the default continue. */
export function nudgeTextFor(code: string | undefined): string {
  return (code !== undefined ? NUDGE_TEXT_BY_CAUSE[code] : undefined) ?? NUDGE_TEXT
}

/**
 * Finite-and-nonnegative config number, else the ruled fallback (stall
 * knobs: absent / NaN / negative all land on the watchdog-parity default).
 */
function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Apply defaults and clamps to one config validation pass.
 * `mode` defaults to `shadow`: the plugin only writes structured logs until
 * the turn-on switch is explicitly set to `live`.
 * Condition lists default to the ruled design values; a present config key
 * replaces that list wholesale and is recorded in `conditionOverrides`.
 * @param config - schema-validated config shape.
 * @param warnStagger - called when `staggerMs` violates the ruled floor.
 * @returns the resolved runtime config.
 */
export function resolveConfig(
  config: Config,
  warnStagger?: (raw: number, clamped: number) => void,
): ResolvedConfig {
  let staggerMs = config.staggerMs ?? STAGGER_DEFAULT_MS
  if (!Number.isFinite(staggerMs) || staggerMs < STAGGER_MIN_MS) {
    warnStagger?.(staggerMs, STAGGER_MIN_MS)
    staggerMs = STAGGER_MIN_MS
  }
  const conditions: ConditionLists = {
    revive: config.reviveCodes !== undefined ? new Set(config.reviveCodes) : REVIVE_CODES,
    wall: config.wallCodes !== undefined ? new Set(config.wallCodes) : WALL_CODES,
  }
  const conditionOverrides: string[] = []
  if (config.reviveCodes !== undefined) conditionOverrides.push('reviveCodes')
  if (config.wallCodes !== undefined) conditionOverrides.push('wallCodes')
  // Stall probes: absent config keeps the ruled watchdog-parity defaults; a
  // present value replaces it wholesale (config moves where the value lives).
  const stall: ResolvedStall = {
    watch: config.stallWatch ?? true,
    heartbeatGraceMs: finiteOr(config.stallHeartbeatGraceMs, STALL_HEARTBEAT_GRACE_MS),
    turnOpenMs: finiteOr(config.stallTurnOpenMs, STALL_TURN_OPEN_MS),
    heartbeatPath:
      typeof config.stallHeartbeatPath === 'string' && config.stallHeartbeatPath.trim() !== ''
        ? config.stallHeartbeatPath
        : HEARTBEAT_DEFAULT_PATH,
  }
  return {
    enabled: config.enabled ?? true,
    mode: config.mode ?? 'shadow',
    staggerMs,
    conditions,
    conditionOverrides,
    stall,
    // 停损 (redispatch-killswitch-1211): absent config keeps the leg OFF —
    // the liveness criteria it ran on were a bare timer (see {@link Config}).
    redispatchEnabled: config.redispatchEnabled ?? false,
  }
}

/** Render one effective/ruled code list for the startup notice. */
function showList(set: ReadonlySet<string>): string {
  return set.size === 0 ? '<empty>' : [...set].join(',')
}

/**
 * The loud startup line for a condition-list override (拍板账⑨ 判据「启动日志
 * 响亮记 override」): names the overridden keys, prints the effective lists next
 * to the ruled defaults so any drift is visible on every boot, and restates
 * that config only moved where the list lives — changing values still requires
 * a design §4.1 statistics re-run before a new ruling.
 * @param resolved - the resolved runtime config.
 * @returns the message when any list is overridden, `undefined` otherwise.
 */
export function conditionOverrideNotice(resolved: ResolvedConfig): string | undefined {
  if (resolved.conditionOverrides.length === 0) return undefined
  return (
    `dsh-session-revive: condition lists overridden by profile config [${resolved.conditionOverrides.join(', ')}] — ` +
    `effective revive=[${showList(resolved.conditions.revive)}] wall=[${showList(resolved.conditions.wall)}]; ` +
    `ruled defaults revive=[${showList(REVIVE_CODES)}] wall=[${showList(WALL_CODES)}]. ` +
    'Config only moves where the list lives: changing values still requires a design §4.1 stats re-run.'
  )
}
