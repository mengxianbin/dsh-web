/**
 * worker 有单底线的板行核 (no-ticket-scan-1203 ②, AGENTS #15 第三缺口 / worker
 * SKILL 撞车核「板行行存在」项接进 host 闸查表): a `bot-worker` dispatch must
 * carry a `taskRef` whose board row actually exists — 无板行不得开工.
 *
 * 判定同源 m-note 板解析 (跨仓无法共享 import, 改一处须同步另一处):
 *   行 = 板文件中围栏外、列首 `- [` 起始的行 (task-status.iter_row_spans 同式:
 *        ``` 围栏翻转, 行头不 lstrip)
 *   task_ref = 行**首行**里第一条 `` `path#slug` `` 反引号引用
 *        (task-block-parse.TASKREF_RE.search(head) 同式; 行内其余引用不算)
 *   该引用与派发 taskRef **逐字相等**才算命中 —— m-note 的 slug_hits 索引键就是
 *        板上原文, 归一化放行会放进 m-note 实际打不中的引用 (fail-closed 口径)
 *
 * 失败形态一律响亮拒派 (400, 不静默放行): 无锚 / 缺目录形态 / 路径逃逸 /
 * 板文件读不到 / 板行不存在 / 板行 checkbox 终态 [x]/[-] 或解析失败
 * (dispatch-gate-add-1216 加法拒派)。本函数是纯读核 —— 不建会话、不写 FSM、不碰 prompt。
 * @module dsh-session-dispatch/host/board-gate
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Verdict of one worker board-row check. */
export type WorkerBoardVerdict = { readonly ok: true } | { readonly ok: false; readonly error: string }

/**
 * First backticked `<path>#<slug>` inside one row head line — mirrors
 * `TASKREF_RE = re.compile(r"`([^#`\s]+#[^`\s]+)`")` searched on the head.
 * @param head - the row's first line (`- [` …).
 * @returns the reference, or undefined when the head carries none.
 */
export function firstTaskRefOfHead(head: string): string | undefined {
  const match = /`([^#`\s]+#[^`\s]+)`/.exec(head)
  return match?.[1]
}

/**
 * Row heads of one board file — fence-aware, column-`- [` only, mirroring
 * `iter_row_spans` (``` toggles with lstrip; heads do not lstrip).
 * @param text - board file contents.
 * @returns every row head line (span first lines), in file order.
 */
export function boardRowHeads(text: string): string[] {
  const heads: string[] = []
  let inFence = false
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (line.startsWith('- [')) heads.push(line)
  }
  return heads
}

/**
 * Fail-closed board-row check for one worker dispatch.
 * @param root - workspace root (registry must expose it; production Workspace always does).
 * @param taskRef - the dispatch's `<board path>#<anchor>` reference.
 * @returns ok when the board carries a row indexed under exactly this taskRef.
 */
export function checkWorkerBoardRow(root: string, taskRef: string): WorkerBoardVerdict {
  const anchor = taskRef.indexOf('#')
  if (anchor <= 0) {
    return { ok: false, error: `taskRef 须为 \`<board path>#<anchor>\` 形态（缺锚无法核板行）: ${taskRef}` }
  }
  if (anchor === taskRef.length - 1) {
    return { ok: false, error: `taskRef 缺 anchor（# 后为空）无法核板行: ${taskRef}` }
  }
  const rel = taskRef.slice(0, anchor).replaceAll('\\', '/')
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) {
    return { ok: false, error: `taskRef 板路径须为工作区内相对路径（绝对路径拒绝）: ${taskRef}` }
  }
  if (rel.split('/').includes('..')) {
    return { ok: false, error: `taskRef 板路径不得越出工作区（.. 拒绝）: ${taskRef}` }
  }
  if (!rel.includes('/')) {
    // task-block-parse 对缺目录形态的行抛 ParseError —— 该引用进不了 m-note 索引,
    // 等价无板行。
    return { ok: false, error: `taskRef 板路径缺目录形态（须含 \`/\`）: ${taskRef}` }
  }
  let text: string
  try {
    text = readFileSync(join(root, rel), 'utf8')
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
    return { ok: false, error: `板行核读不到板文件（fail-closed）: ${rel} — ${detail}` }
  }
  for (const head of boardRowHeads(text)) {
    if (firstTaskRefOfHead(head) !== taskRef) continue
    // 派发闸终态拒派（dispatch-gate-add-1216，加法拒派 fail-closed）：行 checkbox
    // 四值 → [x]/[-] 终态拒（响亮报文经 routes BOARD_ROW_BLOCKED 400 出口），
    // [ ]/[/] 放行；四值外 / 解析失败 = fail-closed 拒（宁拦不放）。
    const box = /^- \[(.)\]/.exec(head)
    if (box === null) {
      return { ok: false, error: `板行 checkbox 解析失败（fail-closed 拒派，dispatch-gate-add-1216）: 行头=${head.slice(0, 120)}` }
    }
    const mark = box[1]
    if (mark === 'x' || mark === '-') {
      return { ok: false, error: `板行终态拒派: 行状态=[${mark}]（dispatch-gate-add-1216 加法拒派：[x]/[-] 终态行不派，fail-closed）` }
    }
    if (mark === ' ' || mark === '/') return { ok: true }
    return { ok: false, error: `板行 checkbox 四值外（fail-closed 拒派，dispatch-gate-add-1216）: 行状态=[${mark}] 行头=${head.slice(0, 120)}` }
  }
  return { ok: false, error: `板行不存在: ${taskRef} 在 ${rel} 中无按此引用索引的行（无板行不得开工）` }
}
