/**
 * Same-origin HTTP client for the dsh-session-archive host routes.
 * @module @linxin666/dsh-session-archive/client/api
 */

import type {
  ArchivePatchResponse,
  ArchiveSessionRow,
  AutoPreviewView,
  BatchResponse,
  InventoryView,
  ManagedStateRow,
  RunStats,
  SessionPreviewView,
} from '../core/types.ts'

const DEFAULT_TIMEOUT_MS = 30_000
/**
 * A fresh inventory read waits out the full pass server-side (the route
 * answers by the build's own 30 s abort), so its timeout must outlast that
 * to see the server's error rather than racing it with a client abort.
 */
const FRESH_TIMEOUT_MS = 45_000
/** Batch deletes of thousands of sessions can take a while server-side. */
const BATCH_TIMEOUT_MS = 300_000

export class ArchiveApiError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(status: number, body: unknown) {
    super(`archive api failed (${status})${typeof body === 'string' ? `: ${body}` : ''}`)
    this.status = status
    this.body = body
  }
}

async function request<T>(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const detail = (typeof body === 'object' && body !== null && 'error' in body && typeof (body as { error: unknown }).error === 'string')
      ? (body as { error: string }).error
      : undefined
    throw new ArchiveApiError(response.status, detail === undefined ? body : `${response.status}: ${detail}`)
  }
  return body as T
}

export interface InventoryOptions {
  /**
   * The panel's explicit refresh (`?fresh=1`): ask the host for a rebuild
   * over dropped memos instead of the cached window; this read waits out
   * the pass server-side.
   */
  fresh?: boolean
}

export interface ArchiveApi {
  inventory(options?: InventoryOptions): Promise<InventoryView>
  /**
   * Ask for the archive-set delta since `rev` (分期③ 真·增量刷新). O(diff) by
   * design (§5.3), so it takes the ordinary 30 s budget — a call that needs
   * longer has degenerated into a full scan and must fall back rather than
   * wait out the whole-pass timeout. `rev` omitted means "no baseline", which
   * the host answers `full: true`.
   */
  patch(rev?: number): Promise<ArchivePatchResponse>
  preview(id: string): Promise<SessionPreviewView>
  archive(ids: string[], currentSessionId?: string): Promise<BatchResponse>
  unarchive(ids: string[]): Promise<BatchResponse>
  deleteSessions(ids: string[], currentSessionId: string | undefined, expectedTotal: number): Promise<BatchResponse>
  autoPreview(): Promise<AutoPreviewView>
  autoRun(kind: 'archive' | 'delete', currentSessionId?: string): Promise<RunStats>
  /** 托管档 query (2026-11-28, B-⑦): effective mode per id (override ?? type default). */
  managedState(ids: string[]): Promise<ManagedStateRow[]>
  /** 托管档 write (2026-11-28, B-⑦): set the override, or `'default'` to clear it. */
  setManaged(ids: string[], mode: 'managed' | 'non-managed' | 'default'): Promise<ManagedStateRow[]>
}

function post(ids: string[], extra: Record<string, unknown>): RequestInit {
  return { method: 'POST', body: JSON.stringify({ ids, ...extra }) }
}

export function createArchiveApi(): ArchiveApi {
  // DOCUMENT-RELATIVE (issue #1707): resolved against the served
  // `<base href="./">` so a sub-path deployment reaches the host route.
  const prefix = 'api/dsh-session-archive'
  return {
    inventory: (options) => request(
      options?.fresh === true ? `${prefix}/inventory?fresh=1` : `${prefix}/inventory`,
      undefined,
      options?.fresh === true ? FRESH_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
    ),
    patch: (rev) => request(
      rev === undefined ? `${prefix}/patch` : `${prefix}/patch?rev=${rev}`,
      undefined,
      DEFAULT_TIMEOUT_MS,
    ),
    preview: (id) => request(`${prefix}/preview?id=${encodeURIComponent(id)}`, undefined, DEFAULT_TIMEOUT_MS),
    archive: (ids, currentSessionId) => request(`${prefix}/archive`, post(ids, currentSessionId === undefined ? {} : { currentSessionId }), BATCH_TIMEOUT_MS),
    unarchive: (ids) => request(`${prefix}/unarchive`, post(ids, {}), BATCH_TIMEOUT_MS),
    deleteSessions: (ids, currentSessionId, expectedTotal) => request(
      `${prefix}/delete`,
      post(ids, { ...(currentSessionId === undefined ? {} : { currentSessionId }), expectedTotal }),
      BATCH_TIMEOUT_MS,
    ),
    autoPreview: () => request(`${prefix}/auto/preview`, undefined, DEFAULT_TIMEOUT_MS),
    autoRun: (kind, currentSessionId) => request(
      `${prefix}/auto/run`,
      { method: 'POST', body: JSON.stringify({ kind, ...(currentSessionId === undefined ? {} : { currentSessionId }) }) },
      BATCH_TIMEOUT_MS,
    ),
    managedState: (ids) => request(
      `${prefix}/managed`,
      post(ids, {}),
      DEFAULT_TIMEOUT_MS,
    ).then((body) => (body as { results: ManagedStateRow[] }).results),
    setManaged: (ids, mode) => request(
      `${prefix}/managed`,
      post(ids, { mode }),
      DEFAULT_TIMEOUT_MS,
    ).then((body) => (body as { results: ManagedStateRow[] }).results),
  }
}

/** Client-side type re-exports for component props. */
export type { ArchiveSessionRow }
