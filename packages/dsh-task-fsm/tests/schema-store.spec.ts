/**
 * Schema parse specs (§2.6 shape + semantic key/state/event checks), the
 * schema-retirement contract (freeze-exit-fsm-1203 分期 3), and the store
 * round-trip (atomic save, absent file → empty, corrupt → throw) plus the
 * boot-chain integration: legacy ledger → parse (pass-through) →
 * `FreezeSide.migrateLegacyLedger` → strip → persist — plus the boot
 * write-surface race fixtures (抢跑复盘 2026-12-04 05:43:13: 服务延迟到位 →
 * `whenWriteSurface` 门放行、迁移成功磁盘清零；永不到 → 有界到界 false +
 * 既有 loud incomplete 形一字不变).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyFsmFile, parseFsmFile, type FsmFile } from '../src/core/schema.ts'
import { FsmStore, defaultFsmPath } from '../src/host/store.ts'
import { LEGACY_GEAR_KEY, applyLegacyStrip, createFreezeSide } from '../../dsh-session-freeze/src/host/freeze-side.ts'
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

  it('operator parseFsmFile round-trips a held intent, keeps absence absent, fails closed on malformed (archive-held-race-1214)', () => {
    // Given a record carrying a persisted hold intent, a bare record and a malformed one,
    // When parseFsmFile validates each,
    // Then the intent round-trips, absence stays absent and the malformed shape throws.
    const file = sample()
    file.tasks['content/tech/ai/dsh/tasks.md#demo'].heldArchive = [
      { sessionId: 'session-held', at: '2026-12-14T00:00:01.000Z' },
    ]
    const parsed = parseFsmFile(JSON.parse(JSON.stringify(file)))
    expect(parsed.tasks['content/tech/ai/dsh/tasks.md#demo'].heldArchive).toEqual([
      { sessionId: 'session-held', at: '2026-12-14T00:00:01.000Z' },
    ])
    // 缺键即缺位：解析层不给老账注入空数组（freezeControl 同款口径）。
    const bare = parseFsmFile(JSON.parse(JSON.stringify(sample())))
    expect(bare.tasks['content/tech/ai/dsh/tasks.md#demo'].heldArchive).toBeUndefined()
    // 在位则 fail-closed 校验形状（写面 validateRecord 同一 schema）。
    const bad = JSON.parse(JSON.stringify(sample())) as { tasks: Record<string, { heldArchive?: unknown }> }
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].heldArchive = [{ sessionId: 5 }]
    expect(() => parseFsmFile(bad)).toThrow()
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
    for (const invented of ['session-attach-2', 'session_attach', 'attach', 'E23']) {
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
    // 不可迁残值（未绑定）保留；记录镜像随 Wave 2 撤除归形（refreeze-migrate-1219）。
    expect(diskTasks['content/tech/ai/dsh/tasks.md#unbound'].freezeControl).toBe('human-freeze')
    const demoSession = diskTasks['content/tech/ai/dsh/tasks.md#demo'].session as { id?: string; mode?: string; reason?: string }
    expect(demoSession.mode).toBe('active') // 消费过的镜像归形，不再留 frozen 残值
    expect(demoSession.reason).toBe('')
    expect(demoSession.id).toBe(SID) // 绑定 id 逐字不动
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

  it('写面延迟到位（boot 抢跑修复, 复盘 05:43:13）：门等到就绪 → 迁移成功、磁盘清零、回填放行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-race-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeLegacy(path)
    const store = new FsmStore(path)
    // 慢插件挂载形: persistence/cache +60ms 才进 ctx（生产 = 服务晚于本 IIFE）。
    const host = makeFakeHost({ writeSurface: 60 })
    host.stored.set(SID, { header: { id: SID } as never, events: [] })
    host.stored.set(SID_B, { header: { id: SID_B } as never, events: [] })
    // 缺陷第二半腿的冷行: 有检查点、零事件 → 回填后读面必须见键。
    const SID_C = 'session-cccc0000-1111-2222-3333-444444444444'
    host.stored.set(SID_C, { header: { id: SID_C } as never, events: [] })
    host.checkpoints.set(SID_C, { freezeControl: 'human-freeze' })
    const side = createFreezeSide(host.ctx)
    await side.mount()

    // boot IIFE 的新门：等到写面到位才放行（首查在前，就绪态零延迟）。
    expect(await side.whenWriteSurface(5_000, 10)).toBe(true)

    const report = await side.migrateLegacyLedger(store.load(), (plan) => {
      store.update((f) => { applyLegacyStrip(f, plan); return true })
    })
    expect(report.ok).toBe(true)
    expect(report.failures).toEqual([])
    expect(report.migratedControls).toBe(2)
    expect(report.migratedFrozen).toBe(1)

    // 磁盘归零（与既有落盘链腿同形）。
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(onDisk[LEGACY_GEAR_KEY]).toBeUndefined()
    const diskTasks = onDisk.tasks as Record<string, Record<string, unknown>>
    expect(diskTasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl).toBeUndefined()

    // 回填同门放行：冷行检查点 → live index（原静默短路面）。
    await side.backfill()
    expect(side.controlOf(SID_C)).toBe('human-freeze')
  })

  it('写面永不到（抢跑复盘的超时面）：门有界到界 false + 迁移照跑响亮 incomplete，文件侧一字不动', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-race-never-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    writeLegacy(path)
    const before = readFileSync(path, 'utf8')
    const store = new FsmStore(path)
    const host = makeFakeHost({ writeSurface: 'never' })
    host.stored.set(SID, { header: { id: SID } as never, events: [] })
    host.stored.set(SID_B, { header: { id: SID_B } as never, events: [] })
    const side = createFreezeSide(host.ctx)
    await side.mount()

    // 有界等待：到界放行 false（⛔ 不无限等），且超时不静默（门内响亮 warn）。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const started = Date.now()
      expect(await side.whenWriteSurface(40, 10)).toBe(false)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(
        warn.mock.calls.map(([m]) => String(m)).some((m) => m.includes('write surface not ready after 40ms')),
      ).toBe(true)

      // 既有 loud incomplete 形不变：照跑 → 每 sid 撞生产同款 reason，
      // 半败不半清（strip 空、文件侧保账下轮重试）。
      const report = await side.migrateLegacyLedger(store.load(), (plan) => {
        store.update((f) => { applyLegacyStrip(f, plan); return true })
      })
      expect(report.ok).toBe(false)
      expect(report.failures.join('; ')).toContain('no session write surface (sessionPersistence/sessionProjectionCache absent)')
      expect(report.failures.length).toBeGreaterThan(0)
      expect(report.strip).toEqual({ gearKeys: [], recordRefs: [], mirrorRefs: [] })
      expect(readFileSync(path, 'utf8')).toBe(before)
    } finally {
      warn.mockRestore()
    }
  })
})
