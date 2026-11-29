// @vitest-environment jsdom
/**
 * 分期② external-change reload (archive-inventory-refresh-1129): while the
 * archive section is mounted, a host change frame or the tab becoming visible
 * asks for exactly one debounced rebuild — a burst collapses into a single
 * read, unmounting closes the stream, and no polling timer exists anywhere in
 * the path.
 */
import { createElement } from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ArchiveApi } from '../src/client/api.ts'
import { ArchiveController } from '../src/client/archive-controller.ts'
import { ARCHIVE_EVENTS_PATH, ARCHIVE_RELOAD_DEBOUNCE_MS } from '../src/client/archive-events.ts'
import { en } from '../src/client/locales.ts'
import { SessionArchiveCard } from '../src/client/SessionArchiveCard.tsx'
import type { SessionArchiveConfig } from '../src/core/config.ts'
import type { ArchiveSessionRow, InventoryView } from '../src/core/types.ts'

/** Minimal EventSource stand-in: records its url and replays manual frames. */
class StubEventSource {
  static instances: StubEventSource[] = []
  readonly url: string
  closed = false
  private readonly listeners: (() => void)[] = []

  constructor(url: string) {
    this.url = url
    StubEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: () => void): void {
    if (type === 'message') this.listeners.push(listener)
  }

  close(): void {
    this.closed = true
  }

  /** Deliver one change frame, exactly as the host's stream would. */
  emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

/** Ready config form; the panel binds subscribe/getSnapshot before subscribing. */
class ReadyConfigForm implements ConfigForm<SessionArchiveConfig> {
  private readonly snapshot: ConfigFormSnapshot<SessionArchiveConfig>

  constructor(value: Partial<SessionArchiveConfig>) {
    this.snapshot = { status: 'ready', value, base: {}, user: {}, revision: 1, writable: true }
  }

  getSnapshot(): ConfigFormSnapshot<SessionArchiveConfig> {
    return this.snapshot
  }

  subscribe(): () => void {
    return () => {}
  }

  async set(): Promise<boolean> {
    return true
  }

  async unset(): Promise<boolean> {
    return true
  }

  async mutate(): Promise<boolean> {
    return true
  }
}

function row(overrides: Partial<ArchiveSessionRow> & { id: string }): ArchiveSessionRow {
  return {
    workspaceIds: [],
    archived: true,
    lastActivityReliable: true,
    running: false,
    blank: false,
    childIds: [],
    childCount: 0,
    issues: [],
    ...overrides,
  }
}

function makeInventory(): InventoryView {
  return {
    generatedAt: 0,
    rev: 0,
    rows: [row({ id: 'session-a', title: 'Alpha' })],
    workspaces: [],
    archivedSessionIds: ['session-a'],
    auto: { cycleRunning: false },
  }
}

/** A full ArchiveApi whose inventory answers per test; the rest stay unused. */
function stubApi(overrides: Partial<ArchiveApi> = {}): ArchiveApi {
  const api: ArchiveApi = {
    inventory: () => Promise.resolve(makeInventory()),
    // Rejects by default so a frame exercises the 分期② fallback: the panel's
    // refresh asks /patch first and must land on the whole rebuild when the
    // host cannot answer (design §6, spec4).
    patch: () => Promise.reject(new Error('not used')),
    preview: () => Promise.reject(new Error('not used')),
    archive: () => Promise.reject(new Error('not used')),
    unarchive: () => Promise.reject(new Error('not used')),
    deleteSessions: () => Promise.reject(new Error('not used')),
    autoPreview: () => Promise.reject(new Error('not used')),
    autoRun: () => Promise.reject(new Error('not used')),
    managedState: () => Promise.reject(new Error('not used')),
    setManaged: () => Promise.reject(new Error('not used')),
    ...overrides,
  }
  return api
}

/** Render the section and hand back the reads it performed. */
function mount(api: ArchiveApi = stubApi()): {
  calls: ({ fresh?: boolean } | undefined)[]
  patches: (number | undefined)[]
  unmount: () => void
} {
  const calls: ({ fresh?: boolean } | undefined)[] = []
  const patches: (number | undefined)[] = []
  const recording: ArchiveApi = {
    ...api,
    inventory: (options) => {
      calls.push(options)
      return api.inventory(options)
    },
    patch: (rev) => {
      patches.push(rev)
      return api.patch(rev)
    },
  }
  const controller = new ArchiveController({ api: recording, sessions: undefined })
  const view = render(createElement(SessionArchiveCard, {
    controller,
    settings: new ReadyConfigForm({}),
    close: () => {},
  }))
  return { calls, patches, unmount: view.unmount }
}

/** Wait out one debounce window plus slack, without racing the assertion. */
function pastDebounce(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ARCHIVE_RELOAD_DEBOUNCE_MS + 250) })
}

describe('archive section reloads on external change', () => {
  beforeEach(() => {
    document.documentElement.lang = 'en'
    StubEventSource.instances = []
    vi.stubGlobal('EventSource', StubEventSource)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    document.documentElement.lang = ''
  })

  it('opens the host change stream and asks for one rebuild when a frame arrives', async () => {
    // Given a mounted section whose first (plain) load already landed
    const { calls } = mount()
    await screen.findByText('Alpha')
    expect(calls).toEqual([undefined])
    expect(StubEventSource.instances).toHaveLength(1)
    expect(StubEventSource.instances[0]?.url).toBe(ARCHIVE_EVENTS_PATH)

    // When the host announces an external archive
    StubEventSource.instances[0]?.emit()

    // Then exactly one read asks for a rebuild — the same read Refresh issues
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 3_000 })
    expect(calls).toEqual([undefined, { fresh: true }])
    // And the rows on screen never blank out while it waits
    expect(screen.getByText('Alpha')).toBeTruthy()
  })

  it('asks for the archive delta first and lands on the 分期② rebuild when it cannot answer (spec4)', async () => {
    // Given a mounted section whose first (plain) load already landed, so the
    // panel holds a revision it can quote
    const { calls, patches } = mount()
    await screen.findByText('Alpha')
    expect(patches).toEqual([])

    // When the host announces an external archive
    StubEventSource.instances[0]?.emit()

    // Then exactly one delta attempt goes out carrying that revision, and
    // because this stub host cannot answer it, exactly one whole rebuild
    // follows with the 分期② parameter — call count AND parameters.
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 3_000 })
    expect(patches).toEqual([0])
    expect(calls).toEqual([undefined, { fresh: true }])
    expect(screen.getByText('Alpha')).toBeTruthy()
  })

  it('collapses a burst of frames into a single rebuild', async () => {
    // Given a mounted section; a batch archives dozens of sessions and every
    // one of them emits, so an unbounced client would abort the rebuild it
    // just started, over and over.
    const { calls } = mount()
    await screen.findByText('Alpha')

    // When three frames land inside one debounce window
    StubEventSource.instances[0]?.emit()
    StubEventSource.instances[0]?.emit()
    StubEventSource.instances[0]?.emit()

    // Then exactly one rebuild follows, and none arrives later
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 3_000 })
    await pastDebounce()
    expect(calls).toEqual([undefined, { fresh: true }])
  })

  it('reloads when the tab becomes visible again, and not while it is hidden', async () => {
    const { calls } = mount()
    await screen.findByText('Alpha')

    // A hidden tab is not a reason to spend a rebuild
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    await pastDebounce()
    expect(calls).toEqual([undefined])

    // Coming back to the tab is: the stream may have died while away
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 3_000 })
    expect(calls).toEqual([undefined, { fresh: true }])
  })

  it('closes the stream and drops the listener when the section unmounts', async () => {
    const { unmount } = mount()
    await screen.findByText('Alpha')
    const source = StubEventSource.instances[0]
    expect(source?.closed).toBe(false)

    unmount()

    expect(source?.closed).toBe(true)
    // A frame after unmount must not reach a section that is gone
    source?.emit()
    await pastDebounce()
    expect(StubEventSource.instances).toHaveLength(1)
  })
})
