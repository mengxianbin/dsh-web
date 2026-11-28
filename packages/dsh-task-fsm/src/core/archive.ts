/**
 * Archive layering + terminal notification (design §5, revised by
 * archive-reliable-managed-1128 B-⑨): 归档面 = 记录落终态时归自己的会话
 * （带 managedOnly 由托管档逐 id 放行）；根/子不再分归档路径（父归子与 E19
 * 二阶归档两条旧腿退役），根只多一个 E18 终态通知面。Pure planning
 * functions — the archive verb itself stays with the caller
 * (dsh-session-archive shared service §7.3); this module only decides WHO
 * archives WHAT and WHO gets notified.
 * @module @linxin666/dsh-task-fsm/core/archive
 */

import type { FsmFile, TaskRecord } from './schema.ts'
import { deriveQueue } from './queue.ts'

/** Layering verdict for one task (§5 表, B-⑨ 后). */
export interface ArchivePlan {
  taskRef: string
  /** 根 = no parent (root/non-root 只区分通知面, 不再区分归档路径). */
  root: boolean
  /** Child taskRefs of this task (subgraph reading; the parent no longer archives them). */
  children: string[]
  /** Child session ids (subgraph reading for the plan face; each session archives itself at its own terminal). */
  childSessions: string[]
  /** 根终态: E18 入队待查收通知（黄档）. */
  notify: boolean
}

/** Child records of one parent (§5 父归面; prefix = 子图键 §8.1). */
export function childrenOf(file: FsmFile, taskRef: string): TaskRecord[] {
  return Object.values(file.tasks).filter((record) => record.parent === taskRef)
}

/**
 * Compute the archive layering plan for one task (§5, B-⑨ 修订).
 * @param file - the fsm state file.
 * @param taskRef - the task being closed.
 * @returns the plan (children readings / notify flag).
 */
export function archivePlan(file: FsmFile, taskRef: string): ArchivePlan {
  const record = file.tasks[taskRef]
  if (record === undefined) {
    return { taskRef, root: true, children: [], childSessions: [], notify: false }
  }
  const children = childrenOf(file, taskRef)
  const root = record.root === true || record.parent === undefined
  const done = record.state === 'done'
  const awaiting = record.pendingAck === true
  return {
    taskRef,
    root,
    children: children.map((child) => child.taskRef),
    childSessions: children
      .map((child) => child.session?.id)
      .filter((id): id is string => typeof id === 'string' && id !== ''),
    // E18 只对根终态（done + 待查收 + 黄档在场）——通知面保留, 归档授权不再挂它。
    notify: root && done && awaiting && deriveQueue(record).tier === 'yellow',
  }
}

/**
 * Records awaiting the human receipt (E18 → E19, §5 终态通知).
 * @param file - the fsm state file.
 * @returns every `[x] 待查收` record in taskRef order.
 */
export function pendingReceipts(file: FsmFile): TaskRecord[] {
  return Object.values(file.tasks)
    .filter((record) => record.state === 'done' && record.pendingAck === true)
    .sort((a, b) => a.taskRef.localeCompare(b.taskRef))
}
