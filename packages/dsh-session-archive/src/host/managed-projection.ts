/**
 * The `managed` session projection (managed-inventory-1130 分期②, 缝实测 =
 * 「插件贡献字段」): the effective 托管档 — `{mode, source, sessionType}` —
 * folded from plugin records so `session/list` carries it with every row.
 * This is the data channel the row face reads instead of the retired
 * per-row side-channel POST (session-row-redesign-1202 §七 face② retired the
 * row toggle; the read leg in `managed.ts` stays only as a documented
 * fallback).
 *
 * Fold inputs (all record faces, pure + synchronous, zero I/O in the list
 * path — same doctrine as `seal-projection`):
 *   · `plugin:session-archive/managed` — OUR override record, appended by
 *     {@link ManagedProjection.syncById} on every true flip (and backfilled
 *     once per boot over the legacy `managed.json` entries);
 *   · `plugin:dsh-task-fsm/freeze` — the freeze gear (string face mirrored
 *     from dsh-session-freeze `freeze-side.ts`, which mirrors the dispatch
 *     attention record the same way: no cross-package import);
 *   · `plugin:session-dispatch/attention` — the triclass behind the
 *     session-type default.
 * The derivation itself is `managed-store.ts` `defaultManagedMode` — one
 * source with the gate, never a second copy.
 *
 * Known display/gate divergence (documented, 分期② 随注): the gate resolves
 * an UNREADABLE freeze mirror as fail-closed non-managed, a state a pure
 * fold cannot observe (it only sees records). The projection therefore
 * reports the record-face truth; the archive gate keeps the file-mirror
 * fail-closed stance and remains the authority.
 *
 * Key lifecycle: registered while the archive surface is mounted
 * (soft-inject through `ctx.inject(['sessionProjections'])`, the seal-state
 * shape); no registry → no key → the client renders its absent-key
 * fallback (the `sessionClass` absent convention). Summary ride is the
 * registry default (`wire.summary` true), so no harness change carries it.
 * @module @linxin666/dsh-session-archive/host/managed-projection
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  pluginRecordOf,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { IdentityClass } from './identity.ts'
import { defaultManagedMode, type ManagedMode } from './managed-store.ts'
import { canonicalSessionId } from './session-files.ts'
/** Our own record: the per-session override as the write face settled it (`null` = cleared). */
export const MANAGED_RECORD = 'plugin:session-archive/managed'
/** The freeze plugin's record type (string face mirrored from dsh-session-freeze `freeze-side.ts`). */
const FREEZE_RECORD = 'plugin:dsh-task-fsm/freeze'
/** The dispatch plugin's attention record (string face mirrored from dsh-session-dispatch `class-projection.ts`). */
const CLASS_RECORD = 'plugin:session-dispatch/attention'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Latest 托管档 override; appended by this plugin, folded by the `managed` projection. */
    'plugin:session-archive/managed': { readonly override: ManagedMode | null }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * The effective 托管档 folded from the three record faces above:
     * `{mode, source, sessionType}` — always defined while the key mounts
     * (absent only when the plugin is not mounted or the row's checkpoint
     * predates the key, the `sessionClass` absent convention). Rides Session
     * summaries (`wire.summary` default true) so `session/list` serves it on
     * the same channel as the session id.
     */
    managed: ManagedProjectionValue
  }
  interface SessionProjectionStateMap {
    /** Host fold state for `managed`: the three record dims. */
    managed: ManagedProjectionState
  }
}

/** The triclass vocabulary (same three spellings as `IdentityClass`). */
const classSchema = z.enum(['human', 'bot-boss', 'bot-worker'])
/** The two effective modes. */
const modeSchema = z.enum(['managed', 'non-managed'])
/** The stored freeze gear vocabulary (§6.4 三态). */
const controlSchema = z.enum(['auto', 'human-freeze', 'human-thaw'])

/** One `managed` record payload; a malformed payload never enters the fold. */
const managedRecordSchema = z.object({ override: modeSchema.nullable() })
/** One freeze record payload — only the gear dim is read (extra keys strip). */
const freezeRecordSchema = z.object({ freezeControl: controlSchema.nullable() })
/** One attention record payload — only the class dim is read. */
const classRecordSchema = z.object({ class: classSchema })

/**
 * Fold state = the three record dims, all always present (exactOptionalPropertyTypes:
 * no optional-with-undefined props). `override: null` = no override record
 * yet (the derivation is in force); `control: null` = NO stored gear — the
 * record face's "absent from `readFreezeControls`" case, ⚠️ NOT the
 * file-mirror's unreadable-null (a pure fold cannot observe that state;
 * see the module header's divergence note); `klass: null` = no class record
 * yet (human default).
 */
const stateSchema = z.object({
  override: modeSchema.nullable(),
  control: controlSchema.nullable(),
  klass: classSchema.nullable(),
})

/** Type of {@link sessionManagedProjection}'s fold state. */
export type ManagedProjectionState = z.infer<typeof stateSchema>

/** The wire value: the effective 托管档 a row carries (contract `ManagedStateRow` minus `id`). */
const viewSchema = z.object({
  mode: modeSchema,
  source: z.enum(['override', 'default']),
  sessionType: classSchema,
})

/** Type of the wire value (see {@link sessionManagedProjection}). */
export type ManagedProjectionValue = z.infer<typeof viewSchema>

/**
 * Derive the effective reading from the fold dims — the SAME rules the gate
 * resolves with (`resolveManaged` / `defaultManagedMode`): an override wins
 * outright, otherwise the freeze gear, otherwise the session-class default
 * (unrecorded = human → non-managed).
 * @param state - one fold state.
 * @returns the wire value.
 */
export function deriveManaged(state: ManagedProjectionState): ManagedProjectionValue {
  const sessionType: IdentityClass = state.klass ?? 'human'
  if (state.override !== null) {
    return { mode: state.override, source: 'override', sessionType }
  }
  // `control: null` maps to the derivation's "no stored gear" leg (undefined)
  // — the fold's null is the ABSENT case, never the mirror's unreadable case.
  return { mode: defaultManagedMode(state.klass ?? undefined, state.control ?? undefined), source: 'default', sessionType }
}

/**
 * View memo keyed by state identity: the contract wants a stable reference
 * when the visible value did not change, and the registry's drive gates
 * publication on `Object.is` — deriving once per state keeps both honest.
 * A WeakMap costs nothing on the list path and never retains a state.
 */
const viewMemo = new WeakMap<ManagedProjectionState, ManagedProjectionValue>()

/**
 * The projection definition: dims init, three-source record fold, derived
 * view. Unrelated events return the SAME state reference (zero downstream
 * publication), mirroring the seal/class folds.
 */
export const sessionManagedProjection: SessionManagedProjectionDefinition = {
  key: 'managed',
  stateVersion: 1,
  stateSchema,
  init: () => ({ override: null, control: null, klass: null }),
  apply: (state, event) => {
    const record = pluginRecordOf(event)
    if (record === undefined || record === null) return state
    if (record.type === MANAGED_RECORD) {
      // A malformed or newer record is skipped; throwing here would fail
      // every later read of this Session (same stance as the seal fold).
      const parsed = managedRecordSchema.safeParse(record.data)
      if (!parsed.success) return state
      return state.override === parsed.data.override ? state : { ...state, override: parsed.data.override }
    }
    if (record.type === FREEZE_RECORD) {
      const parsed = freezeRecordSchema.safeParse(record.data)
      if (!parsed.success) return state
      // `freezeControl: null` (never set) = NO stored gear, kept as the
      // record face's own null (deriveManaged maps it to the class leg).
      return state.control === parsed.data.freezeControl ? state : { ...state, control: parsed.data.freezeControl }
    }
    if (record.type === CLASS_RECORD) {
      const parsed = classRecordSchema.safeParse(record.data)
      if (!parsed.success) return state
      return state.klass === parsed.data.class ? state : { ...state, klass: parsed.data.class }
    }
    return state
  },
  wire: {
    viewSchema,
    view: (state) => {
      const hit = viewMemo.get(state)
      if (hit !== undefined) return hit
      const value = deriveManaged(state)
      viewMemo.set(state, value)
      return value
    },
  },
}

/**
 * The definition type with `wire` required: `register`'s client-visible
 * overload takes `Omit<..., 'wire'> & { wire: NonNullable<...> }` — the same
 * derivation seal/class/freeze use for their units.
 */
export type SessionManagedProjectionDefinition =
  Omit<ProjectionDefinition<'managed', ManagedProjectionState>, 'wire'>
  & { wire: NonNullable<ProjectionDefinition<'managed', ManagedProjectionState>['wire']> }

/** The Host's public `append` behind one structural cast (cross-copy seam, class-projection's shape). */
interface CrossCopyAppendable {
  append(
    type: string,
    data: unknown,
    opts?: { readonly ignorable: true },
  ): { readonly ignorable?: true } | undefined
}

/** One stored session's detached metadata (only `header` is read). */
interface PersistenceFace {
  stat(id: string): Promise<{ readonly header: SessionHeader } | undefined>
  open(id: string, access: 'read' | 'write'): Promise<PersistenceHandleFace>
}

/** One stored session's handle the cold write rides. */
interface PersistenceHandleFace {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  read(): Promise<{ readonly events: readonly SessionEvent[] }>
  append(events: readonly SessionEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

/** The persisted projection-cache face (fast path + checkpoint refresh). */
interface ProjectionCacheFace {
  cachedSnapshot(header: SessionHeader, keys?: readonly string[]): { readonly values: Partial<Record<string, unknown>> } | undefined
  coldSnapshot(header: SessionHeader, inheritedEventCount: SessionLogOffset, events: readonly SessionEvent[]): unknown
}

/** Structural port of the Host's `sessionWriteLane` service (single-writer serialization). */
interface WriteLaneFace {
  withSessionWrite<T>(
    sessionId: string,
    ops: {
      live(session: Session): T | Promise<T>
      cold(open: (access?: 'read' | 'write') => Promise<PersistenceHandleFace>): Promise<T>
    },
  ): Promise<T>
}

/** The session store face used to tell a live Session from a cold one. */
interface SessionStoreFace {
  get?(id: string): Session | undefined
}

/** Read one record's override from a folded payload; malformed payloads read as absent. */
function recordOverride(data: unknown): ManagedMode | null | undefined {
  const parsed = managedRecordSchema.safeParse(data)
  return parsed.success ? parsed.data.override : undefined
}

/** The durable envelope for one override (mirrors the writer's committed shape). */
function managedRecord(override: ManagedMode | null, seq: number): SessionEvent {
  return {
    type: MANAGED_RECORD,
    seq: SessionSeq(seq),
    time: Date.now(),
    data: { override },
    ignorable: true,
  } as unknown as SessionEvent
}

/** One error's message for a warn line (mirroring the route layer's truncation). */
function errorDetail(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.slice(0, 300)
}

/** Cross-copy append with the ignorable stamp check (class-projection's stance). */
function appendManagedViaHost(session: Session, override: ManagedMode | null): void {
  const event = (session as unknown as CrossCopyAppendable).append(MANAGED_RECORD, { override }, { ignorable: true })
  if (event?.ignorable !== true) {
    throw new Error('host append did not stamp the ignorable marker (pre-LogIntent host copy?)')
  }
}

/**
 * Cold path for one stored Session: stat → checkpoint fast-path skip →
 * write-open append (only when the record is missing) → cold refold that
 * refreshes the checkpoint (absent keys never cue the controller's cold
 * repair, so this write-back is what makes the value listable at all).
 * @param persistence - the detached-metadata face (stat → header).
 * @param cache - the persisted checkpoint face (fast path + write-back).
 * @param id - the canonical session id.
 * @param override - the target override (`null` = cleared).
 * @param open - the write-open handle from the single-writer lane.
 * @returns resolves once the record (and checkpoint) answer the target.
 */
async function coldSync(
  persistence: PersistenceFace,
  cache: ProjectionCacheFace,
  id: string,
  override: ManagedMode | null,
  open: (access?: 'read' | 'write') => Promise<PersistenceHandleFace>,
): Promise<void> {
  const snapshot = await persistence.stat(id)
  // Never materialized / already gone (janitor): nothing to fold.
  if (snapshot === undefined) return
  const header = snapshot.header
  // Zero-I/O fast path: a checkpoint that already carries this override.
  const served = cache.cachedSnapshot(header, ['managed'])
  if (served !== undefined) {
    const folded = served.values.managed
    const current = typeof folded === 'object' && folded !== null ? (folded as ManagedProjectionValue) : undefined
    const matches = override === null
      ? current !== undefined && current.source === 'default'
      : current !== undefined && current.source === 'override' && current.mode === override
    if (matches) return
  }
  const handle = await open('write')
  try {
    const { events } = await handle.read()
    let complete: readonly SessionEvent[] = events
    const hasRecord = events.some((event) => recordOverride(pluginRecordOf(event)?.data) === override)
    if (!hasRecord) {
      const tail = events.length > 0 ? events[events.length - 1].seq + 1 : 0
      const envelope = managedRecord(override, tail)
      await handle.append([envelope])
      // Durability before the checkpoint: the cache may lag the log, never lead it.
      await handle.flush()
      complete = [...events, envelope]
    }
    cache.coldSnapshot(header, handle.inheritedEventCount, complete)
  } finally {
    await handle.close()
  }
}

/** The public face of one mount (lifecycle rides the archive service, seal-state's shape). */
export interface ManagedProjection {
  /** Arm the registration fiber; resolves once the fold is mounted (or the mount failed). */
  mount(): Promise<void>
  /**
   * Append one session's override record: live append when the store holds
   * the Session, otherwise the serialized cold write; no write surface or a
   * failed append warns loudly and is healed by the next boot's backfill —
   * ⛔ no retry timers (availability four questions: zero new timers).
   */
  syncById(sessionId: string, override: ManagedMode | null): void
  /** Mirror every legacy `managed.json` override into its Session log (one boot read, class-projection's backfill shape). */
  backfill(entries: Readonly<Record<string, ManagedMode>>): Promise<void>
  /** Release the injection fiber and the registration (idempotent). */
  dispose(): void
}

/**
 * Create the projection face for one archive mount.
 * @param ctx - the plugin context (soft `sessionProjections` inject + service probes).
 * @returns the face; call `mount` once, `dispose` from the service's stop.
 */
export function createManagedProjection(ctx: Context): ManagedProjection {
  /** The injection fiber: disposing it runs the inject callback's cleanup. */
  let disposeInjection: { dispose(): unknown } | undefined
  /** The registry's registration disposer; invoked by the shared teardown. */
  let disposeProjection: (() => void) | undefined
  /** The live registry while injected (dedupe reads through the wire `snapshot` face). */
  let registry: {
    snapshot(session: Session, keys: readonly string[]): { readonly values: Partial<Record<string, unknown>> }
  } | undefined
  let resolveMounted: (() => void) | undefined
  const mounted = new Promise<void>((resolve) => {
    resolveMounted = resolve
  })
  let disposed = false

  /** Disarm the registration; idempotent, shared by the inject cleanup and dispose. */
  const teardown = (): void => {
    registry = undefined
    const dispose = disposeProjection
    disposeProjection = undefined
    if (dispose !== undefined) {
      try {
        dispose()
      } catch {
        // Its fiber may already be gone during shutdown.
      }
    }
  }

  const probe = (name: string): unknown => {
    try {
      return (ctx as unknown as { get(name: string): unknown }).get(name)
    } catch {
      return undefined
    }
  }

  const store = (): SessionStoreFace | undefined => {
    const service = probe('sessions')
    return typeof service === 'object' && service !== null && typeof (service as SessionStoreFace).get === 'function'
      ? service as SessionStoreFace
      : undefined
  }

  const writeLane = (): WriteLaneFace | undefined => {
    const service = probe('sessionWriteLane')
    return typeof service === 'object' && service !== null && typeof (service as WriteLaneFace).withSessionWrite === 'function'
      ? service as WriteLaneFace
      : undefined
  }

  /**
   * Whether the fold already carries this override (dedupe, read through the
   * non-deprecated `snapshot` face): an override target matches an
   * `override`-sourced wire reading of the same mode; a null target needs no
   * record unless an override is currently folded.
   * @param session - the live Session to read the fold through.
   * @param override - the target override.
   * @returns true when appending would change nothing.
   */
  const alreadyFolded = (session: Session, override: ManagedMode | null): boolean => {
    if (registry === undefined) return false
    try {
      const { values } = registry.snapshot(session, ['managed'])
      const folded = values.managed
      if (typeof folded !== 'object' || folded === null) return false
      const current = folded as ManagedProjectionValue
      return override === null
        ? current.source === 'default'
        : current.source === 'override' && current.mode === override
    } catch {
      // A fold the registry cannot materialize yet: append anyway; the fold
      // re-reads the log when the Host next prepares the Session.
      return false
    }
  }

  /** Dedupe, then the cross-copy append; throws on rejection (caller warns). */
  const applyLive = (session: Session, override: ManagedMode | null): void => {
    if (alreadyFolded(session, override)) return
    appendManagedViaHost(session, override)
  }

  return {
    mount(): Promise<void> {
      try {
        disposeInjection = ctx.inject(['sessionProjections'], (projectionCtx) => {
          try {
            // Disposer form: the installed package types register this way, and
            // the Host's module table answers the same call (legacy-compatible).
            disposeProjection = projectionCtx.sessionProjections.register(sessionManagedProjection)
          } catch {
            // Duplicate key from a stale mount: that fold already carries the
            // value, or the key stays absent and the client renders fallback.
            resolveMounted?.()
            return () => { teardown() }
          }
          registry = projectionCtx.sessionProjections as unknown as typeof registry
          resolveMounted?.()
          return () => { teardown() }
        })
        // A context WITHOUT the surface (fixture hosts, service-level
        // contexts): the fiber settles idle — no load ever runs — so the
        // callback's resolve never fires. The fiber settle resolves too, and
        // if the service appears later the callback re-runs (idempotent).
        // Without this leg `await mount()` would hang on every no-surface
        // host, including every existing ArchiveService start() fixture.
        void Promise.resolve(disposeInjection).then(
          () => resolveMounted?.(),
          () => resolveMounted?.(),
        )
      } catch {
        // A service-level fixture context serves no cordis surface (no
        // `inject`): the key simply never mounts — the same "plugin absent"
        // shape the client fails visible on.
        resolveMounted?.()
      }
      return mounted
    },

    syncById(sessionId, override): void {
      if (disposed) return
      const id = canonicalSessionId(sessionId)
      try {
        const face = store()
        const session = face?.get?.(sessionId) ?? face?.get?.(id)
        if (session !== undefined) {
          applyLive(session, override)
          return
        }
        const lane = writeLane()
        if (lane === undefined) {
          // No write surface (fixture host / profile without the lane): the
          // next boot's backfill owns it — loud, never silent.
          console.warn(`[dsh-session-archive] managed projection sync skipped (no session write surface) session=${id} override=${String(override)}`)
          return
        }
        // 单写+串行写: the store probe moves INSIDE the lane, so a Session
        // that goes live mid-wait is synced live instead of failing cold.
        void lane.withSessionWrite(id, {
          live: (liveSession) => {
            applyLive(liveSession, override)
          },
          cold: async (open) => {
            const persistence = probe('sessionPersistence') as PersistenceFace | undefined
            const cache = probe('sessionProjectionCache') as ProjectionCacheFace | undefined
            if (persistence === undefined || cache === undefined) return
            await coldSync(persistence, cache, id, override, open)
          },
        }).catch((error: unknown) => {
          console.warn(`[dsh-session-archive] managed projection sync failed session=${id} override=${String(override)} reason=${errorDetail(error)} — the next boot's backfill owns it`)
        })
      } catch (error) {
        console.warn(`[dsh-session-archive] managed projection sync failed session=${id} override=${String(override)} reason=${errorDetail(error)} — the next boot's backfill owns it`)
      }
    },

    async backfill(entries): Promise<void> {
      if (disposed) return
      const persistence = probe('sessionPersistence') as PersistenceFace | undefined
      const cache = probe('sessionProjectionCache') as ProjectionCacheFace | undefined
      const lane = writeLane()
      if (persistence === undefined || cache === undefined || lane === undefined) return
      const face = store()
      for (const [rawId, value] of Object.entries(entries)) {
        if (disposed) return
        const override = value === 'managed' || value === 'non-managed' ? value : undefined
        if (override === undefined) continue
        const id = canonicalSessionId(rawId)
        try {
          const session = face?.get?.(rawId) ?? face?.get?.(id)
          if (session !== undefined) {
            applyLive(session, override)
            continue
          }
          // One bad Session never stops the pass (fail-open, per-session);
          // the sequential pass IS the design (one Session at a time).
          // oxlint-disable-next-line eslint/no-await-in-loop -- pacing is the point: one cold read+refold, then hand the loop back.
          await lane.withSessionWrite(id, {
            live: (liveSession) => {
              applyLive(liveSession, override)
            },
            cold: (open) => coldSync(persistence, cache, id, override, open),
          })
        } catch (error) {
          // Missing directory, owned handle, unreadable log: never silent.
          console.warn(`[dsh-session-archive] managed projection backfill failed session=${id} override=${override} reason=${errorDetail(error)} — the next boot's backfill owns it`)
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- the pacing yield is the point (see above).
        await new Promise<void>((resolve) => { setImmediate(resolve) })
      }
    },

    dispose(): void {
      disposed = true
      teardown()
      const dispose = disposeInjection
      disposeInjection = undefined
      if (dispose !== undefined) {
        try {
          void dispose.dispose()
        } catch {
          // Its fiber may already be gone during shutdown.
        }
      }
    },
  }
}
