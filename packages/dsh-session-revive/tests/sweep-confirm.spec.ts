import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { SweepConfirmStore, SWEEP_CONFIRM_FILE, SWEEP_CONFIRM_MAX_SESSIONS } from '../src/sweep-confirm.ts'

/** Temp homes created per test, removed after each one. */
const homes: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'revive-sweep-confirm-'))
  homes.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One zstd frame holding the given JSON lines. */
function frame(lines: readonly unknown[]): Buffer {
  const body = lines.map((line) => JSON.stringify(line)).join('\n')
  return zstdCompressSync(Buffer.from(`${body}\n`, 'utf8'))
}

/** Write a transcript file under `home/sessions/<project>/<segment>/`. */
function writeTranscript(home: string, segment: string, frames: readonly Buffer[], project = 'proj'): string {
  const dir = join(home, 'sessions', project, segment)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat([...frames]))
  return file
}

const ID = 'session-11111111-2222-3333-4444-555555555555'
const ID2 = 'session-22222222-3333-4444-5555-666666666666'
const MISSING = 'session-99999999-9999-9999-9999-999999999999'

describe('sweep-confirm store (乙)', () => {
  it('operator remembers a confirm and a fresh store on the same home serves it back', async () => {
    // Given a home with a transcript and a confirm remembered under its revision, When a new store instance opens the same ledger, Then lookup returns the remembered scan deep-equal to what was stored.
    const home = makeHome()
    writeTranscript(home, ID, [frame([{ type: 'session', version: SESSION_FORMAT_VERSION, id: ID, createdAt: 1 }])])
    const store = new SweepConfirmStore({ home })
    const rev = store.revision(ID)
    expect(rev).toMatch(/^\d+:\d+(\.\d+)?$/)
    store.remember(ID, rev as string, { open: true, contextTokens: 7, route: { provider: 'pi', model: 'm1' } }, 1000)
    const fresh = new SweepConfirmStore({ home })
    expect(fresh.lookup(ID)).toEqual({ open: true, contextTokens: 7, route: { provider: 'pi', model: 'm1' } })
  })

  it('operator changes the transcript bytes and the cached confirm stops serving', async () => {
    // Given a remembered confirm, When the transcript grows by an appended frame, Then lookup misses (stale-fold guard), and after a re-remember a metadata-only touch invalidates it too.
    const home = makeHome()
    const file = writeTranscript(home, ID, [
      frame([{ type: 'session', version: SESSION_FORMAT_VERSION, id: ID, createdAt: 1 }]),
    ])
    const store = new SweepConfirmStore({ home })
    const rev = store.revision(ID)
    store.remember(ID, rev as string, { open: true }, 1000)
    expect(store.lookup(ID)).toEqual({ open: true })
    // Appended bytes (size change) invalidate.
    writeFileSync(file, Buffer.concat([readFileSync(file), frame([{ type: 'turn/start' }])]))
    expect(store.lookup(ID)).toBeUndefined()
    // A touch without size change invalidates too (mtimeMs is in the key).
    const freshRev = store.revision(ID)
    store.remember(ID, freshRev as string, { open: true }, 1001)
    expect(store.lookup(ID)).toEqual({ open: true })
    const now = new Date()
    utimesSync(file, now, now)
    expect(store.lookup(ID)).toBeUndefined()
  })

  it('operator asks for a session with no transcript and the store reports no revision', async () => {
    // Given a home whose sessions hold no transcript for the id, When the store is asked for the revision or a lookup, Then both answer undefined instead of throwing.
    const home = makeHome()
    const store = new SweepConfirmStore({ home })
    expect(store.revision(MISSING)).toBeUndefined()
    expect(store.lookup(MISSING)).toBeUndefined()
  })

  it('operator finds a corrupt ledger and the store degrades to fresh reads, then rewrites', async () => {
    // Given an unparseable ledger file, When the store serves a lookup and then remembers, Then the lookup misses without throwing and the file is rewritten as valid JSON holding the new record.
    const home = makeHome()
    writeTranscript(home, ID, [frame([{ type: 'session', version: SESSION_FORMAT_VERSION, id: ID, createdAt: 1 }])])
    writeFileSync(join(home, SWEEP_CONFIRM_FILE), '{not json at all', 'utf8')
    const store = new SweepConfirmStore({ home })
    expect(() => store.lookup(ID)).not.toThrow()
    expect(store.lookup(ID)).toBeUndefined()
    const rev = store.revision(ID)
    store.remember(ID, rev as string, { open: false }, 5)
    const parsed = JSON.parse(readFileSync(join(home, SWEEP_CONFIRM_FILE), 'utf8')) as {
      sessions: Record<string, unknown>
    }
    expect(Object.keys(parsed.sessions)).toEqual([ID])
  })

  it('operator finds one malformed record and the store drops only that record', async () => {
    // Given a ledger holding one valid record and one with a non-boolean open field, When the store serves both lookups, Then the valid one returns its scan and the malformed one misses.
    const home = makeHome()
    writeTranscript(home, ID, [frame([{ type: 'session', version: SESSION_FORMAT_VERSION, id: ID, createdAt: 1 }])])
    writeTranscript(home, ID2, [frame([{ type: 'session', version: SESSION_FORMAT_VERSION, id: ID2, createdAt: 1 }])])
    const rev1 = new SweepConfirmStore({ home }).revision(ID)
    const rev2 = new SweepConfirmStore({ home }).revision(ID2)
    writeFileSync(
      join(home, SWEEP_CONFIRM_FILE),
      JSON.stringify({
        version: 1,
        sessions: {
          [ID]: { rev: rev1, scan: { open: true }, at: 1 },
          [ID2]: { rev: rev2, scan: { open: 'yes-not-a-boolean' }, at: 2 },
        },
      }),
      'utf8',
    )
    const store = new SweepConfirmStore({ home })
    expect(store.lookup(ID)).toEqual({ open: true })
    expect(store.lookup(ID2)).toBeUndefined()
  })

  it('operator remembers past the entry bound and the ledger evicts its oldest records', async () => {
    // Given a store at its entry bound, When one more confirm is remembered, Then the ledger file holds exactly SWEEP_CONFIRM_MAX_SESSIONS records, the oldest is gone and the newest survive.
    const home = makeHome()
    const store = new SweepConfirmStore({ home })
    const newest = `session-00000000-0000-0000-0000-${String(SWEEP_CONFIRM_MAX_SESSIONS + 1).padStart(12, '0')}`
    for (let i = 1; i <= SWEEP_CONFIRM_MAX_SESSIONS + 1; i++) {
      const id = `session-00000000-0000-0000-0000-${String(i).padStart(12, '0')}`
      store.remember(id, `rev:${i}`, { open: false }, i)
    }
    const parsed = JSON.parse(readFileSync(join(home, SWEEP_CONFIRM_FILE), 'utf8')) as {
      sessions: Record<string, unknown>
    }
    expect(Object.keys(parsed.sessions)).toHaveLength(SWEEP_CONFIRM_MAX_SESSIONS)
    expect(Object.keys(parsed.sessions)).toContain(newest)
  })
})
