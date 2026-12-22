// @vitest-environment node
/**
 * managed-inventory-1130 分期② fixture (板行机检③的 Seam 生产者面):
 *   · fold purity — three record faces → `{mode, source, sessionType}`,
 *     malformed/foreign records and plain events keep the state reference,
 *     the view reference is stable for one state (publication suppression);
 *   · mount + syncById — the soft-inject registration, the cross-copy
 *     append with its ignorable stamp, dedupe on a repeated value, the
 *     clear record, and the loud no-write-surface warn (no retry timers);
 *   · backfill — one boot pass mirrors legacy `managed.json` overrides:
 *     live append where the store holds the Session, cold write otherwise.
 * Disposable fixtures only — no real workspace action (AGENTS sandbox rule).
 * @module tests/managed-projection.spec
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  MANAGED_RECORD,
  createManagedProjection,
  deriveManaged,
  sessionManagedProjection,
} from '../src/host/managed-projection.ts'
import { modelHostAppend } from './fixtures.ts'

const SID = 'session-managed-proj'

/** A record event exactly the fold reads one back (seal-state.spec's shape). */
function recordEvent(type: string, data: unknown): SessionEvent {
  return { type, ignorable: true, seq: 7 as never, time: 1, data } as unknown as SessionEvent
}

const managedRec = (override: 'managed' | 'non-managed' | null): SessionEvent =>
  recordEvent(MANAGED_RECORD, { override })
const freezeRec = (control: 'auto' | 'human-freeze' | 'human-thaw' | null): SessionEvent =>
  recordEvent('plugin:dsh-task-fsm/freeze', { freezeControl: control, audit: [], class: 'human' })
const classRec = (klass: 'human' | 'bot-boss' | 'bot-worker'): SessionEvent =>
  recordEvent('plugin:session-dispatch/attention', { class: klass })

describe('sessionManagedProjection fold', () => {
  it('starts at the derivation default and folds each face into the viewed reading', () => {
    const init = sessionManagedProjection.init({} as never, 0 as never)
    expect(init).toEqual({ override: null, control: null, klass: null })
    expect(sessionManagedProjection.wire.view(init)).toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })

    // Freeze gear no longer feeds the archive reading (row-perm-triaxis-1221
    // 三轴): `auto` still reads the class default — human → non-managed.
    const geared = sessionManagedProjection.apply(init, freezeRec('auto'))
    expect(sessionManagedProjection.wire.view(geared)).toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })
    // 人解/人冻 → non-managed regardless of class.
    expect(sessionManagedProjection.wire.view(sessionManagedProjection.apply(init, freezeRec('human-thaw'))))
      .toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })
    // No gear + bot class → managed (session-class leg).
    const bot = sessionManagedProjection.apply(init, classRec('bot-worker'))
    expect(sessionManagedProjection.wire.view(bot)).toEqual({ mode: 'managed', source: 'default', sessionType: 'bot-worker' })
    // An override wins outright and names its source.
    const flipped = sessionManagedProjection.apply(init, managedRec('managed'))
    expect(sessionManagedProjection.wire.view(flipped)).toEqual({ mode: 'managed', source: 'override', sessionType: 'human' })
    // Clear record → back to the derivation.
    const cleared = sessionManagedProjection.apply(flipped, managedRec(null))
    expect(sessionManagedProjection.wire.view(cleared)).toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })

    // View reference stability: same state → same reference (the registry's
    // Object.is gate must never republish an unchanged reading).
    expect(sessionManagedProjection.wire.view(flipped)).toBe(sessionManagedProjection.wire.view(flipped))
  })

  it('keeps the state reference for malformed, foreign and plain events', () => {
    const before = sessionManagedProjection.apply(sessionManagedProjection.init({} as never, 0 as never), managedRec('managed'))
    // Malformed payloads (wrong shape / wrong type) never enter the fold.
    expect(sessionManagedProjection.apply(before, managedRecordEvent({ override: 'maybe' }))).toBe(before)
    expect(sessionManagedProjection.apply(before, recordEvent('plugin:someone-else/value', { override: 'managed' }))).toBe(before)
    // A freeze record with an unknown gear is skipped, not guessed.
    expect(sessionManagedProjection.apply(before, freezeRec('sometimes' as never))).toBe(before)
    // Plain events change nothing.
    expect(sessionManagedProjection.apply(before, { type: 'user/message', seq: 9 as never, time: 3, data: {} } as unknown as SessionEvent)).toBe(before)
    // Same value → same reference (no churn).
    expect(sessionManagedProjection.apply(before, managedRec('managed'))).toBe(before)
  })

  it('deriveManaged mirrors resolveManaged: override > class default (gear retired as input — row-perm-triaxis-1221)', () => {
    expect(deriveManaged({ override: 'non-managed', control: 'auto', klass: 'bot-worker' }))
      .toEqual({ mode: 'non-managed', source: 'override', sessionType: 'bot-worker' })
    expect(deriveManaged({ override: null, control: 'auto', klass: null }))
      .toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })
    expect(deriveManaged({ override: null, control: 'human-thaw', klass: 'bot-worker' }))
      .toEqual({ mode: 'managed', source: 'default', sessionType: 'bot-worker' })
    // Fold `control: null` = no stored gear → class leg (the file mirror's
    // unreadable-null fail-closed case is NOT observable here — module header).
    expect(deriveManaged({ override: null, control: null, klass: 'bot-boss' }))
      .toEqual({ mode: 'managed', source: 'default', sessionType: 'bot-boss' })
    expect(deriveManaged({ override: null, control: null, klass: null }))
      .toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })
    // The wire schema accepts every derived reading.
    for (const value of [
      deriveManaged({ override: null, control: null, klass: null }),
      deriveManaged({ override: 'managed', control: null, klass: null }),
    ]) {
      expect(sessionManagedProjection.wire.viewSchema.safeParse(value).success).toBe(true)
    }
  })
})

/** One malformed managed record (wrong payload type for the override dim). */
function managedRecordEvent(data: unknown): SessionEvent {
  return recordEvent(MANAGED_RECORD, data)
}

/** A minimal host: real detached Session, recording registry stand-in, fold-through snapshot. */
function makeHarness() {
  const ctx = new Context()
  const session = Session.create(SessionId(SID))
  // The write leg dispatches through the Host's public `append` and verifies
  // the ignorable stamp — model that contract on the rc.3 test copy.
  modelHostAppend(session)
  let registered: typeof sessionManagedProjection | undefined
  const fold = (target: Session): ReturnType<typeof sessionManagedProjection.init> | undefined => {
    if (registered === undefined) return undefined
    let state = registered.init(target.header, target.seq)
    for (const event of target.snapshotEvents()) state = registered.apply(state, event)
    return state
  }
  const records = (): number => session.snapshotEvents()
    .filter((event) => (event as { type?: string }).type === MANAGED_RECORD).length
  ctx.provide('sessionProjections', {
    register: (definition: typeof sessionManagedProjection) => {
      registered = definition
      return () => { registered = undefined }
    },
    snapshot: (target: Session, keys: readonly string[]) => {
      const state = fold(target)
      const values: Record<string, unknown> = {}
      if (state !== undefined && keys.includes('managed')) values.managed = sessionManagedProjection.wire.view(state)
      return { values }
    },
  } as never)
  ctx.provide('sessions', { get: (id: string) => (id === SID || id === String(session.id) ? session : undefined) } as never)
  return { ctx, session, records, registered: () => registered }
}

describe('createManagedProjection mount/sync', () => {
  it('mounts the fold, appends once per true flip, dedupes repeats and the clear', async () => {
    const { ctx, session, records, registered } = makeHarness()
    const face = createManagedProjection(ctx)
    await face.mount()
    expect(registered()).toBe(sessionManagedProjection)

    face.syncById(SID, 'managed')
    expect(records()).toBe(1)
    // Same value again → dedupe against the folded reading (no second record).
    face.syncById(SID, 'managed')
    expect(records()).toBe(1)
    // A real flip is a true change → one more record.
    face.syncById(SID, 'non-managed')
    expect(records()).toBe(2)
    // The clear lands as a null-override record; a repeat clear dedupes.
    face.syncById(SID, null)
    expect(records()).toBe(3)
    face.syncById(SID, null)
    expect(records()).toBe(3)
    // The folded reading answers the clear: back to the derivation.
    const state = session.snapshotEvents()
      .filter((event) => (event as { type?: string }).type === MANAGED_RECORD)
      .reduce((acc, event) => sessionManagedProjection.apply(acc, event), sessionManagedProjection.init({} as never, 0 as never))
    expect(sessionManagedProjection.wire.view(state)).toEqual({ mode: 'non-managed', source: 'default', sessionType: 'human' })

    face.dispose()
    expect(registered()).toBeUndefined()
  })

  it('warns loudly when no session write surface exists (the next boot backfill owns it)', async () => {
    const ctx = new Context() // no `sessions` store, no write lane
    const face = createManagedProjection(ctx)
    await face.mount()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      face.syncById('session-nobody-home', 'managed')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no session write surface'))
    } finally {
      warn.mockRestore()
      face.dispose()
    }
  })
})

/** Write-surface fakes: a store holding ONE live Session, a cold lane for the rest. */
function withWriteSurfaces(ctx: Context, session: Session) {
  const coldAppends: SessionEvent[][] = []
  const coldState: { events: SessionEvent[] } = { events: [] }
  const header = { ...session.header, id: 'session-gone' } as SessionHeader
  const handle = {
    header,
    inheritedEventCount: 0 as never,
    read: async () => ({ events: coldState.events as readonly SessionEvent[] }),
    append: async (events: readonly SessionEvent[]) => {
      coldState.events.push(...events)
      coldAppends.push([...events])
    },
    flush: async () => {},
    close: async () => {},
  }
  const persistence = {
    stat: async (id: string) => ({ header: { ...session.header, id } as SessionHeader }),
    open: async () => handle,
  }
  // Stateful checkpoint: once the cold write landed, the fast path answers
  // the folded reading — exactly the skip the second pass must take.
  const coldSnapshot = vi.fn()
  const cache = {
    cachedSnapshot: (): { readonly values: Partial<Record<string, unknown>> } | undefined =>
      coldState.events.length > 0 ? { values: { managed: { mode: 'non-managed', source: 'override', sessionType: 'human' } } } : undefined,
    coldSnapshot,
  }
  const lane = {
    withSessionWrite: <T,>(id: string, ops: { live(s: Session): T | Promise<T>; cold(open: (a?: 'read' | 'write') => Promise<typeof handle>): T | Promise<T> }): Promise<T> =>
      (id === SID ? Promise.resolve(ops.live(session)) : Promise.resolve(ops.cold(() => Promise.resolve(handle)))),
  }
  ctx.provide('sessionPersistence', persistence as never)
  ctx.provide('sessionProjectionCache', cache as never)
  ctx.provide('sessionWriteLane', lane as never)
  return { coldAppends, coldSnapshot }
}

describe('createManagedProjection backfill (legacy managed.json)', () => {
  it('mirrors every legacy override: live append where the store holds it, cold write otherwise', async () => {
    const { ctx, session, records } = makeHarness()
    const { coldAppends, coldSnapshot } = withWriteSurfaces(ctx, session)
    const face = createManagedProjection(ctx)
    await face.mount()

    await face.backfill({ [SID]: 'managed', 'session-gone': 'non-managed', 'session-malformed': 'sometimes' as never })
    // Live leg: one record on the stored Session (malformed value skipped).
    expect(records()).toBe(1)
    // Cold leg: one envelope appended + checkpoint refreshed (absent keys
    // never cue the controller's cold repair — the write-back IS the fix).
    expect(coldAppends).toHaveLength(1)
    expect(coldAppends[0][0]).toMatchObject({ type: MANAGED_RECORD, data: { override: 'non-managed' } })
    expect(coldSnapshot).toHaveBeenCalledTimes(1)

    // A second pass over the SAME entries changes nothing (dedupe both legs).
    await face.backfill({ [SID]: 'managed', 'session-gone': 'non-managed' })
    expect(records()).toBe(1)
    expect(coldAppends).toHaveLength(1)
    face.dispose()
  })
})
