/**
 * Read-path memoization specs (resolve-property-recursion-1202 设计 §6).
 *
 * `FsmStore.load()` skips `parseFsmFile` (the ~440 ms schemastery full-document
 * walk) only when the ledger's bytes are provably unchanged. These specs pin the
 * three things that must stay true:
 *   1. a hit is observably a hit (`stats.hit` / `stats.miss`),
 *   2. a hit still hands every caller its own fresh object,
 *   3. nothing that must fail-closed ever gets cached — a corrupt or
 *      schema-invalid ledger throws on *every* read, and any write (ours or
      *  external) forces a re-validation.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyFsmFile, type FsmFile } from '../src/core/schema.ts'
import { FsmStore } from '../src/host/store.ts'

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

/** A structurally invalid ledger: schema check must reject it. */
function invalidJson(): string {
  return JSON.stringify({
    version: 1,
    tasks: {
      a: { version: 1, taskRef: 'b', state: 'active', queue: 'none', attempts: { redisp: 0, autofix: 0 }, history: [] },
    },
  })
}

describe('FsmStore read-path memoization', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function scratch(): { store: FsmStore; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-cache-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    return { store: new FsmStore(path), path }
  }

  it('unchanged bytes: first read validates (miss), second is served from cache (hit)', () => {
    const { store } = scratch()
    store.save(sample())

    store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 1 })

    store.load()
    expect(store.stats).toEqual({ hit: 1, miss: 1 })
  })

  it('a hit still returns a fresh object — mutating one read never leaks into the next', () => {
    const { store } = scratch()
    store.save(sample())

    const first = store.load()
    first.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'done'
    first.scopes.poisoned = { intent: 'x', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }

    const second = store.load()
    expect(second).not.toBe(first)
    expect(second.tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
    expect(second.scopes.poisoned).toBeUndefined()
    expect(store.stats).toEqual({ hit: 1, miss: 1 })
  })

  it('our own save() invalidates: the renamed file re-validates instead of serving stale bytes', () => {
    const { store } = scratch()
    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 1 })

    const grown = sample()
    grown.scopes['content/other'] = { intent: 'i', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
    store.save(grown)

    const after = store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 2 })
    expect(Object.keys(after.scopes).sort()).toEqual(['content/other', 'content/tech/ai/dsh'])
  })

  it('an external in-place rewrite is picked up (size/mtime change → re-read)', () => {
    const { store, path } = scratch()
    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 1 })

    // Write a longer document straight over the path — no rename involved.
    const grown = sample()
    grown.scopes['content/tech/career'] = { intent: '求职', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
    writeFileSync(path, JSON.stringify(grown), 'utf8')

    const after = store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 2 })
    expect(Object.keys(after.scopes)).toContain('content/tech/career')
  })

  it('update() round-trip keeps serving the written document, not the pre-write one', () => {
    const { store } = scratch()
    store.save(sample())

    store.load() // miss: first read validates
    store.load() // hit: bytes unchanged
    expect(store.stats).toEqual({ hit: 1, miss: 1 })

    store.update((file) => {
      file.scopes.s = { intent: 'i', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
      return null
    })

    const back = store.load()
    expect(Object.keys(back.scopes).sort()).toEqual(['content/tech/ai/dsh', 's'])
    // update()'s own read was a hit on the unchanged bytes; the post-rename
    // read re-validated (miss) and served the written document above.
    expect(store.stats).toEqual({ hit: 2, miss: 2 })
  })

  it('fail-closed is never cached: bad JSON throws on every read', () => {
    const { store, path } = scratch()
    writeFileSync(path, '{ not json', 'utf8')

    expect(() => store.load()).toThrow(/invalid JSON/)
    expect(() => store.load()).toThrow(/invalid JSON/)
    expect(store.stats).toEqual({ hit: 0, miss: 0 })
  })

  it('fail-closed is never cached: a schema-invalid ledger throws on every read', () => {
    const { store, path } = scratch()
    writeFileSync(path, invalidJson(), 'utf8')

    expect(() => store.load()).toThrow(/mismatch/)
    expect(() => store.load()).toThrow(/mismatch/)
    expect(store.stats).toEqual({ hit: 0, miss: 0 })
  })

  it('a corrupt read never poisons a later good read of the same path', () => {
    const { store, path } = scratch()
    writeFileSync(path, '{ not json', 'utf8')
    expect(() => store.load()).toThrow(/invalid JSON/)

    store.save(sample())
    const good = store.load()
    expect(good.tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
    expect(store.stats).toEqual({ hit: 0, miss: 1 })
  })

  it('an absent file returns a fresh empty document and drops the cache', () => {
    const { store, path } = scratch()
    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 1 })

    rmSync(path)
    expect(store.load()).toEqual(emptyFsmFile())

    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 0, miss: 2 })
  })

  it('two stores over the same path do not share cache state', () => {
    const { store, path } = scratch()
    store.save(sample())
    const twin = new FsmStore(path)

    store.load()
    twin.load()
    expect(store.stats).toEqual({ hit: 0, miss: 1 })
    expect(twin.stats).toEqual({ hit: 0, miss: 1 })

    twin.load()
    expect(twin.stats).toEqual({ hit: 1, miss: 1 })
    expect(store.stats).toEqual({ hit: 0, miss: 1 })
  })
})
