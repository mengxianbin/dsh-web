/**
 * Shared fixture for host-side tests: a fake DSH home (sessions dirs,
 * projcache) plus duck-typed faces for the session feed, workspace registry
 * (with real durable-state semantics), and the live session store.
 * @module tests/fixtures.ts
 */

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import type { LedgerDocument } from '../src/host/ledger.ts'
import type { InventorySources } from '../src/host/inventory.ts'
import type { AliveBinding, BindingOutcome, VerdictSources } from '../src/host/archive-verdict.ts'
import { saveHashesOf } from '../src/host/archive-verdict.ts'
import type { HandoffRunner } from '../src/host/handoff.ts'
import type { IdentityRowsSource } from '../src/host/identity.ts'

/**
 * The handoff reader's GREEN answer for a fixture session (archive-abort-save-1202
 * 丙裁定, 2026-12-09: 可归档判据 = 交接两层结构、全腿生效). Non-handoff subjects
 * inject this so 「四元组绿 + 交接绿」的正常归档照旧走通; the non-GREEN branches
 * (RED / UNKNOWN / spawn 失败) stay covered by handoff-enforce.spec's own readers.
 * Four session rows only — the assembled face then needs no line row, and
 * `sessionVerdictOf` folds exactly these (S1–S4).
 */
export const greenHandoffReader: HandoffRunner = async (sessionId) =>
  JSON.stringify({
    sessionId,
    verdict: 'GREEN',
    criteria: [
      { id: 'five-clean', layer: 'session', name: 'S1 五清', expected: '五清齐', actual: '夹具：齐', state: 'pass' },
      { id: 'ctx', layer: 'session', name: 'S2 ctx 未提交清零', expected: 'ctx 未提交=0', actual: '夹具：0', state: 'pass' },
      { id: 'handoff-block', layer: 'session', name: 'S3 交接块在场', expected: '交接块在场', actual: '夹具：在场', state: 'pass' },
      { id: 'transcript-readable', layer: 'session', name: 'S4 转录可读', expected: '转录可读', actual: '夹具：可读', state: 'pass' },
    ],
  })

/**
 * The handoff reader's RED answer — 交接块缺席那一格 fail。喂给串行闸走
 * `deferred`（排到轮 end 重算）而非拒收，用来钉验收②「save 未完成/判据未齐
 * → 自动归档跳过且留痕」的 auto 腿（janitor sweep, `source=auto`）。
 */
export const redHandoffReader: HandoffRunner = async (sessionId) =>
  JSON.stringify({
    sessionId,
    verdict: 'RED',
    criteria: [
      { id: 'five-clean', layer: 'session', name: 'S1 五清', expected: '五清齐', actual: '夹具：齐', state: 'pass' },
      { id: 'ctx', layer: 'session', name: 'S2 ctx 未提交清零', expected: 'ctx 未提交=0', actual: '夹具：0', state: 'pass' },
      { id: 'handoff-block', layer: 'session', name: 'S3 交接块在场', expected: '交接块在场', actual: '夹具：缺席', state: 'fail' },
      { id: 'transcript-readable', layer: 'session', name: 'S4 转录可读', expected: '转录可读', actual: '夹具：可读', state: 'pass' },
    ],
  })

/**
 * An in-memory `identityRows` source over the extension carrier
 * (session-attention-ext-1228): canonical id → class records served as
 * `session.query`-shaped rows carrying `extensions.attention`. Specs that
 * need the triclass gate inject this instead of writing the retired
 * device-level account file; ids without a record simply come back without
 * a row (the gate counts them `human`).
 * @param records - canonical session id → class spelling.
 * @returns the source `ArchiveServiceOptions.identityRows` takes.
 */
export function identityRowsFor(records: Record<string, string>): IdentityRowsSource {
  return async (ids) =>
    ids
      .filter((id) => records[id] !== undefined)
      .map((id) => ({
        id,
        extensions: { attention: JSON.stringify({ class: records[id], source: 'dispatch', updatedAt: 't' }) },
      }))
}

export interface FeedItem {
  sessionId: string
  updatedAt: number
  running?: boolean
  blank?: boolean
  parentSessionId?: string
  origin?: string
  cwd?: string
}

export interface FixtureWorkspace {
  id: string
  path: string
  title: string
  sessionIds: string[]
}

export interface FakeRegistryState {
  initialized: boolean
  workspaceIds: string[]
  archivedSessionIds: string[]
}

export interface FakeHost {
  home: string
  feedItems: FeedItem[]
  liveIds: string[]
  persistedIds: string[]
  /** Sessions whose `inspect` should fail (unreadable preview). */
  brokenIds: string[]
  registry: {
    state: FakeRegistryState
    workspaces: FixtureWorkspace[]
    list(): FixtureWorkspace[]
    get archivedSessionIds(): string[]
    get archivedAtById(): Record<string, number>
    archiveSession(id: string, options?: { readonly stopActivity?: boolean; readonly source?: string }): Promise<void>
    unarchiveSession(id: string, options?: { readonly source?: string }): Promise<void>
    /** archive-action-single-entry-1230: the single archive-action entry. */
    requestArchiveSession(id: string, options?: { readonly stopActivity?: boolean; readonly source?: string }): Promise<void>
    requestUnarchiveSession(id: string, options?: { readonly source?: string }): Promise<void>
    mutatedWorkspaces: string[]
  }
  sources(): InventorySources
  ledger: LedgerDocument
  /** Requests `buildInventory` passed to the feed, in call order (row-cut flags). */
  feedRequests: unknown[]
}

export function createFakeHost(options: {
  feedItems?: FeedItem[]
  workspaces?: FixtureWorkspace[]
  liveIds?: string[]
  persistedIds?: string[]
  brokenIds?: string[]
  archivedSessionIds?: string[]
  /** The host's durable archive stamps, as the registry face exposes them. */
  archivedAtById?: Record<string, number>
  dirs?: string[]
} = {}): FakeHost {
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-archive-'))
  const sessionsRoot = join(home, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  const project = join(sessionsRoot, '--Users-demo--')
  mkdirSync(project, { recursive: true })
  for (const id of options.dirs ?? []) {
    const dir = join(project, id.startsWith('session-') ? id.slice('session-'.length) : id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.jsonl.zstd'), Buffer.alloc(64, 7))
  }
  const storages = join(home, 'storages')
  mkdirSync(storages, { recursive: true })

  const feedItems = options.feedItems ?? []
  const persistedIds = options.persistedIds ?? []
  const brokenIds = options.brokenIds ?? []
  const state: FakeRegistryState = {
    initialized: true,
    workspaceIds: (options.workspaces ?? []).map((workspace) => workspace.id),
    archivedSessionIds: [...(options.archivedSessionIds ?? [])],
  }
  const archivedAtById: Record<string, number> = { ...(options.archivedAtById ?? {}) }
  const workspaces = (options.workspaces ?? []).map((workspace) => {
    const record: FixtureWorkspace & {
      mutate?(fn: (record: FixtureWorkspace) => FixtureWorkspace): Promise<void>
    } = { ...workspace }
    record.mutate = async (fn) => {
      const next = fn({ id: record.id, path: record.path, title: record.title, sessionIds: [...record.sessionIds] })
      record.path = next.path
      record.title = next.title
      record.sessionIds = [...next.sessionIds]
      mutatedWorkspaces.push(record.id)
    }
    return record
  })
  const mutatedWorkspaces: string[] = []

  const known = (id: string): boolean =>
    feedItems.some((item) => item.sessionId === id) || persistedIds.includes(id)

  const registry = {
    state,
    workspaces,
    mutatedWorkspaces,
    list(): FixtureWorkspace[] {
      return workspaces
    },
    get archivedSessionIds(): string[] {
      return [...state.archivedSessionIds]
    },
    get archivedAtById(): Record<string, number> {
      return { ...archivedAtById }
    },
    async archiveSession(id: string, _options?: { readonly stopActivity?: boolean; readonly source?: string }): Promise<void> {
      if (!known(id)) throw new Error(`WorkspaceUnknownSessionError: ${id}`)
      if (!state.archivedSessionIds.includes(id)) state.archivedSessionIds = [...state.archivedSessionIds, id]
    },
    // The 0.1.6 cohort added this public verb; it is idempotent for an id that
    // is not archived, exactly like the host implementation.
    async unarchiveSession(id: string, _options?: { readonly source?: string }): Promise<void> {
      state.archivedSessionIds = state.archivedSessionIds.filter((entry) => entry !== id)
    },
    // archive-action-single-entry-1230: the host wrapper funnels through the
    // entry seam; the fake forwards to its raw verbs like the host class.
    async requestArchiveSession(id: string, options?: { readonly stopActivity?: boolean; readonly source?: string }): Promise<void> {
      await this.archiveSession(id, options)
    },
    async requestUnarchiveSession(id: string, options?: { readonly source?: string }): Promise<void> {
      await this.unarchiveSession(id, options)
    },
  }

  const host: FakeHost = {
    home,
    feedItems,
    feedRequests: [],
    liveIds: options.liveIds ?? [],
    persistedIds,
    brokenIds,
    registry,
    ledger: { version: 1, entries: {} },
    sources() {
      return {
        feed: {
          async list(request: unknown) {
            host.feedRequests.push(request)
            return { items: feedItems }
          },
        },
        registry: registry as unknown as InventorySources['registry'],
        dshHome: home,
        ledger: host.ledger,
      }
    },
  }
  return host
}

/** One transcript message event in the shape the seal layer reads (`data.message.content`). */
export function transcriptMessage(role: 'assistant' | 'user', text: string): Record<string, unknown> {
  return { type: `${role}/message`, data: { message: { content: [{ type: 'text', text }] } } }
}

/**
 * Model the Host's LogIntent `append` on a detached test Session
 * (seal-write-crosscopy-1127): the installed rc.3 test copy's public `append`
 * has no `{ ignorable: true }` slot — it accepts the opts, lands the event and
 * silently drops the marker, so `pluginRecordOf` answers `undefined` and the
 * fold never reads the record. The live Host (harness alpha.2) DOES stamp the
 * marker (verified against `packages/core/session/lib/index.js`: seal record
 * `ignorable=true`, `pluginRecordOf` round-trips). This wrapper routes an
 * ignorable plugin-record append through the same-copy `appendPluginRecord`
 * (brand check passes in tests) and answers with the stamped log event — the
 * exact contract {@link appendSealViaHost} verifies in production.
 * Non-ignorable appends (turn/end etc.) ride the native method untouched.
 */
export function modelHostAppend(session: Session): void {
  const native = session.append.bind(session) as (...args: unknown[]) => unknown
  const patched = (type: string, data: unknown, opts?: { readonly ignorable?: true }): unknown => {
    if (opts?.ignorable !== true) return native(type, data, opts)
    appendPluginRecord(session, type as Parameters<typeof appendPluginRecord>[1], data as Parameters<typeof appendPluginRecord>[2])
    const events = session.snapshotEvents()
    return events[events.length - 1]
  }
  ;(session as unknown as { append: unknown }).append = patched
}

/** Shorthand for an assistant transcript message. */
export function assistantMsg(text: string): Record<string, unknown> {
  return transcriptMessage('assistant', text)
}

/** Shorthand for a user transcript message. */
export function userMsg(text: string): Record<string, unknown> {
  return transcriptMessage('user', text)
}

/**
 * Write a real transcript for one session: the generation-named file
 * (`session.vN.jsonl.zstd`), zstd-compressed, optionally split into two zstd
 * frames (the append pattern real transcripts use) and optionally backdated
 * (the LEGACY cut reads the file's mtime).
 *
 * @returns the transcript path.
 */
export function writeTranscript(
  host: FakeHost,
  id: string,
  events: readonly Record<string, unknown>[],
  options: { version?: number; frames?: number; mtimeMs?: number } = {},
): string {
  const project = join(host.home, 'sessions', '--Users-demo--')
  mkdirSync(project, { recursive: true })
  const dir = join(project, id.startsWith('session-') ? id.slice('session-'.length) : id)
  mkdirSync(dir, { recursive: true })
  const version = options.version ?? 0
  const name = version === 0 ? 'session.jsonl.zstd' : `session.v${version}.jsonl.zstd`
  const path = join(dir, name)
  const lines = events.map((event) => JSON.stringify(event))
  const frames: Buffer[] = []
  const frameCount = options.frames ?? 1
  if (frameCount > 1 && lines.length > 1) {
    const mid = Math.ceil(lines.length / 2)
    for (const part of [lines.slice(0, mid), lines.slice(mid)]) {
      if (part.length === 0) continue
      frames.push(zstdCompressSync(Buffer.from(`${part.join('\n')}\n`, 'utf8')))
    }
  } else {
    frames.push(zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')))
  }
  writeFileSync(path, Buffer.concat(frames))
  if (options.mtimeMs !== undefined) utimesSync(path, new Date(options.mtimeMs), new Date(options.mtimeMs))
  return path
}

/** Write a projcache index file with the given session entries. */
export function writeProjcache(home: string, sessions: Record<string, { title?: string; createdAt?: number; cwd?: string }>): void {
  const payload = {
    unit: { name: 'session_projcache', version: 3 },
    global: null,
    tables: {
      sessions: Object.fromEntries(
        Object.entries(sessions).map(([id, entry]) => [
          id,
          {
            ...(entry.createdAt !== undefined || entry.cwd !== undefined
              ? { identity: { ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}), ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}) } }
              : {}),
            rows: { ...(entry.title !== undefined ? { title: { ver: 1, seq: 1, val: entry.title } } : {}) },
          },
        ]),
      ),
    },
  }
  writeFileSync(join(home, 'storages', 'session_projcache.json'), JSON.stringify(payload))
}

/** Write one per-session projection-cache file (version 4 record shape). */
export function writeProjcacheSessionFile(home: string, id: string, entry: { title?: string; createdAt?: number; cwd?: string }): void {
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(dir, { recursive: true })
  const payload = {
    version: 4,
    record: {
      identity: {
        ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
        ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      },
      rows: { ...(entry.title !== undefined ? { title: { ver: 4, seq: 1, val: entry.title } } : {}) },
    },
  }
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(payload))
}

/** The fake host context the ArchiveService reads through ctx.get(...) and
 * direct property access (`ctx.workspaceRegistry`). Service faces are stable
 * objects, so callers can monkey-patch methods between get() calls. */
export function fakeContext(host: FakeHost): unknown {
  const sessionController = {
    async list(request: unknown) {
      host.feedRequests.push(request)
      return { items: host.feedItems }
    },
    async inspect(sessionId: string) {
      if (host.brokenIds.includes(sessionId)) throw new Error('unreadable log')
      const item = host.feedItems.find((entry) => entry.sessionId === sessionId)
      return {
        meta: { createdAt: item?.updatedAt ?? 0, cwd: item?.cwd },
        events: [
          { type: 'user/message', data: { text: 'hello' } },
          { type: 'assistant/message', data: { content: 'world' } },
        ],
      }
    },
  }
  const liveStore = {
    list: () => host.liveIds.map((id) => ({ id })),
    get: (id: string) => (host.liveIds.includes(id) ? { id } : undefined),
  }
  return {
    workspaceRegistry: host.registry,
    sessions: liveStore,
    get(name: string): unknown {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return host.registry
      if (name === 'sessions') return liveStore
      return undefined
    },
  }
}

/**
 * {@link fakeContext} plus a cordis-shaped event surface: `on` registers a
 * listener and returns its disposer, `emit` dispatches to whoever armed — so a
 * spec can fire `workspace/session-archived` the way the harness registry does
 * **after** its durable write, and `workspace/session-unarchiving` the way it
 * does **before** (archive-inventory-refresh-1129).
 *
 * This is also the one fixture shape where the service's subscription
 * actually arms: the plain {@link fakeContext} exposes no `on` at all and so
 * exercises the fail-open branch of `armWorkspaceEventSubscriptions`.
 */
export function fakeEventContext(host: FakeHost): {
  ctx: unknown
  emit(name: string, payload: { sessionId: string }): void
  /** Names currently armed, so a spec can pin what the service subscribed to. */
  armed(): string[]
} {
  const listeners = new Map<string, Set<(payload: { sessionId: string }) => void>>()
  const base = fakeContext(host) as Record<string, unknown>
  const ctx: Record<string, unknown> = {
    ...base,
    on(name: string, handler: (payload: { sessionId: string }) => void): () => void {
      const bucket = listeners.get(name) ?? new Set<(payload: { sessionId: string }) => void>()
      bucket.add(handler)
      listeners.set(name, bucket)
      return () => {
        bucket.delete(handler)
      }
    },
  }
  return {
    ctx,
    emit(name, payload) {
      for (const handler of [...(listeners.get(name) ?? [])]) handler(payload)
    },
    armed: () => [...listeners.keys()].filter((name) => (listeners.get(name)?.size ?? 0) > 0),
  }
}

// ---------------------------------------------------------------------------
// Four-tuple dimension sources (lamp-wiring-1126)
// ---------------------------------------------------------------------------

/** The default fixture taskRef the all-green binding carries. */
export const FIXTURE_TASK_REF = 'content/tech/ai/dsh/tasks.md#fixture-task'
/** The default fixture workspace root the two script legs "run" in. */
export const FIXTURE_ROOT = 'C:/virtual/m-note'

/** A `save-status.py` stdout line whose machine cell reads all-reached. */
export const FIXTURE_SAVE_GREEN = 'SAVE_STATUS=DONE repo=C:/virtual/m-note commits=1/1 pushedBranch=1/1 merged=1/1 pushedMain=1/1 auditCleaned=yes dirty=0 repos=1/1 hashes=abc1234'

/**
 * Configurable four-tuple sources for gate/lamp tests. Every dimension
 * defaults to a passing reading; each override drives exactly one dimension
 * pass / fail / unreadable so a test can pin the fold it exercises.
 *
 * Semantics mirror the production read-failure conventions: an omitted key =
 * pass, `undefined`/absent session entry = definitive fail, `null` = the
 * source could not be read (unreadable → fail-closed fold).
 */
export function fixtureSources(spec: {
  /**
   * session → binding: object = alive record, `{kind:'dead'}` = a record that
   * exists but is not alive (contract red), `undefined` = NO record (the
   * third source decides: keyed or non-task), `null` = unreadable.
   * Omitted table = alive for every session.
   */
  bindings?: Record<string, AliveBinding | { readonly kind: 'dead'; readonly taskRef?: string; readonly workspaceId?: string } | undefined | null>
  /**
   * taskRef → E8 board reading (L8b 批3b 换源 = 板行行终态 {x,-}, 判据源 用户
   * 2026-12-31); `null` = board unreadable; omitted = every bound taskRef reads
   * `done` (row terminal), an unbound taskRef reads `missing` — the exact shape
   * the old FSM-record default produced.
   */
  e8?: Readonly<Record<string, 'done' | 'not-done' | 'missing'>> | null
  /** save-status stdout line; `null` = unreadable; omitted = {@link FIXTURE_SAVE_GREEN}. */
  save?: string | null
  /**
   * 该单自己的 save-commit axis (案 B, archive-lamp-head-drift-1212): the
   * board-row task commits dims 3+4 ride. `null` = 读不到 (both dims fold
   * `task-commits-unreadable` → UNKNOWN); omitted = derived from the save
   * line's declared `hashes=` cell (fixture convenience — pre-案 B fixtures
   * declared their batch there, so they keep their axis).
   */
  commits?: readonly string[] | null
  /**
   * 本会话自己 save 的那一批 (seal-axis-marker-absorb-1216, 转录背书行 axis):
   * the PRIMARY axis dims 3+4 read first. `null`/omitted = no declaration →
   * the gate falls back to `commits` above (status quo), `[]` behaves the same
   * (an empty batch is not an axis).
   */
  batch?: readonly string[] | null
  /** debt-scan reading; `null` = unreadable; omitted = zero markers. */
  debt?: { readonly count: number } | { readonly error: string } | null
  /**
   * Third-source taskRef evidence (archive-gate-fakegreen-1203 裁定 C):
   * `transcript` = the session transcript leg, `commits` = the workspace
   * git-log leg. A string = that leg grepped the taskRef, `null` = the leg
   * could not be read (unreadable), omitted = definitive none (read clean,
   * nothing found — mirrors a session with no transcript / no commit hit).
   */
  taskRefEvidence?: { readonly transcript?: string | null; readonly commits?: string | null }
  /**
   * Transcript content stamp behind the v3 handoff-state `tm` key
   * (archive-verdict-hotspot-1226 命中率腿); omitted = `''` — no stamp, so the
   * 可服务三码 (`bind:'t'` / `push:'ax'` / `debt.n:-2`) never serve, exactly
   * like a transcript that cannot be stat'ed.
   */
  transcriptStamp?: string
  /** workspace root; `null` = unresolvable; omitted = {@link FIXTURE_ROOT}. */
  root?: string | null
  /** Workspace owner of a session (board-row root key); omitted = `ws-fixture`. */
  owner?: string | undefined | null
} = {}): VerdictSources {
  const defaultE8: Record<string, 'done'> = {}
  if (spec.bindings !== undefined) {
    for (const entry of Object.values(spec.bindings)) {
      if (entry !== undefined && entry !== null && 'taskRef' in entry && typeof entry.taskRef === 'string') defaultE8[entry.taskRef] = 'done'
    }
  } else {
    defaultE8[FIXTURE_TASK_REF] = 'done'
  }
  const root = spec.root === undefined ? FIXTURE_ROOT : spec.root
  const save = spec.save === undefined ? FIXTURE_SAVE_GREEN : spec.save
  const toOutcome = (entry: AliveBinding | { readonly kind: 'dead'; readonly taskRef?: string; readonly workspaceId?: string } | undefined | null): BindingOutcome | null => {
    if (entry === null) return null
    if (entry === undefined) return { kind: 'none' }
    if ('kind' in entry) {
      return { kind: 'dead', taskRef: entry.taskRef ?? FIXTURE_TASK_REF, workspaceId: entry.workspaceId ?? 'ws-fixture' }
    }
    return { kind: 'alive', taskRef: entry.taskRef, workspaceId: entry.workspaceId }
  }
  return {
    async binding(sessionId: string) {
      if (spec.bindings === undefined) return { kind: 'alive', taskRef: FIXTURE_TASK_REF, workspaceId: 'ws-fixture' }
      return toOutcome(spec.bindings[sessionId])
    },
    workspaceOf() {
      return spec.owner === undefined ? 'ws-fixture' : spec.owner
    },
    workspaceRoot() {
      return root ?? undefined
    },
    async e8State(root: string | undefined, taskRef: string) {
      // Mirror production: no root = the board cannot be read (fail-closed).
      if (root === undefined) return null
      if (spec.e8 === null) return null
      const table = spec.e8 === undefined ? defaultE8 : spec.e8
      const outcome = table[taskRef]
      return outcome === undefined ? ({ kind: 'missing' } as const) : ({ kind: outcome } as const)
    },
    async transcriptTaskRef() {
      const found = spec.taskRefEvidence?.transcript
      if (found === undefined) return { kind: 'none' } as const
      if (found === null) return null
      return { kind: 'found', taskRef: found } as const
    },
    async commitTaskRef() {
      const found = spec.taskRefEvidence?.commits
      if (found === undefined) return { kind: 'none' } as const
      if (found === null) return null
      return { kind: 'found', taskRef: found } as const
    },
    async transcriptStamp() {
      return spec.transcriptStamp ?? ''
    },
    async taskCommits() {
      if (spec.commits === undefined) return saveHashesOf(save)
      return spec.commits
    },
    async sessionSaveHashes() {
      // No declaration by default → the gate falls back to `taskCommits`
      // above, so every pre-existing fixture keeps its axis byte-identically.
      const batch = spec.batch
      if (batch === undefined || batch === null || batch.length === 0) return null
      return batch
    },
    async saveStatus() {
      return save
    },
    async debtScan() {
      return spec.debt === undefined ? { count: 0 } : spec.debt
    },
  }
}
