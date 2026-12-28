/**
 * Session attention on the extension carrier (session-attention-ext-1228):
 * the record helpers, the production store (session.query row reads in,
 * `sessionController.updateExtensions` out) and the AttentionLedger over an
 * injected store. The device-level account file has NO writer here — the
 * migration's own contract lives in legacy-attention.spec.ts.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  ATTENTION_EXTENSION_KEY,
  AttentionLedger,
  createExtensionAttentionStore,
  deserializeAttentionRecord,
  serializeAttentionRecord,
  type AttentionRecord,
  type AttentionRegistry,
  type AttentionStore,
  type AttentionStoreFaces,
} from '../src/host/attention.ts'

const NOW = '2026-10-29T00:00:00.000Z'

/** In-memory registry double: workspace members + archive set (no pin verbs — they retired). */
class FakeRegistry implements AttentionRegistry {
  readonly members: string[][] = []
  readonly archived: string[] = []

  list(): readonly { readonly sessionIds: readonly string[] }[] {
    return this.members.map((sessionIds) => ({ sessionIds }))
  }

  get archivedSessionIds(): readonly string[] {
    return this.archived
  }
}

/** In-memory store double: canonical keys, optional read/write failures. */
class FakeStore implements AttentionStore {
  readonly records = new Map<string, AttentionRecord>()
  readonly writeCalls: { sessionId: string; record: AttentionRecord }[] = []
  failRead = false
  failWrite = false

  async read(ids: readonly string[]): Promise<ReadonlyMap<string, AttentionRecord> | null> {
    if (this.failRead) return null
    const out = new Map<string, AttentionRecord>()
    for (const id of ids) {
      const canonical = id.startsWith('session-') ? id : `session-${id}`
      const record = this.records.get(canonical)
      if (record !== undefined) out.set(canonical, record)
    }
    return out
  }

  async write(sessionId: string, record: AttentionRecord): Promise<void> {
    if (this.failWrite) throw new Error('store refused')
    this.writeCalls.push({ sessionId, record })
    const canonical = sessionId.startsWith('session-') ? sessionId : `session-${sessionId}`
    this.records.set(canonical, record)
  }
}

function ledgerFor(registry: FakeRegistry, store: AttentionStore): AttentionLedger {
  return new AttentionLedger({ registry, store, now: () => NOW })
}

function record(sessionClass: AttentionRecord['class'], source: AttentionRecord['source'] = 'dispatch'): AttentionRecord {
  return { class: sessionClass, source, updatedAt: NOW }
}

describe('serializeAttentionRecord / deserializeAttentionRecord', () => {
  it('round-trips a record through its extension value', () => {
    const value = serializeAttentionRecord(record('bot-boss'))
    expect(JSON.parse(value)).toEqual({ class: 'bot-boss', source: 'dispatch', updatedAt: NOW })
    expect(deserializeAttentionRecord(value)).toEqual(record('bot-boss'))
  })

  it('answers undefined for malformed or foreign values (no record, not an error)', () => {
    expect(deserializeAttentionRecord('{not json')).toBeUndefined()
    expect(deserializeAttentionRecord('[]')).toBeUndefined()
    expect(deserializeAttentionRecord(JSON.stringify({ class: 'machine', source: 'dispatch', updatedAt: 'now' }))).toBeUndefined()
    expect(deserializeAttentionRecord(JSON.stringify({ source: 'dispatch', updatedAt: 'now' }))).toBeUndefined()
    expect(deserializeAttentionRecord(JSON.stringify({ class: 'human', source: 'dispatch' }))).not.toBeUndefined()
  })

  it('normalizes the legacy two-value `bot` spelling to bot-worker', () => {
    expect(deserializeAttentionRecord(JSON.stringify({ class: 'bot', source: 'dispatch', updatedAt: 'now' }))?.class).toBe('bot-worker')
  })

  it('reads a foreign source back as startup (same stance as the old ledger)', () => {
    expect(deserializeAttentionRecord(JSON.stringify({ class: 'human', source: 'elsewhere', updatedAt: 'now' }))?.source).toBe('startup')
  })
})

describe('createExtensionAttentionStore', () => {
  function face(overrides: Partial<AttentionStoreFaces> = {}): AttentionStoreFaces {
    return {
      getOrigin: () => 'http://127.0.0.1:3080',
      updateExtensions: vi.fn(async () => {}),
      ...overrides,
    }
  }

  it('reads records off the session.query row face, keyed canonically', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      rows: [
        { id: 'session-a', extensions: { attention: JSON.stringify(record('bot-worker')) } },
        { id: 'session-b', extensions: {} },
        { id: 'session-c', extensions: { attention: '{broken' } },
        { id: 'bare-d', extensions: { attention: JSON.stringify(record('bot-boss')) } },
      ],
    }), { status: 200 }))
    const store = createExtensionAttentionStore(face(), { fetchImpl: fetchImpl as unknown as typeof fetch })

    const table = await store.read(['session-a', 'bare-d'])

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // Ids reach the query canonicalized: the bare spelling resolves first.
    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('ids=session-a%2Csession-bare-d')
    expect(table?.get('session-a')).toEqual(record('bot-worker'))
    // The bare spelling resolves to its canonical key, so both spellings hit one record.
    expect(table?.get('session-bare-d')).toEqual(record('bot-boss'))
    expect(table?.has('session-b')).toBe(false)
    expect(table?.has('session-c')).toBe(false)
  })

  it('chunks batches to the session.query ids cap (64 per request)', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, rows: [] }), { status: 200 }))
    const store = createExtensionAttentionStore(face(), { fetchImpl: fetchImpl as unknown as typeof fetch })
    const ids = Array.from({ length: 65 }, (_, index) => `session-${String(index).padStart(3, '0')}`)

    const table = await store.read(ids)

    expect(table).not.toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const urls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]))
    expect(urls[0]?.split('ids=')[1]?.split('%2C')).toHaveLength(64)
    expect(urls[1]?.split('ids=')[1]?.split('%2C')).toHaveLength(1)
  })

  it('answers an empty map for an empty id list (no request goes out)', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const store = createExtensionAttentionStore(face(), { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(await store.read([])).toEqual(new Map())
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('folds to null (unreadable) on transport error, non-200, and malformed bodies', async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => { throw new Error('refused') },
      async () => new Response('nope', { status: 500 }),
      async () => new Response('{not json', { status: 200 }),
      async () => new Response(JSON.stringify({ ok: false, rows: [] }), { status: 200 }),
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    ]
    for (const impl of cases) {
      const store = createExtensionAttentionStore(face(), { fetchImpl: impl as unknown as typeof fetch })
      expect(await store.read(['session-a'])).toBeNull()
    }
  })

  it('answers null when the origin is not known yet (before listen)', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const store = createExtensionAttentionStore(face({ getOrigin: () => undefined }), { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(await store.read(['session-a'])).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('writes through updateExtensions as one attention-key merge', async () => {
    const updateExtensions = vi.fn(async () => {})
    const store = createExtensionAttentionStore(face({ updateExtensions }))

    await store.write('session-a', record('human', 'startup'))

    expect(updateExtensions).toHaveBeenCalledTimes(1)
    expect(updateExtensions).toHaveBeenCalledWith({
      sessionId: 'session-a',
      extensions: { [ATTENTION_EXTENSION_KEY]: serializeAttentionRecord(record('human', 'startup')) },
    })
  })

  it('throws loudly when the host exposes no updateExtensions port', async () => {
    const store = createExtensionAttentionStore(face({ updateExtensions: undefined as never }))
    await expect(store.write('session-a', record('human'))).rejects.toThrow('updateExtensions')
  })
})

describe('AttentionLedger.startupPass', () => {
  it('classifies every current member without a record as human, once', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-a', 'session-b'])
    registry.archived.push('session-archived')
    const store = new FakeStore()
    const ledger = ledgerFor(registry, store)

    await ledger.startupPass()

    expect(store.writeCalls.map((call) => [call.sessionId, call.record.class, call.record.source])).toEqual([
      ['session-a', 'human', 'startup'],
      ['session-b', 'human', 'startup'],
    ])
    expect(store.writeCalls[0]?.record.updatedAt).toBe(NOW)

    // A second pass writes nothing: the record it just landed is the skip.
    await ledger.startupPass()
    expect(store.writeCalls).toHaveLength(2)
  })

  it('never clobbers a stored record when the row face is unreadable', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-bot'])
    const store = new FakeStore()
    store.records.set('session-bot', record('bot-worker'))
    store.failRead = true

    await ledgerFor(registry, store).startupPass()

    expect(store.writeCalls).toEqual([])
    expect(store.records.get('session-bot')?.class).toBe('bot-worker')
  })

  it('keeps an existing record untouched (the pass only fills gaps)', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-duty'])
    const store = new FakeStore()
    store.records.set('session-duty', record('bot-boss'))

    await ledgerFor(registry, store).startupPass()

    expect(store.writeCalls).toEqual([])
  })

  it('writes nothing when there are no members', async () => {
    const store = new FakeStore()
    await ledgerFor(new FakeRegistry(), store).startupPass()
    expect(store.writeCalls).toEqual([])
  })
})

describe('AttentionLedger.declare', () => {
  it('persists a fresh declaration under the listed id spelling', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const store = new FakeStore()

    await ledgerFor(registry, store).declare('session-x', 'bot-worker')

    expect(store.writeCalls).toEqual([{ sessionId: 'session-x', record: record('bot-worker') }])
  })

  it('overwrites a record carrying a different class (the declaration is freshest)', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const store = new FakeStore()
    store.records.set('session-x', record('human', 'startup'))

    await ledgerFor(registry, store).declare('session-x', 'bot-worker')

    expect(store.writeCalls).toHaveLength(1)
    expect(store.records.get('session-x')?.class).toBe('bot-worker')
    expect(store.records.get('session-x')?.source).toBe('dispatch')
  })

  it('skips the write when the record already carries the declared class', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const store = new FakeStore()
    store.records.set('session-x', record('bot-worker'))

    await ledgerFor(registry, store).declare('session-x', 'bot-worker')

    expect(store.writeCalls).toEqual([])
  })

  it('writes even when the read came back unreadable (the session was just created)', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const store = new FakeStore()
    store.failRead = true

    await ledgerFor(registry, store).declare('session-x', 'bot-worker')

    expect(store.writeCalls).toHaveLength(1)
  })

  it('propagates a rejected write so the route can report attentionRecorded:false', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const store = new FakeStore()
    store.failWrite = true

    await expect(ledgerFor(registry, store).declare('session-x', 'bot-worker')).rejects.toThrow('store refused')
  })

  it('declares a not-yet-listed session too (the registry may lag the create)', async () => {
    const store = new FakeStore()

    await ledgerFor(new FakeRegistry(), store).declare('session-new', 'human')

    expect(store.writeCalls).toEqual([{ sessionId: 'session-new', record: record('human') }])
  })
})

describe('AttentionLedger.ensureFirstMessage', () => {
  it('gives an undeclared workspace member the human default', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-ui'])
    const store = new FakeStore()

    await ledgerFor(registry, store).ensureFirstMessage('session-ui')

    expect(store.writeCalls).toEqual([{ sessionId: 'session-ui', record: record('human', 'first-message') }])
  })

  it('never records a non-member (subagent children, side threads, forks)', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-member'])
    const store = new FakeStore()

    await ledgerFor(registry, store).ensureFirstMessage('session-child')

    expect(store.writeCalls).toEqual([])
    expect(store.records.size).toBe(0)
  })

  it('leaves a member that already carries a record alone', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-a'])
    const store = new FakeStore()
    store.records.set('session-a', record('bot-worker'))

    await ledgerFor(registry, store).ensureFirstMessage('session-a')

    expect(store.writeCalls).toEqual([])
  })

  it('skips with an unreadable read instead of clobbering the stored class', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-bot'])
    const store = new FakeStore()
    store.records.set('session-bot', record('bot-worker'))
    store.failRead = true

    await ledgerFor(registry, store).ensureFirstMessage('session-bot')

    expect(store.writeCalls).toEqual([])
    expect(store.records.get('session-bot')?.class).toBe('bot-worker')
  })
})

describe('AttentionLedger.classes (hover-sessionclass-1121 read face)', () => {
  it('answers the canonical id → class map for members carrying a record', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-a', 'session-b'])
    registry.archived.push('session-archived')
    const store = new FakeStore()
    store.records.set('session-a', record('bot-worker'))
    store.records.set('session-b', record('human', 'startup'))
    store.records.set('session-archived', record('bot-boss'))
    store.records.set('session-stranger', record('bot-boss'))

    expect(await ledgerFor(registry, store).classes()).toEqual({
      'session-a': 'bot-worker',
      'session-b': 'human',
    })
  })

  it('answers an empty map when the row face is unreadable (degrade, do not fail)', async () => {
    const registry = new FakeRegistry()
    registry.members.push(['session-a'])
    const store = new FakeStore()
    store.records.set('session-a', record('human'))
    store.failRead = true

    expect(await ledgerFor(registry, store).classes()).toEqual({})
  })

  it('answers an empty map when there are no members', async () => {
    expect(await ledgerFor(new FakeRegistry(), new FakeStore()).classes()).toEqual({})
  })
})

describe('AttentionLedger onClassSettled seam (sessionclass-summary-channel-1127)', () => {
  /** A ledger whose projection seam records every settled class write. */
  function ledgerWithSeam(registry: FakeRegistry, store: AttentionStore, calls: [string, string][]): AttentionLedger {
    return new AttentionLedger({
      registry,
      store,
      now: () => NOW,
      onClassSettled: (sessionId, sessionClass) => {
        calls.push([sessionId, sessionClass])
      },
    })
  }

  it('fires once per persisted write on the startup pass, with the listed id', async () => { // test-standards-allow: seam-firing cases mirror the file's ledger style
    const registry = new FakeRegistry()
    registry.members.push(['session-a'])
    const store = new FakeStore()
    const calls: [string, string][] = []
    const ledger = ledgerWithSeam(registry, store, calls)

    await ledger.startupPass()
    expect(calls).toEqual([['session-a', 'human']])

    // A settled record never writes again, so the seam never fires again.
    await ledger.startupPass()
    expect(calls).toEqual([['session-a', 'human']])
  })

  it('fires on a dispatch declaration under the declared class', async () => { // test-standards-allow: seam-firing cases mirror the file's ledger style
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const calls: [string, string][] = []

    await ledgerWithSeam(registry, new FakeStore(), calls).declare('session-x', 'bot-worker')

    expect(calls).toEqual([['session-x', 'bot-worker']])
  })

  it('never fires when no write happened (existing record, non-member, unreadable read)', async () => { // test-standards-allow: seam-firing cases mirror the file's ledger style
    const registry = new FakeRegistry()
    registry.members.push(['session-a', 'session-bot'])
    const calls: [string, string][] = []
    const store = new FakeStore()
    store.records.set('session-a', record('human'))
    store.records.set('session-bot', record('bot-worker'))
    const ledger = ledgerWithSeam(registry, store, calls)

    await ledger.startupPass()
    await ledger.ensureFirstMessage('session-a')
    await ledger.ensureFirstMessage('session-child')

    expect(calls).toEqual([])
  })

  it('a throwing seam never fails the ledger write that preceded it', async () => { // test-standards-allow: seam-firing cases mirror the file's ledger style
    const registry = new FakeRegistry()
    registry.members.push(['session-x'])
    const store = new FakeStore()
    const ledger = new AttentionLedger({
      registry,
      store,
      now: () => NOW,
      onClassSettled: () => {
        throw new Error('seam refused')
      },
    })

    await expect(ledger.declare('session-x', 'bot-boss')).resolves.toBeUndefined()
    expect(store.records.get('session-x')?.class).toBe('bot-boss')
  })
})
