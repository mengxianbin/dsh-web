/**
 * Session attention classification (triclass origin: "human", "bot-boss",
 * "bot-worker") — session-side carrier (session-attention-ext-1228).
 *
 * The class answers what shape a Session is, not who typed first (rulings:
 * 2026-11-21 form criterion, superseding the 2026-10-29 origin criterion
 * and the earlier two-value human|bot split): long-running task-book
 * Sessions are `bot-worker` whoever initiated them, duty Sessions
 * (rotation shifts, watchdog takeovers) are `bot-boss`, conversational
 * Sessions are `human`. Callers declare the class on
 * `POST /api/session-dispatch`; anything undeclared — a Session created in
 * the UI, or a Session that predates this record — is classified `human`,
 * which fails toward protection: an unclassified session actor archives
 * nothing and an unrecorded target counts human.
 *
 * Carrier (session-attention-ext-1228, superseding the device-level
 * account that used to live at the DSH home root): one Session's record lives in
 * ITS OWN extension area as `extensions.attention` (string JSON), written
 * through the in-process `sessionController.updateExtensions` merge port —
 * the same port `handoffState` rides — which harness `commands.ts
 * updateExtensions` persists as the session's sidecar `state.json` through
 * the single-writer `persistence.writeState`. Reads come back through the
 * native narrow face `GET /api/session.query?ids=` and its S0 normalized
 * `row.extensions`, so the archive channel and the dispatch channel answer
 * "who is this session" from one per-session carrier with no second,
 * device-level source of truth: a dead Session's record dies with its
 * directory and the account cannot grow again. The old account's live
 * records are folded into their Sessions once at boot and the file is
 * renamed out of service by `./legacy-attention.ts` — this module never
 * writes it.
 *
 * The default-pin leg retired with the account (user ruling 2026-12-28,
 * "UI pin 已废"): `applyDefault`, the `pinSession`/`unpinSession` registry
 * calls and the `defaultApplied` field are gone. What remains is the
 * classification itself, consumed by the archive identity gate, the managed
 * mode default and the hover card — recorded once per Session
 * (`startup` pass over members that predate the record, `dispatch`
 * declaration at creation, `first-message` as the fallback), never
 * re-swept.
 *
 * Failure directions: an unreadable row face never clobbers a stored
 * record (the pass skips and warns instead of re-classifying `human`),
 * while a dispatch declaration — made against a Session this call just
 * created — writes even when the read came back empty. A rejected write
 * propagates so the route reports `attentionRecorded: false`; the
 * projection seam after a landed write runs fail-open.
 * @module dsh-session-dispatch/host/attention
 */

import { canonicalSessionId } from './bindings.ts'
import { migrateLegacyAttention, type LegacyMigrationResult } from './legacy-attention.ts'
import type { SessionClass } from './routes.ts'

/** Where a Session's attention record first came from. */
export type AttentionSource = 'startup' | 'dispatch' | 'first-message'

/** One Session's attention record, persisted as `extensions.attention`. */
export interface AttentionRecord {
  readonly class: SessionClass
  readonly source: AttentionSource
  readonly updatedAt: string
}

/**
 * The extension key carrying the record (string JSON). The same key the
 * archive channel's identity table reads off `session.query` rows — the
 * business layer owns the key name on both sides (no cross-package import).
 */
export const ATTENTION_EXTENSION_KEY = 'attention'

/** Sources that count as written by this plugin; anything else reads back as `startup`. */
const ATTENTION_SOURCES: readonly AttentionSource[] = ['startup', 'dispatch', 'first-message']

/** Serialize one record into its extension value. */
export function serializeAttentionRecord(record: AttentionRecord): string {
  return JSON.stringify({ class: record.class, source: record.source, updatedAt: record.updatedAt })
}

/**
 * Tolerant deserialize of one `extensions.attention` value: a malformed or
 * foreign value reads as `undefined` (no record), so the caller re-declares
 * the Session under the fail-toward-protection default — the same per-row
 * stance the old ledger document had for malformed rows.
 * @param raw - the extension value.
 * @returns the record, or undefined when the value is not one.
 */
export function deserializeAttentionRecord(raw: string): AttentionRecord | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const row = parsed as { class?: unknown; source?: unknown; updatedAt?: unknown }
  // The legacy two-value `bot` spelling normalizes to `bot-worker` (the
  // migration writes normalized rows, but a hand-written value may not).
  const rowClass: SessionClass | 'bot' | undefined =
    row.class === 'human' || row.class === 'bot-boss' || row.class === 'bot-worker' || row.class === 'bot' ? row.class : undefined
  if (rowClass === undefined) return undefined
  const source: AttentionSource = ATTENTION_SOURCES.includes(row.source as AttentionSource)
    ? row.source as AttentionSource
    : 'startup'
  return {
    class: rowClass === 'bot' ? 'bot-worker' : rowClass,
    source,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
  }
}

/**
 * Structural workspace-registry surface the ledger consumes, so the package
 * stays decoupled from the registry package's version (same convention as
 * `DispatchSessionApi`). Ids are plain strings here; the real registry's
 * branded `SessionId` satisfies every member bivariantly.
 *
 * Only membership is read: the pin verbs left with the retired default-pin
 * leg (session-attention-ext-1228).
 */
export interface AttentionRegistry {
  /** All active Workspaces (only `sessionIds` is read). */
  list(): readonly { readonly sessionIds: readonly string[] }[]
  /** Registry-global archive set (an archived Session is never re-classified). */
  readonly archivedSessionIds: readonly string[]
}

/**
 * The per-Session storage port the ledger reads and writes through.
 * Production = {@link createExtensionAttentionStore} (session.query rows in,
 * `sessionController.updateExtensions` out); tests inject an in-memory map.
 */
export interface AttentionStore {
  /**
   * Read the records of the requested ids in one batch.
   * @param ids - canonical session ids.
   * @returns id → record for every requested id that carries one (a missing
   *   entry = no record), or `null` when the face is unreadable — the
   *   caller must NOT treat that as "no records" and re-classify.
   */
  read(ids: readonly string[]): Promise<ReadonlyMap<string, AttentionRecord> | null>
  /**
   * Persist one Session's record (merge-write of the `attention` key only).
   * @throws when the host port is absent or the write rejects.
   */
  write(sessionId: string, record: AttentionRecord): Promise<void>
}

/** The host faces the production store consumes (structural, like `DispatchSessionApi`). */
export interface AttentionStoreFaces {
  /** Loopback origin of this host; `undefined`/blank before listen = reads unavailable. */
  getOrigin(): string | undefined
  /** The harness merge-write port (`sessionController.updateExtensions`). */
  updateExtensions(request: {
    readonly sessionId: string
    readonly extensions: Record<string, string>
  }): unknown | Promise<unknown>
}

/**
 * `?ids=` accepts at most this many entries per request (harness
 * `SESSION_QUERY_IDS_MAX`); the store chunks its batches to match. A
 * smaller harness cap would answer 400 → the read folds to `null`
 * (unreadable) rather than silently returning a partial table.
 */
const SESSION_QUERY_IDS_MAX = 64

/** Options for {@link createExtensionAttentionStore}. */
export interface AttentionStoreOptions {
  /** Fetch seam for the row reads (test injection). */
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

/**
 * The production store: batch row reads over the loopback
 * `session.query` face, writes through `sessionController.updateExtensions`.
 * @param faces - host faces resolved once at construction.
 * @param options - test seams.
 * @returns the store the AttentionLedger runs on.
 */
export function createExtensionAttentionStore(
  faces: AttentionStoreFaces,
  options: AttentionStoreOptions = {},
): AttentionStore {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 5_000
  return {
    async read(ids: readonly string[]): Promise<ReadonlyMap<string, AttentionRecord> | null> {
      const wanted = [...new Set(ids.map((id) => canonicalSessionId(id)))]
      if (wanted.length === 0) return new Map()
      const origin = faces.getOrigin()
      if (origin === undefined || origin.trim() === '') return null
      const out = new Map<string, AttentionRecord>()
      for (let index = 0; index < wanted.length; index += SESSION_QUERY_IDS_MAX) {
        const chunk = wanted.slice(index, index + SESSION_QUERY_IDS_MAX)
        let response: Response
        try {
          response = await fetchImpl(
            `${origin}/api/session.query?ids=${encodeURIComponent(chunk.join(','))}`,
            { signal: AbortSignal.timeout(timeoutMs) },
          )
        } catch {
          return null
        }
        if (!response.ok) return null
        const body = await response.json().catch(() => undefined) as { ok?: unknown; rows?: unknown } | undefined
        if (body === undefined || body.ok !== true || !Array.isArray(body.rows)) return null
        for (const raw of body.rows) {
          if (typeof raw !== 'object' || raw === null) continue
          const row = raw as { id?: unknown; extensions?: unknown }
          if (typeof row.id !== 'string' || row.id === '') continue
          if (typeof row.extensions !== 'object' || row.extensions === null || Array.isArray(row.extensions)) continue
          const value = (row.extensions as Record<string, unknown>)[ATTENTION_EXTENSION_KEY]
          if (typeof value !== 'string') continue
          const record = deserializeAttentionRecord(value)
          if (record !== undefined) out.set(canonicalSessionId(row.id), record)
        }
      }
      return out
    },

    async write(sessionId: string, record: AttentionRecord): Promise<void> {
      const updateExtensions = faces.updateExtensions
      if (typeof updateExtensions !== 'function') {
        throw new Error('attention: host exposes no sessionController.updateExtensions (the extension write port)')
      }
      await updateExtensions({
        sessionId,
        extensions: { [ATTENTION_EXTENSION_KEY]: serializeAttentionRecord(record) },
      })
    },
  }
}

/** Options for the ledger. */
export interface AttentionLedgerOptions {
  readonly registry: AttentionRegistry
  /** Per-Session storage (extension area in production). */
  readonly store: AttentionStore
  /** Clock seam for `updatedAt` (test injection). */
  readonly now?: () => string
  /**
   * Fires after a record write lands (sessionclass-summary-channel-1127): the
   * projection seam that mirrors the persisted class onto the Session's own
   * log. Called only when a write actually happened, with the id the
   * workspace lists and the class just written; the callback runs fail-open —
   * a throwing seam never fails the write that preceded it.
   */
  readonly onClassSettled?: (sessionId: string, sessionClass: SessionClass) => void
}

/**
 * Per-Session attention ledger. Every operation runs on one internal chain
 * (read, then write), so the startup pass, dispatch declarations, and
 * first-message hooks can all fire without interleaving a read-modify-write.
 * Membership is re-read from the registry on every operation: only Sessions
 * listed in some workspace and not archived are ever classified — subagent
 * children, side threads, and forks never join a workspace list, so they
 * stay out of the record set by construction.
 */
export class AttentionLedger {
  private readonly registry: AttentionRegistry
  private readonly store: AttentionStore
  private readonly now: () => string
  private readonly onClassSettled: ((sessionId: string, sessionClass: SessionClass) => void) | undefined
  private chain: Promise<unknown> = Promise.resolve()

  constructor(options: AttentionLedgerOptions) {
    this.registry = options.registry
    this.store = options.store
    this.now = options.now ?? (() => new Date().toISOString())
    this.onClassSettled = options.onClassSettled
  }

  /** Push one freshly persisted class at the projection seam (fail-open). */
  private settled(sessionId: string, sessionClass: SessionClass): void {
    try {
      this.onClassSettled?.(sessionId, sessionClass)
    } catch {
      // The write already landed; a broken seam must not fail it.
    }
  }

  /** Run one operation exclusively behind the chain (the previous step's failure never wedges the next). */
  private tx<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.chain.then(operation)
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Canonical id -> the id as the workspace lists it, for every current,
   * non-archived member. Writes use the listed spelling (the row id the
   * workspace and the client match on); reads and record keys stay
   * canonical, so either spelling resolves to one record.
   */
  private members(): Map<string, string> {
    const archived = new Set(this.registry.archivedSessionIds.map(canonicalSessionId))
    const members = new Map<string, string>()
    for (const workspace of this.registry.list()) {
      for (const id of workspace.sessionIds) {
        const canonical = canonicalSessionId(String(id))
        if (archived.has(canonical)) continue
        if (!members.has(canonical)) members.set(canonical, String(id))
      }
    }
    return members
  }

  /**
   * 存量腿 (session-attention-ext-1228): fold the retired device-level
   * account's live-member records into their Sessions' extension area, then
   * rename the file out of service — see `./legacy-attention.ts` for the
   * exact contract (members only, fresher records win, no silent partial).
   * Runs ON the ledger chain, so it never races a declare/first-message
   * settle for the same Session.
   * @param legacyPath - the retired account's path (`defaultLegacyAttentionPath`).
   * @returns the migration outcome for logging and tests.
   */
  migrateLegacy(legacyPath: string): Promise<LegacyMigrationResult> {
    return this.tx(() => migrateLegacyAttention({
      legacyPath,
      store: this.store,
      members: this.members(),
    }))
  }

  /**
   * Persist one classification and push it at the projection seam.
   * @param listed - the id spelling the workspace lists (write target).
   */
  private async settle(listed: string, sessionClass: SessionClass, source: AttentionSource): Promise<void> {
    const record: AttentionRecord = { class: sessionClass, source, updatedAt: this.now() }
    await this.store.write(listed, record)
    this.settled(listed, sessionClass)
  }

  /**
   * Startup pass: classify every current workspace member that predates the
   * record as `human` (one write each). Members already carrying a record
   * are untouched. An unreadable row face skips the whole pass with a loud
   * warning instead of re-classifying — a transient read failure must never
   * clobber a stored `bot-worker` into `human` (fail toward the record).
   * @returns resolution after the pass (a write failure rejects; callers fail open).
   */
  startupPass(): Promise<void> {
    return this.tx(async () => {
      const members = this.members()
      if (members.size === 0) return
      const table = await this.store.read([...members.keys()])
      if (table === null) {
        console.warn(`[session-attention] startup pass skipped: extension face unreadable (${String(members.size)} members)`)
        return
      }
      for (const [canonical, listed] of members) {
        if (table.has(canonical)) continue
        // oxlint-disable-next-line eslint/no-await-in-loop -- the chain serializes the pass: one Session's write at a time.
        await this.settle(listed, 'human', 'startup')
      }
    })
  }

  /**
   * Dispatch declaration: record the declared class for a freshly created
   * Session. Always called before the first prompt is queued, so a
   * bot-declared Session can never lose a first-message race against its
   * own classification: a missing record is written, a record carrying a
   * different class is overwritten by the declaration (the declaration is
   * the freshest fact), and an identical record costs no write.
   * @param sessionId - id as created by the Host session service.
   * @param sessionClass - the dispatcher's declared class.
   * @returns resolution after the record is persisted (a store failure rejects).
   */
  declare(sessionId: string, sessionClass: SessionClass): Promise<void> {
    return this.tx(async () => {
      const canonical = canonicalSessionId(sessionId)
      const listed = this.members().get(canonical) ?? sessionId
      const table = await this.store.read([canonical])
      // A declaration targets the Session this call just created: an
      // unreadable read still writes (the old file ledger behaved the same
      // way — an unreadable document read as an empty table).
      const current = table?.get(canonical)
      if (current !== undefined && current.class === sessionClass) return
      await this.settle(listed, sessionClass, 'dispatch')
    })
  }

  /**
   * Read face for `GET /api/session-dispatch/attention` (hover-sessionclass-1121):
   * the canonical id → class map for every current member that carries a
   * record, served through the same chain (a startup pass still in flight
   * answers after it settles). Read-only, one batch row read per call; an
   * unreadable face answers an empty map (the projection fold already
   * carries every settled class, so the diagnostic face degrades instead of
   * failing).
   * @returns resolution after the table is read.
   */
  classes(): Promise<Record<string, SessionClass>> {
    return this.tx(async () => {
      const members = this.members()
      if (members.size === 0) return {}
      const table = await this.store.read([...members.keys()])
      if (table === null) {
        console.warn('[session-attention] classes read skipped: extension face unreadable')
        return {}
      }
      const classes: Record<string, SessionClass> = {}
      for (const [id, record] of table) classes[id] = record.class
      return classes
    })
  }

  /**
   * First real user message: give an undeclared workspace member the
   * `human` default. Membership gates this path — subagent children emit
   * user messages too but are not workspace members, so they are never
   * recorded. A member that already carries a record keeps it, and an
   * unreadable read skips with a warning rather than clobbering.
   * @param sessionId - id as reported by the session event stream.
   * @returns resolution after the check (rejections surface store failures; callers fail open).
   */
  ensureFirstMessage(sessionId: string): Promise<void> {
    return this.tx(async () => {
      const canonical = canonicalSessionId(sessionId)
      const listed = this.members().get(canonical)
      if (listed === undefined) return
      const table = await this.store.read([canonical])
      if (table === null) {
        console.warn(`[session-attention] first-message classification skipped: extension face unreadable session=${canonical}`)
        return
      }
      if (table.has(canonical)) return
      await this.settle(listed, 'human', 'first-message')
    })
  }
}
