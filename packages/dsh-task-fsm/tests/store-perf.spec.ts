/**
 * fsm-route-perf-1202 — re-runnable performance baseline (验收判据 1 的可复跑载体).
 *
 * The production ledger is 965 kB / 283 tasks (2026-12-10) and one full
 * `parseFsmFile` walk over it measures **3045 ms median** (cold 3012 ms,
 * JSON.parse alone 5.7 ms) — that walk used to run on every read. This spec
 * pins the post-fix numbers on a synthetic ledger of the same scale:
 *
 *   · read path  = `GET /api/task-fsm/state`'s hot work, i.e. `load()` plus
 *     the response `JSON.stringify` — must stay **p95 < 500 ms** (判据 1).
 *   · write path = `update()`'s full chain (`load` hit + mutate + `save`
 *     with its write-time validation) — printed as the measured basis for
 *     the dispatch seam's **5 s** write budget (§二.2 按实测定档).
 *   · cold/hot are separated: the process's first read (full validation) is
 *     printed on its own and **excluded from the median**, then ≥7 hot runs
 *     produce the median/p95 (判据 1: 连跑 ≥3 次取中位, 冷热必须分辨).
 *
 * Raw readings are printed with a `[fsm-perf]` prefix so a closeout note can
 * paste them verbatim.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyFsmFile, type FsmFile } from '../src/core/schema.ts'
import { FsmStore } from '../src/host/store.ts'

/** Production-scale target (2026-12-10 field read: 964,021 B / 282 tasks). */
const TARGET_BYTES = 964_021

/**
 * The live production ledger — read-only fixture source. Synthetic data
 * validates ~8× faster than the real document (360 ms vs 3045 ms over a
 * same-size ledger, 2026-12-10), so the baseline copies the real bytes into
 * a scratch dir whenever they are present; the synthetic fixture is the
 * fallback that keeps the spec runnable where they are not.
 */
const PRODUCTION_LEDGER = join(homedir(), '.dsh', 'task-fsm-state.json')

/**
 * A synthetic ledger shaped like the production one: 283 records with a
 * worktree-plan block and ten history entries each, sized to land near
 * `TARGET_BYTES` after `JSON.stringify(file, null, 1)` (the exact format
 * `save()` writes). The caller grows `planRepeat` until the serialized size
 * reaches the production scale, so the baseline never drifts small.
 * @param tasks - number of records to generate.
 * @param planRepeat - how often each record repeats its plan block (size knob).
 * @returns the document.
 */
function syntheticLedger(tasks = 283, planRepeat = 3): FsmFile {
  const file = emptyFsmFile()
  file.scopes['content/tech/ai/dsh'] = {
    intent: '施工',
    prio: 'yellow',
    declaredAt: '2026-12-10T00:00:00.000Z',
  }
  const plan = '## 七、worktree 预案（G1）\n\n- `python scripts/worktree/worktree.py create fsm-route-perf-1202 --repo dsh-web`\n- 跨仓需另开对应 worktree；改文件限 `packages/dsh-task-fsm/src/**`\n- 落地走 `land.py commit → push → merge`，两主检出只读\n'
  for (let i = 0; i < tasks; i++) {
    const ref = `content/tech/ai/dsh/tasks.md#synthetic-baseline-${String(i).padStart(3, '0')}`
    file.tasks[ref] = {
      version: 1,
      taskRef: ref,
      scope: 'content/tech/ai/dsh',
      state: 'done',
      queue: 'none',
      title: `合成基准任务 ${i} —— FSM 路由逐请求全量校验性能面的等规模夹具（fsm-route-perf-1202）`,
      worktreePlan: plan.repeat(planRepeat),
      attempts: { redisp: 0, autofix: 0 },
      history: Array.from({ length: 10 }, (_, j) => ({
        event: 'E1' as const,
        from: 'backlog' as const,
        to: 'active' as const,
        at: `2026-12-${String((j % 27) + 1).padStart(2, '0')}T00:00:00.000Z`,
      })),
    }
  }
  return file
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

/**
 * A fixture grown to production scale (≥90 % of `TARGET_BYTES` serialized) —
 * a small fixture would quietly under-measure the walk.
 * @returns the production-scale document.
 */
function productionScaleFixture(): FsmFile {
  let planRepeat = 3
  let fixture = syntheticLedger(283, planRepeat)
  while (Buffer.byteLength(JSON.stringify(fixture, null, 1)) < TARGET_BYTES * 0.9 && planRepeat < 40) {
    planRepeat += 2
    fixture = syntheticLedger(283, planRepeat)
  }
  return fixture
}

describe('fsm-route-perf-1202 performance baseline (synthetic production-scale ledger)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function scratch(): { store: FsmStore; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'task-fsm-perf-'))
    dirs.push(dir)
    const path = join(dir, 'task-fsm-state.json')
    return { store: new FsmStore(path), path }
  }

  /**
   * A scratch store seeded with production-faithful bytes: a verbatim copy of
   * the live ledger when it exists (read-only source — the copy, never the
   * original, is what gets written), otherwise the synthetic scale fixture.
   * @returns the store, its path, and which fixture source was used.
   */
  function scratchWithLedger(): { store: FsmStore; path: string; source: string } {
    const { store, path } = scratch()
    if (existsSync(PRODUCTION_LEDGER)) {
      copyFileSync(PRODUCTION_LEDGER, path)
      return { store, path, source: 'production-ledger-copy' }
    }
    store.save(productionScaleFixture())
    return { store, path, source: 'synthetic-production-scale' }
  }

  it('read path: hot p95 < 500 ms (cold first read printed, excluded from median)', () => {
    const { store, path, source } = scratchWithLedger()
    const raw = readFileSync(path, 'utf8')
    const bytes = Buffer.byteLength(raw)
    console.log(`[fsm-perf] fixture=${source} ledger bytes=${bytes} tasks=${Object.keys(JSON.parse(raw).tasks ?? {}).length}`)
    // Same scale as the production ledger the fix targets (2026-12-10 read).
    expect(Math.abs(bytes - TARGET_BYTES) / TARGET_BYTES).toBeLessThan(0.15)

    // Cold read: a fresh store has no cache, so this pays the full walk —
    // printed alone (判据 1: 首跑单独标注、不进中位).
    const coldStore = new FsmStore(path)
    const t0 = performance.now()
    coldStore.load()
    const coldMs = performance.now() - t0
    console.log(`[fsm-perf] COLD first read (full validation, excluded from median): ${coldMs.toFixed(1)} ms`)

    // Hot reads = the GET /state handler's work: load() (cache hit) + the
    // response serialization the route performs.
    store.load() // warm the same instance
    const runs: number[] = []
    for (let i = 0; i < 10; i++) {
      const s = performance.now()
      const file = store.load()
      JSON.stringify(file) // response body the handler writes back
      runs.push(performance.now() - s)
    }
    const sorted = [...runs].sort((a, b) => a - b)
    const median = percentile(sorted, 50)
    const p95 = percentile(sorted, 95)
    console.log(`[fsm-perf] HOT read runs (load + response stringify): ${runs.map((r) => r.toFixed(1)).join(' / ')} ms`)
    console.log(`[fsm-perf] HOT median=${median.toFixed(1)} ms  p95=${p95.toFixed(1)} ms  stats=${JSON.stringify(store.stats)}`)

    expect(store.stats.hit).toBeGreaterThanOrEqual(10)
    expect(p95).toBeLessThan(500)
  }, 120_000)

  it('write path: update() full chain measured — the basis for the 5 s dispatch budget', () => {
    const { store, source } = scratchWithLedger()
    console.log(`[fsm-perf] write fixture=${source}`)
    store.load() // warm: production writes run against a warm read
    const hitsBeforeWrites = store.stats.hit
    const missAfterWarm = store.stats.miss

    const runs: number[] = []
    for (let i = 0; i < 3; i++) {
      const s = performance.now()
      store.update((file) => {
        file.scopes[`bench/scope-${i}`] = {
          intent: 'bench',
          prio: 'yellow',
          declaredAt: `2026-12-10T00:00:${String(i).padStart(2, '0')}.000Z`,
        }
        return null
      })
      runs.push(performance.now() - s)
    }
    const sorted = [...runs].sort((a, b) => a - b)
    const median = percentile(sorted, 50)
    console.log(`[fsm-perf] WRITE runs (update = load hit + mutate + save incl. write-time validation): ${runs.map((r) => r.toFixed(1)).join(' / ')} ms`)
    console.log(`[fsm-perf] WRITE median=${median.toFixed(1)} ms  → dispatch 5000 ms budget margin=${(5000 - median).toFixed(0)} ms`)
    console.log(`[fsm-perf] WRITE writeStats=${JSON.stringify(store.writeStats)}`)

    // §二.2 写面按实测定档: the seam's AbortSignal.timeout(5_000) holds with
    // the write-time validation inside save() included.
    expect(median).toBeLessThan(5_000)
    // fsm-write-validate-1211 判据 2: 写更新链中位 **< 1000 ms**（降载目标；
    // 同口径前值 = 2983–3045 ms median，2026-12-11 `.tmp/bench-write.ts` 三轮
    // 实测）。5 s 预算断言保留在上面 —— 判据只收紧、不放松。
    expect(median).toBeLessThan(1_000)
    // 降载必须是自己跑出来的，不是别处变快：全程零回落到全量走查。
    expect(store.writeStats.fallback).toBe(0)
    expect(store.writeStats.fast).toBeGreaterThanOrEqual(3)
    // 判据 2 at scale: every read inside the write chain was a hit — the
    // only miss ever recorded is the cold first read of the seeded ledger.
    expect(store.stats.hit - hitsBeforeWrites).toBeGreaterThanOrEqual(3)
    expect(store.stats.miss).toBe(missAfterWarm)
    expect(missAfterWarm).toBeLessThanOrEqual(1)
  }, 120_000)
})
