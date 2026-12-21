/**
 * dsh-session-freeze host entry — the freeze chain extracted out of
 * dsh-task-fsm (freeze-out-fsm-1216 Phase B): session-side freeze projection
 * (freeze-side), dual-threshold mem-floor watcher, freeze ordering, the
 * reclaim-kill leg, and the `/api/session-freeze/*` human endpoints
 * (freeze-api). Mounted by its own bundle patch (`cordis.patch.yml`, 批4) —
 * the FSM package that once mounted it is retired (ask-l8b-1 甲); every FSM
 * type seam is gone (self-held `FreezeControl` / `FreezeRow`, no tsconfig
 * `paths` back into FSM core).
 * @module dsh-session-freeze
 */

export * from './host/freeze-side.ts'
export * from './host/freeze-order.ts'
// L8b 批1 (fsm-retire-closeout-1219): the post-FSM half — plugin entry,
// `/api/session-freeze/*` routes and the native session face. Live since
// 批4 (roster switch): the legacy `/api/task-fsm/*` half (freeze-routes) and
// the §6.2 权限表 (freeze-permission) retired with the auto-freeze leg.
export * from './host/plugin.ts'
export * from './host/freeze-api.ts'
export * from './host/native-source.ts'
export * from './host/kill-audit.ts'
export * from './host/mem-floor-watcher.ts'
export * from './host/pid-session-map.ts'
export * from './host/reclaim-audit.ts'
export * from './host/reclaim-kill.ts'
export * from './host/tier1-signal.ts'
