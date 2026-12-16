/**
 * fsm-write-validate-1211 — write-path segmented validation specs.
 *
 * `save()` (and the cold read that seeds it) now run `parseFsmFileSegmented`
 * instead of one full recursive `parseFsmFile` walk over the whole ledger
 * (2983–3045 ms median on the production document, 2026-12-11). The reduction
 * is only acceptable if it changes *nothing* about what is accepted, what is
 * rejected, or what comes back — so these specs pin the contract:
 *
 *   1. **Equivalence** — for every shape of document the ledger can hold, the
 *      segmented answer is deep-equal to the authoritative full parse (the
 *      ground truth `cachedFile === parseFsmFile(bytes)` depends on).
 *   2. **Fail-closed parity** — every invalid document throws, with the *same
 *      message*, from both entry points (the segmented walk falls back rather
 *      than answering on its own), and the on-disk ledger stays untouched.
 *   3. **Engagement** — the reduction actually runs (`fast` up, `fallback`
 *      flat at 0) and revalidates only what changed, so "降载生效" is a
 *      machine reading rather than a claim.
 *   4. **Isolation** — memo-owned objects never escape: callers get their own
 *      copy, and a mutating read cannot reach through into the memo.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createFsmSegmentMemo,
  emptyFsmFile,
  parseFsmFile,
  parseFsmFileSegmented,
  type FsmFile,
} from '../src/core/schema.ts'
import { LEGACY_GEAR_KEY } from '../../dsh-session-freeze/src/host/freeze-side.ts'
import { FsmStore } from '../src/host/store.ts'

const PRODUCTION_LEDGER = join(homedir(), '.dsh', 'task-fsm-state.json')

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

/** Deep copy through JSON — the store always validates freshly parsed bytes. */
function fresh(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

/** A ledger with `n` records — scale fallback when the production copy is absent. */
function wideLedger(n: number): FsmFile {
  const file = emptyFsmFile()
  file.scopes['content/tech/ai/dsh'] = { intent: '施工', prio: 'yellow', declaredAt: '2026-11-23T12:00:00.000Z' }
  for (let i = 0; i < n; i++) {
    const ref = `content/tech/ai/dsh/tasks.md#wide-${String(i).padStart(3, '0')}`
    file.tasks[ref] = {
      version: 1,
      taskRef: ref,
      scope: 'content/tech/ai/dsh',
      state: 'done',
      queue: 'none',
      attempts: { redisp: 0, autofix: 0 },
      history: Array.from({ length: 5 }, (_, j) => ({
        event: 'E1' as const,
        from: 'backlog' as const,
        to: 'active' as const,
        at: `2026-12-${String(j + 1).padStart(2, '0')}T00:00:00.000Z`,
      })),
    }
  }
  return file
}

/** Run both entry points over the same input. */
function both(raw: unknown): { segmented: unknown; full: unknown; memo: ReturnType<typeof createFsmSegmentMemo> } {
  const memo = createFsmSegmentMemo()
  const segmented = parseFsmFileSegmented(fresh(raw), memo)
  const full = parseFsmFile(fresh(raw))
  return { segmented, full, memo }
}

describe('fsm-write-validate-1211: segmented write-path parse ≡ full parse', () => {
  it('sample document', () => {
    const { segmented, full } = both(sample())
    expect(segmented).toEqual(full)
  })

  it('empty document', () => {
    const { segmented, full } = both({ version: 1, scopes: {}, tasks: {} })
    expect(segmented).toEqual(full)
    expect(segmented).toEqual(emptyFsmFile())
  })

  it('a document with no scopes/tasks keys at all (z.dict .default({}) face)', () => {
    const { segmented, full } = both({ version: 1 })
    expect(segmented).toEqual(full)
  })

  it('an unknown top-level key passes through untouched (retired gear key read face)', () => {
    const raw = fresh(sample()) as Record<string, unknown>
    const residue = { 'session-11111111-2222-3333-4444-555555555555': { freezeControl: 'human-thaw', controlAudit: [] } }
    raw[LEGACY_GEAR_KEY] = residue
    const { segmented, full } = both(raw)
    expect(segmented).toEqual(full)
    expect((segmented as Record<string, unknown>)[LEGACY_GEAR_KEY]).toEqual(residue)
  })

  it('record-side residue and session nodes pass through (schema-retirement read face)', () => {
    const raw = fresh(sample()) as { tasks: Record<string, Record<string, unknown>> }
    const rec = raw.tasks['content/tech/ai/dsh/tasks.md#demo']
    rec.session = { id: 'session-11111111-2222-3333-4444-555555555555', mode: 'frozen', reason: '机冻' }
    rec.freezeControl = 'human-thaw'
    rec.controlAudit = [{ who: 'x', when: '2026-12-01T00:00:00.000Z', from: 'auto', to: 'human-thaw' }]
    const { segmented, full } = both(raw)
    expect(segmented).toEqual(full)
  })

  it('defaults are filled the same way (missing scope/history/attempts fields)', () => {
    const raw = fresh(sample()) as { tasks: Record<string, Record<string, unknown>> }
    const rec = raw.tasks['content/tech/ai/dsh/tasks.md#demo']
    delete rec.scope
    delete rec.attempts
    rec.history = []
    const { segmented, full } = both(raw)
    expect(segmented).toEqual(full)
    expect((segmented as FsmFile).tasks['content/tech/ai/dsh/tasks.md#demo'].scope).toBe('')
  })

  it('two scopes holding identical bytes get their own object (no aliasing to mutate through)', () => {
    const file = sample()
    const decl = { intent: 'same', prio: 'red' as const, declaredAt: '2026-11-23T12:00:00.000Z' }
    file.scopes['a'] = { ...decl }
    file.scopes['b'] = { ...decl }
    const memo = createFsmSegmentMemo()
    const out = parseFsmFileSegmented(fresh(file), memo)
    expect(out.scopes.a).toEqual(out.scopes.b)
    expect(out.scopes.a).not.toBe(out.scopes.b)
    expect(out).toEqual(parseFsmFile(fresh(file)))
  })

  it('the production ledger (when present) parses identically through both entry points', () => {
    if (!existsSync(PRODUCTION_LEDGER)) return
    const raw = JSON.parse(readFileSync(PRODUCTION_LEDGER, 'utf8')) as unknown
    const { segmented, full } = both(raw)
    expect(segmented).toEqual(full)
    // …and a second pass over an already-warm memo answers identically.
    const memo = createFsmSegmentMemo()
    const first = parseFsmFileSegmented(fresh(raw), memo)
    const second = parseFsmFileSegmented(fresh(raw), memo)
    expect(second).toEqual(first)
    expect(second).toEqual(full)
  }, 60_000)
})

/** One entry point's verdict on one input. */
interface Verdict {
  threw: boolean
  message: string
}

function verdict(run: () => unknown): Verdict {
  try {
    run()
    return { threw: false, message: '' }
  } catch (error) {
    return { threw: true, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Both entry points must reach the *same* verdict on the same input —
 * accepting together or rejecting with byte-identical messages. A document
 * the full walk rejects can never be accepted by the segmented walk, and a
 * document it accepts must come back deep-equal.
 * @param build - constructs the input document under test.
 * @returns the full walk's verdict plus the segmented walk's engagement counters.
 */
function expectSameOutcome(build: () => unknown): { verdict: Verdict; fast: number; fallback: number } {
  const raw = build()
  const full = verdict(() => parseFsmFile(fresh(raw)))
  const memo = createFsmSegmentMemo()
  const segmented = verdict(() => parseFsmFileSegmented(fresh(raw), memo))
  expect(segmented.threw, `segmented verdict differs (full threw=${full.threw})`).toBe(full.threw)
  expect(segmented.message).toBe(full.message)
  if (full.threw) {
    // The reduction never answers a rejection on its own: it fell back.
    expect(memo.stats.fast).toBe(0)
    expect(memo.stats.fallback).toBe(1)
  }
  return { verdict: full, fast: memo.stats.fast, fallback: memo.stats.fallback }
}

/** Both entry points must reject the same input with the same message. */
function expectSameThrow(build: () => unknown): Verdict {
  const outcome = expectSameOutcome(build)
  expect(outcome.verdict.threw, 'expected the document to be rejected').toBe(true)
  return outcome.verdict
}

describe('fsm-write-validate-1211: fail-closed parity (same throw, same message)', () => {
  it('unknown state', () => {
    expectSameThrow(() => {
      const bad = sample() as unknown as { tasks: Record<string, { state: string }> }
      bad.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'running'
      return bad
    })
  })

  it('key/record taskRef mismatch', () => {
    expectSameThrow(() => {
      const bad = sample() as unknown as { tasks: Record<string, { taskRef: string }> }
      bad.tasks['content/tech/ai/dsh/tasks.md#demo'].taskRef = 'content/tech/ai/dsh/tasks.md#other'
      return bad
    })
  })

  it('unknown history event', () => {
    expectSameThrow(() => {
      const bad = sample() as unknown as { tasks: Record<string, { history: Array<Record<string, unknown>> }> }
      bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push({ event: 'E99', from: 'active', to: 'active', at: 'x' })
      return bad
    })
  })

  it('near-miss event names still reject the whole ledger (closed set)', () => {
    for (const invented of ['session-attach-2', 'session_attach', 'attach', 'E23']) {
      expectSameThrow(() => {
        const bad = sample() as unknown as { tasks: Record<string, { history: Array<Record<string, unknown>> }> }
        bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push({ event: invented, from: 'active', to: 'active', at: 'x' })
        return bad
      })
    }
  })

  it('malformed stage evidence', () => {
    expectSameThrow(() => {
      const bad = sample() as unknown as { tasks: Record<string, { history: Array<Record<string, unknown>> }> }
      bad.tasks['content/tech/ai/dsh/tasks.md#demo'].history.push({ event: 'E5', from: 'active', to: 'deferred', at: 'x', stage: { i: 'two', n: '写码' } })
      return bad
    })
  })

  it('freezeControl outside the three-value domain', () => {
    expectSameThrow(() => {
      const bad = sample() as unknown as { tasks: Record<string, { freezeControl: string }> }
      bad.tasks['content/tech/ai/dsh/tasks.md#demo'].freezeControl = 'lock'
      return bad
    })
  })

  it('non-object documents', () => {
    for (const bad of ['nope', null, 42, [1, 2]]) expectSameThrow(() => bad)
  })

  it('a missing version falls back rather than being interpreted', () => {
    const raw = fresh(sample()) as Record<string, unknown>
    delete raw.version
    // Whatever the full walk decides about an absent version, the segmented
    // walk must not decide it alone — it always falls back here.
    const outcome = expectSameOutcome(() => raw)
    expect(outcome.fast).toBe(0)
    expect(outcome.fallback).toBe(1)
  })

  it('a non-1 version', () => {
    expectSameThrow(() => ({ ...sample(), version: 2 }))
  })

  it('tasks/scopes that are not objects', () => {
    expectSameThrow(() => ({ version: 1, tasks: 'nope', scopes: {} }))
    expectSameThrow(() => ({ version: 1, tasks: {}, scopes: ['nope'] }))
  })

  it('a `__proto__` task key is refused by the segmented walk and answered by the full walk', () => {
    const raw = JSON.parse(JSON.stringify(sample())) as Record<string, unknown>
    // An *own* `__proto__` data property (plain assignment would hit the
    // inherited setter and never become a key).
    Object.defineProperty(raw.tasks, '__proto__', {
      value: { version: 1, taskRef: '__proto__', state: 'active', queue: 'none', attempts: { redisp: 0, autofix: 0 }, history: [] },
      enumerable: true,
      writable: true,
      configurable: true,
    })
    const outcome = expectSameOutcome(() => raw)
    expect(outcome.fast).toBe(0)
    expect(outcome.fallback).toBe(1)
  })
})

describe('fsm-write-validate-1211: FsmStore engagement and isolation', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function scratch(): { store: FsmStore; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-seg-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    return { store: new FsmStore(path), path }
  }

  it('the cold read seeds the memo, so even the FIRST save after boot is a fast path', () => {
    const { store, path } = scratch()
    if (existsSync(PRODUCTION_LEDGER)) {
      copyFileSync(PRODUCTION_LEDGER, path)
    } else {
      // Scale fallback (store-perf.spec policy). Normalize the synthetic
      // fixture on disk first, so the cold read below measures *memo seeding*
      // rather than one-time default filling.
      const warm = new FsmStore(path)
      warm.save(wideLedger(60))
      warm.save(warm.load())
      warm.save(warm.load())
    }

    const cold = store.load() // seeds the segment memo
    expect(store.stats).toEqual({ hit: 0, miss: 1 })

    const before = { ...store.writeStats }
    expect(before.fallback).toBe(0)
    expect(before.revalidated).toBeGreaterThan(0) // it really did the work once

    const t = performance.now()
    store.save(cold)
    const saveMs = performance.now() - t
    const after = { ...store.writeStats }
    // Engagement is the machine reading for "降载生效": the save took the fast
    // path and revalidated nothing but the segments that actually changed.
    expect(after.fast).toBeGreaterThan(before.fast)
    expect(after.fallback).toBe(before.fallback)
    expect(after.revalidated - before.revalidated).toBeLessThan(5)
    expect(saveMs).toBeLessThan(1_000)
  }, 120_000)

  it('a one-record transition revalidates ~1 segment, not the whole ledger', () => {
    const { store } = scratch()
    store.save(sample())
    store.load()

    const before = { ...store.writeStats }
    store.update((file) => {
      file.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'done'
      return null
    })
    const after = { ...store.writeStats }
    expect(after.fast).toBe(before.fast + 1)
    expect(after.fallback).toBe(before.fallback)
    expect(after.revalidated - before.revalidated).toBe(1) // exactly the changed record
  })

  it('repeated saves stay on the fast path and never fall back', () => {
    const { store } = scratch()
    store.save(sample())
    for (let i = 0; i < 5; i++) {
      store.update((file) => {
        file.scopes[`s${i}`] = { intent: 'i', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }
        return null
      })
    }
    expect(store.writeStats.fallback).toBe(0)
    expect(store.writeStats.fast).toBeGreaterThanOrEqual(6)
    expect(store.stats).toEqual({ hit: 5, miss: 0 })
  })

  it('the memo never leaks: a mutating read cannot reach the objects the next save validates', () => {
    const { store, path } = scratch()
    store.save(sample())

    const first = store.load()
    // @ts-expect-error deliberately invalid state — this read must be poisonable
    first.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'poisoned'
    first.scopes.poisoned = { intent: 'x', prio: 'red', declaredAt: '2026-11-23T12:00:00.000Z' }

    // The second read still serves the ledger, and a save of the *clean*
    // document revalidates only what changed.
    const second = store.load()
    expect(second.tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
    expect(second.scopes.poisoned).toBeUndefined()

    const before = { ...store.writeStats }
    store.save(second)
    expect(store.writeStats.revalidated - before.revalidated).toBeLessThan(5)

    // …and a cold reader of the written bytes still agrees with the cache.
    const cold = new FsmStore(path).load()
    expect(store.load()).toEqual(cold)
    expect(cold).toEqual(parseFsmFile(JSON.parse(readFileSync(path, 'utf8'))))
  })

  it('a schema-invalid save still fails closed, leaves the ledger untouched, and reports the fallback', () => {
    const { store, path } = scratch()
    store.save(sample())
    const before = readFileSync(path, 'utf8')

    const bad = sample() as unknown as { tasks: Record<string, { state: string }> }
    bad.tasks['content/tech/ai/dsh/tasks.md#demo'].state = 'nope'
    expect(() => store.save(bad as unknown as FsmFile)).toThrow(/unknown state/)

    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(store.writeStats.fast).toBe(1) // only the good save took the fast path
    expect(store.writeStats.fallback).toBe(1) // the bad one fell back and threw
    expect(store.load().tasks['content/tech/ai/dsh/tasks.md#demo'].state).toBe('active')
    expect(store.stats).toEqual({ hit: 1, miss: 0 })
  })

  it('a corrupt ledger still throws on every read and never seeds the memo', () => {
    const { store, path } = scratch()
    writeFileSync(path, '{ not json', 'utf8')
    expect(() => store.load()).toThrow(/invalid JSON/)
    expect(() => store.load()).toThrow(/invalid JSON/)
    expect(store.stats).toEqual({ hit: 0, miss: 0 })
    expect(store.writeStats.fast).toBe(0)
  })
})
