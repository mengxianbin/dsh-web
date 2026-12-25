import { describe, expect, it, vi } from 'vitest'
import {
  Config,
  DURABILITY_WARN_RE,
  NUDGE_TEXT,
  REVIVE_CODES,
  STOP_CAUSES,
  STAGGER_DEFAULT_MS,
  STAGGER_MIN_MS,
  WALL_CODES,
  classifyFailure,
  conditionOverrideNotice,
  nudgeTextFor,
  refineFailureCode,
  resolveConfig,
} from '../src/config.ts'
import { SelfLearn } from '../src/selflearn.ts'
import { HEARTBEAT_DEFAULT_PATH, STALL_HEARTBEAT_GRACE_MS, STALL_TURN_OPEN_MS } from '../src/stall.ts'

/** The stall block an unconfigured resolve lands on (watchdog-parity defaults). */
const DEFAULT_STALL = {
  watch: true,
  heartbeatGraceMs: STALL_HEARTBEAT_GRACE_MS,
  turnOpenMs: STALL_TURN_OPEN_MS,
  heartbeatPath: HEARTBEAT_DEFAULT_PATH,
}

describe('resolveConfig', () => {
  it('defaults to shadow mode so the plugin only logs until the switch flips', () => {
    expect(resolveConfig({})).toEqual({
      enabled: true,
      mode: 'shadow',
      staggerMs: STAGGER_DEFAULT_MS,
      conditions: { revive: REVIVE_CODES, wall: WALL_CODES },
      conditionOverrides: [],
      stall: DEFAULT_STALL,
      redispatchEnabled: false,
    })
  })

  it('keeps the mechanical-redispatch leg OFF unless explicitly armed (redispatch-killswitch-1211)', () => {
    // 停损默认关：live 模式本身不给腿供电——它的「救不活」判据是裸 30 分钟
    // 计时器，会把卡在未结 ask 上的会话判死换新（2026-12-11 三代连换实证）。
    expect(resolveConfig({ mode: 'live' }).redispatchEnabled).toBe(false)
    expect(resolveConfig({}).redispatchEnabled).toBe(false)
    expect(resolveConfig({ mode: 'live', redispatchEnabled: true }).redispatchEnabled).toBe(true)
    // 只有显式开 + live 才可能挂腿（index.ts 缝 `mode === 'live' && redispatchEnabled`）。
    expect(resolveConfig({ redispatchEnabled: true }).mode).toBe('shadow')
  })

  it('keeps an explicit switch and a compliant stagger without warning', () => {
    const warn = vi.fn()
    expect(resolveConfig({ enabled: false, mode: 'live', staggerMs: 30_000 }, warn)).toEqual({
      enabled: false,
      mode: 'live',
      staggerMs: 30_000,
      conditions: { revive: REVIVE_CODES, wall: WALL_CODES },
      conditionOverrides: [],
      stall: DEFAULT_STALL,
      redispatchEnabled: false,
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('clamps a stagger below the10s design floor and reports it', () => {
    const warn = vi.fn()
    expect(resolveConfig({ staggerMs: 1_000 }, warn).staggerMs).toBe(STAGGER_MIN_MS)
    expect(warn).toHaveBeenCalledWith(1_000, STAGGER_MIN_MS)
    expect(resolveConfig({ staggerMs: Number.NaN }, vi.fn()).staggerMs).toBe(STAGGER_MIN_MS)
    expect(resolveConfig({ staggerMs: STAGGER_MIN_MS }, vi.fn()).staggerMs).toBe(STAGGER_MIN_MS)
  })

  it('resolves the stall probes on with watchdog-parity defaults (缺项①②)', () => {
    expect(resolveConfig({}).stall).toEqual(DEFAULT_STALL)
    // A present key replaces its value wholesale (config moves the value, not the ruling).
    expect(
      resolveConfig({
        stallWatch: false,
        stallHeartbeatGraceMs: 60_000,
        stallTurnOpenMs: 5_000,
        stallHeartbeatPath: 'D:/tmp/state.json',
      }).stall,
    ).toEqual({
      watch: false,
      heartbeatGraceMs: 60_000,
      turnOpenMs: 5_000,
      heartbeatPath: 'D:/tmp/state.json',
    })
    // Degenerate values (negative / NaN / blank path) fall back to the defaults.
    expect(
      resolveConfig({
        stallHeartbeatGraceMs: -1,
        stallTurnOpenMs: Number.NaN,
        stallHeartbeatPath: '   ',
      }).stall,
    ).toEqual(DEFAULT_STALL)
  })
})

describe('Config schema', () => {
  it('validates the shape and rejects an unknown mode', () => {
    expect(() => Config({})).not.toThrow()
    expect(() => Config({ mode: 'live' })).not.toThrow()
    expect(() => Config({ mode: 'auto' } as unknown as Parameters<typeof Config>[0])).toThrow()
    expect(() => Config({ staggerMs: 'fast' } as unknown as Parameters<typeof Config>[0])).toThrow()
  })

  it('accepts condition-list arrays and rejects a non-array list', () => {
    expect(() => Config({ reviveCodes: ['TRANSPORT'] })).not.toThrow()
    expect(() => Config({ wallCodes: ['QUOTA'] })).not.toThrow()
    expect(() => Config({ reviveCodes: 'TRANSPORT' } as unknown as Parameters<typeof Config>[0])).toThrow()
  })
})

describe('condition lists (拍板账⑨ 条件清单配置化)', () => {
  it('keeps the code defaults word-for-word equal to the ruled design values', () => {
    expect(new Set(REVIVE_CODES)).toEqual(
      new Set([
        'TRANSPORT',
        'TIMEOUT',
        // 2026-11-08 admission ruling (拍板⑬): continue-recoverable codes
        // moved here from the wall list after a corpus re-run.
        'content_filter',
        'MALFORMED_RESPONSE',
      ]),
    )
    expect(new Set(WALL_CODES)).toEqual(
      new Set([
        // design §4.2 literal list minus the two admit-class codes (拍板⑬)
        'QUOTA',
        'AUTH',
        'INVALID_REQUEST',
        'NO_ADAPTER',
        'UNKNOWN_MODEL',
        // model-config and auth families behind those category labels
        'MODEL_UNSUPPORTED',
        'INVALID_CONFIG',
        'INVALID_MODEL_CONTEXT',
        'INVALID_MODEL_INFO',
        'INVALID_MODEL_MAX_TOKENS',
        'INVALID_MODEL_REASONING',
        'INVALID_CREDENTIAL',
        'MISSING_CREDENTIAL',
        'ACCOUNT_SIGN_IN_REQUIRED',
        'ACCOUNT_TOKEN_INVALID',
      ]),
    )
    // Unconfigured = the ruled sets themselves, identity-equal (zero behavior diff).
    const resolved = resolveConfig({})
    expect(resolved.conditions.revive).toBe(REVIVE_CODES)
    expect(resolved.conditions.wall).toBe(WALL_CODES)
    expect(resolved.conditionOverrides).toEqual([])
    expect(conditionOverrideNotice(resolved)).toBeUndefined()
  })

  it('replaces a list wholesale from profile config and records which key overrode', () => {
    const resolved = resolveConfig({ reviveCodes: ['A', 'B'] })
    expect([...resolved.conditions.revive]).toEqual(['A', 'B'])
    expect(resolved.conditions.wall).toBe(WALL_CODES) // sibling list untouched
    expect(resolved.conditionOverrides).toEqual(['reviveCodes'])
    const both = resolveConfig({ reviveCodes: ['X'], wallCodes: ['QUOTA'] })
    expect([...both.conditions.revive]).toEqual(['X'])
    expect([...both.conditions.wall]).toEqual(['QUOTA'])
    expect(both.conditionOverrides).toEqual(['reviveCodes', 'wallCodes'])
  })

  it('builds the loud override notice with effective and ruled lists side by side', () => {
    const notice = conditionOverrideNotice(resolveConfig({ reviveCodes: ['A'] }))
    expect(notice).toBeDefined()
    expect(notice).toContain('reviveCodes')
    expect(notice).toContain('effective revive=[A]')
    expect(notice).toContain('ruled defaults revive=[TRANSPORT,TIMEOUT,content_filter,MALFORMED_RESPONSE]')
    expect(notice).toContain('§4.1')
  })

  it('classifies against the effective lists; stop causes stay code-ruled', () => {
    const custom = { revive: new Set(['WEIRD']), wall: new Set(['BLOCKED']) }
    expect(classifyFailure('WEIRD', custom)).toBe('revive')
    expect(classifyFailure('BLOCKED', custom)).toBe('wall')
    expect(classifyFailure('QUOTA', custom)).toBe('other') // replaced wall list
    expect(classifyFailure('TRANSPORT', custom)).toBe('other') // replaced revive list
    // The §7 triage ruling is not configurable: stop causes fold regardless.
    expect(classifyFailure('max-tokens', custom)).toBe('revive')
    expect(classifyFailure('durability-flush', { revive: new Set(), wall: new Set() })).toBe('revive')
    // The default argument keeps the ruled behavior for every un-configured call.
    expect(classifyFailure('QUOTA')).toBe('wall')
    expect(classifyFailure('TRANSPORT')).toBe('revive')
  })
})

describe('classifyFailure', () => {
  it('maps revive-class codes, the design wall list and its categories, and the rest', () => {
    expect(classifyFailure('TRANSPORT')).toBe('revive')
    expect(classifyFailure('TIMEOUT')).toBe('revive')
    // 2026-11-08 admission ruling (拍板⑬): continue-recoverable codes.
    expect(classifyFailure('content_filter')).toBe('revive')
    expect(classifyFailure('MALFORMED_RESPONSE')).toBe('revive')
    for (const code of [
      // design §4.2 literal list minus the two admit-class codes (拍板⑬)
      'QUOTA',
      'AUTH',
      'INVALID_REQUEST',
      'NO_ADAPTER',
      'UNKNOWN_MODEL',
      // model-config and auth families behind those category labels
      'MODEL_UNSUPPORTED',
      'INVALID_CONFIG',
      'INVALID_CREDENTIAL',
      'ACCOUNT_SIGN_IN_REQUIRED',
    ]) {
      expect(classifyFailure(code)).toBe('wall')
    }
    // Codes outside both lists are observed but never revived and never suspend.
    for (const code of ['PI_AI_ERROR', 'RATE_LIMIT', 'SERVER', 'ABORTED', 'UNKNOWN']) {
      expect(classifyFailure(code)).toBe('other')
    }
  })

  it('refines the harness content_filter bucket back to its own code from the message (拍板⑬)', () => {
    // The harness folds a provider content_filter stop into PI_AI_ERROR; the
    // message is the only surviving witness.
    expect(refineFailureCode('PI_AI_ERROR', 'Provider finish_reason: content_filter')).toBe('content_filter')
    expect(refineFailureCode('PI_AI_ERROR', 'Provider finish_reason: repetition_truncation')).toBe('repetition_truncation')
    expect(refineFailureCode('PI_AI_ERROR', 'pi-ai stream ended pending')).toBe('PI_AI_ERROR')
    expect(refineFailureCode('PI_AI_ERROR', undefined)).toBe('PI_AI_ERROR')
    // Only the catch-all is refined: real codes keep their own classification.
    expect(refineFailureCode('INVALID_REQUEST', 'invalid content_filter field')).toBe('INVALID_REQUEST')
    expect(refineFailureCode('TRANSPORT', 'other side closed content_filter')).toBe('TRANSPORT')
    // The refined code classifies revive through the ruled list.
    expect(classifyFailure(refineFailureCode('PI_AI_ERROR', 'Provider finish_reason: content_filter'))).toBe('revive')
  })

  it('refines repetition_truncation into a statable fine code the learner can count (degrade-expand-1225 分期3 甲案)', () => {
    const refined = refineFailureCode('PI_AI_ERROR', 'Provider finish_reason: repetition_truncation')
    expect(refined).toBe('repetition_truncation')
    // 细码 → 可统计：feed the refined code through the selflearn public entry
    // (onFailure/onSuccess) — the sample is recorded and decided, while the
    // coarse bucket stays parked out of the statistics (NON_STAT_CODES).
    const T0 = 1_760_000_000_000
    const learner = new SelfLearn({ classOf: classifyFailure })
    learner.onFailure(refined, 's1', T0)
    learner.onSuccess('s1', T0 + 1_000)
    learner.onFailure('PI_AI_ERROR', 's2', T0)
    learner.onSuccess('s2', T0 + 1_000)
    const codes = learner.snapshot(T0 + 2_000).codes
    expect(codes.find((entry) => entry.code === 'repetition_truncation')).toMatchObject({ n: 1, recovered: 1 })
    expect(codes.find((entry) => entry.code === 'PI_AI_ERROR')).toBeUndefined()
    // 零改裁定常量自证：classifyFailure 语义不动 —— 细码不在任何裁定清单里 =
    // 'other'，正是拍板⑭ 自动准入环（n≥10 ∧ 恢复率≥0.55）接手的入口。
    expect(classifyFailure('repetition_truncation')).toBe('other')
  })

  it('folds the two stop causes into revive class without touching the ruled REVIVE_CODES literal (design §7.2)', () => {
    expect(new Set(STOP_CAUSES)).toEqual(new Set(['max-tokens', 'durability-flush']))
    expect(classifyFailure('max-tokens')).toBe('revive')
    expect(classifyFailure('durability-flush')).toBe('revive')
    // Case-sensitive on purpose: compaction's MAX_TOKENS is not a stop cause.
    expect(classifyFailure('MAX_TOKENS')).toBe('other')
    // Network codes keep their class.
    expect(classifyFailure('TRANSPORT')).toBe('revive')
    expect(classifyFailure('TIMEOUT')).toBe('revive')
  })
})

describe('cause-tagged nudge texts (design §7.2(4))', () => {
  it('keeps the plain continue for network causes and unknown causes', () => {
    expect(nudgeTextFor('TRANSPORT')).toBe(NUDGE_TEXT)
    expect(nudgeTextFor('TIMEOUT')).toBe(NUDGE_TEXT)
    expect(nudgeTextFor(undefined)).toBe(NUDGE_TEXT)
    expect(nudgeTextFor('QUOTA')).toBe(NUDGE_TEXT)
  })

  it('tells the model to resume the goal first for both stop causes', () => {
    for (const cause of ['max-tokens', 'durability-flush']) {
      const text = nudgeTextFor(cause)
      expect(text).not.toBe(NUDGE_TEXT)
      expect(text).toContain('update_goal action=resume')
      expect(text.startsWith('继续')).toBe(true)
    }
    expect(nudgeTextFor('max-tokens')).toContain('token 上限')
    expect(nudgeTextFor('durability-flush')).toContain('检查点')
  })
})

describe('durability warn signature (design §7.1)', () => {
  it('captures the agent id from the exact driver warn line and ignores everything else', () => {
    const line =
      'goal-round-driver: durability checkpoint failed for agent "f9e3c2d1-0000-4000-8000-1234567890ab": Error: disk full'
    const hit = DURABILITY_WARN_RE.exec(line)
    expect(hit?.[1]).toBe('f9e3c2d1-0000-4000-8000-1234567890ab')
    expect(DURABILITY_WARN_RE.test('dsh-session-revive {"mode":"shadow"}')).toBe(false)
    expect(DURABILITY_WARN_RE.test('goal-round-driver: armed a session')).toBe(false)
  })
})
