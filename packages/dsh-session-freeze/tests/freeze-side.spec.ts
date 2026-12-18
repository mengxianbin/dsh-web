/**
 * `host/freeze-side.ts` fixture (freeze-exit-fsm-1203 分期 3): the REAL face
 * over fake Host services (freeze-side-fixture) — registration, the three
 * wire views, the whole-value fold, fail-open reads, live/cold writes,
 * boot backfill and the one-shot legacy ledger migration.
 *
 * Contract under test (module header's load-bearing lines):
 *  ① registration mounts exactly three keys; `freezeControl`'s wire view is
 *     ALWAYS concrete (Q1 裁定: null never ships, `defaultFreezeControl` is
 *     the single 分档 source used by wire AND `controlOf`);
 *  ② whole-value fold: one own record replaces both dims, the mirrored
 *     attention record replaces the class dim, malformed data never enters a
 *     state (skip, never throw);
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
 *     class-projection lesson) with ZERO log mutation;
 *  ⑦ migration: gear map + record residue + record-mirror frozen rows land
 *     session-side; session-side first (已存在条目胜); only a fully-ok run
 *     hands `commitStrip` a plan (半败不半清); malformed ledger fails loud
 *     BEFORE any write; a dead session skips as success; re-run writes
 *     nothing. The mirror import never resurrects a freeze the log already
 *     carried (refreeze guard, refreeze-migrate-1219), and every consumed
 *     mirror row rides `strip.mirrorRefs` for the Wave 2 归形 clear.
 *
 * test-standards-allow: dsh-task-fsm machine-behavior fixture — no user role
 * exists for a host service contract (bdd-title would be fiction).
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  LEGACY_GEAR_KEY,
  applyLegacyStrip,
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
import type { FsmFile, TaskRecord } from '../../dsh-task-fsm/src/core/schema.ts'
import {
  attentionRecordEvent,
  freezeRecordEvent,
  makeFakeHost,
  seedStored,
} from '../../dsh-task-fsm/tests/freeze-side-fixture.ts'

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

function task(taskRef: string, extra: Partial<TaskRecord>): TaskRecord {
  return {
    version: 1,
    taskRef,
    scope: 'content/tech/ai/dsh',
    state: 'active',
    queue: 'none',
    attempts: { redisp: 0, autofix: 0 },
    history: [],
    ...extra,
  }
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
    expect(def.wire.view({ control: null, audit: [], class: null })).toBe('human-thaw')
    expect(def.wire.view({ control: null, audit: [], class: 'human' })).toBe('human-thaw')
    expect(def.wire.view({ control: null, audit: [], class: 'bot-boss' })).toBe('auto')
    expect(def.wire.view({ control: null, audit: [], class: 'bot-worker' })).toBe('auto')
    // A stored value always wins over the default (存值 > 分档).
    expect(def.wire.view({ control: 'human-freeze', audit: [], class: 'bot-worker' })).toBe('human-freeze')
    expect(def.wire.view({ control: 'human-thaw', audit: [], class: null })).toBe('human-thaw')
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
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect(side.frozenOf(SID)).toBeNull()
    side.dispose()
  })
})

describe('freeze-side 整值 fold (whole-value, skip-never-throw)', () => {
  it('one own record replaces BOTH dims and preserves the class dim', () => {
    const def = freezeControlProjection() as FreezeControlProjectionDefinition
    const withClass = def.apply(initOf(def.init), attentionRecordEvent('bot-worker') as SessionEvent)
    expect(withClass.class).toBe('bot-worker')
    const entry: FreezeAuditEntry = { who: 'web-ui', when: '2026-12-04T00:00:00.000Z', from: 'auto', to: 'human-thaw' }
    const next = def.apply(withClass, freezeRecordEvent(payload({ freezeControl: 'human-thaw', controlAudit: [entry] })) as SessionEvent)
    expect(next.control).toBe('human-thaw')
    expect(next.audit).toEqual([entry])
    expect(next.class).toBe('bot-worker') // class never travels on our own records
    // Wire stays concrete through the fold (single-source 分档 at the view).
    expect(def.wire.view(next)).toBe('human-thaw')
  })

  it('the mirrored attention record replaces only the class dim', () => {
    const def = freezeControlProjection() as FreezeControlProjectionDefinition
    const controlled = def.apply(initOf(def.init), freezeRecordEvent(payload({ freezeControl: 'human-freeze' })) as SessionEvent)
    const reclassed = def.apply(controlled, attentionRecordEvent('bot-boss') as SessionEvent)
    expect(reclassed.class).toBe('bot-boss')
    expect(reclassed.control).toBe('human-freeze')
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
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect(side.frozenOf(SID)).toBeNull()
    expect(side.frozenIds().size).toBe(0)
    expect(side.auditOf(SID)).toEqual([])
    expect(await side.setControl(SID, 'human-thaw', 'web-ui')).toEqual({ ok: false, reason: expect.stringContaining('no session write surface') })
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

    const first = await side.setControl(SID, 'human-thaw', 'web-ui')
    expect(first).toEqual({ ok: true, changed: true })
    expect(session.appended).toHaveLength(1)
    expect(session.appended[0]?.type).toBe('plugin:dsh-task-fsm/freeze')
    const written = session.appended[0]?.data as FreezeRecordPayload
    expect(written.freezeControl).toBe('human-thaw')
    expect(written.frozen).toBeNull()
    expect(written.controlAudit).toHaveLength(1)
    expect(written.controlAudit[0]).toMatchObject({ who: 'web-ui', from: 'auto', to: 'human-thaw' })
    expect(side.controlOf(SID)).toBe('human-thaw')

    // Idempotent same-value re-SET: zero append, zero audit growth.
    const again = await side.setControl(SID, 'human-thaw', 'web-ui')
    expect(again).toEqual({ ok: true, changed: false })
    expect(session.appended).toHaveLength(1)
    expect(side.auditOf(SID)).toHaveLength(1)

    // 人冻 = ONE record carrying both dims (动作即置态 §6.4).
    const froze = await side.freeze(SID, '人工冻结', 'human-freeze')
    expect(froze).toEqual({ ok: true, changed: true })
    expect(session.appended).toHaveLength(2)
    const both = session.appended[1]?.data as FreezeRecordPayload
    // Phase A (freeze-out-fsm-1216): 冻结态盖来源 actor（by; 本调用缺省 = web-ui）。
    expect(both.frozen).toEqual({ mode: 'frozen', reason: '人工冻结', by: 'web-ui' })
    expect(both.freezeControl).toBe('human-freeze')
    expect(both.controlAudit).toHaveLength(2)

    // 解冻 = whole-value clear of the frozen dim only.
    const thawed = await side.setFrozen(SID, null)
    expect(thawed).toEqual({ ok: true, changed: true })
    const cleared = session.appended[2]?.data as FreezeRecordPayload
    expect(cleared.frozen).toBeNull()
    expect(cleared.freezeControl).toBe('human-freeze')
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
      const control = i % 2 === 0 ? 'human-thaw' : 'auto'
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

    const first = await side.setControl(SID, 'human-thaw', 'web-ui')
    expect(first).toEqual({ ok: true, changed: true })
    const stored = host.stored.get(SID)
    expect(stored?.events).toHaveLength(1)
    expect(host.coldWrites).toHaveLength(1)
    expect(host.coldWrites[0]?.events).toHaveLength(1)
    expect(side.controlOf(SID)).toBe('human-thaw')

    // Idempotent re-SET: zero append AND zero checkpoint churn (early exit).
    const again = await side.setControl(SID, 'human-thaw', 'web-ui')
    expect(again).toEqual({ ok: true, changed: false })
    expect(stored?.events).toHaveLength(1)
    expect(host.coldWrites).toHaveLength(1)

    // A session nobody stored answers loud (routes 500, migration skips).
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
    seedStored(host, SID, [], { freezeControl: 'human-thaw', frozen: { mode: 'frozen', reason: 'boot' }, sessionClass: 'bot-worker' })
    seedStored(host, SID_B, [], { sessionClass: 'bot-boss' })
    const side = createFreezeSide(host.ctx)
    await side.mount()
    await side.backfill()
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect(side.frozenOf(SID)).toEqual({ mode: 'frozen', reason: 'boot' })
    // No freezeControl row → the class dim alone resolves the default (auto for bot).
    expect(side.controlOf(SID_B)).toBe('auto')
    expect(side.frozenIds().has(SID)).toBe(true)

    // A live write this boot is newer than any checkpoint: backfill must not overwrite it.
    await side.setControl(SID, 'human-freeze', 'probe')
    await side.backfill()
    expect(side.controlOf(SID)).toBe('human-freeze')
    side.dispose()
  })

  it('backfill writes the checkpoint back for a cold Session missing the three keys (zero log mutation)', async () => {
    const host = makeFakeHost()
    // No checkpoint, no log events: the blank shape a pre-existing Session
    // ships when this feature never wrote it (its list row carried no gear).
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
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect(side.frozenOf(SID)).toBeNull()
    // Second boot: the checkpoint now covers the keys → the pass writes nothing.
    await side.backfill()
    expect(host.coldWrites).toHaveLength(1)
    side.dispose()
  })
})

/** The retired-ledger fixture file: gear map + record residue + mirror rows. */
function legacyFile(): FsmFile {
  const residue = task('content/tech/ai/dsh/tasks.md#residue', {
    session: { id: SID_B, mode: 'active', reason: '' },
    freezeControl: 'human-freeze',
  })
  // The retired audit array rides as record residue (its schema declaration
  // left with the retirement): assigned structurally, migrated+stripped by
  // the boot pass (validation happens there, fail-loud).
  ;(residue as { controlAudit?: unknown }).controlAudit = [
    { who: 'web-ui', when: '2026-12-01T00:00:00.000Z', from: 'auto', to: 'human-freeze' },
  ]
  const file: FsmFile = {
    version: 1,
    scopes: {},
    tasks: {
      'content/tech/ai/dsh/tasks.md#residue': residue,
      'content/tech/ai/dsh/tasks.md#mirror': task('content/tech/ai/dsh/tasks.md#mirror', {
        session: { id: SID, mode: 'frozen', reason: '机冻排队' },
      }),
      'content/tech/ai/dsh/tasks.md#unbound': task('content/tech/ai/dsh/tasks.md#unbound', {
        session: { id: '', mode: 'active', reason: '' },
        freezeControl: 'human-thaw',
      }),
    },
  }
  // The retired top-level gear map rides as an unknown key (parse passes it
  // through); tests seed it through the assembled constant (grep contract).
  ;(file as unknown as Record<string, unknown>)[LEGACY_GEAR_KEY] = {
    [SID]: { freezeControl: 'human-thaw', controlAudit: [{ who: 'boot', when: '2026-11-30T00:00:00.000Z', from: 'auto', to: 'human-thaw' }] },
  }
  return file
}

/** Capture the strip plan or fail the test (no `!` assertions). */
function planOrThrow(plan: Parameters<typeof applyLegacyStrip>[1] | undefined): NonNullable<typeof plan> {
  if (plan === undefined) throw new Error('commitStrip never fired')
  return plan
}

/** 只带记录镜像的最小账（隔离守卫面，不带 gear/残值）。 */
function mirrorOnlyFile(): FsmFile {
  return {
    version: 1,
    scopes: {},
    tasks: {
      'content/tech/ai/dsh/tasks.md#mirror': task('content/tech/ai/dsh/tasks.md#mirror', {
        session: { id: SID, mode: 'frozen', reason: '机冻排队' },
      }),
    },
  }
}

describe('freeze-side 启动迁移 (migrateLegacyLedger, 半败不半清)', () => {
  it('migrates gear map + record residue + record-mirror frozen rows, then strips the file side only when every write landed', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    seedStored(host, SID_B)
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = legacyFile()
    let strip: Parameters<typeof applyLegacyStrip>[1] | undefined
    const report = await side.migrateLegacyLedger(file, (plan) => { strip = plan })

    expect(report.ok).toBe(true)
    expect(report.migratedControls).toBe(2) // gear map (SID) + record residue (SID_B)
    expect(report.migratedFrozen).toBe(1) // record-mirror row (SID)
    expect(report.deadSkipped).toBe(0)
    const plan = planOrThrow(strip)
    expect(plan.gearKeys).toEqual([LEGACY_GEAR_KEY])
    expect(plan.recordRefs).toContain('content/tech/ai/dsh/tasks.md#residue')
    expect(plan.mirrorRefs).toContain('content/tech/ai/dsh/tasks.md#mirror') // Wave 2 镜像随消费入 strip 计划

    // Session-side values landed (control + audit + frozen whole values).
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect(side.auditOf(SID)[0]).toMatchObject({ who: 'boot', to: 'human-thaw' })
    expect(side.controlOf(SID_B)).toBe('human-freeze')
    expect(side.frozenOf(SID)).toEqual({ mode: 'frozen', reason: '机冻排队' })

    // The strip is pure: apply it and the file side is gone, unbound residue stays.
    applyLegacyStrip(file, plan)
    expect((file as unknown as Record<string, unknown>)[LEGACY_GEAR_KEY]).toBeUndefined()
    expect(file.tasks['content/tech/ai/dsh/tasks.md#residue']?.freezeControl).toBeUndefined()
    expect((file.tasks['content/tech/ai/dsh/tasks.md#residue'] as { controlAudit?: unknown }).controlAudit).toBeUndefined()
    expect(file.tasks['content/tech/ai/dsh/tasks.md#unbound']?.freezeControl).toBe('human-thaw') // 不可迁残值保留供回滚
    // Wave 2 镜像撤除（refreeze-migrate-1219）：消费过的镜像归形、绑定 id 逐字不动。
    const mirrorSession = file.tasks['content/tech/ai/dsh/tasks.md#mirror']?.session
    expect(mirrorSession?.mode).toBe('active')
    expect(mirrorSession?.reason).toBe('')
    expect(mirrorSession?.id).toBe(SID)
    side.dispose()
  })

  it('a re-run against a migrated ledger writes nothing (idempotent, no second strip)', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    seedStored(host, SID_B)
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = legacyFile()
    await side.migrateLegacyLedger(file, (plan) => { applyLegacyStrip(file, plan) })
    const eventsAfterFirst = host.stored.get(SID)?.events.length ?? 0
    // 首 run 的 strip 已把镜像归形 → 第二轮无残值可导可清。
    expect(file.tasks['content/tech/ai/dsh/tasks.md#mirror']?.session?.mode).toBe('active')

    let strippedTwice = 0
    const second = await side.migrateLegacyLedger(file, () => { strippedTwice += 1 })
    expect(second.ok).toBe(true)
    expect(second.migratedControls).toBe(0)
    expect(second.migratedFrozen).toBe(0)
    expect(strippedTwice).toBe(0) // nothing left to clear → commitStrip never fires
    expect(host.stored.get(SID)?.events.length).toBe(eventsAfterFirst)
    side.dispose()
  })

  it('复冻守卫（冷路径）：日志已有冻结史 + 会话侧已解 → 镜像零导入，残值随 strip 归形', async () => {
    const host = makeFakeHost()
    // 转录史 = 曾被冻（frozen≠null 整值记录）→ 后被自动醒（frozen→null、档位不动：
    // control 仍 null —— 此形态下唯一能拦住复冻的就是日志史守卫本身）。
    seedStored(host, SID, [
      freezeRecordEvent(payload({ frozen: { mode: 'frozen', reason: '机冻排队' } }), 0),
      freezeRecordEvent(payload({ frozen: null }), 1),
    ])
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = mirrorOnlyFile()
    let strip: Parameters<typeof applyLegacyStrip>[1] | undefined
    const report = await side.migrateLegacyLedger(file, (plan) => { strip = plan })

    expect(report.ok).toBe(true)
    expect(report.migratedFrozen).toBe(0) // 重启不复冻（报障本体的反例读数）
    expect(side.frozenOf(SID)).toBeNull()
    // 镜像残值照样入 strip 计划 → 归形后下轮重跑真零写。
    const plan = planOrThrow(strip)
    expect(plan.mirrorRefs).toEqual(['content/tech/ai/dsh/tasks.md#mirror'])
    applyLegacyStrip(file, plan)
    const session = file.tasks['content/tech/ai/dsh/tasks.md#mirror']?.session
    expect(session?.mode).toBe('active')
    expect(session?.reason).toBe('')
    expect(session?.id).toBe(SID) // 绑定 id 逐字不动
    side.dispose()
  })

  it('复冻守卫（live 路径）：本 boot 已人解（index 见 human-thaw）→ 镜像零导入', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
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
    // 人解 = wake 一记同落 frozen→null + control=human-thaw（报障会话的现场形态）。
    expect(await side.freeze(SID, '机冻排队')).toEqual({ ok: true, changed: true })
    expect(await side.wake(SID)).toEqual({ ok: true, changed: true })

    const file = mirrorOnlyFile()
    let strip: Parameters<typeof applyLegacyStrip>[1] | undefined
    const report = await side.migrateLegacyLedger(file, (plan) => { strip = plan })
    expect(report.ok).toBe(true)
    expect(report.migratedFrozen).toBe(0) // live 路径读不到日志史，靠 human-thaw 证据守卫
    expect(side.frozenOf(SID)).toBeNull()
    expect(planOrThrow(strip).mirrorRefs).toEqual(['content/tech/ai/dsh/tasks.md#mirror'])
    side.dispose()
  })

  it('对照：无冻结史的首迁照常导入（frozen migrates too, Q2 裁定不回退）', async () => {
    const host = makeFakeHost()
    seedStored(host, SID) // 空日志 = 从未在会话侧表过态
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = mirrorOnlyFile()
    let strip: Parameters<typeof applyLegacyStrip>[1] | undefined
    const report = await side.migrateLegacyLedger(file, (plan) => { strip = plan })
    expect(report.ok).toBe(true)
    expect(report.migratedFrozen).toBe(1)
    expect(side.frozenOf(SID)).toEqual({ mode: 'frozen', reason: '机冻排队' })
    applyLegacyStrip(file, planOrThrow(strip))
    expect(file.tasks['content/tech/ai/dsh/tasks.md#mirror']?.session?.mode).toBe('active')
    side.dispose()
  })

  it('half a migration keeps the file side: one failing session → ok:false, failures loud, zero strip', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    seedStored(host, SID_B)
    host.failingStat.add(SID_B) // the second session's surface refuses
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = legacyFile()
    let stripped = 0
    const report = await side.migrateLegacyLedger(file, () => { stripped += 1 })
    expect(report.ok).toBe(false)
    expect(report.failures.join(' ')).toContain(SID_B)
    expect(stripped).toBe(0)
    // The landed half stays (session-side), the file half stays untouched.
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect((file as unknown as Record<string, unknown>)[LEGACY_GEAR_KEY]).toBeDefined()
    expect(file.tasks['content/tech/ai/dsh/tasks.md#residue']?.freezeControl).toBe('human-freeze')
    side.dispose()
  })

  it('malformed legacy data fails loud BEFORE any write (fail-closed, file kept)', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = legacyFile()
    ;(file as unknown as Record<string, Record<string, unknown>>)[LEGACY_GEAR_KEY] = { [SID]: { freezeControl: 'lock' } }
    let stripped = 0
    const report = await side.migrateLegacyLedger(file, () => { stripped += 1 })
    expect(report.ok).toBe(false)
    expect(report.failures.join(' ')).toContain('malformed')
    expect(stripped).toBe(0)
    expect(host.stored.get(SID)?.events ?? []).toHaveLength(0) // zero writes
    expect(side.controlOf(SID)).toBe('human-thaw') // reads still fail open
    side.dispose()
  })

  it('a dead session (janitor-gone) skips as success so the migration can ever complete', async () => {
    const host = makeFakeHost()
    seedStored(host, SID)
    // SID_B is NOT stored: nothing to own.
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const file = legacyFile()
    let strip: Parameters<typeof applyLegacyStrip>[1] | undefined
    const report = await side.migrateLegacyLedger(file, (plan) => { strip = plan })
    expect(report.ok).toBe(true)
    expect(report.deadSkipped).toBe(1)
    expect(planOrThrow(strip).recordRefs).toContain('content/tech/ai/dsh/tasks.md#residue')
    side.dispose()
  })
})

describe('defaultFreezeControl (单源分档, §6.7.4)', () => {
  it('bot classes → auto, human/unknown → human-thaw (宁保守不误冻)', () => {
    expect(defaultFreezeControl('bot-boss')).toBe('auto')
    expect(defaultFreezeControl('bot-worker')).toBe('auto')
    expect(defaultFreezeControl('human')).toBe('human-thaw')
    expect(defaultFreezeControl(null)).toBe('human-thaw')
    expect(defaultFreezeControl(undefined)).toBe('human-thaw')
    expect(defaultFreezeControl('something-else')).toBe('human-thaw')
  })
})
