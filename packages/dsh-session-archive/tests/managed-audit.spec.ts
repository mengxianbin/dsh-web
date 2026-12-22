// @vitest-environment node
/**
 * managed-inventory-1130 分期① three-way fixture (板行机检①, 派发方写死):
 *   1. 变更出线 — a true override flip appends ONE `op: 'managed'` row with
 *      id / at / from / to all present, tracked across set → flip → clear;
 *   2. 同值写不出线 — repeating the same value (and clearing an already
 *      absent override) appends nothing; a read-only query writes nothing;
 *   3. journal 失败不挡写 — an unwritable journal path (EISDIR trap) warns
 *      only: the override still lands and the answer is intact (fail-open,
 *      the same policy the archive rows use).
 * Every case runs against a disposable fixture home — no real workspace
 * action ever touches the running system (AGENTS sandbox rule).
 * @module tests/managed-audit.spec
 */

import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ArchiveService } from '../src/host/janitor.ts'
import { readManaged } from '../src/host/managed-store.ts'
import { createFakeHost, fakeContext, fixtureSources, greenHandoffReader, type FakeHost } from './fixtures.ts'

const SID = 'session-managed-audit'

/** One line of `archive-events.jsonl` as the fixture reads it back. */
interface ManagedRow {
  id: string
  op: string
  at: number
  from?: string
  to?: string
}

function makeService(host: FakeHost): ArchiveService {
  return new ArchiveService(fakeContext(host) as never, {
    dshHome: host.home,
    verdictSources: fixtureSources(),
    handoffReader: greenHandoffReader,
  })
}

function journalPath(host: FakeHost): string {
  return join(host.home, 'dsh-session-archive', 'archive-events.jsonl')
}

function readRows(host: FakeHost): ManagedRow[] {
  const path = journalPath(host)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as ManagedRow)
}

function freshHost(): FakeHost {
  return createFakeHost({ feedItems: [{ sessionId: SID, updatedAt: 1 }], persistedIds: [SID] })
}

describe('分期① 托管档变更审计落流水 (managed-inventory-1130)', () => {
  it('变更出线: set → flip → clear each journal exactly one managed row with id/at/from→to', async () => {
    const host = freshHost()
    const service = makeService(host)
    try {
      await service.setManaged([SID], 'managed')
      await service.setManaged([SID], 'non-managed')
      await service.setManaged([SID], 'default')

      const rows = readRows(host)
      expect(rows).toHaveLength(3)
      // from→to chain: absent → managed → non-managed → default(cleared).
      expect(rows.map((row) => [row.from, row.to])).toEqual([
        ['default', 'managed'],
        ['managed', 'non-managed'],
        ['non-managed', 'default'],
      ])
      for (const row of rows) {
        expect(row.id).toBe(SID)
        expect(row.op).toBe('managed')
        expect(typeof row.at).toBe('number')
        expect(Number.isFinite(row.at)).toBe(true)
      }
      // Batch clock: non-decreasing, strictly ordered across operations.
      expect(rows[1].at).toBeGreaterThanOrEqual(rows[0].at)
      expect(rows[2].at).toBeGreaterThan(rows[1].at)
      // The clear landed: no override left on disk (审计行 ≠ 状态本体).
      expect(await readManaged(host.home)).toEqual({ version: 1, entries: {} })
    } finally {
      service.stop()
    }
  })

  it('同值写不出线: repeat set / absent clear / read-only query append nothing', async () => {
    const host = freshHost()
    const service = makeService(host)
    try {
      await service.setManaged([SID], 'managed')
      expect(readRows(host)).toHaveLength(1)

      // Same value again → silent (no journal row, no write side effect).
      await service.setManaged([SID], 'managed')
      expect(readRows(host)).toHaveLength(1)

      // Read-only query → silent.
      const queried = await service.managedState([SID])
      expect(queried).toEqual([{ id: SID, mode: 'managed', source: 'override', sessionType: 'human' }])
      expect(readRows(host)).toHaveLength(1)

      // A real clear is a true change; a second clear has nothing to clear.
      await service.setManaged([SID], 'default')
      expect(readRows(host)).toHaveLength(2)
      await service.setManaged([SID], 'default')
      expect(readRows(host)).toHaveLength(2)

      // Batch leg: only true-change ids emit (both were absent → two rows),
      // and the identical batch re-run adds none.
      await service.setManaged([SID, 'session-managed-b'], 'managed')
      expect(readRows(host)).toHaveLength(4)
      await service.setManaged([SID, 'session-managed-b'], 'managed')
      expect(readRows(host)).toHaveLength(4)
      expect(readRows(host).every((row) => row.op === 'managed')).toBe(true)
    } finally {
      service.stop()
    }
  })

  it('journal 失败不挡写: an unwritable journal path warns only, the override still lands', async () => {
    const host = freshHost()
    // EISDIR trap: a directory squatting on the journal path fails every append.
    mkdirSync(join(host.home, 'dsh-session-archive', 'archive-events.jsonl'), { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const service = makeService(host)
      const answered = await service.setManaged([SID], 'managed')
      // The write face is intact: the answer reflects the new override…
      expect(answered).toEqual([{ id: SID, mode: 'managed', source: 'override', sessionType: 'human' }])
      expect(await readManaged(host.home)).toEqual({ version: 1, entries: { [SID]: 'managed' } })
      // …and the journal failure only warned (fail-open, never throws).
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('journal append failed'))
      service.stop()
    } finally {
      warn.mockRestore()
    }
  })
})
