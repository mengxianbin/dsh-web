/**
 * The retired device-level account (session-attention-ext-1228 存量腿):
 * byte-compatible reads of the old document, the members-only migration
 * through the SAME store the ledger writes through, and the retire /
 * quarantine renames. Pins the ⛔ no-silent-partial contract: an unreadable
 * face or a rejected write keeps the file for the next boot.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttentionRecord, AttentionStore } from '../src/host/attention.ts'
import { AttentionLedger, type AttentionRegistry } from '../src/host/attention.ts'
import {
  defaultLegacyAttentionPath,
  deserializeLegacyAttention,
  LEGACY_ATTENTION_FILENAME,
  migrateLegacyAttention,
} from '../src/host/legacy-attention.ts'

const tempDirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-legacy-attention-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  tempDirs.length = 0
})

function legacyRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { class: 'bot-worker', defaultApplied: true, source: 'dispatch', updatedAt: '2026-11-01T00:00:00.000Z', ...overrides }
}

/** In-memory store double mirroring the ledger's: canonical keys, optional failures. */
class FakeStore implements AttentionStore {
  readonly records = new Map<string, AttentionRecord>()
  readonly writeCalls: { sessionId: string; record: AttentionRecord }[] = []
  failRead = false
  failWriteIds = new Set<string>()

  async read(ids: readonly string[]): Promise<ReadonlyMap<string, AttentionRecord> | null> {
    if (this.failRead) return null
    const out = new Map<string, AttentionRecord>()
    for (const id of ids) {
      const record = this.records.get(id)
      if (record !== undefined) out.set(id, record)
    }
    return out
  }

  async write(sessionId: string, record: AttentionRecord): Promise<void> {
    if (this.failWriteIds.has(sessionId)) throw new Error('store refused')
    this.writeCalls.push({ sessionId, record })
    this.records.set(sessionId, record)
  }
}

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

describe('defaultLegacyAttentionPath', () => {
  it('spells the retired account under the DSH home', () => {
    expect(defaultLegacyAttentionPath('C:\\home\\.dsh')).toBe(join('C:\\home\\.dsh', LEGACY_ATTENTION_FILENAME))
  })
})

describe('deserializeLegacyAttention', () => {
  it('keeps well-formed rows and drops malformed ones (byte-compatible with the old reader)', () => {
    const doc = deserializeLegacyAttention(JSON.stringify({
      version: 1,
      sessions: {
        'session-ok': legacyRow(),
        'session-bad-class': legacyRow({ class: 'machine' }),
        'session-bad-applied': legacyRow({ defaultApplied: 'yes' }),
        'session-bad-source': legacyRow({ source: 'elsewhere' }),
        'session-not-object': 7,
        '': legacyRow(),
      },
    }))
    expect(doc?.version).toBe(1)
    expect(Object.keys(doc?.sessions ?? {}).sort()).toEqual(['session-bad-source', 'session-ok'])
    // A foreign source falls back to startup rather than dropping the row.
    expect(doc?.sessions['session-bad-source']?.source).toBe('startup')
  })

  it('keeps the pre-triclass `bot` spelling for the migration to normalize', () => {
    const doc = deserializeLegacyAttention(JSON.stringify({
      version: 1,
      sessions: { 'session-legacy': legacyRow({ class: 'bot' }) },
    }))
    expect(doc?.sessions['session-legacy']?.class).toBe('bot')
  })

  it('answers undefined for corrupt or foreign documents', () => {
    expect(deserializeLegacyAttention('{not json')).toBeUndefined()
    expect(deserializeLegacyAttention('[]')).toBeUndefined()
    expect(deserializeLegacyAttention(JSON.stringify({ version: 2, sessions: {} }))).toBeUndefined()
    expect(deserializeLegacyAttention(JSON.stringify({ version: 1, sessions: [] }))).toBeUndefined()
  })
})

describe('migrateLegacyAttention', () => {
  it('answers absent when no account exists (the steady state)', async () => {
    const dir = await tempDir()
    const store = new FakeStore()

    const result = await migrateLegacyAttention({
      legacyPath: join(dir, LEGACY_ATTENTION_FILENAME),
      store,
      members: new Map([['session-a', 'session-a']]),
    })

    expect(result).toEqual({ kind: 'absent', migrated: 0, kept: 0, dropped: 0, unresolved: 0 })
    expect(store.writeCalls).toEqual([])
  })

  it('folds member records into their Sessions and retires the file', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({
      version: 1,
      sessions: {
        'session-member': legacyRow({ class: 'bot', defaultApplied: false }),
        'session-archived': legacyRow(),
        'session-deleted': legacyRow(),
      },
    }), 'utf8')
    const store = new FakeStore()

    const result = await migrateLegacyAttention({
      legacyPath: path,
      store,
      members: new Map([['session-member', 'session-member']]),
      now: () => 4242,
    })

    expect(result).toEqual({ kind: 'migrated', migrated: 1, kept: 0, dropped: 2, unresolved: 0 })
    // The record lands normalized (bot → bot-worker) through the store, not the file.
    expect(store.writeCalls).toEqual([{
      sessionId: 'session-member',
      record: { class: 'bot-worker', source: 'dispatch', updatedAt: '2026-11-01T00:00:00.000Z' },
    }])
    // The account is renamed out of service (evidence, no longer a live path).
    await expect(readFile(path, 'utf8')).rejects.toThrow()
    const files = await readdir(dir)
    expect(files).toEqual([`${LEGACY_ATTENTION_FILENAME}.retired-4242`])
  })

  it('writes under the listed id spelling when the workspace lists a bare uuid', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({ version: 1, sessions: { 'session-bare': legacyRow() } }), 'utf8')
    const store = new FakeStore()

    const result = await migrateLegacyAttention({
      legacyPath: path,
      store,
      // The account key is canonical; the workspace lists the bare spelling.
      members: new Map([['session-bare', 'bare']]),
    })

    expect(result.kind).toBe('migrated')
    expect(store.writeCalls.map((call) => call.sessionId)).toEqual(['bare'])
  })

  it('keeps a member record that already carries a fresher record (no overwrite)', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({ version: 1, sessions: { 'session-a': legacyRow() } }), 'utf8')
    const store = new FakeStore()
    store.records.set('session-a', { class: 'human', source: 'dispatch', updatedAt: '2026-12-28T00:00:00.000Z' })

    const result = await migrateLegacyAttention({
      legacyPath: path,
      store,
      members: new Map([['session-a', 'session-a']]),
    })

    expect(result).toEqual({ kind: 'migrated', migrated: 0, kept: 1, dropped: 0, unresolved: 0 })
    expect(store.writeCalls).toEqual([])
    expect(store.records.get('session-a')?.updatedAt).toBe('2026-12-28T00:00:00.000Z')
  })

  it('keeps the file when the extension face is unreadable (no silent partial)', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({ version: 1, sessions: { 'session-a': legacyRow() } }), 'utf8')
    const store = new FakeStore()
    store.failRead = true

    const result = await migrateLegacyAttention({
      legacyPath: path,
      store,
      members: new Map([['session-a', 'session-a']]),
    })

    expect(result.kind).toBe('unreadable')
    expect(result.unresolved).toBe(1)
    await expect(readFile(path, 'utf8')).resolves.toContain('session-a')
    const files = await readdir(dir)
    expect(files).toEqual([LEGACY_ATTENTION_FILENAME])
  })

  it('keeps the file when a member write rejects (the next boot retries)', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({ version: 1, sessions: { 'session-a': legacyRow() } }), 'utf8')
    const store = new FakeStore()
    store.failWriteIds.add('session-a')

    const result = await migrateLegacyAttention({
      legacyPath: path,
      store,
      members: new Map([['session-a', 'session-a']]),
    })

    expect(result.kind).toBe('partial')
    expect(result.unresolved).toBe(1)
    await expect(readFile(path, 'utf8')).resolves.toContain('session-a')
  })

  it('quarantines a corrupt account and retires the empty rebuild', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, '{corrupt', 'utf8')

    const result = await migrateLegacyAttention({
      legacyPath: path,
      store: new FakeStore(),
      members: new Map(),
      now: () => 7,
    })

    expect(result.kind).toBe('corrupt')
    await expect(readFile(path, 'utf8')).rejects.toThrow()
    const files = await readdir(dir)
    expect(files).toEqual([`${LEGACY_ATTENTION_FILENAME}.corrupt-7`])
  })
})

describe('AttentionLedger.migrateLegacy (the boot wiring)', () => {
  it('runs the migration on the ledger chain with the live members', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({ version: 1, sessions: { 'session-a': legacyRow() } }), 'utf8')
    const registry = new FakeRegistry()
    registry.members.push(['session-a'])
    const store = new FakeStore()

    const result = await new AttentionLedger({ registry, store, now: () => '2026-10-29T00:00:00.000Z' }).migrateLegacy(path)

    expect(result.kind).toBe('migrated')
    expect(store.records.get('session-a')?.class).toBe('bot-worker')
    const files = await readdir(dir)
    expect(files.some((name) => name.includes('.retired-'))).toBe(true)
  })

  it('serializes with a concurrent declare (one chain, no interleaving)', async () => {
    const dir = await tempDir()
    const path = join(dir, LEGACY_ATTENTION_FILENAME)
    await writeFile(path, JSON.stringify({ version: 1, sessions: { 'session-a': legacyRow() } }), 'utf8')
    const registry = new FakeRegistry()
    registry.members.push(['session-a'])
    const store = new FakeStore()
    const ledger = new AttentionLedger({ registry, store, now: () => '2026-10-29T00:00:00.000Z' })
    const order: string[] = []
    const migrate = ledger.migrateLegacy(path).then((result) => { order.push(result.kind) })
    const declare = ledger.declare('session-a', 'bot-boss').then(() => { order.push('declare') })

    await Promise.all([migrate, declare])

    // The migration ran first and saw the member record; the declaration
    // then overwrote it — both writes landed, in order, no lost update.
    expect(order).toEqual(['migrated', 'declare'])
    expect(store.records.get('session-a')?.class).toBe('bot-boss')
    expect(store.writeCalls.map((call) => call.record.class)).toEqual(['bot-worker', 'bot-boss'])
  })
})
