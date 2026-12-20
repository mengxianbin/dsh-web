/**
 * The loopback implementation of {@link FreezeNativeSource} — the record-side
 * resolution and row reads of `/api/session-freeze/*` ride the NATIVE session
 * face (`GET /api/session.query`) instead of the FSM file
 * (fsm-retire-closeout-1219 L8b 批1; 换源形态 = archive-verdict.ts:1215 的
 * loopback fetch 先例).
 *
 * Failure stance (legacy `store.load()` throw parity): an unbound origin, a
 * non-2xx answer or a malformed envelope THROWS — the route's catch answers
 * 500 loud. ⛔ Never swallow into `undefined`: that would turn a host-side
 * outage into a phantom 404 "no session bound".
 * @module dsh-session-freeze/host/native-source
 */

import type { FreezeNativeRow, FreezeNativeSource } from './freeze-api.ts'

/** One `session.query` row (shape = harness SessionQueryRow, subset used here). */
interface SessionQueryRow {
  readonly id?: unknown
  readonly running?: unknown
  readonly archived?: unknown
  readonly extensions?: unknown
}

/** Options for {@link createNativeSource} (fetch injectable for fixtures). */
export interface NativeSourceOptions {
  /** The host origin (`webServer.getOrigin`); `undefined`/'' = not bound → throw. */
  getOrigin: () => string | undefined
  /** Fixture fetch (defaults to the global). */
  fetchImpl?: typeof fetch
}

/**
 * Build the native face over the loopback `session.query` endpoint.
 * @param options - origin probe + optional fixture fetch.
 * @returns the source the freeze routes consume.
 */
export function createNativeSource(options: NativeSourceOptions): FreezeNativeSource {
  const fetchImpl = options.fetchImpl ?? fetch

  const query = async (params: string): Promise<readonly SessionQueryRow[]> => {
    const origin = options.getOrigin()
    if (origin === undefined || origin === '') {
      throw new Error('webServer origin not bound (native session.query unreachable)')
    }
    const response = await fetchImpl(`${origin}/api/session.query?${params}`, {
      headers: { accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`session.query HTTP ${response.status}`)
    const body = await response.json() as { ok?: unknown, rows?: unknown }
    if (body?.ok !== true || !Array.isArray(body.rows)) {
      throw new Error('session.query malformed response (expected {ok:true, rows:[…]})')
    }
    return body.rows as readonly SessionQueryRow[]
  }

  return {
    async idForTaskRef(taskRef) {
      // taskRef = `content/…#slug` — `#` MUST travel encoded or it becomes a
      // URL fragment and the filter silently never matches.
      const rows = await query(`meta.taskRef=${encodeURIComponent(taskRef)}`)
      const row = rows[0]
      return typeof row?.id === 'string' && row.id !== '' ? row.id : undefined
    },
    async rowsByIds(ids) {
      if (ids.length === 0) return []
      const rows = await query(`ids=${ids.map((id) => encodeURIComponent(id)).join(',')}`)
      const out: FreezeNativeRow[] = []
      for (const row of rows) {
        if (typeof row.id !== 'string' || row.id === '') continue
        const extensions = typeof row.extensions === 'object' && row.extensions !== null && !Array.isArray(row.extensions)
          ? row.extensions as Record<string, string>
          : {}
        out.push({
          id: row.id,
          running: row.running === true,
          archived: row.archived === true,
          extensions,
        })
      }
      return out
    },
  }
}
