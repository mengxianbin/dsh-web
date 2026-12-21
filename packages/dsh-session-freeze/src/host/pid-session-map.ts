/**
 * pid → session attribution table — the D15 hard dependency
 * (freeze-reclaim-design-1127 §6.6.7 施工序 step 1, ruling #9 `q-pidmap`).
 *
 * Without it footprints never roll up to a session head and the freeze
 * order degrades to「持闸者优先 + 其余近似随机」(§6.6.3). Two sources, both
 * zero-subprocess:
 *
 *   1. **direct（宿主补表）** — `GET /api/win-bash/shells`
 *      (dsh-win-bash introspection, loopback-only fence): every live
 *      persistent shell answers `{sessionId, shellPid}` — the host already
 *      knows which session owns which shell process, so this is the table's
 *      primary seat. The watcher refreshes it asynchronously before a tick
 *      and the tick reads the cache (`tick()` stays synchronous — the
 *      473-line watcher spec pins that shape).
 *   2. **path heuristic（兜底, ruling #9 两路）** on a command string read
 *      out of the gate/ledger data face:
 *      a. contains `.wt/<slug>` → `<root>/.wt/<slug>/.wt-occupancy.json`
 *         (m-note worktree occupancy registry, writer=create/heartbeat) →
 *         its `session.id`;
 *      b. contains `….dsh/sessions/<ws>/<sid>/` → that sid directly
 *         (「直属该 session」).
 *      Both normalize through the `session-` prefix rule (win-bash
 *      `canonicalSessionKey` 同约: bare uuid → `session-<uuid>`).
 *
 * Failure direction: every read is tolerant — a torn payload, a missing or
 * corrupt occupancy file, a foreign shape answers "unattributed" (null /
 * skip), never a throw. Attribution only ever *ranks* candidates; it never
 * gates an action, so a miss can only re-order, never block or over-freeze.
 *
 * Known coverage gap (随注记): a pathless command (e.g. `pnpm run build`
 * from a repo root) is unattributable from these sources alone — pid→cwd
 * enumeration would need a process walk, which the watcher's zero-subprocess
 * rule forbids. Unattributed work ranks as footprint 0 (freeze later), the
 * safe direction.
 * @module dsh-session-freeze/host/pid-session-map
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where one pid→session fact came from (audit + fixture assertions). */
export type PidSource = 'shell' | 'wt-occupancy' | 'sessions-dir'

/** One attributed pid. */
export interface PidSessionEntry {
  /** Canonical session id (`session-` prefix guaranteed). */
  readonly sessionId: string
  /** Which source won for this pid. */
  readonly source: PidSource
}

/** One live persistent shell as the introspection endpoint reports it. */
export interface ShellEntry {
  /** Canonical owning session id. */
  readonly sessionId: string
  /** Tree-root pid of the shell. */
  readonly shellPid: number
}

/** One command-string attribution input (gate owner / history / metrics row). */
export interface CmdPidSource {
  /** Process id the command belongs to. */
  readonly pid: number
  /** The recorded command line. */
  readonly cmd: string
}

/** The assembled table: pid → attribution (Map keeps insertion order for determinism). */
export type PidSessionTable = ReadonlyMap<number, PidSessionEntry>

/**
 * Normalize a session id to the `session-<uuid>` form (win-bash
 * `canonicalSessionKey` 同约 — the shell route, occupancy registry and FSM
 * records all round-trip through this one spelling).
 * @param id - raw id from any source.
 * @returns the canonical id.
 */
export function canonicalSessionId(id: string): string {
  const trimmed = id.trim()
  return trimmed.startsWith('session-') ? trimmed : `session-${trimmed}`
}

/**
 * Tolerantly parse the `GET /api/win-bash/shells` payload.
 * @param payload - response body (object with `shells`, a bare array, or junk).
 * @returns one entry per usable shell row; junk answers `[]`.
 */
export function parseShellsPayload(payload: unknown): ShellEntry[] {
  const shells = Array.isArray(payload)
    ? payload
    : typeof payload === 'object' && payload !== null && Array.isArray((payload as { shells?: unknown }).shells)
      ? (payload as { shells: unknown[] }).shells
      : null
  if (shells === null) return []
  const entries: ShellEntry[] = []
  for (const row of shells) {
    if (typeof row !== 'object' || row === null) continue
    const { sessionId, shellPid } = row as { sessionId?: unknown; shellPid?: unknown }
    if (typeof sessionId !== 'string' || sessionId.trim() === '') continue
    if (typeof shellPid !== 'number' || !Number.isInteger(shellPid) || shellPid <= 0) continue
    entries.push({ sessionId: canonicalSessionId(sessionId), shellPid })
  }
  return entries
}

/**
 * Read one worktree's occupancy registry (`<wtRoot>/.wt-occupancy.json`).
 * Every failure — missing file, torn JSON, foreign shape, empty id — answers
 * null (fail toward "unattributed", never a throw).
 * @param wtRoot - the worktree directory itself (register_at 的第一个参数).
 * @returns the occupying session id, or null.
 */
export function readOccupancySession(wtRoot: string): string | null {
  try {
    const raw = readFileSync(join(wtRoot, '.wt-occupancy.json'), 'utf8')
    const parsed = JSON.parse(raw) as { session?: { id?: unknown } }
    const id = parsed?.session?.id
    if (typeof id !== 'string' || id.trim() === '') return null
    return canonicalSessionId(id)
  } catch {
    return null
  }
}

/**
 * Turn an extracted path prefix into forms `node:fs` can open on this
 * machine. The raw form is tried first, then the command's last
 * whitespace token (`cd C:\x\.wt\s` → root carries `cd `; the path does
 * not start until after it), then MSYS `/x/…` → `X:\…`, `~/…` → home and
 * forward-slash → backslash conversions of each — quotes stripped, all
 * deduplicated.
 * @param root - extracted path prefix from a command string.
 * @returns candidate roots in try order.
 */
function rootCandidates(root: string): string[] {
  const seeds = [root]
  const tokens = root.split(/\s+/).filter((t) => t !== '')
  const lastToken = tokens[tokens.length - 1]
  if (lastToken !== undefined && lastToken !== root) seeds.push(lastToken)
  const out: string[] = []
  const push = (value: string): void => {
    if (value !== '' && !out.includes(value)) out.push(value)
  }
  for (const seed of seeds) {
    const unquoted = seed.replace(/^[('"`]+/, '').replace(/[('"`]+$/, '')
    for (const candidate of [seed, unquoted]) {
      push(candidate)
      const msys = candidate.match(/^\/([A-Za-z])(?:\/(.*))?$/)
      if (msys !== null) push(`${msys[1]}:\\${msys[2] ?? ''}`.replace(/\\$/, ''))
      if (candidate.startsWith('~/')) push(join(homedir(), candidate.slice(2)))
      if (candidate.includes('/')) push(candidate.replace(/\//g, '\\'))
    }
  }
  return out
}

/** Heuristic hit with its winning source (internal shape of one attribution). */
interface DetailedHit {
  readonly sessionId: string
  readonly source: PidSource
}

/**
 * The ruling-#9 path heuristic over one command string, with source labels.
 *
 * Sessions-dir match wins first (「直属」= direct ownership), then the
 * `.wt/<slug>` occupancy lookup. A relative `.wt/<slug>` (no root in the
 * string) is resolved against `workspaceRoots` when the caller supplies
 * them; without them it answers null (documented coverage gap).
 * @param cmd - recorded command line (owner.json / history / metrics).
 * @param options - `workspaceRoots` for relative `.wt/` matches.
 * @returns the hit, or null when unattributed.
 */
function attributeDetailed(
  cmd: string,
  options: { workspaceRoots?: readonly string[] } = {},
): DetailedHit | null {
  if (typeof cmd !== 'string' || cmd.trim() === '') return null
  // ② 直属: ….dsh/sessions/<ws>/<sid>/ — sid may be bare or prefixed.
  const sess = cmd.match(/[\\/]\.dsh[\\/]sessions[\\/]([^\\/]+)[\\/](session-[0-9a-fA-F-]+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?=[\\/:\s"'&|;)]|$)/)
  if (sess !== null) return { sessionId: canonicalSessionId(sess[2]), source: 'sessions-dir' }
  // ① worktree occupancy: <root>/.wt/<slug>
  const wt = cmd.match(/(.+?)[\\/]\.wt[\\/]([^\\/:*?"<>|\s]+)/)
  if (wt !== null) {
    const slug = wt[2].replace(/[),.;]+$/, '')
    for (const root of rootCandidates(wt[1])) {
      const hit = readOccupancySession(join(root, '.wt', slug))
      if (hit !== null) return { sessionId: hit, source: 'wt-occupancy' }
    }
    return null
  }
  // ①′ relative `.wt/<slug>` at a command boundary — caller roots only.
  const rel = cmd.match(/(?:^|[\s;])\.wt[\\/]([^\\/:*?"<>|\s]+)/)
  if (rel !== null) {
    const slug = rel[1].replace(/[),.;]+$/, '')
    for (const root of options.workspaceRoots ?? []) {
      const hit = readOccupancySession(join(root, '.wt', slug))
      if (hit !== null) return { sessionId: hit, source: 'wt-occupancy' }
    }
  }
  return null
}

/**
 * The ruling-#9 path heuristic over one command string (session id only).
 * @param cmd - recorded command line (owner.json / history / metrics).
 * @param options - `workspaceRoots` for relative `.wt/` matches.
 * @returns the canonical session id, or null when unattributed.
 */
export function attributeFromCmd(
  cmd: string,
  options: { workspaceRoots?: readonly string[] } = {},
): string | null {
  return attributeDetailed(cmd, options)?.sessionId ?? null
}

/**
 * Assemble the D15 table: heuristic rows first, live-shell rows override
 * them (direct host knowledge beats inference for the same pid).
 * @param shells - parsed introspection rows (may be empty).
 * @param cmdSources - pid + command pairs from the gate/ledger data face.
 * @param options - passed through to the heuristic (workspaceRoots).
 * @returns the pid → session table.
 */
export function buildPidSessionTable(
  shells: readonly ShellEntry[],
  cmdSources: readonly CmdPidSource[],
  options: { workspaceRoots?: readonly string[] } = {},
): PidSessionTable {
  const table = new Map<number, PidSessionEntry>()
  for (const { pid, cmd } of cmdSources) {
    if (!Number.isInteger(pid) || pid <= 0) continue
    const hit = attributeDetailed(cmd, options)
    if (hit !== null) table.set(pid, { sessionId: hit.sessionId, source: hit.source })
  }
  for (const shell of shells) {
    table.set(shell.shellPid, { sessionId: shell.sessionId, source: 'shell' })
  }
  return table
}

/**
 * Refresh half: fetch the shells payload (async, called by the host before
 * a tick; the tick itself only reads the cached table).
 * @param endpoint - absolute http(s) URL of the introspection route.
 * @param fetchImpl - fixture seam (default global fetch).
 * @returns parsed rows; any failure answers `[]` (fail-open, stale cache
 *   or heuristics-only keep the ranker working).
 */
export async function fetchShellEntries(
  endpoint: string,
  fetchImpl: (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }> = fetch,
): Promise<ShellEntry[]> {
  try {
    const res = await fetchImpl(endpoint)
    if (!res.ok) return []
    return parseShellsPayload(await res.json())
  } catch {
    return []
  }
}
