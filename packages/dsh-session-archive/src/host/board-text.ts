/**
 * Board text cache (archive-verdict-hotspot-1226 ①·板行单读 + 行索引).
 *
 * 治理对象 = 「每 tick 读 1.9MB 板行」：`tasks.md` 现场 1.89MB / 5993 行，
 * 一次 `sealCheck` 里 `e8State` / `handoffFingerprint` / `taskCommits` 三条腿
 * 各自 `readFileSync` + 全扫一遍（实测 35ms 读 + 4ms split + 3ms 扫 ≈ 43ms/次，
 * 单 id 单请求 ≈ 130ms，批 N id 线性放大）。
 *
 * 读法 = **stat 失效的文件级缓存**：每次访问先 `statSync`，`mtimeMs + size`
 * 与缓存一致才复用已切好的行数组；任一不一致 / 首次 / 读挂 → 重新读盘。
 * - 失效方向 = fail-closed：拿不准（stat 挂、读挂）一律回现读，读不到返 `null`
 *   —— 与旧 `readFileSync` 抛错 → `null` 的调用方语义逐字一致。
 * - ⛔ 零 TTL：失效判据只有 stat，不引入「时间到了就当没变」的假新鲜。
 * - 行切分与旧实现逐字同式（`/\r?\n/`），所以 `locateBoardRow` 的行块、
 *   fp 的 sha1 输入**字节等价**（等价夹具钉住）。
 * - 进程内单例 Map，键 = 板文件绝对路径；板文件个位数（tasks.md + 月档分卷），
 *   无淘汰必要；测试可 {@link resetBoardCache} 清零。
 * @module @linxin666/dsh-session-archive/host/board-text
 */

import { readFileSync, statSync } from 'node:fs'

/** One cached board: the stat it was read under + the split lines. */
interface BoardEntry {
  readonly mtimeMs: number
  readonly size: number
  readonly lines: readonly string[]
}

const boardCache = new Map<string, BoardEntry>()

/**
 * Read one board file as lines, through the stat-keyed cache.
 * @param path - absolute board path.
 * @returns the lines (split exactly the way the old reader did), or `null`
 *   when the file could not be stat'ed/read (caller keeps its fail-closed path).
 */
export function boardLines(path: string): readonly string[] | null {
  let mtimeMs: number
  let size: number
  try {
    const stat = statSync(path)
    mtimeMs = stat.mtimeMs
    size = stat.size
  } catch {
    // No stat = no trustworthy cache key → drop any stale entry and answer
    // the same `null` the old `readFileSync` throw folded to.
    boardCache.delete(path)
    return null
  }
  const hit = boardCache.get(path)
  if (hit !== undefined && hit.mtimeMs === mtimeMs && hit.size === size) return hit.lines
  let lines: readonly string[]
  try {
    lines = readFileSync(path, 'utf8').split(/\r?\n/)
  } catch {
    boardCache.delete(path)
    return null
  }
  boardCache.set(path, { mtimeMs, size, lines })
  return lines
}

/** Test seam: drop every cached board (production never calls this). */
export function resetBoardCache(): void {
  boardCache.clear()
}
