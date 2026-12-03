/**
 * Schema parse specs (§2.6 shape + semantic key/state/event checks) and the
 * store round-trip (atomic save, absent file → empty, corrupt → throw).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyFsmFile, migrateSessionScopedControls, parseFsmFile, sessionControlOf, type FsmFile } from '../src/core/schema.ts'
import { FsmStore, defaultFsmPath } from '../src/host/store.ts'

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
      { event: 'E4', from: 'active', to: 'active', at: '2026-12-03T12:00:00.000Z', stage: { i: 2, n: '写码' } },
    )
    const parsed = parseFsmFile(JSON.parse(JSON.stringify(ok)))
    expect(parsed.tasks['content/tech/ai/dsh/tasks.md#demo'].history.at(-1)?.stage)
      .toEqual({ i: 2, n: '写码' })
  })

  it('rejects a malformed stage in place (fail-closed; write side validates first)', () => {
    const bad = sample()
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push(
      // @ts-expect-error deliberately invalid stage shape (i not a number)
      { event: 'E4', from: 'active', to: 'active', at: '2026-12-03T12:00:00.000Z', stage: { i: 'two', n: '写码' } },
    )
    expect(() => parseFsmFile(bad)).toThrow()
  })

  it('sessionControls 在位坏形 fail-closed 拒整账 (A案会话册同纪律)', () => {
    const badValue = sample()
    // @ts-expect-error deliberately invalid enum value
    badValue.sessionControls = { 'session-11111111-2222-3333-4444-555555555555': { freezeControl: 'lock' } }
    expect(() => parseFsmFile(JSON.parse(JSON.stringify(badValue)))).toThrow()

    const badShape = sample()
    // @ts-expect-error deliberately wrong shape
    badShape.sessionControls = { 'session-11111111-2222-3333-4444-555555555555': 'human-thaw' }
    expect(() => parseFsmFile(JSON.parse(JSON.stringify(badShape)))).toThrow()
  })

  it('accepts a well-formed sessionControls entry (round-trip)', () => {
    const ok = sample()
    ok.sessionControls = {
      'session-11111111-2222-3333-4444-555555555555': { freezeControl: 'human-thaw' },
    }
    const parsed = parseFsmFile(JSON.parse(JSON.stringify(ok)))
    expect(parsed.sessionControls?.['session-11111111-2222-3333-4444-555555555555']).toEqual({
      freezeControl: 'human-thaw',
      controlAudit: [], // `.default([])` 老账同款补空
    })
  })
})

describe('migrateSessionScopedControls (A案首读搬迁, freeze-gear-placement-1203)', () => {
  const SID = 'session-11111111-2222-3333-4444-555555555555'

  function legacyBound(): FsmFile {
    const file = sample()
    const record = file.tasks['content/tech/ai/dsh/tasks.md#demo']
    record.session = { id: SID, mode: 'active', reason: '' }
    record.freezeControl = 'human-thaw'
    record.controlAudit = [{ who: 'row-menu', when: '2026-12-03T00:00:00.000Z', from: 'auto', to: 'human-thaw' }]
    return file
  }

  it('会话绑定记录 → 播种会话键并清除记录侧（单源落定, changed: true）', () => {
    const file = legacyBound()
    expect(migrateSessionScopedControls(file)).toEqual({ changed: true })
    expect(file.sessionControls?.[SID]).toEqual({
      freezeControl: 'human-thaw',
      controlAudit: [{ who: 'row-menu', when: '2026-12-03T00:00:00.000Z', from: 'auto', to: 'human-thaw' }],
    })
    // ⛔ 记录侧字段「不再存在」而不只是「不再被读」（反双写/双账判据）。
    const record = file.tasks['content/tech/ai/dsh/tasks.md#demo']
    expect(record.freezeControl).toBeUndefined()
    expect(record.controlAudit).toBeUndefined()
    expect(sessionControlOf(file, SID)).toBe('human-thaw')
    expect(sessionControlOf(file, undefined)).toBeUndefined()
    expect(sessionControlOf(file, '')).toBeUndefined()
  })

  it('已存在会话条目胜（冲突值按裁定丢弃不回写），记录侧仍清除', () => {
    const file = legacyBound()
    file.sessionControls = { [SID]: { freezeControl: 'human-freeze' } }
    expect(migrateSessionScopedControls(file)).toEqual({ changed: true })
    expect(file.sessionControls[SID].freezeControl).toBe('human-freeze') // 会话侧单源，冲突不回写
    expect(file.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl).toBeUndefined()
  })

  it('会话未绑定记录原样保留（回滚可读，不播种不清除）', () => {
    const file = sample()
    const record = file.tasks['content/tech/ai/dsh/tasks.md#demo']
    record.session = { id: '', mode: 'active', reason: '' }
    record.freezeControl = 'human-freeze'
    expect(migrateSessionScopedControls(file)).toEqual({ changed: false })
    expect(file.sessionControls ?? {}).toEqual({})
    expect(record.freezeControl).toBe('human-freeze') // 迁后无读者，保留供回滚
  })

  it('幂等：二次跑 changed: false，干净文档零触碰', () => {
    const file = legacyBound()
    expect(migrateSessionScopedControls(file).changed).toBe(true)
    const snapshot = JSON.stringify(file)
    expect(migrateSessionScopedControls(file)).toEqual({ changed: false })
    expect(JSON.stringify(file)).toBe(snapshot)

    const clean = emptyFsmFile()
    expect(migrateSessionScopedControls(clean)).toEqual({ changed: false })
  })

  it('无值可迁的记录零触碰（无 freezeControl/audit 的绑定记录不置位）', () => {
    const file = sample()
    file.tasks['content/tech/ai/dsh/tasks.md#demo'].session = { id: SID, mode: 'active', reason: '' }
    expect(migrateSessionScopedControls(file)).toEqual({ changed: false })
    expect(file.sessionControls ?? {}).toEqual({})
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

  it('load() 首读执行 A案迁移并落盘（老账进 → 新账出，二次 load 零写）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    const SID = 'session-11111111-2222-3333-4444-555555555555'
    const legacy = sample()
    legacy.tasks['content/tech/ai/dsh/tasks.md#demo'].session = { id: SID, mode: 'active', reason: '' }
    legacy.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl = 'human-thaw'
    writeFileSync(path, JSON.stringify(legacy), 'utf8')

    const store = new FsmStore(path)
    const first = store.load()
    expect(first.sessionControls?.[SID]?.freezeControl).toBe('human-thaw')
    expect(first.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl).toBeUndefined()

    // 落盘核验：磁盘上的新账已单源（不是只在内存里搬）。
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as FsmFile
    expect(onDisk.sessionControls?.[SID]?.freezeControl).toBe('human-thaw')
    expect(onDisk.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl).toBeUndefined()

    // 幂等：二次 load 不再搬迁、不再改写。
    const before = readFileSync(path, 'utf8')
    store.load()
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})
