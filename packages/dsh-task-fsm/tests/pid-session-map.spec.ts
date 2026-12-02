/**
 * pid→session 表 specs (D15 hard dependency — freeze-reclaim-design-1127
 * §6.6.7 step 1, ruling #9): the direct shell seat (win-bash introspection
 * payload parsing), both ruling-#9 path heuristics (`.wt/<slug>` occupancy
 * + `.dsh/sessions/<ws>/<sid>/` direct), source precedence (direct beats
 * inference), canonical `session-` spelling, tolerant failure direction
 * (every bad input answers unattributed, never a throw), and the async
 * refresh half (fetch failure → empty, fail-open).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  attributeFromCmd, buildPidSessionTable, canonicalSessionId,
  fetchShellEntries, parseShellsPayload, readOccupancySession,
} from '../src/host/pid-session-map.ts'

const BARE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const CANON = `session-${BARE}`
const OTHER = 'session-11111111-2222-3333-4444-555555555555'

let dir: string

function makeWorktree(slug: string, sessionId: string): string {
  const wtRoot = join(dir, '.wt', slug)
  mkdirSync(wtRoot, { recursive: true })
  writeFileSync(join(wtRoot, '.wt-occupancy.json'), JSON.stringify({ schema: 2, session: { id: sessionId } }))
  return dir
}

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
})

describe('canonicalSessionId', () => {
  it('prefixes a bare uuid and keeps a prefixed id', () => {
    expect(canonicalSessionId(BARE)).toBe(CANON)
    expect(canonicalSessionId(CANON)).toBe(CANON)
    expect(canonicalSessionId(`  ${CANON}  `)).toBe(CANON)
  })
})

describe('parseShellsPayload', () => {
  it('reads the wrapped introspection shape and canonicalizes ids', () => {
    const rows = parseShellsPayload({
      ok: true,
      hostPid: 42,
      shells: [
        { sessionId: CANON, shellPid: 11, born: 1, exited: false },
        { sessionId: BARE, shellPid: 22, born: 2, exited: true },
      ],
    })
    expect(rows).toEqual([
      { sessionId: CANON, shellPid: 11 },
      { sessionId: CANON, shellPid: 22 },
    ])
  })

  it('drops malformed rows and foreign shapes without throwing', () => {
    expect(parseShellsPayload(null)).toEqual([])
    expect(parseShellsPayload({})).toEqual([])
    expect(parseShellsPayload({ shells: 'nope' })).toEqual([])
    expect(parseShellsPayload([1, 'x', null])).toEqual([])
    expect(parseShellsPayload({
      shells: [
        { sessionId: '', shellPid: 1 },
        { sessionId: CANON, shellPid: 0 },
        { sessionId: CANON, shellPid: -5 },
        { sessionId: CANON, shellPid: 1.5 },
        { sessionId: 7, shellPid: 3 },
        { shellPid: 4 },
      ],
    })).toEqual([])
  })
})

describe('readOccupancySession', () => {
  it('reads the registry id canonically', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-occ-'))
    makeWorktree('slug-a', BARE)
    expect(readOccupancySession(join(dir, '.wt', 'slug-a'))).toBe(CANON)
  })

  it('answers null for missing / corrupt / id-less registries', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-occ-'))
    expect(readOccupancySession(join(dir, '.wt', 'missing'))).toBeNull()
    const bad = join(dir, '.wt', 'bad')
    mkdirSync(bad, { recursive: true })
    writeFileSync(join(bad, '.wt-occupancy.json'), '{not json')
    expect(readOccupancySession(bad)).toBeNull()
    writeFileSync(join(bad, '.wt-occupancy.json'), JSON.stringify({ session: { id: '' } }))
    expect(readOccupancySession(bad)).toBeNull()
  })
})

describe('attributeFromCmd (ruling #9 两路启发)', () => {
  it('sessions-dir match wins and accepts bare / prefixed / backslash forms', () => {
    expect(attributeFromCmd(`node C:\\Users\\x\\.dsh\\sessions\\--ws--\\${BARE}\\run.mjs`)).toBe(CANON)
    expect(attributeFromCmd(`tail ~/.dsh/sessions/--ws--/${CANON}/session.v4.jsonl.zstd`)).toBe(CANON)
    expect(attributeFromCmd(`cd /c/Users/x/.dsh/sessions/--ws--/${BARE}/ && ls`)).toBe(CANON)
  })

  it('sessions-dir beats .wt when a command carries both', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-both-'))
    makeWorktree('slug-b', OTHER)
    const cmd = `cd ${join(dir, '.wt', 'slug-b')} && node ~/.dsh/sessions/--ws--/${BARE}/x.mjs`
    expect(attributeFromCmd(cmd)).toBe(CANON)
  })

  it('.wt/<slug> resolves through the occupancy registry (windows root)', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-wt-'))
    makeWorktree('slug-c', OTHER)
    const cmd = `pnpm --dir ${join(dir, '.wt', 'slug-c')} test`
    expect(attributeFromCmd(cmd)).toBe(OTHER)
  })

  it('.wt/<slug> resolves through an MSYS /x/... root (drive conversion)', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-msys-'))
    makeWorktree('slug-d', OTHER)
    const msys = dir.replace(/^([A-Za-z]):[\\/]/, '/$1/').replace(/\\/g, '/')
    const cmd = `cd ${msys}/.wt/slug-d && pnpm test`
    expect(attributeFromCmd(cmd)).toBe(OTHER)
  })

  it('relative .wt/<slug> uses caller workspaceRoots, else unattributed', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-rel-'))
    makeWorktree('slug-e', OTHER)
    const cmd = 'cd .wt/slug-e && pnpm test'
    expect(attributeFromCmd(cmd)).toBeNull()
    expect(attributeFromCmd(cmd, { workspaceRoots: [dir] })).toBe(OTHER)
  })

  it('pathless commands and junk answer unattributed', () => {
    expect(attributeFromCmd('pnpm run build')).toBeNull()
    expect(attributeFromCmd('')).toBeNull()
    expect(attributeFromCmd('   ')).toBeNull()
    expect(attributeFromCmd(42 as unknown as string)).toBeNull()
    // .wt path whose occupancy registry is missing → null, never a throw.
    expect(attributeFromCmd('cd /nonexistent/.wt/ghost && x')).toBeNull()
  })
})

describe('buildPidSessionTable', () => {
  it('heuristics seed rows; live shells override the same pid (direct > inference)', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-build-'))
    makeWorktree('slug-f', OTHER)
    const table = buildPidSessionTable(
      [{ sessionId: CANON, shellPid: 100 }],
      [
        { pid: 100, cmd: `cd ${join(dir, '.wt', 'slug-f')} && x` }, // same pid: shell wins
        { pid: 200, cmd: `node C:\\Users\\x\\.dsh\\sessions\\--ws--\\${BARE}\\y.mjs` },
        { pid: 300, cmd: 'pnpm run build' }, // unattributed: no row
        { pid: 0, cmd: `node ~/.dsh/sessions/--ws--/${BARE}/z.mjs` }, // invalid pid: no row
      ],
    )
    expect(table.get(100)).toEqual({ sessionId: CANON, source: 'shell' })
    expect(table.get(200)).toEqual({ sessionId: CANON, source: 'sessions-dir' })
    expect(table.has(300)).toBe(false)
    expect(table.has(0)).toBe(false)
    expect(table.size).toBe(2)
  })

  it('marks heuristic wins with their real source', () => {
    dir = mkdtempSync(join(tmpdir(), 'pidsess-src-'))
    makeWorktree('slug-g', OTHER)
    const table = buildPidSessionTable([], [{ pid: 7, cmd: `cd ${join(dir, '.wt', 'slug-g')} && x` }])
    expect(table.get(7)).toEqual({ sessionId: OTHER, source: 'wt-occupancy' })
  })
})

/** Healthy shells payload fetch double (module scope — consistent-function-scoping). */
const healthyFetch = async () => ({ ok: true, json: async () => ({ shells: [{ sessionId: BARE, shellPid: 9 }] }) })

describe('fetchShellEntries (async refresh half)', () => {
  it('parses a healthy response', async () => {
    expect(await fetchShellEntries('http://x/y', healthyFetch)).toEqual([{ sessionId: CANON, shellPid: 9 }])
  })

  it('answers [] on HTTP error, bad json and rejection (fail-open)', async () => {
    expect(await fetchShellEntries('http://x/y', async () => ({ ok: false, json: async () => ({}) }))).toEqual([])
    expect(await fetchShellEntries('http://x/y', async () => ({ ok: true, json: async () => { throw new Error('torn') } }))).toEqual([])
    expect(await fetchShellEntries('http://x/y', async () => { throw new Error('down') })).toEqual([])
  })
})
