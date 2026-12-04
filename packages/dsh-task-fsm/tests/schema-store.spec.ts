/**
 * Schema parse specs (§2.6 shape + semantic key/state/event checks), the
 * schema-retirement contract (freeze-exit-fsm-1203 分期 3), and the store
 * round-trip (atomic save, absent file → empty, corrupt → throw) plus the
 * boot-chain integration: legacy ledger → parse (pass-through) →
 * `FreezeSide.migrateLegacyLedger` → strip → persist.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyFsmFile, parseFsmFile, sessionControlOf, type FsmFile } from '../src/core/schema.ts'
import { FsmStore, defaultFsmPath } from '../src/host/store.ts'
import { LEGACY_GEAR_KEY, applyLegacyStrip, createFreezeSide } from '../src/host/freeze-side.ts'
import { makeFakeHost } from './freeze-side-fixture.ts'

function sample(): FsmFile {
  const file = emptyFsmFile()
  file.scopes['content/tech/ai/dsh'] = { intent: '施工', prio: 'yellow', declaredAt: '2026-11-23T12:00:00.000Z' }
  file.tasks['content/tech/ai/dsh/tasks.md#demo'] = {
    version: 1,
    taskRef: 'content/tech/ai/dsh/tasks.md#demo',
    scope: 'content/tech/ai/dsh',
    state: 'active',
    queue: 'none',
    attempts: { redisp: 0, autofix: 0 },
    history: [{ event: 'E1', from: 'backlog', to: 'active', at: '2026-11-23T12:00:00.000Z' }],
  }
  return file
}

/** The retired top-level gear key, seeded through the assembled constant (grep contract). */
function legacyGearOf(file: FsmFile): Record<string, unknown> | undefined {
  return (file as unknown as Record<string, unknown>)[LEGACY_GEAR_KEY] as Record<string, unknown> | undefined
}

describe('parseFsmFile', () => {
  it('accepts a well-formed file (round-trips the sample)', () => {
    const parsed = parseFsmFile(JSON.parse(JSON.stringify(sample())))
    expect(parsed.version).toBe(1)
    expect(Object.keys(parsed.tasks)).toEqual(['content/tech/ai/dsh/tasks.md#demo'])
    expect(parsed.scopes['content/tech/ai/dsh'].prio).toBe('yellow')
  })

  it('accepts an empty document', () => {
    expect(parseFsmFile({ version: 1, scopes: {}, tasks: {} })).toEqual(emptyFsmFile())
  })

  it('rejects an unknown state', () => {
    const bad = sample()
    // @ts-expect-error deliberately invalid enum value
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'running'
    expect(() => parseFsmFile(bad)).toThrow(/unknown state/)
  })

  it('rejects a key/record taskRef mismatch', () => {
    const bad = sample()
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].taskRef = 'content/tech/ai/dsh/tasks.md#other'
    expect(() => parseFsmFile(bad)).toThrow(/key\/record mismatch/)
  })

  it('rejects an unknown history event', () => {
    const bad = sample()
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push(
      // @ts-expect-error deliberately invalid event id
      { event: 'E99', from: 'active', to: 'active', at: '2026-11-23T12:00:00.000Z' },
    )
    expect(() => parseFsmFile(bad)).toThrow(/unknown event/)
  })

  it('accepts the session-attach pseudo-event (event-axis-attach-1127 whitelist)', () => {
    const ok = sample()
    ok.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push(
      { event: 'session-attach', from: 'active', to: 'active', at: '2026-11-27T12:00:00.000Z' },
    )
    const parsed = parseFsmFile(JSON.parse(JSON.stringify(ok)))
    expect(parsed.tasks['content/tech/ai/dsh/tasks.md#demo'].history.at(-1)).toMatchObject({
      event: 'session-attach', from: 'active', to: 'active',
    })
  })

  it('closed set holds after the whitelist grew: near-miss event names still reject the whole ledger', () => {
    // 红态回归（防扩集合变松）：白名单 +session-attach 不影响 fail-closed——
    // 任何白名单外名字（含形近变体）仍整账拒。
    for (const invented of ['session-attach-2', 'session_attach', 'attach', 'E22']) {
      const bad = sample()
      bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push(
        // @ts-expect-error deliberately invalid event id
        { event: invented, from: 'active', to: 'active', at: '2026-11-27T12:00:00.000Z' },
      )
      expect(() => parseFsmFile(bad), `event=${invented}`).toThrow(/unknown event/)
    }
  })

  it('rejects a non-object document', () => {
    expect(() => parseFsmFile('nope')).toThrow()
    expect(() => parseFsmFile(null)).toThrow()
  })

  it('accepts a history entry carrying stage evidence (legA-stage-overreach-1203)', () => {
    const ok = sample()
    ok.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push(
      { event: 'E5', from: 'active', to: 'deferred', at: '2026-12-03T12:00:00.000Z', stage: { i: 2, n: '写码' } },
    )
    const parsed = parseFsmFile(JSON.parse(JSON.stringify(ok)))
    expect(parsed.tasks['content/tech/ai/dsh/tasks.md#demo'].history.at(-1)?.stage)
      .toEqual({ i: 2, n: '写码' })
  })

  it('rejects a malformed stage in place (fail-closed; write side validates first)', () => {
    const bad = sample()
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push(
      // @ts-expect-error deliberately invalid stage shape (i not a number)
      { event: 'E5', from: 'active', to: 'deferred', at: '2026-12-03T12:00:00.000Z', stage: { i: 'two', n: '写码' } },
    )
    expect(() => parseFsmFile(bad)).toThrow()
  })
})

describe('schema 退役 (freeze-exit-fsm-1203 分期 3: 档位活值迁会话侧, 文件侧只剩残值透传)', () => {
  const SID = 'session-11111111-2222-3333-4444-555555555555'

  it('the retired top-level gear key passes parse through UNTOUCHED (启动迁移的读前提)', () => {
    // 老账带着档位键进：schema 不再声明它 → schemastery 按未知键原样透传
    // （实测），启动迁移才读得到、清得掉。若哪天解析层改剥未知键，本条即红。
    const raw = JSON.parse(JSON.stringify(sample())) as Record<string, unknown>
    raw[LEGACY_GEAR_KEY] = { [SID]: { freezeControl: 'human-thaw', controlAudit: [] } }
    const parsed = parseFsmFile(raw) as unknown as Record<string, unknown>
    expect(parsed[LEGACY_GEAR_KEY]).toEqual({ [SID]: { freezeControl: 'human-thaw', controlAudit: [] } })
  })

  it('record-side residue passes parse through (freezeControl 仍 fail-closed 校验, controlAudit 由迁移逐条校验)', () => {
    const raw = JSON.parse(JSON.stringify(sample())) as Record<string, unknown>
    const tasks = raw.tasks as Record<string, Record<string, unknown>>
    tasks['content/tech/ai/dsh/tasks.md#demo'].session = { id: SID, mode: 'active', reason: '' }
    tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl = 'human-thaw'
    tasks['content/tech/ai/dsh/tasks.md#demo'].controlAudit = [{ who: 'x', when: '2026-12-01T00:00:00.000Z', from: 'auto', to: 'human-thaw' }]
    const parsed = parseFsmFile(raw)
    const record = parsed.tasks['content/tech/ai/dsh/tasks.md#demo'] as { freezeControl?: unknown; controlAudit?: unknown }
    expect(record.freezeControl).toBe('human-thaw')
    expect(record.controlAudit).toEqual([{ who: 'x', when: '2026-12-01T00:00:00.000Z', from: 'auto', to: 'human-thaw' }])

    // 在位坏形（三值域外）仍 fail-closed 拒整账（schema 声明保留的纪律）。
    const bad = JSON.parse(JSON.stringify(sample())) as Record<string, unknown>
    const badTasks = bad.tasks as Record<string, Record<string, unknown>>
    badTasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl = 'lock'
    expect(() => parseFsmFile(bad)).toThrow()
  })

  it('sessionControlOf 退役留守：只扫记录侧残值，绑定缺值/未绑定/空键一律 undefined', () => {
    const file = sample()
    const record = file.tasks['content/tech/ai/dsh/tasks.md#demo']
    expect(sessionControlOf(file, undefined)).toBeUndefined()
    expect(sessionControlOf(file, '')).toBeUndefined()
    expect(sessionControlOf(file, 'session-')).toBeUndefined()
    expect(sessionControlOf(file, SID)).toBeUndefined() // 未绑定
    record.session = { id: SID, mode: 'active', reason: '' }
    expect(sessionControlOf(file, SID)).toBeUndefined() // 绑定但无残值
    record.freezeControl = 'human-thaw'
    expect(sessionControlOf(file, SID)).toBe('human-thaw') // 残值兜底（Wave 2 读口改接后整函数下岗）
    // 迁移清完残值后恒 undefined（= 从未改过档 = 自动托管）。
    delete record.freezeControl
    expect(sessionControlOf(file, SID)).toBeUndefined()
  })
})

describe('FsmStore', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function freshStore(): FsmStore {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-'))
    dirs.push(dir)
    return new FsmStore(join(dir, 'task-fsm-state.json'))
  }

  it('defaultFsmPath lands flat under the DSH home with the task- prefix', () => {
    expect(defaultFsmPath('C:\\Users\\x\\.dsh')).toBe(join('C:\\Users\\x\\.dsh', 'task-fsm-state.json'))
  })

  it('absent file loads as an empty document', () => {
    expect(freshStore().load()).toEqual(emptyFsmFile())
  })

  it('save → load round-trips (atomic rename path)', () => {
    const store = freshStore()
    store.save(sample())
    const back = store.load()
    expect(back.tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
  })

  it('update mutates and persists in one step', () => {
    const store = freshStore()
    const state = store.update((file) => {
      file.scopes.s = { intent: 'i', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
      return Object.keys(file.scopes).length
    })
    expect(state).toBe(1)
    expect(Object.keys(store.load().scopes)).toEqual(['s'])
  })

  it('corrupt JSON throws instead of silently resetting the authority', () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeFileSync(path, '{ not json', 'utf8')
    expect(() => new FsmStore(path).load()).toThrow(/invalid JSON/)
  })

  it('structurally invalid content throws (never silently rebuilt)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeFileSync(path, JSON.stringify({ version: 1, tasks: { a: { version: 1, taskRef: 'b', state: 'active', queue: 'none', attempts: { redisp: 0, autofix: 0 }, history: [] } } }), 'utf8')
    expect(() => new FsmStore(path).load()).toThrow(/mismatch/)
  })

  it('load() 不再做 load-time 搬迁（A案迁移退役）：老账原样读出、二次 load 零写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    const SID = 'session-11111111-2222-3333-4444-555555555555'
    const legacy = sample()
    legacy.tasks['content/tech/ai/dsh/tasks.md#demo'].session = { id: SID, mode: 'active', reason: '' }
    legacy.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl = 'human-thaw'
    const raw = JSON.parse(JSON.stringify(legacy)) as Record<string, unknown>
    raw[LEGACY_GEAR_KEY] = { [SID]: { freezeControl: 'human-freeze' } }
    writeFileSync(path, JSON.stringify(raw), 'utf8')

    const store = new FsmStore(path)
    const first = store.load()
    // 读面零搬迁：残值与档位键都还在（搬迁归启动迁移，⛔ 不在 load 里）。
    expect(legacyGearOf(first)?.[SID]).toEqual({ freezeControl: 'human-freeze' })
    expect(first.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl).toBe('human-thaw')
    const before = readFileSync(path, 'utf8')
    store.load()
    expect(readFileSync(path, 'utf8')).toBe(before) // 二次 load 零写
  })
})

describe('启动迁移落盘链 (freeze-side × FsmStore: 老账进 → 会话侧出 → 文件侧零)', () => {
  const SID = 'session-11111111-2222-3333-4444-555555555555'
  const SID_B = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const SID_DEAD = 'session-dead0000-beef-4ca5-9abe-000000000001'
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** A legacy ledger ON DISK: gear map + bound residue + unbound residue. */
  function writeLegacy(path: string): void {
    const legacy = sample()
    const record = legacy.tasks['content/tech/ai/dsh/tasks.md#demo']
    record.session = { id: SID, mode: 'frozen', reason: '机冻排队' }
    record.freezeControl = 'human-thaw'
    ;(record as { controlAudit?: unknown }).controlAudit = [
      { who: 'row-menu', when: '2026-12-03T00:00:00.000Z', from: 'auto', to: 'human-thaw' },
    ]
    legacy.tasks['content/tech/ai/dsh/tasks.md#unbound'] = {
      version: 1,
      taskRef: 'content/tech/ai/dsh/tasks.md#unbound',
      scope: 'content/tech/ai/dsh',
      state: 'active',
      queue: 'none',
      attempts: { redisp: 0, autofix: 0 },
      history: [],
      session: { id: '', mode: 'active', reason: '' },
      freezeControl: 'human-freeze',
    }
    // 旧解析层 `.default([])` 注入留下的死键：零信息 → 不迁移, 但绑定记录的
    // 死键照清（数据面归零）；本记录无值可迁, 不进 sids、不产生写。
    legacy.tasks['content/tech/ai/dsh/tasks.md#deadkey'] = {
      version: 1,
      taskRef: 'content/tech/ai/dsh/tasks.md#deadkey',
      scope: 'content/tech/ai/dsh',
      state: 'active',
      queue: 'none',
      attempts: { redisp: 0, autofix: 0 },
      history: [],
      session: { id: SID_DEAD, mode: 'active', reason: '' },
      controlAudit: [],
    } as typeof legacy.tasks[string]
    const raw = JSON.parse(JSON.stringify(legacy)) as Record<string, unknown>
    raw[LEGACY_GEAR_KEY] = {
      [SID_B]: { freezeControl: 'human-freeze' },
    }
    writeFileSync(path, JSON.stringify(raw), 'utf8')
  }

  it('老账进 → 会话侧落 → 文件侧归零（磁盘核验, 非只在内存）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-boot-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeLegacy(path)
    const store = new FsmStore(path)
    const host = makeFakeHost()
    // The migrated Sessions exist (stored, empty logs) — both writes land.
    host.stored.set(SID, { header: { id: SID } as never, events: [] })
    host.stored.set(SID_B, { header: { id: SID_B } as never, events: [] })
    const side = createFreezeSide(host.ctx)
    await side.mount()

    const file = store.load()
    const report = await side.migrateLegacyLedger(file, (plan) => {
      store.update((f) => { applyLegacyStrip(f, plan); return true })
    })
    expect(report.ok).toBe(true)
    expect(report.migratedControls).toBe(2)
    expect(report.migratedFrozen).toBe(1)

    // 会话侧（经 face 读）：档位 + 审计 + 冻结整值。
    expect(side.controlOf(SID)).toBe('human-thaw')
    expect(side.auditOf(SID)).toHaveLength(1)
    expect(side.frozenOf(SID)).toEqual({ mode: 'frozen', reason: '机冻排队' })
    expect(side.controlOf(SID_B)).toBe('human-freeze')

    // 磁盘归零：顶层档位键与绑定记录残值「不再存在」（反两本账数据面）。
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(onDisk[LEGACY_GEAR_KEY]).toBeUndefined()
    const diskTasks = onDisk.tasks as Record<string, Record<string, unknown>>
    expect(diskTasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl).toBeUndefined()
    expect(diskTasks['content/tech/ai/dsh/tasks.md#demo'].controlAudit).toBeUndefined()
    // 绑定记录的空审计死键（旧 .default([]) 注入）也清 —— 数据面归零。
    expect(diskTasks['content/tech/ai/dsh/tasks.md#deadkey'].controlAudit).toBeUndefined()
    // 不可迁残值（未绑定）与记录镜像（本波展示残留）保留。
    expect(diskTasks['content/tech/ai/dsh/tasks.md#unbound'].freezeControl).toBe('human-freeze')
    expect((diskTasks['content/tech/ai/dsh/tasks.md#demo'].session as { mode?: string }).mode).toBe('frozen')
    // history 一字不动（白名单 fail-closed 语义不动）。
    expect(diskTasks['content/tech/ai/dsh/tasks.md#demo'].history).toHaveLength(1)
  })

  it('二次启动幂等：零写盘（磁盘字节不变）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-boot-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeLegacy(path)
    const store = new FsmStore(path)
    const host = makeFakeHost()
    host.stored.set(SID, { header: { id: SID } as never, events: [] })
    host.stored.set(SID_B, { header: { id: SID_B } as never, events: [] })
    const side = createFreezeSide(host.ctx)
    await side.mount()
    const first = store.load()
    await side.migrateLegacyLedger(first, (plan) => {
      store.update((f) => { applyLegacyStrip(f, plan); return true })
    })
    const afterFirst = readFileSync(path, 'utf8')

    // Second boot: a NEW face over the SAME session logs (boot 1's records
    // are durable there — that is what makes the re-run a no-op).
    const host2 = makeFakeHost()
    host2.stored.set(SID, { header: { id: SID } as never, events: [...(host.stored.get(SID)?.events ?? [])] })
    host2.stored.set(SID_B, { header: { id: SID_B } as never, events: [...(host.stored.get(SID_B)?.events ?? [])] })
    const side2 = createFreezeSide(host2.ctx)
    await side2.mount()
    const second = store.load()
    let stripped = 0
    const report = await side2.migrateLegacyLedger(second, () => { stripped += 1 })
    expect(report.ok).toBe(true)
    expect(report.migratedControls).toBe(0)
    expect(report.migratedFrozen).toBe(0)
    expect(stripped).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(afterFirst) // 零写盘
  })

  it('半败不半清：一个会话写失败 → 文件侧一字不改 + failures 响亮', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-boot-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeLegacy(path)
    const before = readFileSync(path, 'utf8')
    const store = new FsmStore(path)
    const host = makeFakeHost()
    host.stored.set(SID, { header: { id: SID } as never, events: [] })
    host.stored.set(SID_B, { header: { id: SID_B } as never, events: [] })
    host.failingStat.add(SID_B)
    const side = createFreezeSide(host.ctx)
    await side.mount()

    let stripped = 0
    const report = await side.migrateLegacyLedger(store.load(), () => { stripped += 1 })
    expect(report.ok).toBe(false)
    expect(report.failures.join(' ')).toContain(SID_B)
    expect(stripped).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(before) // 文件侧零改动（下轮重试）
  })
})
