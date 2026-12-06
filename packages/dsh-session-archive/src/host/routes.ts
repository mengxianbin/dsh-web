/**
 * HTTP routes for dsh-session-archive. Every route is loopback-fenced (the
 * plugin manages destructive local session data; tunnels and LAN clients get
 * 403), mutating routes additionally require POST, and the delete route
 * surfaces the host plan on confirmation mismatch.
 * @module @linxin666/dsh-session-archive/host/routes
 */

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { BatchRequestBody, HandoffMode } from '../core/types.ts'
import { BusyError, PlanMismatchError, type ArchiveService, type SealCheckOptions } from './janitor.ts'
import { CharsetError, readBoundedJson, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import { canonicalSessionId } from './session-files.ts'

export const ARCHIVE_API_PREFIX = '/api/dsh-session-archive'

/** Batch bodies carry id arrays; 4 MiB covers ~50k ids with margin. */
const BODY_MAX_BYTES = 4_000_000

function fenced(req: IncomingMessage, res: ServerResponse): boolean {
  if (!isLoopbackRequest(req)) {
    writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    return false
  }
  return true
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  try {
    return await readBoundedJson(req, BODY_MAX_BYTES)
  } catch (error) {
    // A non-UTF-8 body must surface with its error code and guidance rather
    // than read as `{}`; every other failure keeps reading as an empty body.
    if (error instanceof CharsetError) throw error
    // Empty or invalid bodies read as an empty object; id validation rejects.
    return {}
  }
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200) continue
    // Harness installs mix bare uuids with `session-<uuid>`; accept both and
    // canonicalize. Path-unsafe strings are rejected outright — ids end up in
    // file names for the projection-cache scrub.
    if (entry.includes('/') || entry.includes('\\') || entry.includes('..')) continue
    out.push(canonicalSessionId(entry))
  }
  return out
}

function batchBody(body: unknown): BatchRequestBody {
  const record = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  return {
    ids: idList(record.ids),
    ...(typeof record.currentSessionId === 'string' ? { currentSessionId: record.currentSessionId } : {}),
    ...(typeof record.actor === 'string' && record.actor.trim() !== '' ? { actor: record.actor.trim().slice(0, 200) } : {}),
    ...(typeof record.expectedTotal === 'number' && Number.isFinite(record.expectedTotal) ? { expectedTotal: Math.round(record.expectedTotal) } : {}),
  }
}

/** The raw body as a record for the seal-gate fields (`force`/`reason`) the shared batchBody drops. */
function bodyRecord(body: unknown): Record<string, unknown> {
  return (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error)
}

/**
 * Write one pre-serialized JSON body with the family default headers. The
 * cached inventory route serves bytes it serialized once at rebuild time;
 * re-stringifying them per request would defeat the cache on the response
 * side (the stringify is a measured cost of a full pass).
 */
function writeRawJson(res: ServerResponse, status: number, payload: string, headers: OutgoingHttpHeaders): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    ...headers,
  })
  res.end(payload)
}

export function makeInventoryRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/inventory`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      try {
        // Whole-response TTL cache (task #inventory-perf-1030, sizing +
        // stale-while-revalidate reworked by #inventory-offhost-1110): one
        // rebuild is serialized once and served verbatim; past the window or
        // after a mutation the retained bytes still answer immediately while
        // a single-flight background rebuild refreshes them, so no reader
        // ever pays the 11 s+ rebuild (the taskbot janitor's 10 s timeout
        // died on every miss). The wire stays `no-store` — the browser must
        // always ask this server, and the server-side cache is the single
        // freshness authority (the plugin invalidates it after every
        // archive/restore/delete it performs). `x-dsh-inventory-cache`
        // (hit/stale/miss) and `age` make the window observable without
        // parsing the body. The one exception to that never-pays rule is the
        // panel's explicit refresh: `?fresh=1` waits out a rebuild over the
        // dropped title/index memos (ArchiveService.inventoryFresh) instead
        // of the retained bytes; every other reader — the taskbot's 10 s poll
        // among them — keeps the window.
        const url = new URL(req.url ?? '/', 'http://localhost')
        const fresh = url.searchParams.get('fresh') === '1' || url.searchParams.get('fresh') === 'true'
        const served = fresh ? await service.inventoryFresh() : await service.inventoryCached()
        writeRawJson(res, 200, served.payload, {
          'cache-control': 'no-store',
          'x-dsh-inventory-cache': served.stale ? 'stale' : served.hit ? 'hit' : 'miss',
          // Whole seconds, per the HTTP `age` header convention (typed as a
          // string by @types/node, which the wire agrees with).
          age: String(Math.floor(served.ageMs / 1000)),
        })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

export function makePreviewRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/preview`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      const url = new URL(req.url ?? '/', 'http://localhost')
      const id = url.searchParams.get('id') ?? ''
      if (!id.startsWith('session-')) {
        writeJson(res, 400, { ok: false, error: 'invalid session id' })
        return
      }
      try {
        const preview = await service.preview(id)
        writeJson(res, 200, preview, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 404, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

function batchRoute(
  service: ArchiveService,
  path: string,
  run: (body: BatchRequestBody) => Promise<{ results: unknown; freedBytes: number }>,
  options: { requireActor?: boolean } = {},
): WebRoute {
  return {
    kind: 'exact',
    path,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let body: BatchRequestBody
      try {
        body = batchBody(await readBody(req))
      } catch (error) {
        writeJson(res, 400, { ok: false, error: errorDetail(error) })
        return
      }
      if (body.ids.length === 0) {
        writeJson(res, 400, { ok: false, error: 'no session ids' })
        return
      }
      if (body.ids.length > 20_000) {
        writeJson(res, 413, { ok: false, error: 'too many session ids' })
        return
      }
      // Who ordered this archive must be stated up front (triclass ruling,
      // 2026-10-29): a missing actor is a caller-fixable 400, mirroring the
      // seal gate's required-field pattern, never a silent human default.
      if (options.requireActor === true && body.actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'actor is required: pass the deciding session id or a channel name (e.g. manual)' })
        return
      }
      try {
        const response = await run(body)
        writeJson(res, 200, response, { 'cache-control': 'no-store' })
      } catch (error) {
        if (error instanceof BusyError) {
          writeJson(res, 409, { ok: false, error: 'busy: another archive operation is running' })
          return
        }
        if (error instanceof PlanMismatchError) {
          writeJson(res, 409, { error: 'plan-mismatch', plan: error.plan })
          return
        }
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/**
 * `POST /seal-check` (contract C1): the six-value grouping per id, served from
 * the one shared implementation so the native dialog (channel A) and this
 * plugin's own gate (channel B) can never disagree. Same loopback fence as
 * every route; `GET ?ids=a,b` is accepted alongside `POST {ids:[…]}`.
 * `recheck` (archive-seal-falsered-1116 段2, POST `recheck:true` / GET
 * `?recheck=1`) marks a click-time ask: a memoized `no-endorsement` red is
 * re-derived (git re-probed) instead of served frozen to the transcript stamp;
 * every other verdict keeps its memo window.
 */
export function makeSealCheckRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/seal-check`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      let ids: string[]
      let recheck = false
      // 批2 handoff switches: undefined = "caller did not ask" → the key stays
      // off the call so the plain lamp pull keeps its exact legacy shape
      // (seal-gate.spec 载荷零动); the service applies its own defaults.
      let handoff: boolean | undefined
      let handoffMode: HandoffMode | undefined
      if (req.method === 'POST') {
        let body: Record<string, unknown>
        try {
          body = bodyRecord(await readBody(req))
        } catch (error) {
          writeJson(res, 400, { ok: false, error: errorDetail(error) })
          return
        }
        ids = idList(body.ids)
        recheck = body.recheck === true
        // 批2 handoff switches (additive; lenient parsing): an explicit boolean
        // wins, anything else reads as "not asked" (default = no reader spawn,
        // report-only). ⛔ 不改四元组公式、不改 verdict/detail 语义。
        handoff = typeof body.handoff === 'boolean' ? body.handoff : undefined
        handoffMode = body.handoffMode === 'block' || body.handoffMode === 'report' ? body.handoffMode : undefined
      } else if (req.method === 'GET') {
        const url = new URL(req.url ?? '/', 'http://localhost')
        ids = idList((url.searchParams.get('ids') ?? '').split(','))
        recheck = url.searchParams.get('recheck') === '1' || url.searchParams.get('recheck') === 'true'
        const asked = url.searchParams.get('handoff')
        handoff = asked === '1' || asked === 'true' ? true : asked === '0' || asked === 'false' ? false : undefined
        const mode = url.searchParams.get('handoffMode')
        handoffMode = mode === 'block' || mode === 'report' ? mode : undefined
      } else {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (ids.length === 0) {
        writeJson(res, 400, { ok: false, error: 'no session ids' })
        return
      }
      try {
        // Conditional spread keeps the legacy call shape byte-identical when the
        // switches are absent (seal-gate.spec 载荷零动) while still carrying an
        // explicit ask through to the service.
        const options: SealCheckOptions = {
          recheck,
          ...(handoff !== undefined ? { handoff } : {}),
          ...(handoffMode !== undefined ? { handoffMode } : {}),
        }
        const results = await service.sealCheck(ids, options)
        // 批3: `taskRef` is the in-house 归位 anchor (the merged readings fold
        // the four-tuple into that line inside janitor) — NOT a wire field.
        // The served shape stays 批2-identical + `handoff` (the face contract
        // the UI parses); strip before serialize so seal-gate's whole-row
        // contract test keeps passing untouched.
        const wire = results.map(({ taskRef: _anchor, ...row }) => row)
        writeJson(res, 200, { results: wire }, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/**
 * `POST /archive` behind the seal gate (contract C2). Body gains `force`/
 * `reason`: a non-boolean or absent `force` reads as "no force"; `force:true`
 * without a non-empty reason refuses the WHOLE request with 400 (the REST
 * channel only ever forces with real words — 裁定③). Otherwise the gate runs
 * per id inside the service: green and stale archive, true red and UNKNOWN
 * are refused with `seal-required` + their grouping (no batch contagion).
 */
export function makeArchiveRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/archive`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let raw: unknown
      try {
        raw = await readBody(req)
      } catch (error) {
        writeJson(res, 400, { ok: false, error: errorDetail(error) })
        return
      }
      const record = bodyRecord(raw)
      const body = batchBody(raw)
      if (body.ids.length === 0) {
        writeJson(res, 400, { ok: false, error: 'no session ids' })
        return
      }
      if (body.ids.length > 20_000) {
        writeJson(res, 413, { ok: false, error: 'too many session ids' })
        return
      }
      // Identity gate + actor audit trail (triclass ruling, 2026-10-29): the
      // body names who ordered the archive (400 without it), and the service
      // refuses — per id, without batch taint — every target that actor's class
      // may not archive (`identity-denied`), then persists `actor` into the
      // ledger entry.
      if (body.actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'actor is required: pass the deciding session id or a channel name (e.g. manual)' })
        return
      }
      const forced = record.force === true
      const reason = typeof record.reason === 'string' ? record.reason.trim() : ''
      if (forced && reason === '') {
        writeJson(res, 400, { ok: false, error: 'force requires a non-empty reason' })
        return
      }
      // 托管档 (2026-11-28, B-⑧): `managedOnly:true` routes the batch through
      // source `managed` — the service then refuses non-managed ids with
      // `not-managed` and runs the same four-tuple gate. Force and managed are
      // orthogonal (a forced managed batch still archives only managed ids).
      const managedOnly = record.managedOnly === true
      try {
        const response = await service.archive(body.ids, managedOnly ? 'managed' : 'manual', body.currentSessionId, body.actor, forced ? { force: { reason } } : {})
        writeJson(res, 200, response, { 'cache-control': 'no-store' })
      } catch (error) {
        if (error instanceof BusyError) {
          writeJson(res, 409, { ok: false, error: 'busy: another archive operation is running' })
          return
        }
        if (error instanceof PlanMismatchError) {
          writeJson(res, 409, { error: 'plan-mismatch', plan: error.plan })
          return
        }
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/**
 * `POST /archive-override` (contract C4): the native dialog's ledger
 * write-back after a confirmed forced archive (`mode: "force"`, which must
 * state a non-empty reason — blank/missing is refused with 400, the same
 * judgement and wording as `POST /archive`) or a stale pass-through
 * (`mode: "note"`, pins `seal: "stale"`). It only writes the ledger — it
 * never archives anything, so it cannot bypass the gate.
 */
export function makeArchiveOverrideRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/archive-override`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let record: Record<string, unknown>
      try {
        record = bodyRecord(await readBody(req))
      } catch (error) {
        writeJson(res, 400, { ok: false, error: errorDetail(error) })
        return
      }
      const ids = idList(record.ids)
      if (ids.length === 0) {
        writeJson(res, 400, { ok: false, error: 'no session ids' })
        return
      }
      if (ids.length > 20_000) {
        writeJson(res, 413, { ok: false, error: 'too many session ids' })
        return
      }
      if (record.mode !== 'force' && record.mode !== 'note') {
        writeJson(res, 400, { ok: false, error: 'mode must be force or note' })
        return
      }
      // force must state why: the same judgement and wording as POST /archive
      // (force-reason-required-1128) — the native channel's blank ->
      // override:no-reason normalization is retired, so a blank reason fails
      // closed here instead of reaching the write layer.
      if (record.mode === 'force' && (typeof record.reason !== 'string' || record.reason.trim() === '')) {
        writeJson(res, 400, { ok: false, error: 'force requires a non-empty reason' })
        return
      }
      try {
        const response = await service.archiveOverride(ids, record.mode, {
          ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
          ...(typeof record.seal === 'string' ? { seal: record.seal } : {}),
        })
        writeJson(res, 200, { ok: true, ...response }, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

export function makeUnarchiveRoute(service: ArchiveService): WebRoute {
  return batchRoute(service, `${ARCHIVE_API_PREFIX}/unarchive`, (body) => service.unarchive(body.ids))
}

/**
 * `POST /managed` (托管档, 2026-11-28, B-⑦): the bidirectional human
 * override face. Body `{ids}` alone queries the effective mode per id
 * (override ?? session-type default); body `{ids, mode}` writes —
 * `mode: 'managed' | 'non-managed'` sets the override, `mode: 'default'`
 * clears it so the type default applies again. An unreadable mode store is a
 * loud 500 (fail-closed: never render a default as if it were a fact).
 */
export function makeManagedRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/managed`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let record: Record<string, unknown>
      try {
        record = bodyRecord(await readBody(req))
      } catch (error) {
        writeJson(res, 400, { ok: false, error: errorDetail(error) })
        return
      }
      const ids = idList(record.ids)
      if (ids.length === 0) {
        writeJson(res, 400, { ok: false, error: 'no session ids' })
        return
      }
      if (ids.length > 20_000) {
        writeJson(res, 413, { ok: false, error: 'too many session ids' })
        return
      }
      const hasMode = Object.hasOwn(record, 'mode')
      if (hasMode && record.mode !== 'managed' && record.mode !== 'non-managed' && record.mode !== 'default') {
        writeJson(res, 400, { ok: false, error: "mode must be 'managed', 'non-managed' or 'default'" })
        return
      }
      try {
        const rows = hasMode
          ? await service.setManaged(ids, record.mode as 'managed' | 'non-managed' | 'default')
          : await service.managedState(ids)
        writeJson(res, 200, { ok: true, results: rows }, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

export function makeDeleteRoute(service: ArchiveService): WebRoute {
  return batchRoute(service, `${ARCHIVE_API_PREFIX}/delete`, (body) => service.deleteSessions(body.ids, {
    currentSessionId: body.currentSessionId,
    ...(body.expectedTotal !== undefined ? { expectedTotal: body.expectedTotal } : {}),
  }))
}

/**
 * The panel's change signal (分期②, archive-inventory-refresh-1129): a
 * loopback-fenced Server-Sent Events stream that emits one frame per external
 * archive/unarchive, so a mounted section reloads instead of waiting out the
 * 15-minute TTL. The browser half opens it only while the archive section is
 * mounted and closes it on unmount.
 *
 * Two deliberate omissions. **No initial frame** — the section already loads on
 * mount, so a frame here would only make every open pay a second, redundant
 * reload. **No heartbeat** — the availability gate for this task forbids new
 * periodic timers, a loopback connection has no proxy to idle it, and
 * EventSource reconnects on close. A stream that dies silently therefore
 * degrades to today's TTL behaviour (fail-open), with the document-visibility
 * fallback in the browser half as the second trigger.
 * @param service - the archive service whose cache the frames announce stale.
 * @returns the exact-path SSE route.
 */
export function makeArchiveEventsRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/events`,
    handler: (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      // Flush the header block now: the first frame only exists when something
      // actually changed, so without this the browser would not learn the
      // stream is open until the first archive.
      res.flushHeaders()
      const push = (): void => {
        res.write('data: {"kind":"inventory-invalidated"}\n\n')
      }
      const unsubscribe = service.subscribeArchiveEvents(push)
      const close = (): void => {
        unsubscribe()
      }
      req.once('close', close)
      res.once('close', close)
    },
  }
}

/**
 * `GET /patch?rev=` — the delta leg of 分期③ 真·增量刷新
 * (archive-inventory-refresh-1129, design §4.2). A panel that already knows
 * the revision it rendered asks here first instead of rebuilding the whole
 * inventory on every archive event: a current caller is told `patch: []`, a
 * caller one step behind gets the single archive-set change it missed, and
 * anything else gets `full` and falls back to `inventory?fresh=1`.
 *
 * GET-only and never cached — the answer depends on the caller's `rev` and on
 * changes that land between requests, so browser or proxy reuse would hand out
 * a delta the caller may already have applied or one it has outgrown.
 * @param service - the archive service holding the revision and the delta.
 * @returns the exact-path patch route.
 */
export function makeArchivePatchRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/patch`,
    handler: (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const raw = url.searchParams.get('rev')
      let rev: number | undefined
      if (raw !== null) {
        // A revision is a non-negative integer. Anything else is a caller we
        // cannot place in the sequence, and a 400 says so loudly instead of a
        // silent `full` that would mask a client bug behind an invisible
        // full reload.
        if (!/^\d+$/.test(raw)) {
          writeJson(res, 400, { ok: false, error: 'rev must be a non-negative integer' })
          return
        }
        rev = Number(raw)
        if (!Number.isSafeInteger(rev)) {
          writeJson(res, 400, { ok: false, error: 'rev must be a non-negative integer' })
          return
        }
      }
      try {
        writeJson(res, 200, service.serveArchivePatch(rev), { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

export function makeAutoPreviewRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/auto/preview`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      try {
        writeJson(res, 200, await service.autoPreview(), { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

export function makeAutoRunRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/auto/run`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let kind: 'archive' | 'delete'
      let currentSessionId: string | undefined
      try {
        const body = (await readBody(req)) as Record<string, unknown>
        if (body.kind !== 'archive' && body.kind !== 'delete') throw new Error('kind must be archive or delete')
        kind = body.kind
        if (typeof body.currentSessionId === 'string') currentSessionId = body.currentSessionId
      } catch (error) {
        writeJson(res, 400, { ok: false, error: errorDetail(error) })
        return
      }
      try {
        const stats = await service.runAutoCycle(kind, currentSessionId)
        writeJson(res, 200, { ok: true, stats }, { 'cache-control': 'no-store' })
      } catch (error) {
        if (error instanceof BusyError) {
          writeJson(res, 409, { ok: false, error: 'busy: another archive operation is running' })
          return
        }
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/**
 * `GET /half-states` (archive-leg-auth401-1129 分期3, read-only 对账): the
 * "FSM = done AND session not archived" list as a pure report — totals plus
 * the exception rows (`half-state` = actionable gap, `session-gone` = loud
 * accounting so nothing disappears silently). It reads the task-fsm state
 * file (dsh-task-fsm's machine authority, never written by this plugin) and
 * classifies through the same targeted state `/archive` decides from, so the
 * list can never disagree with what an archive would do. Same loopback
 * fence; never mutates anything.
 */
export function makeHalfStatesRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/half-states`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use GET' })
        return
      }
      try {
        const report = await service.halfStates()
        writeJson(res, 200, { ok: true, ...report }, { 'cache-control': 'no-store' })
      } catch (error) {
        // Missing/malformed FSM state is a loud 500 — a broken input must
        // never read as "zero half-states" (可用性门 ④).
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

/**
 * `POST /half-states/heal` (archive-leg-auth401-1129 分期3, 自愈腿): 补归档
 * for half-states ONLY. Safety contract —
 *   - `actor` required, same judgement and wording as `POST /archive`;
 *   - default is a dry run: without `apply:true` it returns the plan and
 *     archives nothing;
 *   - `apply:true` requires explicit `ids` and/or `taskRefs` — no blind
 *     batch heal (批量动作须人点名 + 本任务书留人点);
 *   - the selection is intersected with the CURRENT half-state rows, so an
 *     already-archived or vanished session can never be selected (clean
 *     state → `nothing-to-heal`, zero false positives);
 *   - it never carries `force`: the archive runs through `service.archive`
 *     with source `managed`, i.e. the very same identity + managed + seal
 *     gates the FSM archive leg faces (seal red stays `seal-required`,
 *     non-managed stays `not-managed`, 批内不连坐).
 */
export function makeHalfStatesHealRoute(service: ArchiveService): WebRoute {
  return {
    kind: 'exact',
    path: `${ARCHIVE_API_PREFIX}/half-states/heal`,
    handler: async (req, res) => {
      if (!fenced(req, res)) return
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' })
        return
      }
      let record: Record<string, unknown>
      try {
        record = bodyRecord(await readBody(req))
      } catch (error) {
        writeJson(res, 400, { ok: false, error: errorDetail(error) })
        return
      }
      // Who ordered this heal must be stated up front — the same 400 wording
      // as POST /archive (triclass ruling, 2026-10-29).
      const actor = typeof record.actor === 'string' && record.actor.trim() !== ''
        ? record.actor.trim().slice(0, 200)
        : undefined
      if (actor === undefined) {
        writeJson(res, 400, { ok: false, error: 'actor is required: pass the deciding session id or a channel name (e.g. manual)' })
        return
      }
      const ids = idList(record.ids)
      const taskRefs = Array.isArray(record.taskRefs)
        ? record.taskRefs.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= 500)
        : []
      const selectorGiven = ids.length > 0 || taskRefs.length > 0
      const apply = record.apply === true
      try {
        const report = await service.halfStates()
        const healable = report.rows.filter((row) => row.classification === 'half-state')
        const selected = selectorGiven
          ? healable.filter((row) => (ids.length === 0 || ids.includes(row.sessionId)) && (taskRefs.length === 0 || taskRefs.includes(row.taskRef)))
          : healable
        // Requested selectors this route refuses to heal (already archived /
        // session gone / not a current half-state) — surfaced, never silent.
        const excluded = selectorGiven
          ? {
              ids: ids.filter((id) => !selected.some((row) => row.sessionId === id)),
              taskRefs: taskRefs.filter((ref) => !selected.some((row) => row.taskRef === ref)),
            }
          : { ids: [] as string[], taskRefs: [] as string[] }
        if (!apply) {
          writeJson(res, 200, { ok: true, applied: false, reason: 'dry-run', totals: report.totals, plan: selected, excluded }, { 'cache-control': 'no-store' })
          return
        }
        if (!selectorGiven) {
          writeJson(res, 400, { ok: false, error: 'apply requires explicit ids or taskRefs: no blind batch heal' })
          return
        }
        if (selected.length === 0) {
          writeJson(res, 200, { ok: true, applied: false, reason: 'nothing-to-heal', totals: report.totals, plan: [], excluded }, { 'cache-control': 'no-store' })
          return
        }
        // Same three gates as the FSM leg: source `managed`, actor stated,
        // seal gate on, ⛔ never force (force 归人 — not this route's business).
        const response = await service.archive(selected.map((row) => row.sessionId), 'managed', undefined, actor, {})
        writeJson(res, 200, { ok: true, applied: true, totals: report.totals, plan: selected, excluded, results: response.results }, { 'cache-control': 'no-store' })
      } catch (error) {
        if (error instanceof BusyError) {
          writeJson(res, 409, { ok: false, error: 'busy: another archive operation is running' })
          return
        }
        writeJson(res, 500, { ok: false, error: errorDetail(error) })
      }
    },
  }
}

export function makeArchiveRoutes(service: ArchiveService): WebRoute[] {
  return [
    makeInventoryRoute(service),
    makeArchiveEventsRoute(service),
    makeArchivePatchRoute(service),
    makePreviewRoute(service),
    makeArchiveRoute(service),
    makeUnarchiveRoute(service),
    makeDeleteRoute(service),
    makeAutoPreviewRoute(service),
    makeAutoRunRoute(service),
    makeSealCheckRoute(service),
    makeArchiveOverrideRoute(service),
    makeManagedRoute(service),
    makeHalfStatesRoute(service),
    makeHalfStatesHealRoute(service),
  ]
}
