#!/usr/bin/env node
/**
 * lint-chunks — dsh-web oxlint 分片单源 + 逐片过闸 runner（heavy-lint-split-1202 分期③）。
 *
 * 判据源（用户 2026-12-10，ask `t2-dshweb-lint` 回执原话）：「CI 也应该一视同仁，
 * 统一走分片规则，不然内存可用性还是守不住」——本地与 CI 跑**同一张分片表**。
 *
 * 分片 = heavy-io-jobs.md §A 目录 chunk 法（tracked lintable 文件数 1997 / 830 /
 * 122 定界；`.oxlintrc.json` ignorePatterns 已排除 satellites/ 等，不入片）。
 *
 * 为什么是 runner 脚本而不是 package.json `&&` 链（实测定案 2026-12-10）：
 * oxlint findings 为 error 级（`.oxlintrc.json` categories 全 error + `--deny-warnings`，
 * 实测 pkg 片 1587 findings → exit 1），`&&` 链会在首片截断后续片（覆盖缺失）；
 * `;` 链在 pnpm 默认 script-shell（Windows cmd，仓/用户 .npmrc 均无 script-shell 配置）
 * 不可移植；`&` 在 sh 是并行（CI 内存 ×3，反指标）。runner 语义 = 所选片全部执行、
 * 退出码取最差片（与改前 `oxlint .`「有 findings 即非零」同向，agent 看退出码不被骗）。
 *
 * 用法：
 *   node scripts/lint-chunks.mjs            无闸直跑（**CI 专用面**：GitHub runner 无
 *                                           本机 D:/ 闸路径，且闸内 CI=true 本就
 *                                           reason=ci 透传——CI 的内存控制 = 分片本身）
 *   node scripts/lint-chunks.mjs --gated    逐片过 harness heavy-io-gate（一片一持一放）
 *   node scripts/lint-chunks.mjs --only <名> 只跑一片（实测/排障，可与 --gated 同用）
 *
 * 钉死契约：scripts/lint-chunks.test.mjs（分片表 + package.json 两键 + ci.yml 行）。
 */
import { spawnSync } from 'node:child_process'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** 分片表（唯一事实源；改动必须过 lint-chunks.test.mjs 钉）。 */
export const CHUNKS = [
  { name: 'pkg', paths: ['packages'] },
  { name: 'web', paths: ['market'] },
  { name: 'misc', paths: ['scripts', 'shared', 'probe', 'docs', 'tests', 'playwright.config.ts'] },
]

const OXLINT_BASE = ['--deny-warnings', '--format=unix']

// 跨仓绝对路径闸形 = 已接受的机器绑定（同 package.json heavy:* 与
// scripts/heavy-gate-wiring.test.mjs docstring 口径：dsh-web 无本地闸副本，单一来源 plan A）。
const GATE_TSX_CLI = 'D:/tech/deepseek-harness/node_modules/tsx/dist/cli.mjs'
const GATE_SCRIPT = 'D:/tech/deepseek-harness/scripts/heavy-io-gate.ts'
const OXLINT_BIN = join(ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint')

/**
 * 跑一片。
 * @param chunk - 分片定义。
 * @param gated - true = 片命令套 harness 闸；false = 直跑（CI 面）。
 * @returns oxlint/闸 的退出码（spawn 失败 = 1，响亮打印）。
 */
function runChunk(chunk, gated) {
  const args = [...OXLINT_BASE, ...chunk.paths]
  const result = gated
    ? spawnSync(process.execPath, [GATE_TSX_CLI, GATE_SCRIPT, ['oxlint', ...args].join(' ')], {
        stdio: 'inherit',
        cwd: ROOT,
        // 闸的内层 shell 需要解析 `oxlint`（.bin 不在直调 node 的 PATH 里）。
        env: { ...process.env, PATH: join(ROOT, 'node_modules', '.bin') + delimiter + (process.env.PATH ?? '') },
      })
    : spawnSync(process.execPath, [OXLINT_BIN, ...args], { stdio: 'inherit', cwd: ROOT })
  if (result.error !== undefined) {
    console.error(`[lint-chunks] spawn failed: ${result.error.message}`)
    return 1
  }
  return result.status ?? 1
}

/**
 * 主流程：解析选片 → 逐片执行 → 聚合最差退出码。
 * @param argv - 不含 node/script 的参数。
 * @returns 进程退出码。
 */
function main(argv) {
  const gated = argv.includes('--gated')
  const onlyIdx = argv.indexOf('--only')
  let selected = CHUNKS
  if (onlyIdx !== -1) {
    const name = argv[onlyIdx + 1]
    selected = CHUNKS.filter((chunk) => chunk.name === name)
    if (selected.length === 0) {
      console.error(`[lint-chunks] unknown chunk ${String(name)} (have: ${CHUNKS.map((chunk) => chunk.name).join(', ')})`)
      return 2
    }
  }
  let worst = 0
  for (const chunk of selected) {
    console.log(`[lint-chunks] ${gated ? 'gated' : 'raw'} ${chunk.name}: oxlint ${OXLINT_BASE.join(' ')} ${chunk.paths.join(' ')}`)
    const code = runChunk(chunk, gated)
    if (code !== 0 && worst === 0) worst = code // 任一片非零 → 整体非零（取首个非零码）
  }
  return worst
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
