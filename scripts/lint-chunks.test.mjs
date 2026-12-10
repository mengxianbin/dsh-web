import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHUNKS } from './lint-chunks.mjs'

/**
 * lint 接闸与分片钉死契约（heavy-lint-split-1202 分期③，T2 回执 = ask
 * `t2-dshweb-lint` 2026-12-10：「CI 也应该一视同仁，统一走分片规则」）。
 *
 * 纯字符串/结构断言（同 heavy-gate-wiring.test.mjs 口径）：CI runner 无 D:/ 也能跑。
 * 断言面 = ① `lint` 进闸（改指孪生）② `heavy:lint` 走分片 runner 的闸形
 * ③ 分片表字节 ④ ci.yml 跑同一张分片表（无闸直跑 = CI 面，report-only 保留）
 * ⑤ runner 内闸接线（跨仓绝对路径形）。
 * ⛔ 不碰 heavy-gate-wiring.test.mjs（在途 #heavy-test-split-1202 将编辑它，零双改）。
 */
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

test('lint enters the gate through the heavy:lint twin', () => {
  assert.equal(scripts.lint, 'pnpm run heavy:lint')
})

test('heavy:lint runs every chunk behind the harness heavy-io gate', () => {
  assert.equal(scripts['heavy:lint'], 'node scripts/lint-chunks.mjs --gated')
})

test('chunk partition (heavy-io-jobs.md §A directory chunks, tracked lintable 1997/830/122)', () => {
  assert.deepEqual(CHUNKS, [
    { name: 'pkg', paths: ['packages'] },
    { name: 'web', paths: ['market'] },
    { name: 'misc', paths: ['scripts', 'shared', 'probe', 'docs', 'tests', 'playwright.config.ts'] },
  ])
})

test('ci.yml lints through the same chunk table, report-only kept (CI 一视同仁走分片)', () => {
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(ci, /run: node scripts\/lint-chunks\.mjs \|\| true/)
  assert.doesNotMatch(ci, /run: pnpm lint \|\| true/)
})

test('the runner wires the harness gate by the accepted absolute machine binding', () => {
  const source = readFileSync(join(ROOT, 'scripts', 'lint-chunks.mjs'), 'utf8')
  assert.match(source, /D:\/tech\/deepseek-harness\/node_modules\/tsx\/dist\/cli\.mjs/)
  assert.match(source, /D:\/tech\/deepseek-harness\/scripts\/heavy-io-gate\.ts/)
  // 片内命令 = targeted hot-path（裸 oxlint + 路径，不命中 full-cold 模式，免 fullcheck 票）。
  assert.match(source, /const OXLINT_BASE = \['--deny-warnings', '--format=unix'\]/)
})
