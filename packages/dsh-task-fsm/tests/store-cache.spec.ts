/**
 * Read-path memoization specs (resolve-property-recursion-1202 设计 §6),
 * extended by fsm-route-perf-1202 (生产反例续修).
 *
 * `FsmStore.load()` skips `parseFsmFile` (the full schemastery walk — 3045 ms
 * median on the 965 kB production ledger, 2026-12-10) only when the ledger's
 * bytes are provably unchanged. These specs pin the things that must stay
 * true:
 *   1. a hit is observably a hit (`stats.hit` / `stats.miss`),
 *   2. a hit still hands every caller its own fresh object,
 *   3. nothing that must fail-closed ever gets cached — a corrupt or
 *      schema-invalid ledger throws on *every* read, and an external
 *      in-place rewrite forces a re-validation,
 *   4. (fsm-route-perf-1202 判据 2) after **two consecutive `save()`** a
 *      `load()` is a HIT — the production counter-example: `save()`'s
 *      temp+rename used to drop the cache every time, so the hit rate
 *      collapsed to zero and every read re-paid the full walk,
 *   5. (fsm-route-perf-1202) a post-save hit returns exactly what a cold
 *      re-validation of the written bytes returns (`cachedFile ===
 *      parseFsmFile(bytes)`), and
 *   6. (fsm-route-perf-1202) `save()` validates before the bytes land — a
 *      schema-invalid document never reaches the machine authority.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyFsmFile, parseFsmFile, type FsmFile } from '../src/core/schema.ts'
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

  it('after save(): the written document is served from cache (hit), no re-validation', () => {
    const { store } = scratch()
    store.save(sample())

    // fsm-route-perf-1202: save() writes the new fingerprint back, so the
    // first read after a write hits instead of re-validating (the old
    // dropCache() made this a miss — production hit rate → 0).
    store.load()
    expect(store.stats).toEqual({ hit: 1, miss: 0 })

    store.load()
    expect(store.stats).toEqual({ hit: 2, miss: 0 })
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
    expect(store.stats).toEqual({ hit: 2, miss: 0 })
  })

  it('our own save() refreshes the cache: the renamed file serves the just-written document (fsm-route-perf-1202 判据 2 core)', () => {
    const { store } = scratch()
    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 1, miss: 0 })

    const grown = sample()
    grown.scopes['content/other'] = { intent: 'i', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
    store.save(grown)

    // 判据 2 反例断言: two consecutive save() then load() MUST be a hit —
    // the production counter-example was "every write → miss → full walk".
    const after = store.load()
    expect(store.stats).toEqual({ hit: 2, miss: 0 })
    expect(Object.keys(after.scopes).sort()).toEqual(['content/other', 'content/tech/ai/dsh'])
  })

  it('an external in-place rewrite is picked up (size/mtime change → re-read)', () => {
    const { store, path } = scratch()
    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 1, miss: 0 })

    // Write a longer document straight over the path — no rename involved.
    const grown = sample()
    grown.scopes['content/tech/career'] = { intent: '求职', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
    writeFileSync(path, JSON.stringify(grown), 'utf8')

    const after = store.load()
    expect(store.stats).toEqual({ hit: 1, miss: 1 })
    expect(Object.keys(after.scopes)).toContain('content/tech/career')
  })

  it('update() round-trip keeps serving the written document, not the pre-write one', () => {
    const { store } = scratch()
    store.save(sample())

    store.load() // hit: save() already cached the written document
    store.load() // hit: bytes unchanged
    expect(store.stats).toEqual({ hit: 2, miss: 0 })

    store.update((file) => {
      file.scopes.s = { intent: 'i', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
      return null
    })

    const back = store.load()
    expect(Object.keys(back.scopes).sort()).toEqual(['content/tech/ai/dsh', 's'])
    // update()'s own read was a hit, and save() wrote the new fingerprint
    // back — the post-rename read serves the written document as a hit too
    // (fsm-route-perf-1202; it used to re-validate here).
    expect(store.stats).toEqual({ hit: 4, miss: 0 })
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
    expect(store.stats).toEqual({ hit: 1, miss: 0 })
  })

  it('an absent file returns a fresh empty document and drops the cache', () => {
    const { store, path } = scratch()
    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 1, miss: 0 })

    rmSync(path)
    expect(store.load()).toEqual(emptyFsmFile())

    store.save(sample())
    store.load()
    expect(store.stats).toEqual({ hit: 2, miss: 0 })
  })

  it('two stores over the same path do not share cache state', () => {
    const { store, path } = scratch()
    store.save(sample())
    const twin = new FsmStore(path)

    store.load()
    twin.load()
    expect(store.stats).toEqual({ hit: 1, miss: 0 })
    expect(twin.stats).toEqual({ hit: 0, miss: 1 })

    twin.load()
    expect(twin.stats).toEqual({ hit: 1, miss: 1 })
    expect(store.stats).toEqual({ hit: 1, miss: 0 })
  })

  // ——— fsm-route-perf-1202 新增断言 ———

  it('判据 2: two consecutive save() with zero reads between them, then load() is a HIT', () => {
    const { store } = scratch()
    store.save(sample())
    store.save(sample())

    const file = store.load()
    // The production counter-example: every write used to invalidate, so this
    // read re-ran the full walk. It must be a hit.
    expect(store.stats).toEqual({ hit: 1, miss: 0 })
    expect(file.tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
  })

  it('a post-save hit returns exactly what a cold re-validation of the written bytes returns', () => {
    const { store, path } = scratch()
    store.save(sample())

    const hot = store.load() // served from cache (hit)
    expect(store.stats.hit).toBe(1)
    // A second store over the same bytes pays the full walk — its answer is
    // the ground truth the cache must match (memoization invariant:
    // cachedFile === parseFsmFile(bytes)).
    const cold = new FsmStore(path).load()
    expect(hot).toEqual(cold)
    // …and so is the raw parseFsmFile of the very bytes on disk.
    expect(hot).toEqual(parseFsmFile(JSON.parse(readFileSync(path, 'utf8'))))
  })

  it('save() validates before the bytes land: a schema-invalid document never reaches the ledger (fail-closed)', () => {
    const { store, path } = scratch()
    store.save(sample())
    const before = readFileSync(path, 'utf8')

    const bad = sample()
    const record = bad.tasks['content/tech/ai/dsh/tasks.md#demo']
    ;(record as { state: string }).state = 'nope'
    expect(() => store.save(bad)).toThrow(/unknown state/)

    // The machine authority is untouched — the bad write never landed.
    expect(readFileSync(path, 'utf8')).toBe(before)
    // And the cache still serves the last good document.
    expect(store.load().tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
    expect(store.stats).toEqual({ hit: 1, miss: 0 })
  })
})
