/**
 * Shared freeze-side fixtures (freeze-exit-fsm-1203 分期 3; moved out of the
 * retired task-fsm package's tests in 批4 = fsm-retire-closeout-1219, one
 * copy, seven freeze-side specs reference it here). NOT a spec —
 * vitest only includes `.spec.ts(x)` files under `tests/`, so this module is
 * pure fixture surface shared by the route specs (fake face) and
 * `freeze-side.spec.ts` (fake Host services).
 *
 * Two seams live here:
 *  · {@link makeFakeFreezeSide} — a recording `FreezeSide` for route fixtures
 *    (route specs have no Session store; they assert THROUGH this face plus
 *    the raw ledger file).
 *  · {@link makeFakeHost} — a permissive cordis-shaped ctx whose `inject`
 *    captures the registered projection definitions and whose service probes
 *    serve fake `sessions` / `sessionPersistence` / `sessionProjectionCache`
 *    faces, so `createFreezeSide` runs its real write paths.
 *
 * test-standards-allow: dsh-session-freeze machine-behavior fixture — no user role
 * exists for a loopback route contract (bdd-title would be fiction).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  defaultFreezeControl,
  type FreezeAuditEntry,
  type FreezeControl,
  type FreezeSide,
  type FreezeWriteResult,
  type FrozenState,
} from '../src/host/freeze-side.ts'

/** The three dims a fake face tracks per session id. */
export interface FakeFreezeState {
  control: FreezeControl | null
  frozen: FrozenState | null
}

/** A recording FreezeSide: routes assert through `state` / `*Calls`. */
export interface FakeFreezeSide extends FreezeSide {
  readonly state: Map<string, FakeFreezeState>
  readonly audits: Map<string, FreezeAuditEntry[]>
  readonly setControlCalls: { key: string; control: FreezeControl; actor: string }[]
  readonly setFrozenCalls: { sessionId: string; frozen: FrozenState | null }[]
  readonly freezeCalls: { sessionId: string; reason: string; control?: FreezeControl; actor?: string }[]
  /** 人解单写 (session-write-serialize-1209): every `wake` the route issued. */
  readonly wakeCalls: { sessionId: string; actor: string }[]
  /** Flip to make the NEXT setControl/setFrozen/freeze/wake write fail loud. */
  failNext: string | undefined
}

/**
 * The permissive fake face (reads fail-open like the real one, writes always
 * land in memory). `controlOf` applies the single-source 分档 default exactly
 * like `defaultFreezeControl(undefined)` → `human` (row-perm-triaxis-1221
 * 二值: 托管 auto / 非托管 human).
 * @returns a fresh fake (one per fixture).
 */
export function makeFakeFreezeSide(): FakeFreezeSide {
  const state = new Map<string, FakeFreezeState>()
  const audits = new Map<string, FreezeAuditEntry[]>()
  const setControlCalls: { key: string; control: FreezeControl; actor: string }[] = []
  const setFrozenCalls: { sessionId: string; frozen: FrozenState | null }[] = []
  const freezeCalls: { sessionId: string; reason: string; control?: FreezeControl; actor?: string }[] = []
  const wakeCalls: { sessionId: string; actor: string }[] = []
  const holder = { failNext: undefined as string | undefined }

  const entry = (sessionId: string): FakeFreezeState =>
    state.get(sessionId) ?? { control: null, frozen: null }

  const side: FakeFreezeSide = {
    state,
    audits,
    setControlCalls,
    setFrozenCalls,
    freezeCalls,
    wakeCalls,
    get failNext() { return holder.failNext },
    set failNext(value: string | undefined) { holder.failNext = value },
    async mount() { /* fixture context serves no cordis surface */ },
    async whenWriteSurface() { return true /* permissive face: this fixture always serves a write surface */ },
    async backfill() { /* fixtures seed `state` directly */ },
    async setControl(key, control, actor): Promise<FreezeWriteResult> {
      setControlCalls.push({ key, control, actor })
      if (holder.failNext !== undefined) {
        const reason = holder.failNext
        holder.failNext = undefined
        return { ok: false, reason }
      }
      const current = entry(key)
      if (current.control !== control) {
        const from = current.control ?? 'auto'
        const audit = [...(audits.get(key) ?? []), { who: actor, when: new Date().toISOString(), from, to: control }]
        audits.set(key, audit.length > 100 ? audit.slice(-100) : audit)
        state.set(key, { ...current, control })
      }
      return { ok: true, changed: current.control !== control }
    },
    async setFrozen(sessionId, frozen): Promise<FreezeWriteResult> {
      setFrozenCalls.push({ sessionId, frozen })
      if (holder.failNext !== undefined) {
        const reason = holder.failNext
        holder.failNext = undefined
        return { ok: false, reason }
      }
      const current = entry(sessionId)
      const changed = JSON.stringify(current.frozen) !== JSON.stringify(frozen)
      if (changed) state.set(sessionId, { ...current, frozen })
      return { ok: true, changed }
    },
    async freeze(sessionId, reason, control, actor): Promise<FreezeWriteResult> {
      freezeCalls.push({ sessionId, reason, control, actor })
      if (holder.failNext !== undefined) {
        const reason2 = holder.failNext
        holder.failNext = undefined
        return { ok: false, reason: reason2 }
      }
      const current = entry(sessionId)
      // Phase A (freeze-out-fsm-1216): 与真身同形 —— 冻结态盖来源 actor（by），
      // 唤醒腿的 by 来源问按真身形状走（机冻 mem-reclaim / 人冻 web-ui 等）。
      const next: FakeFreezeState = { ...current, frozen: { mode: 'frozen', reason, by: actor ?? 'web-ui' } }
      if (control !== undefined && current.control !== control) {
        const from = current.control ?? 'auto'
        const audit = [...(audits.get(sessionId) ?? []), { who: actor ?? 'web-ui', when: new Date().toISOString(), from, to: control }]
        audits.set(sessionId, audit.length > 100 ? audit.slice(-100) : audit)
        next.control = control
      }
      state.set(sessionId, next)
      return { ok: true, changed: true }
    },
    // 人解单写 (session-write-serialize-1209): 与 freeze 对称 —— 一记同落
    // frozen→null + control='human' + 审计 (row-perm-triaxis-1221 二值: 落面
    // 归一 human, 与真身 wake 写面同形).
    async wake(sessionId, actor): Promise<FreezeWriteResult> {
      const who = actor ?? 'web-ui' // 接口 actor 可选（真身带缺省）, 与 freeze 同口径
      wakeCalls.push({ sessionId, actor: who })
      if (holder.failNext !== undefined) {
        const reason = holder.failNext
        holder.failNext = undefined
        return { ok: false, reason }
      }
      const current = entry(sessionId)
      let changed = false
      const next: FakeFreezeState = { ...current }
      if (current.frozen !== null) {
        next.frozen = null
        changed = true
      }
      if (current.control !== 'human') {
        const from = current.control ?? 'auto'
        const audit = [...(audits.get(sessionId) ?? []), { who, when: new Date().toISOString(), from, to: 'human' as const }]
        audits.set(sessionId, audit.length > 100 ? audit.slice(-100) : audit)
        next.control = 'human'
        changed = true
      }
      if (changed) state.set(sessionId, next)
      return { ok: true, changed }
    },
    controlOf(sessionId): FreezeControl {
      return entry(sessionId).control ?? defaultFreezeControl(undefined)
    },
    frozenOf(sessionId): FrozenState | null {
      return entry(sessionId).frozen
    },
    frozenIds(): Set<string> {
      const out = new Set<string>()
      for (const [id, value] of state) if (value.frozen !== null) out.add(id)
      return out
    },
    auditOf(sessionId): readonly FreezeAuditEntry[] {
      return audits.get(sessionId) ?? []
    },
    dispose() { /* nothing to release */ },
  }
  return side
}

/** One fake live Session: `append` stamps `ignorable` like the Host runtime. */
export interface FakeSession {
  readonly id: string
  readonly appended: { type: string; data: unknown }[]
  append(type: string, data: unknown, opts?: { readonly ignorable: true }): { readonly ignorable?: true } | undefined
}

/** A stored-session snapshot face entry. */
interface FakeStored {
  header: SessionHeader
  events: SessionEvent[]
}

/** The captured registration + service surface of {@link makeFakeHost}. */
export interface FakeHost {
  ctx: Context
  /** Definitions handed to `sessionProjections.register`, in order. */
  readonly registered: { key: string }[]
  /** Live sessions by id (`sessions.get`). */
  readonly live: Map<string, FakeSession>
  /** Stored sessions by id (persistence stat/open/list). */
  readonly stored: Map<string, FakeStored>
  /** Checkpoint values per session id served by `cachedSnapshot`. */
  readonly checkpoints: Map<string, Record<string, unknown>>
  /** Every `coldSnapshot` write-back, for assertions. */
  readonly coldWrites: { id: string; events: readonly SessionEvent[] }[]
  /** Ids whose `persistence.stat` throws (half-failure migration fixtures). */
  readonly failingStat: Set<string>
  /** When true, `sessionProjections` is absent from the ctx (mount fail-open). */
  readonly bare: boolean
}

function headerFor(id: string): SessionHeader {
  // Structural stand-in: only `id` is read by this package's faces.
  return { id } as unknown as SessionHeader
}

/**
 * Options for {@link makeFakeHost}.
 * @property bare - drops the `sessionProjections` service (mount fail-open).
 * @property writeSurface - write-surface timing for the boot-race fixtures
 *   (抢跑复盘 2026-12-04 05:43:13): `'ready'` (default) serves
 *   `sessionPersistence` + `sessionProjectionCache` immediately; a number =
 *   attach after that many ms (slow service-mount shape); `'never'` keeps
 *   them absent (the deadline path — `whenWriteSurface`'s bounded wait and
 *   the loud fail-open report stay the consumers; the legacy-ledger
 *   migration's report retired with 批4).
 */
export interface FakeHostOptions {
  bare?: boolean
  writeSurface?: 'ready' | 'never' | number
}

/**
 * A permissive cordis-shaped ctx for `createFreezeSide`: `get` serves the
 * three fake services, `inject` runs the callback against a fake registry
 * that captures registrations (and can be omitted via `bare` to exercise the
 * plugin-absent mount path).
 * @param options - see {@link FakeHostOptions}.
 * @returns the fake host surface.
 */
export function makeFakeHost(options: FakeHostOptions = {}): FakeHost {
  const registered: { key: string }[] = []
  const live = new Map<string, FakeSession>()
  const stored = new Map<string, FakeStored>()
  const checkpoints = new Map<string, Record<string, unknown>>()
  const coldWrites: { id: string; events: readonly SessionEvent[] }[] = []
  const failingStat = new Set<string>()

  const persistenceFace = {
    async stat(id: string) {
      if (failingStat.has(id)) throw new Error(`stat refused: ${id}`)
      const row = stored.get(id)
      return row === undefined ? undefined : { header: row.header }
    },
    async open(id: string) {
      const row = stored.get(id)
      if (row === undefined) throw new Error(`no stored session: ${id}`)
      return {
        header: row.header,
        inheritedEventCount: 0 as unknown as SessionLogOffset,
        async read() { return { events: [...row.events] } },
        async append(events: readonly SessionEvent[]) { row.events.push(...events) },
        async flush() { /* fixture: append already landed */ },
        async close() { /* fixture: nothing to release */ },
      }
    },
    async list() {
      return [...stored.values()].map((row) => ({ header: row.header }))
    },
  }
  const cacheFace = {
    cachedSnapshot(header: SessionHeader) {
      const values = checkpoints.get(header.id)
      return values === undefined ? undefined : { values }
    },
    coldSnapshot(header: SessionHeader, _floor: SessionLogOffset, events: readonly SessionEvent[]) {
      coldWrites.push({ id: header.id, events })
      // Faithful cut (the real cache's `restore` + write-back): seed from the
      // stored rows, let the log's own freeze/attention records win per dim,
      // resolve the 分档 default at the view, then PERSIST — so a re-run of
      // the boot backfill sees the keys and takes its zero-I/O skip.
      const previous = checkpoints.get(header.id) ?? {}
      let control: unknown = typeof previous.freezeControl === 'string' ? previous.freezeControl : null
      let frozen: unknown = 'frozen' in previous ? previous.frozen ?? null : null
      let sessionClass: unknown = typeof previous.sessionClass === 'string' ? previous.sessionClass : null
      for (const event of events) {
        const { type, data } = event as { type?: unknown; data?: unknown }
        if (typeof type !== 'string' || typeof data !== 'object' || data === null) continue
        if (type === 'plugin:dsh-task-fsm/freeze') {
          const payload = data as { freezeControl?: unknown; frozen?: unknown }
          // 二值 + legacy 归一 (row-perm-triaxis-1221): wire 只落 auto/human,
          // 旧记录拼写 human-freeze/human-thaw 归一到 human (与真身 toControl 同形).
          if (payload.freezeControl === 'auto' || payload.freezeControl === 'human') control = payload.freezeControl
          else if (payload.freezeControl === 'human-freeze' || payload.freezeControl === 'human-thaw') control = 'human'
          if (payload.frozen === null || (typeof payload.frozen === 'object' && payload.frozen !== null)) frozen = payload.frozen
        } else if (type === 'plugin:session-dispatch/attention') {
          const cls = (data as { class?: unknown }).class
          if (cls === 'human' || cls === 'bot-boss' || cls === 'bot-worker') sessionClass = cls
        }
      }
      const values: Record<string, unknown> = {
        ...previous,
        freezeControl: control ?? defaultFreezeControl(sessionClass as Parameters<typeof defaultFreezeControl>[0]),
        frozen: frozen ?? null,
        freezeEnabled: previous.freezeEnabled ?? true,
        ...(sessionClass === null || sessionClass === undefined ? {} : { sessionClass }),
      }
      checkpoints.set(header.id, values)
      return { values }
    },
  }

  const services: Record<string, unknown> = {
    sessions: {
      get: (id: string) => live.get(id),
      list: () => [...live.values()],
    },
  }
  const attachWriteSurface = (): void => {
    services.sessionPersistence = persistenceFace
    services.sessionProjectionCache = cacheFace
    // 单写者门面 fixture (session-write-serialize-1209): mirrors the Host
    // `sessionWriteLane` shape the production probe expects — live-first,
    // cold opens through the attached persistence. Fixtures never race, so
    // the wait/retry leg belongs to the harness lane's own spec, not here.
    services.sessionWriteLane = {
      withSessionWrite: async <T>(
        sessionId: string,
        ops: {
          live(session: unknown): T | Promise<T>
          cold(open: (access?: 'read' | 'write') => Promise<unknown>): Promise<T>
        },
      ): Promise<T> => {
        const liveSession = services['sessions'] === undefined
          ? undefined
          : (services['sessions'] as { get(id: string): unknown }).get(sessionId)
        if (liveSession !== undefined) return await ops.live(liveSession)
        const persistence = services['sessionPersistence'] as { open(id: string, access: 'read' | 'write'): Promise<unknown> } | undefined
        if (persistence === undefined) throw new Error('fixture lane: no sessionPersistence')
        return await ops.cold((access: 'read' | 'write' = 'write') => persistence.open(sessionId, access))
      },
    }
  }
  const timing = options.writeSurface ?? 'ready'
  if (timing === 'ready') attachWriteSurface()
  else if (typeof timing === 'number') setTimeout(attachWriteSurface, timing)
  // 'never' → the two probes stay absent (boot-race deadline fixture).

  const registry = {
    register(definition: { key: string }) {
      // The WHOLE definition is kept (runtime props survive the structural
      // type); wire/apply tests cast it back to the definition type.
      registered.push(definition)
      return () => { /* fixture: no fiber */ }
    },
    stateOf() {
      // Fixtures drive reads through the live index / checkpoints; the fold
      // itself is exercised directly against the captured definitions.
      return undefined
    },
  }

  const ctx = {
    get(name: string) {
      if (name === 'sessionProjections' && options.bare === true) throw new Error('service absent')
      if (name === 'sessionProjections') return registry
      return services[name]
    },
    inject(_deps: string[], callback: (c: unknown) => unknown) {
      if (options.bare === true) throw new Error('no cordis surface')
      callback({ sessionProjections: registry })
      return { dispose() { /* fixture: no fiber */ } }
    },
  } as unknown as Context

  return { ctx, registered, live, stored, checkpoints, coldWrites, failingStat, bare: options.bare === true }
}

/**
 * Seed one stored session into a fake host (cold path fixture).
 * @param host - the fake host.
 * @param id - the session id.
 * @param events - the log to store (empty = a session that exists with no freeze records).
 * @param checkpoint - optional checkpoint wire values for `cachedSnapshot`.
 * @returns nothing.
 */
export function seedStored(host: FakeHost, id: string, events: SessionEvent[] = [], checkpoint?: Record<string, unknown>): void {
  host.stored.set(id, { header: headerFor(id), events })
  if (checkpoint !== undefined) host.checkpoints.set(id, checkpoint)
}

/**
 * One committed freeze-record envelope for fixture logs (shape mirrors the
 * writer's own committed events; `pluginRecordOf` reads it back).
 * @param data - the record payload.
 * @param seq - the event sequence number.
 * @returns the event as a committed SessionEvent.
 */
export function freezeRecordEvent(data: unknown, seq = 0): SessionEvent {
  return {
    type: 'plugin:dsh-task-fsm/freeze',
    seq,
    time: 1_700_000_000_000,
    data,
    ignorable: true,
  } as unknown as SessionEvent
}

/**
 * One committed attention record (the cross-plugin class read fixture).
 * @param sessionClass - the triclass payload.
 * @param seq - the event sequence number.
 * @returns the event as a committed SessionEvent.
 */
export function attentionRecordEvent(sessionClass: string, seq = 0): SessionEvent {
  return {
    type: 'plugin:session-dispatch/attention',
    seq,
    time: 1_700_000_000_000,
    data: { class: sessionClass },
    ignorable: true,
  } as unknown as SessionEvent
}
