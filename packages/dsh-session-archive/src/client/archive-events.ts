/**
 * The archive section's external-change trigger (分期② 止血 + 分期③ 增量,
 * archive-inventory-refresh-1129). While the section is mounted it listens to
 * the host's change stream and to document visibility, debounces both into a
 * single refresh — the panel asks `/patch` for the archive delta first and
 * only falls back to a whole `load({ fresh: true })` when the host says the
 * caller cannot be patched — and tears everything down on unmount, so a
 * session archived elsewhere reaches the open panel without a manual Refresh
 * and without a polling timer.
 * @module @linxin666/dsh-session-archive/client/archive-events
 */

/** Path of the host's change stream; loopback-fenced like every route here. */
export const ARCHIVE_EVENTS_PATH = '/api/dsh-session-archive/events'

/**
 * Debounce window that merges a burst of frames into the one reload the task
 * book asks for: a batch archives dozens of sessions and every one of them
 * emits, and each extra `fresh` read would abort the rebuild already running
 * (`rebuild()` invalidates before it kicks). Short next to the 7–21 s rebuild
 * it triggers.
 */
export const ARCHIVE_RELOAD_DEBOUNCE_MS = 750

export interface ArchiveReloadSeatOptions {
  /**
   * Run the panel's external-change refresh. Since 分期③ this is
   * "ask `/patch` first, fall back to a whole rebuild" — the seat does not
   * care which, it only debounces and guards the call. The rows already on
   * screen stay put either way.
   */
  reload: () => void
  /**
   * True while a batch pipeline runs. That pipeline reloads when it finishes,
   * so a reload landing mid-batch would only abort its rebuild and prune the
   * selection the user is working with.
   */
  isBusy?: () => boolean
  /** Debounce window; defaults to {@link ARCHIVE_RELOAD_DEBOUNCE_MS}. */
  delayMs?: number
  /** `EventSource` constructor seam for tests. */
  eventSource?: typeof EventSource
  /** Document seam for tests; defaults to the page's own document. */
  document?: Document
}

export interface ArchiveReloadSeat {
  /** Close the stream, drop the visibility listener, cancel any pending reload. */
  dispose(): void
}

/**
 * Arm the reload trigger for one mounted archive section. Both signals share
 * one debounce timer, which is what makes a frame and a tab return that land
 * together cost exactly one reload.
 * @param options - the reload to run plus the seams a test injects.
 * @returns the seat's disposer; call it from the mount effect's cleanup.
 */
export function seatArchiveReload(options: ArchiveReloadSeatOptions): ArchiveReloadSeat {
  const doc = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const Source = options.eventSource ?? (typeof EventSource === 'undefined' ? undefined : EventSource)
  const delayMs = options.delayMs ?? ARCHIVE_RELOAD_DEBOUNCE_MS
  let timer: ReturnType<typeof setTimeout> | undefined

  const fire = (): void => {
    timer = undefined
    if (options.isBusy?.() === true) return
    options.reload()
  }
  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(fire, delayMs)
  }

  // A missing EventSource (jsdom, an old browser) leaves the visibility
  // fallback armed: the seat degrades, it never throws on mount.
  const source = Source === undefined ? undefined : new Source(ARCHIVE_EVENTS_PATH)
  source?.addEventListener('message', schedule)

  const onVisibility = (): void => {
    if (doc?.visibilityState === 'hidden') return
    schedule()
  }
  doc?.addEventListener('visibilitychange', onVisibility)

  return {
    dispose(): void {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      source?.close()
      doc?.removeEventListener('visibilitychange', onVisibility)
    },
  }
}
