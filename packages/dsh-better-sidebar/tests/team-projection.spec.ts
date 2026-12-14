/**
 * Unit tests for the `agentTeam` projection adapter: reading the Lead
 * Session's board off the client snapshot, and building the roster the board
 * draws beside it.
 *
 * TWO wires are under test, because DSH 0.2.1-rc.2 removed the roster from
 * the projection (upgrade guide "agentTeam.members is removed"):
 *
 * - the legacy `{ members: {id,name,role,phase,error?}, tasks, failure? }`
 *   shape, whose rows are carried through verbatim;
 * - the current `{ enabled, tasks, failure? }` shape, whose roster is derived
 *   from the Lead's `subagentCatalog` — the shape every host at this package's
 *   engines floor sends, and the one that crashed the page with
 *   `Cannot read properties of undefined (reading 'map')` when `members` was
 *   read as if it were still there.
 *
 * A projection that is absent means "this session leads no team" (or the
 * deployment never mounted the layer), which is the same silent degradation
 * either way; `enabled: false` says the same thing in words.
 */
import { describe, expect, it } from 'vitest'
import { teamMembersOf, teamProjectionOf } from '../src/client/team-projection.ts'
import type {
  SidebarChildLiveView,
  SidebarSessionList,
  SidebarSessionSummary,
  SidebarSubagentCatalogEntry,
  SidebarTeamMemberProjection,
  SidebarTeamProjection,
} from '../src/context-types.ts'

/** One durable roster row (the pre-0.2.1-rc.2 wire). */
function member(over: Partial<SidebarTeamMemberProjection> = {}): SidebarTeamMemberProjection {
  return { id: 'w', name: 'writer', role: 'teammate', phase: 'active', ...over }
}

/** One Lead Session projection on the LEGACY wire (roster included). */
function team(over: Partial<SidebarTeamProjection> = {}): SidebarTeamProjection {
  return { members: [member()], tasks: [], ...over }
}

/** One Lead Session projection on the CURRENT wire: no roster of its own. */
function modernTeam(over: Partial<SidebarTeamProjection> = {}): SidebarTeamProjection {
  return { enabled: true, tasks: [], ...over }
}

/** One `subagentCatalog` row the current wire's roster is derived from. */
function entry(id: string, over: Partial<SidebarSubagentCatalogEntry> = {}): SidebarSubagentCatalogEntry {
  return { id, createdAt: 1, mode: 'one-shot', ...over }
}

/** The snapshot's projection map with one session's team installed. */
function projections(
  rootId: string,
  teamValue: SidebarTeamProjection,
): SidebarSessionList['projectionsBySession'] {
  return { [rootId]: { values: { agentTeam: teamValue }, state: 'ready', error: null } }
}

/** A summary row. */
function summary(id: string, over: Partial<SidebarSessionSummary> = {}): SidebarSessionSummary {
  return { id, displayTitle: id, ...over }
}

describe('teamProjectionOf', () => {
  it('reads the root session own projection', () => {
    const value = team()
    expect(teamProjectionOf(projections('root', value), 'root')).toBe(value)
  })

  it('answers undefined without a root, without a snapshot, or without a team', () => {
    expect(teamProjectionOf(projections('root', team()), undefined)).toBeUndefined()
    expect(teamProjectionOf(undefined, 'root')).toBeUndefined()
    // A session the projection store knows, but which leads no team (the
    // deployment without the experimental layer, or a plain subagent tree).
    const other: SidebarSessionList['projectionsBySession'] = {
      root: { values: {}, state: 'ready', error: null },
    }
    expect(teamProjectionOf(other, 'root')).toBeUndefined()
    expect(teamProjectionOf(projections('root', team()), 'someone-else')).toBeUndefined()
  })

  it('hides a board whose durable mode selection is off (0.2.1-rc.2+)', () => {
    // Team mode is off by default, so this is the state every ordinary session
    // reads: the board must not draw, exactly like the host's own Team section.
    expect(teamProjectionOf(projections('root', modernTeam({ enabled: false })), 'root')).toBeUndefined()
    expect(teamProjectionOf(projections('root', modernTeam()), 'root')).not.toBeUndefined()
    // A host that predates the flag carries none of it: enabled, as before.
    expect(teamProjectionOf(projections('root', team()), 'root')).not.toBeUndefined()
  })
})

describe('teamMembersOf', () => {
  const noLive: Record<string, SidebarChildLiveView | undefined> = {}
  /** Every legacy row test carries its own roster, so the catalog plays no part. */
  const noCatalog: SidebarSubagentCatalogEntry[] = []
  const root = 'root'

  it('answers an empty roster without a team', () => {
    expect(teamMembersOf(undefined, root, noCatalog, noLive, {})).toEqual([])
  })

  it('carries the durable phase and the member identity through', () => {
    const rows = teamMembersOf(
      team({ members: [member({ id: 'lead', name: 'lead', role: 'lead' }), member({ id: 'w' })] }),
      root,
      noCatalog,
      noLive,
      {},
    )
    expect(rows).toEqual([
      { id: 'lead', name: 'lead', role: 'lead', phase: 'active', status: 'idle', diagnostics: [] },
      { id: 'w', name: 'writer', role: 'teammate', phase: 'active', status: 'idle', diagnostics: [] },
    ])
  })

  it('reads an active member activity from the live channel', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    expect(teamMembersOf(team(), root, noCatalog, live, {})[0]?.status).toBe('running')
  })

  it('falls back to the session list running flag (the Lead is no live child)', () => {
    const byId = { lead: summary('lead', { running: true }) }
    const rows = teamMembersOf(
      team({ members: [member({ id: 'lead', name: 'lead', role: 'lead' })] }),
      root,
      noCatalog,
      noLive,
      byId,
    )
    expect(rows[0]?.status).toBe('running')
  })

  it('never claims a running turn while the durable phase disagrees', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    const provisioning = teamMembersOf(
      team({ members: [member({ phase: 'provisioning' })] }), root, noCatalog, live, {},
    )
    expect(provisioning[0]?.status).toBe('provisioning')
    const failed = teamMembersOf(team({ members: [member({ phase: 'failed' })] }), root, noCatalog, live, {})
    expect(failed[0]?.status).toBe('failed')
  })

  it('ignores the live channel residency when the summary says the agent is not running (issue #800)', () => {
    // The live flag is the catalog's SESSION RESIDENCY: a retained session
    // whose agent died in a crash-restart reads `running` there while the
    // authoritative summary stays false. The summary wins.
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    const byId = { w: summary('w', { running: false }) }
    expect(teamMembersOf(team(), root, noCatalog, live, byId)[0]?.status).toBe('idle')
  })

  it('takes the Summary running bit even when the live channel says otherwise', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: false } }
    const byId = { w: summary('w', { running: true }) }
    expect(teamMembersOf(team(), root, noCatalog, live, byId)[0]?.status).toBe('running')
  })

  it('exposes the durable member error as the diagnostics list', () => {
    const rows = teamMembersOf(
      team({ members: [member({ phase: 'failed', error: 'spawn rejected' })] }),
      root,
      noCatalog,
      noLive,
      {},
    )
    expect(rows[0]?.diagnostics).toEqual(['spawn rejected'])
  })

  it('treats a member the live channel has not mentioned as idle', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { other: { running: true } }
    expect(teamMembersOf(team(), root, noCatalog, live, {})[0]?.status).toBe('idle')
  })

  it('derives the roster from the catalog when the wire carries no members (0.2.1-rc.2+)', () => {
    // THE regression: the current wire has no `members`, and reading it threw
    // `Cannot read properties of undefined (reading 'map')`, taking the whole
    // Tasks page down behind the host's error boundary.
    const rows = teamMembersOf(
      modernTeam(),
      root,
      [entry('w', { label: 'writer' }), entry('x', { name: 'named', label: 'ignored' })],
      noLive,
      {},
    )
    expect(rows).toEqual([
      { id: 'root', name: 'lead', role: 'lead', phase: 'active', status: 'idle', diagnostics: [] },
      { id: 'w', name: 'writer', role: 'teammate', phase: 'active', status: 'idle', diagnostics: [] },
      { id: 'x', name: 'named', role: 'teammate', phase: 'active', status: 'idle', diagnostics: [] },
    ])
  })

  it('falls back to the catalog id when a row carries neither a name nor a label', () => {
    const rows = teamMembersOf(modernTeam(), root, [entry('child-0')], noLive, {})
    expect(rows[1]?.name).toBe('child-0')
  })

  it('applies the same run-bit rule to the derived roster (issue #800)', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    const byId = { root: summary('root', { running: true }), w: summary('w', { running: false }) }
    const rows = teamMembersOf(modernTeam(), root, [entry('w')], live, byId)
    expect(rows[0]?.status, 'the Lead reads its own summary').toBe('running')
    expect(rows[1]?.status, 'the summary outranks the residency flag').toBe('idle')
  })

  it('answers an empty roster without a root on the current wire', () => {
    expect(teamMembersOf(modernTeam(), undefined, [entry('w')], noLive, {})).toEqual([])
  })
})
