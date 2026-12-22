/**
 * `host/freeze-side.ts` fixture (freeze-exit-fsm-1203 分期 3): the REAL face
 * over fake Host services (freeze-side-fixture) — registration, the three
 * wire views, the whole-value fold, fail-open reads, live/cold writes and
 * boot backfill (the one-shot legacy ledger migration retired with the FSM
 * package, L8b 批4).
 *
 * Contract under test (module header's load-bearing lines; 二值口径判据源 =
 * row-perm-triaxis-1221, date 实读 2026-12-21):
 *  ① registration mounts exactly three keys; `freezeControl`'s wire view is
 *     ALWAYS concrete (Q1 裁定: null never ships, `defaultFreezeControl` is
 *     the single 分档 source used by wire AND `controlOf`) and BINARY —
 *     `auto` 托管 / `human` 非托管; the retired `human-thaw`/`human-freeze`
 *     spellings PARSE and normalize to `human` (直切不回填: the value
 *     changes, the record survives);
 *  ② whole-value fold: one own record replaces both dims, the mirrored
 *     attention record replaces the class dim, malformed data never enters a
 *     state (skip, never throw), legacy gear/audit spellings fold to the
 *     binary vocabulary;
 *  ③ fail-open reads: the NULL face answers 缺省分档 / 无冻 / 空审计 and
 *     writes loud — except `setFrozen(id, null)` which is a no-op success;
 *  ④ live writes go through the cross-copy `append` (ignorable stamp
 *     checked), dedupe = zero-append, audit caps at 100, 人冻 = one record
 *     carrying both dims;
 *  ⑤ cold writes read the log's whole value, flush, then MUST write the
 *     checkpoint back (`coldSnapshot`) even when nothing changed;
 *  ⑥ backfill seeds the index from checkpoints WITHOUT clobbering a write,
 *     and WRITES THE CHECKPOINT BACK for a cold Session missing the three
 *     freeze keys (absent keys never cue the controller's cold repair —
 *     class-projection lesson) with ZERO log mutation.
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user role
 * exists for a host service contract (bdd-title would be fiction).
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  createFreezeSide,
  defaultFreezeControl,
  freezeControlProjection,
  freezeEnabledProjection,
  frozenProjection,
  type FreezeAuditEntry,
  type FreezeControlProjectionDefinition,
  type FreezeEnabledProjectionDefinition,
  type FreezeRecordPayload,
  type FrozenProjectionDefinition,
} from '../src/host/freeze-side.ts'
import {
  attentionRecordEvent,
  freezeRecordEvent,
  makeFakeHost,
  seedStored,
} from './freeze-side-fixture.ts'

const SID = 'session-11111111-2222-3333-4444-555555555555'
const SID_B = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const SID_C = 'session-bbbbbbbb-cccc-dddd-eeee-ffffffffffff'

/** `init`'s real signature carries header/floor; fixtures pass placeholders. */
function initOf<S>(init: (header: SessionHeader, inheritedEventCount: SessionLogOffset) => S): S {
  return init({} as unknown as SessionHeader, 0 as unknown as SessionLogOffset)
}

function payload(partial: Partial<FreezeRecordPayload>): FreezeRecordPayload {
  return { freezeControl: null, controlAudit: [], frozen: null, ...partial }
}

describe('freeze-side 投影三键 (registration + wire, Q1 单源分档)', () => {
  it('mounts exactly freezeControl / frozen / freezeEnabled, in order', async () => {
    const host = makeFakeHost()
    const side = createFreezeSide(host.ctx, { freezeEnabled: false })
    await side.mount()
    expect(host.registered.map((d) => d.key)).toEqual(['freezeControl', 'frozen', 'freezeEnabled'])
    side.dispose()
  })

  it('freezeControl wire view is always concrete — null state resolves through the ONE 分档 function', () => {
    const def = freezeControlProjection() as FreezeControlProjectionDefinition
    expect(def.wire.view(initOf(def.init))).toBe(defaultFreezeControl(undefined))
    expect(def.wire.view({ control: null, audit: [], class: null })).toBe('human')
    expect(def.wire.view({ control: null, audit: [], class: 'human' })).toBe('human')
    expect(def.wire.view({ control: null, audit: [], class: 'bot-boss' })).toBe('auto')
    expect(def.wire.view({ control: null, audit: [], class: 'bot-worker' })).toBe('auto')
    // A stored value always wins over the default (存值 > 分档) — binary gear.
    expect(def.wire.view({ control: 'human', audit: [], class: 'bot-worker' })).toBe('human')
    expect(def.wire.view({ control: 'auto', audit: [], class: null })).toBe('auto')
  })

  it('frozen wire view is identity; freezeEnabled carries the host constant', () => {
    const frozen = frozenProjection() as FrozenProjectionDefinition
    expect(frozen.wire.view(initOf(frozen.init))).toBeNull()
    const value = { mode: 'frozen' as const, reason: 'r' }
    expect(frozen.wire.view(value)).toEqual(value)
    expect((freezeEnabledProjection(true) as FreezeEnabledProjectionDefinition).wire.view(true)).toBe(true)
    expect((freezeEnabledProjection(false) as FreezeEnabledProjectionDefinition).wire.view(false)).toBe(false)
  })

  it('the plugin-absent ctx mounts nothing and still answers reads (fail-open)', async () => {
    const host = makeFakeHost({ bare: true })
    const side = createFreezeSide(host.ctx)
    await side.mount() // resolves despite the missing surface
    expect(host.registered).toHaveLength(0)
    expect(side.controlOf(SID)).toBe('human')
    expect(side.frozenOf(SID)).toBeNull()
    side.dispose()
  })
})

describe('freeze-side 整值 fold (whole-value, skip-never-throw)', () => {
  it('one own record replaces BOTH dims and preserves the class dim', () => {
    const def = freezeControlProjection() as FreezeControlProjectionDefinition
    const withClass = def.apply(initOf(def.init), attentionRecordEvent('bot-worker') as SessionEvent)
    expect(withClass.class).toBe('bot-worker')
    const entry: FreezeAuditEntry = { who: 'web-ui', when: '2026-12-04T00:00:00.000Z', from: 'auto', to: 'human' }
    const next = def.apply(withClass, freezeRecordEvent(payload({ freezeControl: 'human', controlAudit: [entry] })) as SessionEvent)
    expect(next.control).toBe('human')
    expect(next.audit).toEqual([entry])
    expect(next.class).toBe('bot-worker') // class never travels on our own records
    // Wire stays concrete through the fold (single-source 分档 at the view).
    expect(def.wire.view(next)).toBe('human')
  })

  it('the mirrored attention record replaces only the class dim', () => {
    const def = freezeControlProjection() as FreezeControlProjectionDefinition
    const controlled = def.apply(initOf(def.init), freezeRecordEvent(payload({ freezeControl: 'human' })) as SessionEvent)
    const reclassed = def.apply(controlled, attentionRecordEvent('bot-boss') as SessionEvent)
    expect(reclassed.class).toBe('bot-boss')
    expect(reclassed.control).toBe('human')
  })

  it('legacy gear/audit spellings parse and normalize to `human` (直切不回填, row-perm-triaxis-1221)', () => {
    const def = freezeControlProjection() as FreezeControlProjectionDefinition
    // A pre-cut record: gear `human-thaw` + an audit line spelled the old way.
    // Raw payload (not `payload()`): the retired spellings are outside the
    // binary `FreezeRecordPayload` type on purpose — they only exist on the
    // wire of history.
    const legacy = def.apply(initOf(def.init), freezeRecordEvent({
      freezeControl: 'human-thaw',
      controlAudit: [{ who: 'op', when: '2026-11-30T00:00:00.000Z', from: 'human-freeze', to: 'human-thaw' }],
      frozen: null,
    }) as SessionEvent)
    // 读入归一: the fold answers the BINARY gear — the retired behavior
    // (`view` echoing `human-thaw`) is exactly what this cut removes.
    expect(legacy.control).toBe('human')
    expect(legacy.audit).toEqual([{ who: 'op', when: '2026-11-30T00:00:00.000Z', from: 'human', to: 'human' }])
    expect(def.wire.view(legacy)).toBe('human')
    // The other retired spelling folds the same way.
    const other = def.apply(initOf(def.init), freezeRecordEvent({
      freezeControl: 'human-freeze',
      controlAudit: [],
      frozen: null,
    }) as SessionEvent)
    expect(other.control).toBe('human')
    expect(def.wire.view(other)).toBe('human')
  })

  it('malformed payloads are skipped with a same-reference state (never a throw)', () => {
    const control = freezeControlProjection() as FreezeControlProjectionDefinition
    const base = control.apply(initOf(control.init), freezeRecordEvent(payload({ freezeControl: 'auto' })) as SessionEvent)
    const junk = control.apply(base, freezeRecordEvent({ freezeControl: 'lock', controlAudit: 'nope' }) as SessionEvent)
    expect(junk).toBe(base)
    const frozen = frozenProjection() as FrozenProjectionDefinition
    const froze = frozen.apply(initOf(frozen.init), freezeRecordEvent(payload({ frozen: { mode: 'frozen', reason: 'x' } })) as SessionEvent)
    expect(froze).toEqual({ mode: 'frozen', reason: 'x' })
    const bad = frozen.apply(froze, freezeRecordEvent({ frozen: { mode: 'melting' } }) as SessionEvent)
    expect(bad).toBe(froze)
  })

  it('the frozen dim is whole-value: a null payload clears it', () => {
    const def = frozenProjection() as FrozenProjectionDefinition
    const froze = def.apply(initOf(def.init), freezeRecordEvent(payload({ frozen: { mode: 'locked', reason: 'seal' } })) as SessionEvent)
    expect(froze).toEqual({ mode: 'locked', reason: 'seal' })
    const cleared = def.apply(froze, freezeRecordEvent(payload({})) as SessionEvent)
    expect(cleared).toBeNull()
  })
})

describe('freeze-side 读面 fail-open + NULL 面写响亮', () => {
  it('the NULL face answers defaults on every read and refuses writes loud (setFrozen(null) = no-op success)', async () => {
    const side = createFreezeSide(undefined)
    await side.mount()
    expect(side.controlOf(SID)).toBe('human')
    expect(side.frozenOf(SID)).toBeNull()
    expect(side.frozenIds().size).toBe(0)
    expect(side.auditOf(SID)).toEqual([])
    expect(await side.setControl(SID, 'human', 'web-ui')).toEqual({ ok: false, reason: expect.stringContaining('no session write surface') })
    expect(await side.freeze(SID, 'r')).toEqual({ ok: false, reason: expect.stringContaining('no session write surface') })
    expect(await side.setFrozen(SID, { mode: 'frozen', reason: 'r' })).toEqual({ ok: false, reason: expect.stringContaining('no session write surface') })
    // Nothing to clear = nothing to write: an idempotent success without a surface.
    expect(await side.setFrozen(SID, null)).toEqual({ ok: true, changed: false })
  })
})

describe('freeze-side 写面 (live cross-copy append + cold path)', () => {
  it('a live write appends one whole-value record; dedupe appends nothing; audit caps at 100', async () => {
    const host = makeFakeHost()
    const session = {
      id: SID,
      appended: [] as { type: string; data: unknown }[],
      append(type: string, data: unknown, opts?: { readonly ignorable: true }) {
        if (opts?.ignorable !== true) return undefined
        session.appended.push({ type, data })
        return { ignorable: true as const }
      },
    }
    host.live.set(SID, session)
    const side = createFreezeSide(host.ctx, { freezeEnabled: true })
    await side.mount()

    // Gear starts `auto` (托管) so the 人冻 write below proves BOTH dims land
    // in ONE record: the frozen dim + the gear move `auto → human` + audit.
    const first = await side.setControl(SID, 'auto', 'web-ui')
    expect(first).toEqual({ ok: true, changed: true })
    expect(session.appended).toHaveLength(1)
    expect(session.appended[0]?.type).toBe('plugin:dsh-task-fsm/freeze')
    const written = session.appended[0]?.data as FreezeRecordPayload
    expect(written.freezeControl).toBe('auto')
    expect(written.frozen).toBeNull()
    expect(written.controlAudit).toHaveLength(1)
    // `from` = the retired ledger's entry default when nothing was stored yet.
    expect(written.controlAudit[0]).toMatchObject({ who: 'web-ui', from: 'auto', to: 'auto' })
    expect(side.controlOf(SID)).toBe('auto')

    // Idempotent same-value re-SET: zero append, zero audit growth.
    const again = await side.setControl(SID, 'auto', 'web-ui')
    expect(again).toEqual({ ok: true, changed: false })
    expect(session.appended).toHaveLength(1)
    expect(side.auditOf(SID)).toHaveLength(1)

    // 人冻 = ONE record carrying both dims (动作即置态 §6.4): frozen lands
    // together with the gear move `auto → human` and its audit line.
    const froze = await side.freeze(SID, '人工冻结', 'human')
    expect(froze).toEqual({ ok: true, changed: true })
    expect(session.appended).toHaveLength(2)
    const both = session.appended[1]?.data as FreezeRecordPayload
    // Phase A (freeze-out-fsm-1216): 冻结态盖来源 actor（by; 本调用缺省 = web-ui）。
    expect(both.frozen).toEqual({ mode: 'frozen', reason: '人工冻结', by: 'web-ui' })
    expect(both.freezeControl).toBe('human')
    expect(both.controlAudit).toHaveLength(2)
    expect(both.controlAudit[1]).toMatchObject({ who: 'web-ui', from: 'auto', to: 'human' })

    // 解冻 = whole-value clear of the frozen dim only (gear rides along).
    const thawed = await side.setFrozen(SID, null)
    expect(thawed).toEqual({ ok: true, changed: true })
    const cleared = session.appended[2]?.data as FreezeRecordPayload
    expect(cleared.frozen).toBeNull()
    expect(cleared.freezeControl).toBe('human')
    expect(side.frozenOf(SID)).toBeNull()
    side.dispose()
  })

  it('audit caps at the newest 100 lines', async () => {
    const host = makeFakeHost()
    const session = {
      id: SID,
      appended: [] as { type: string; data: unknown }[],
      append(type: string, data: unknown, opts?: { readonly ignorable: true }) {
        if (opts?.ignorable !== true) return undefined
        session.appended.push({ type, data })
        return { ignorable: true as const }
      },
    }
    host.live.set(SID, session)
    const side = createFreezeSide(host.ctx)
    await side.mount()
    for (let i = 0; i < 105; i += 1) {
      const control = i % 2 === 0 ? 'human' : 'auto'
      // oxlint-disable-next-line eslint/no-await-in-loop -- 串行逐次改档即夹具本意：审计序列顺序必须逐个落地（并发改会打乱 who 序）
      await side.setControl(SID, control, `probe-${i}`)
    }
    const audit = side.auditOf(SID)
    expect(audit).toHaveLength(100)
    expect(audit[0]?.who).toBe('probe-5') // 105 changes → newest 100 keep 5..104
    expect(audit[99]?.who).toBe('probe-104')
    side.dispose()
  })

  it('a cold write reads the log whole value, flushes, and writes the checkpoint back (even on a no-change read)', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    const side = createFreezeSide(host.ctx)
    await side.mount()

    const first = await side.setControl(SID, 'human', 'web-ui')
    expect(first).toEqual({ ok: true, changed: true })
    const stored = host.stored.get(SID)
    expect(stored?.events).toHaveLength(1)
    expect(host.coldWrites).toHaveLength(1)
    expect(host.coldWrites[0]?.events).toHaveLength(1)
    expect(side.controlOf(SID)).toBe('human')

    // Idempotent re-SET: zero append AND zero checkpoint churn (early exit).
    const again = await side.setControl(SID, 'human', 'web-ui')
    expect(again).toEqual({ ok: true, changed: false })
    expect(stored?.events).toHaveLength(1)
    expect(host.coldWrites).toHaveLength(1)

    // A session nobody stored answers loud (routes 500).
    const miss = await side.setControl(SID_B, 'auto', 'web-ui')
    expect(miss).toEqual({ ok: false, reason: 'session-not-found' })
    side.dispose()
  })

  it('session-not-found 拒写顺手清 index 陈旧行——死会话读口不再答 frozen（读源改道防打转）', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    const side = createFreezeSide(host.ctx)
    await side.mount()

    // 先冻上：index 留下 frozen 行（Phase A: 冻结态盖来源 actor = mem-reclaim）
    expect(await side.freeze(SID, '内存让路', undefined, 'mem-reclaim')).toEqual({ ok: true, changed: true })
    expect(side.frozenOf(SID)).toEqual({ mode: 'frozen', reason: '内存让路', by: 'mem-reclaim' })

    // 会话随后被 janitor 消掉（stat → undefined）：写面拒 session-not-found
    host.stored.delete(SID)
    const miss = await side.setFrozen(SID, null)
    expect(miss).toEqual({ ok: false, reason: 'session-not-found' })
    // 陈旧行已清：读口答 null —— 否则唤醒腿（frozenOf 单源）会每拍重选同一死行
    expect(side.frozenOf(SID)).toBeNull()
    side.dispose()
  })

  it('backfill seeds the index from checkpoints and never clobbers a newer write', async () => {
    const host = makeFakeHost()
    // Legacy checkpoint spelling (`human-thaw`): the read folds it to `human`
    // (直切不回填 — the value changes, the record survives).
    seedStored(host, SID, [], { freezeControl: 'human-thaw', frozen: { mode: 'frozen', reason: 'boot' }, sessionClass: 'bot-worker' })
    seedStored(host, SID_B, [], { sessionClass: 'bot-boss' })
    const side = createFreezeSide(host.ctx)
    await side.mount()
    await side.backfill()
    expect(side.controlOf(SID)).toBe('human')
    expect(side.frozenOf(SID)).toEqual({ mode: 'frozen', reason: 'boot' })
    // No freezeControl row → the class dim alone resolves the default (auto for bot).
    expect(side.controlOf(SID_B)).toBe('auto')
    expect(side.frozenIds().has(SID)).toBe(true)

    // A live write this boot is newer than any checkpoint: backfill must not
    // overwrite it (the write moves the gear OFF the checkpoint's `human`).
    await side.setControl(SID, 'auto', 'probe')
    await side.backfill()
    expect(side.controlOf(SID)).toBe('auto')
    side.dispose()
  })

  it('backfill writes the checkpoint back for a cold Session missing the three keys (zero log mutation)', async () => {
    const host = makeFakeHost()
    // No checkpoint, no log events: the blank shape a pre-existing Session
    // ships when this feature never wrote it (its list row carried no freeze keys).
    seedStored(host, SID, [])
    // Covered checkpoint: three keys in place → zero-I/O fast-path skip.
    seedStored(host, SID_B, [], { freezeControl: 'auto', frozen: null, freezeEnabled: true, sessionClass: 'bot-boss' })
    // Live Session missing keys: the registry's fold owns its checkpoint → skip.
    seedStored(host, SID_C, [])
    host.live.set(SID_C, {
      id: SID_C,
      appended: [] as { type: string; data: unknown }[],
      append(type: string, data: unknown, opts?: { readonly ignorable: true }) {
        if (opts?.ignorable !== true) return undefined
        return { ignorable: true as const }
      },
    })
    const side = createFreezeSide(host.ctx)
    await side.mount()
    await side.backfill()

    expect(host.coldWrites.map((write) => write.id)).toEqual([SID])
    // ⛔ No fabricated history: the write-back refolds the log, never appends.
    expect(host.stored.get(SID)?.events).toHaveLength(0)
    // Hydration stays fail-open: an empty refold cut answers 分档 default / 无冻.
    expect(side.controlOf(SID)).toBe('human')
    expect(side.frozenOf(SID)).toBeNull()
    // Second boot: the checkpoint now covers the keys → the pass writes nothing.
    await side.backfill()
    expect(host.coldWrites).toHaveLength(1)
    side.dispose()
  })
})

describe('defaultFreezeControl (单源分档, §6.7.4; 二值 row-perm-triaxis-1221)', () => {
  it('bot classes → auto, human/unknown → human (宁保守不误冻)', () => {
    expect(defaultFreezeControl('bot-boss')).toBe('auto')
    expect(defaultFreezeControl('bot-worker')).toBe('auto')
    expect(defaultFreezeControl('human')).toBe('human')
    expect(defaultFreezeControl(null)).toBe('human')
    expect(defaultFreezeControl(undefined)).toBe('human')
    expect(defaultFreezeControl('something-else')).toBe('human')
  })
})
