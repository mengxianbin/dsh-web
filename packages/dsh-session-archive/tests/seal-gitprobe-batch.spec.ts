// @vitest-environment node
/**
 * archive-seal-gitprobe-1117 ③ 批量化 — 探针次数断言 + 沙箱 seal-check 尖峰口径:
 * ① 绿路径 N hash 的 git spawn 恒为 2（1 次 `cat-file --batch-check` + 1 次
 *    `rev-list --count … --not --remotes`；原路 = 至多 3N 次 `-e` + N 次
 *    `branch -r --contains`）——证明快路真的短路、且只短路全绿；
 * ② 死 hash 落回原路后 warn 仍是「恰好 6 条 `git cat-file -e`」原文（2 轮当场
 *    重试 × 3 个候选仓）——快路自身零告警，falsered-1116 语义逐字节不变；
 * ③ 沙箱 seal-check 冷判 21 轮：p95 ≤1200ms、单轮 ≤1500ms（板行基线
 *    1002–3312ms → 日间负载谱内收敛）。探针目标 = m-note 真仓**只读**（无 m-note 整组跳过）。
 *    阈值史 = 500→800（ask `q-accept1-envred`「提高阈值到 800ms」，2026-12-14）→
 *    800→1200 / 1000→1500（ask `q-p95-threshold-2` custom「按推荐」= 裁决简报选项 B，
 *    date 实读 2026-12-14）：800 阈九轮实测仅 1 过（p95 779–1152 / max 805–1411，
 *    零耦合已证波动全来自环境负载），1200/1500 覆盖九轮全谱 9/9 且仍拦板行基线级回归；
 *    本机 git spawn 单发 316–660ms、≥2 spawn 地板 632ms（archive-lamp-head-drift-1212 取证）。
 * @module tests/seal-gitprobe-batch.spec
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeSeal, clearSealMemo } from '../src/host/seal.ts'
import { assistantMsg, createFakeHost, userMsg, writeTranscript, type FakeHost } from './fixtures.ts'

/**
 * `analyzeSeal` minus the archive-seal-criteria-1205 `criteria` field: these
 * legacy whole-object `toEqual` assertions keep their exact pre-criteria
 * shape (verdict / detail / lastLine / followUpCount semantics unchanged by
 * the new field), while the 判据 table itself is asserted in seal-criteria.spec.
 */
function legacySeal(...args: Parameters<typeof analyzeSeal>): ReturnType<typeof analyzeSeal> {
  const { criteria, ...rest } = analyzeSeal(...args)
  void criteria
  return rest
}

/** git spawn 计数（只数 execFileSync('git', …)；夹具建仓的 git 也在内 → 断言前清零）。 */
const gitSpawns = vi.hoisted(() => ({ n: 0 }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: ((...args: unknown[]) => {
      if (args[0] === 'git') gitSpawns.n += 1
      return (actual.execFileSync as (...argv: unknown[]) => unknown)(...args)
    }) as typeof actual.execFileSync,
  }
})

function dirOf(host: FakeHost, id: string): string {
  return join(host.home, 'sessions', '--Users-demo--', id.startsWith('session-') ? id.slice('session-'.length) : id)
}

/** Transcript root event carrying the session cwd — the real transcript shape. */
function sessionRoot(id: string, cwd: string): Record<string, unknown> {
  return { type: 'session', version: 4, id, cwd }
}

/** The endorsement tail save-status.py prints after DONE (背书行形态). */
function endorsedTail(count: number): string {
  return ` commits=${count}/${count} pushedBranch=${count}/${count} merged=${count}/${count} pushedMain=${count}/${count} auditCleaned=yes dirty=0`
}

/** A DONE report whose endorsement line carries the declared list (seal-declare-verify-1107 形态). */
function declaredDone(hashes: readonly string[]): string {
  return `落点头已声明。\n\nSAVE_STATUS=DONE${endorsedTail(hashes.length)} hashes=${hashes.join(',')}`
}

interface BatchRepo {
  dir: string
  hashes: string[]
}

let repoCache: BatchRepo | undefined

/** 3-commit repo whose every commit sits on origin/main's ancestry (hermetic green fixture). */
function batchRepo(): BatchRepo {
  if (repoCache !== undefined) return repoCache
  const dir = mkdtempSync(join(tmpdir(), 'seal-batch-'))
  const run = (args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  run(['init', '-q'])
  run(['config', 'user.email', 'seal@test'])
  run(['config', 'user.name', 'seal'])
  const hashes: string[] = []
  for (const name of ['seed1.txt', 'seed2.txt', 'seed3.txt']) {
    writeFileSync(join(dir, name), `${name}\n`)
    run(['add', '.'])
    run(['commit', '-q', '-m', name])
    hashes.push(run(['rev-parse', 'HEAD']).trim())
  }
  run(['update-ref', 'refs/remotes/origin/main', hashes[hashes.length - 1] ?? ''])
  repoCache = { dir, hashes }
  return repoCache
}

beforeEach(() => {
  clearSealMemo()
})

describe('批量化快路 — 探针次数断言（archive-seal-gitprobe-1117 ③）', () => {
  it('绿路径 3 hash 只打 2 个 git spawn（1 次 batch-check + 1 次 rev-list）', () => {
    const host = createFakeHost()
    const repo = batchRepo()
    writeTranscript(host, 'session-batch', [
      sessionRoot('session-batch', repo.dir),
      userMsg('收口'),
      assistantMsg(declaredDone(repo.hashes)),
    ])
    gitSpawns.n = 0
    const result = legacySeal('session-batch', dirOf(host, 'session-batch'))
    // Then the verdict stays green …
    expect(result.verdict).toBe('DONE')
    // … and the whole judgment cost exactly the two batched probes
    // (原路同形态 = 3 次 `cat-file -e` + 3 次 `branch -r --contains` = 6 spawn)
    expect(gitSpawns.n).toBe(2)
  })

  it('死 hash 落回原路：恰好 6 条 `git cat-file -e` warn + 判红（快路零告警）', () => {
    const host = createFakeHost()
    const repo = batchRepo()
    const dead = 'e'.repeat(40)
    writeTranscript(host, 'session-fallback', [
      sessionRoot('session-fallback', repo.dir),
      userMsg('收口'),
      assistantMsg(declaredDone([repo.hashes[0] ?? '', dead])),
    ])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    gitSpawns.n = 0
    const result = legacySeal('session-fallback', dirOf(host, 'session-fallback'))
    const lines = warn.mock.calls.map((call) => String(call[0] ?? ''))
    warn.mockRestore()
    // Then the endorsement fails closed to the scanner's red …
    expect(result).toEqual({ id: 'session-fallback', verdict: 'UNSEALED', detail: 'no-endorsement', lastLine: expect.any(String) })
    // … the retry ran (2 rounds × 3 candidate repos) …
    expect(lines).toHaveLength(6)
    // … and every warn is the canonical per-hash `-e` line — the batched fast
    // path never warns itself, so falsered-1116 的失败留痕行文一字未变。
    for (const line of lines) {
      expect(line).toContain('[seal-git]')
      expect(line).toContain('git cat-file -e')
    }
  })
})

const MNOTE = 'D:/tech/m-note'

describe.runIf(existsSync(join(MNOTE, '.git')))('沙箱 seal-check 尖峰（m-note 真仓只读探针）', () => {
  it('冷判 21 轮 p95 ≤1200ms 且单轮 ≤1500ms（板行基线 1002–3312ms → 日间负载谱内收敛）', () => {
    const host = createFakeHost()
    // 5 个由 `rev-list --remotes` 直接取出的 hash —— 构造上必然被 remote-tracking ref 包含
    const hashes = execFileSync('git', ['-C', MNOTE, 'rev-list', '-5', '--remotes'], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{7,40}$/.test(line))
    expect(hashes).toHaveLength(5)
    writeTranscript(host, 'session-spike', [
      sessionRoot('session-spike', MNOTE),
      userMsg('收口'),
      assistantMsg(declaredDone(hashes)),
    ])
    const dir = dirOf(host, 'session-spike')
    const samples: number[] = []
    for (let round = 0; round < 21; round++) {
      clearSealMemo() // 每轮清 memo → 强制全探针（冷判口径，等价重启后首判）
      const started = performance.now()
      const result = legacySeal('session-spike', dir)
      samples.push(performance.now() - started)
      expect(result.verdict).toBe('DONE')
    }
    const sorted = [...samples].sort((a, b) => a - b)
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1] ?? 0
    const max = sorted[sorted.length - 1] ?? 0
    // 先落数字再断言：改造前基线跑（stash 掉 seal.ts 改动）也要能读到 p95/max
    console.log(
      `[seal-batch] sandbox seal-check n=${samples.length} p50=${sorted[Math.floor(samples.length / 2)]?.toFixed(0)}ms p95=${p95.toFixed(0)}ms max=${max.toFixed(0)}ms`,
    )
    // Then p95 stays under the 1200ms acceptance line (阈值 800→1200 / 1000→1500 =
    // 判据变更 ask 回执 `q-p95-threshold-2` custom「按推荐」= 裁决简报选项 B，
    // date 实读 2026-12-14；800 阈九轮实测仅 1 过 = p95 779–1152 日间负载方差，
    // 1200/1500 覆盖九轮全谱 9/9) and no single round crosses the widened spike line
    // (archive-lag 基线 1002–3312ms → ≤1500ms 尖峰收敛，仍拦板行基线级回归)
    expect(p95).toBeLessThanOrEqual(1200)
    expect(max).toBeLessThanOrEqual(1500)
    // 执行包络（非判据、非接线）：21 轮 × 本机 git spawn 地板 632ms ≈ ≥13.3s 结构下限，
    // vitest 默认 testTimeout=5000ms 会在断言求值前打死同步 body —— 2026-12-14 run6 实测
    // p95=779ms / max=805ms 双过仍报 "Test timed out in 5000ms"（vitest 4.1.12 报错原文
    // 自荐「pass a timeout value as the last argument」= 第三参数数值超时；options 对象
    // 在本版是第二参形态 it(name, options, fn)，对象写第三参会撞 TS2769）。现判据 =
    // p95≤1200 + max≤1500（阈值裁 = q-p95-threshold-2「按推荐」选项 B 2026-12-14，
    // 前值 800/1000 = q-accept1-envred 同日）。
  }, 30_000)
})
