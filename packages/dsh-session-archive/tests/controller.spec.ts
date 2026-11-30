import { describe, expect, it } from 'vitest'
import { ArchiveController, chunkDeleteTargets, chunkPlain } from '../src/client/archive-controller.ts'
import type { ArchiveApi } from '../src/client/api.ts'
import type { ArchiveSessionRow, BatchResponse, InventoryView } from '../src/core/types.ts'

function row(overrides: Partial<ArchiveSessionRow> & { id: string }): ArchiveSessionRow {
  return {
    workspaceIds: [],
    archived: false,
    lastActivityReliable: true,
    running: false,
    blank: false,
    childIds: [],
    childCount: 0,
    issues: [],
    ...overrides,
  }
}

describe('chunkDeleteTargets', () => {
  const rows = [
    row({ id: 'session-p', childIds: ['session-c1', 'session-c2'], childCount: 2 }),
    row({ id: 'session-c1', parentId: 'session-p' }),
    row({ id: 'session-c2', parentId: 'session-p' }),
    ...Array.from({ length: 310 }, (_, index) => row({ id: `session-x${index}` })),
  ]

  it('keeps families intact within one chunk', () => {
    const chunks = chunkDeleteTargets(rows, ['session-p', ...Array.from({ length: 310 }, (_, index) => `session-x${index}`)])
    const flat = chunks.flat()
    expect(flat).toHaveLength(313)
    const positions = new Map(flat.map((id, index) => [id, index]))
    expect(positions.get('session-p')).toBeLessThan(positions.get('session-c1') as number)
    expect(positions.get('session-p')).toBeLessThan(positions.get('session-c2') as number)
    // No chunk splits the family: the parent and both children share one chunk.
    const parentChunk = chunks.find((chunk) => chunk.includes('session-p'))
    expect(parentChunk).toContain('session-c1')
    expect(parentChunk).toContain('session-c2')
    // Chunks are bounded (family may exceed the bound, plain items never do).
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(310)
  })

  it('partitions plain chunks by fixed size', () => {
    expect(chunkPlain(['a', 'b', 'c', 'd', 'e'], 2)).toEqual([['a', 'b'], ['c', 'd'], ['e']])
  })
})

function makeInventory(rows: ArchiveSessionRow[]): InventoryView {
  return {
    generatedAt: 0,
    rev: 0,
    rows,
    workspaces: [],
    archivedSessionIds: [],
    auto: { cycleRunning: false },
  }
}

function stubApi(overrides: Partial<ArchiveApi> = {}): { api: ArchiveApi; calls: { path: string; ids: string[]; expected?: number }[] } {
  const calls: { path: string; ids: string[]; expected?: number }[] = []
  const api: ArchiveApi = {
    inventory: () => Promise.resolve(makeInventory([])),
    patch: () => Promise.reject(new Error('not used')),
    preview: () => Promise.reject(new Error('not used')),
    archive: (ids) => {
      calls.push({ path: 'archive', ids: [...ids] })
      return Promise.resolve({ results: ids.map((id) => ({ id, status: 'ok' as const })), freedBytes: 0 })
    },
    unarchive: (ids) => {
      calls.push({ path: 'unarchive', ids: [...ids] })
      return Promise.resolve({ results: ids.map((id) => ({ id, status: 'ok' as const })), freedBytes: 0 })
    },
    deleteSessions: (ids, _current, expectedTotal) => {
      calls.push({ path: 'delete', ids: [...ids], expected: expectedTotal })
      return Promise.resolve({ results: ids.map((id) => ({ id, status: 'ok' as const })), freedBytes: 10 })
    },
    autoPreview: () => Promise.reject(new Error('not used')),
    autoRun: () => Promise.reject(new Error('not used')),
    managedState: () => Promise.reject(new Error('not used')),
    setManaged: () => Promise.reject(new Error('not used')),
    ...overrides,
  }
  return { api, calls }
}

async function pump(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('ArchiveController.load', () => {
  it('keeps the rows on screen through a refresh and asks the host for a rebuild', async () => {
    // Given a controller whose inventory holds one row and whose fresh read
    // hangs until the rebuilt payload is handed over
    let resolveFresh: ((inventory: InventoryView) => void) | undefined
    const inventoryCalls: ({ fresh?: boolean } | undefined)[] = []
    const { api } = stubApi({
      inventory: (options) => {
        inventoryCalls.push(options)
        if (options?.fresh === true) {
          return new Promise<InventoryView>((resolve) => { resolveFresh = resolve })
        }
        return Promise.resolve(makeInventory([row({ id: 'session-old' })]))
      },
    })
    const controller = new ArchiveController({ api })

    // When the first load lands and the user clicks refresh
    await controller.load()
    const refreshing = controller.load({ fresh: true })

    // Then the old rows stay on screen while the refresh waits
    const during = controller.store.getSnapshot()
    expect(during.status).toBe('loading')
    expect(during.inventory?.rows.map((entry) => entry.id)).toEqual(['session-old'])

    // And the refresh asked the host for a rebuild, the first load did not
    expect(inventoryCalls).toEqual([undefined, { fresh: true }])

    // When the rebuilt payload lands
    resolveFresh?.(makeInventory([row({ id: 'session-new' })]))
    await refreshing

    // Then the list swaps to it
    const after = controller.store.getSnapshot()
    expect(after.status).toBe('ready')
    expect(after.inventory?.rows.map((entry) => entry.id)).toEqual(['session-new'])
  })
})

describe('ArchiveController.runBatch', () => {
  it('chunks large batches and tracks progress per chunk', async () => {
    const rows = Array.from({ length: 450 }, (_, index) => row({ id: `session-${index}` }))
    const { api, calls } = stubApi()
    const controller = new ArchiveController({ api })
    controller.store.actions.setInventory(makeInventory(rows))
    await controller.runBatch('archive', rows.map((entry) => entry.id))
    expect(calls.length).toBe(Math.ceil(450 / 200))
    const ui = controller.store.getSnapshot()
    expect(ui.batch?.total).toBe(450)
    expect(ui.batch?.processed).toBe(450)
    expect(ui.batch?.running).toBe(false)
    expect(ui.batch?.results.every((result) => result.status === 'ok')).toBe(true)
  })

  it('delete runs family-partitioned chunks with expected totals and reports freed bytes', async () => {
    const rows = [
      row({ id: 'session-p', childIds: ['session-c'], childCount: 1 }),
      row({ id: 'session-c', parentId: 'session-p' }),
    ]
    const { api, calls } = stubApi()
    const controller = new ArchiveController({ api })
    controller.store.actions.setInventory(makeInventory(rows))
    await controller.runBatch('delete', ['session-p'])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.ids.sort()).toEqual(['session-c', 'session-p'])
    expect(calls[0]?.expected).toBe(2)
    expect(controller.store.getSnapshot().batch?.freedBytes).toBe(10)
  })

  it('counts protected members as skipped before any request', async () => {
    const rows = [
      row({ id: 'session-run', running: true }),
      row({ id: 'session-x' }),
    ]
    const { api, calls } = stubApi()
    const controller = new ArchiveController({ api })
    controller.store.actions.setInventory(makeInventory(rows))
    await controller.runBatch('delete', ['session-run', 'session-x'])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.ids).toEqual(['session-x'])
    const batch = controller.store.getSnapshot().batch
    expect(batch?.total).toBe(2)
    const skipped = batch?.results.find((result) => result.id === 'session-run')
    expect(skipped?.status).toBe('skipped')
    expect(skipped?.reason).toBe('running')
  })

  it('marks a chunk failed when the API throws and keeps the rest', async () => {
    const rows = Array.from({ length: 3 }, (_, index) => row({ id: `session-${index}` }))
    let failOnce = true
    const { api, calls } = stubApi({
      archive: (ids) => {
        calls.push({ path: 'archive', ids: [...ids] })
        if (failOnce) {
          failOnce = false
          return Promise.reject(new Error('transport down'))
        }
        return Promise.resolve({ results: ids.map((id) => ({ id, status: 'ok' as const })), freedBytes: 0 })
      },
    })
    const controller = new ArchiveController({ api })
    controller.store.actions.setInventory(makeInventory(rows))
    await controller.runBatch('archive', rows.map((entry) => entry.id))
    const batch = controller.store.getSnapshot().batch
    expect(batch?.running).toBe(false)
    expect(batch?.error).toContain('transport down')
    // The whole (single) chunk failed together.
    expect(batch?.results.filter((result) => result.status === 'failed')).toHaveLength(3)
    // Retry-failed re-sends only the failed ids.
    failOnce = false
    await controller.retryFailed()
    expect(calls[1]?.ids).toEqual(calls[0]?.ids)
    expect(controller.store.getSnapshot().batch?.results.every((result) => result.status === 'ok')).toBe(true)
  })

  it('recomputes the plan when the inventory changed underneath (plan-mismatch surfacing)', async () => {
    const rows = [row({ id: 'session-a' })]
    const responses: BatchResponse[] = [
      { results: [{ id: 'session-a', status: 'failed', reason: 'error', detail: 'plan mismatch' }], freedBytes: 0 },
    ]
    const { api, calls } = stubApi({
      deleteSessions: (ids, _current, expected) => {
        calls.push({ path: 'delete', ids: [...ids], expected })
        return Promise.resolve(responses.shift() as BatchResponse)
      },
    })
    const controller = new ArchiveController({ api })
    controller.store.actions.setInventory(makeInventory(rows))
    await controller.runBatch('delete', ['session-a'])
    expect(controller.store.getSnapshot().batch?.results[0]?.status).toBe('failed')
  })
})

describe('archive delta application (分期③)', () => {
  it('folds a delta into the held rows without disturbing the view state (spec3)', async () => {
    let inventoryCalls = 0
    const { api } = stubApi({
      inventory: () => {
        inventoryCalls += 1
        return Promise.resolve(makeInventory([
          row({ id: 'session-a', title: 'Alpha' }),
          row({ id: 'session-b', title: 'Beta' }),
        ]))
      },
      patch: () => Promise.resolve({ rev: 7, patch: [{ id: 'session-a', archived: true, archivedAt: 1_700_000_000_000 }] }),
    })
    const controller = new ArchiveController({ api })
    await controller.load()
    const actions = controller.store.actions

    // The view state the user arranged: a filter, a sort, a page, a ticked row
    actions.setFilter({ query: 'alph', issuesOnly: false })
    actions.setSort('title', 'asc')
    actions.setPage(2)
    actions.toggleRow('session-b', true)
    const before = controller.store.getSnapshot()

    // When the archive delta lands
    await controller.refreshFromEvents()

    const after = controller.store.getSnapshot()
    // Then the archive columns flipped on the named row only...
    const patched = after.inventory?.rows.find((entry) => entry.id === 'session-a')
    expect(patched?.archived).toBe(true)
    expect(patched?.archivedAt).toBe(1_700_000_000_000)
    expect(after.inventory?.rev).toBe(7)
    // ...while the user's view state is exactly what they left behind
    expect(after.filter).toEqual(before.filter)
    expect(after.sortKey).toBe(before.sortKey)
    expect(after.sortDir).toBe(before.sortDir)
    expect(after.page).toBe(before.page)
    expect(after.selection).toEqual(before.selection)
    // And no whole inventory pass was paid for (design §5.2, client side)
    expect(inventoryCalls).toBe(1)
  })

  it('falls back to the whole pass when the named row is one this panel never held', async () => {
    let inventoryCalls = 0
    const { api } = stubApi({
      inventory: () => {
        inventoryCalls += 1
        return Promise.resolve(makeInventory([row({ id: 'session-b', title: 'Beta' })]))
      },
      // A row this panel has never seen cannot be patched field-wise: the
      // pass that would create it is exactly the whole-inventory fallback (N4).
      patch: () => Promise.resolve({ rev: 5, patch: [{ id: 'session-new', archived: true }] }),
    })
    const controller = new ArchiveController({ api })
    await controller.load()
    await controller.refreshFromEvents()
    expect(inventoryCalls).toBe(2)
  })

  it('takes the whole pass when the panel holds no rows to patch onto', async () => {
    let inventoryCalls = 0
    const { api } = stubApi({
      inventory: () => {
        inventoryCalls += 1
        return Promise.resolve(makeInventory([row({ id: 'session-a' })]))
      },
      patch: () => Promise.resolve({ rev: 4, patch: [{ id: 'session-a', archived: true }] }),
    })
    const controller = new ArchiveController({ api })
    // No load has landed: a delta patches rows, it never creates them, so the
    // whole pass is the only thing that can fill an empty panel.
    await controller.refreshFromEvents()
    expect(inventoryCalls).toBe(1)
    expect(controller.store.getSnapshot().inventory?.rows).toHaveLength(1)
  })

  it('adopts a whole response only when it is not older than the delta already applied (spec2 客户端侧)', async () => {
    let fullRev = 1
    const { api } = stubApi({
      inventory: () => Promise.resolve({ ...makeInventory([row({ id: 'session-a' })]), rev: fullRev }),
      patch: () => Promise.resolve({ rev: 7, patch: [{ id: 'session-a', archived: true }] }),
    })
    const controller = new ArchiveController({ api })
    await controller.load()
    expect(controller.store.getSnapshot().inventory?.rev).toBe(1)

    // The delta lands first and is newer than anything held
    await controller.refreshFromEvents()
    expect(controller.store.getSnapshot().inventory?.rev).toBe(7)
    expect(controller.store.getSnapshot().inventory?.rows[0]?.archived).toBe(true)

    // A whole response built BEFORE that delta (rev 2 < 7) must not roll the
    // archive columns back — discard it, and do not leave the section stuck
    // on "loading" for having refused it.
    fullRev = 2
    await controller.load()
    const discarded = controller.store.getSnapshot()
    expect(discarded.status).toBe('ready')
    expect(discarded.inventory?.rev).toBe(7)
    expect(discarded.inventory?.rows[0]?.archived).toBe(true)

    // A response NEWER than the applied delta becomes the new baseline.
    fullRev = 9
    await controller.load()
    expect(controller.store.getSnapshot().inventory?.rev).toBe(9)
    expect(controller.store.getSnapshot().inventory?.rows[0]?.archived).toBe(false)
  })
})
