/**
 * dsh-session-freeze host entry — the freeze chain extracted out of
 * dsh-task-fsm (freeze-out-fsm-1216 Phase B): session-side freeze projection
 * (freeze-side), dual-threshold mem-floor watcher, freeze ordering, the
 * reclaim-kill leg, and the two human endpoints (`/api/task-fsm/freeze`,
 * `/api/task-fsm/wake`). Mounted by the fsm host entry
 * (`dsh-task-fsm/src/index.ts` imports this package — one-way old→new, no
 * workspace cycle; the type-only seam back into FSM core travels through
 * tsconfig `paths`, see tsconfig.json).
 * @module dsh-session-freeze
 */

export * from './host/freeze-side.ts'
export * from './host/freeze-order.ts'
export * from './host/freeze-permission.ts'
export * from './host/freeze-routes.ts'
// L8b 批1 (fsm-retire-closeout-1219): the post-FSM half — plugin entry,
// `/api/session-freeze/*` routes and the native session face. Dormant until
// the roster switch (批4); the legacy `/api/task-fsm/*` half above keeps
// serving until the client migrates (批3d).
export * from './host/plugin.ts'
export * from './host/freeze-api.ts'
export * from './host/native-source.ts'
export * from './host/kill-audit.ts'
export * from './host/mem-floor-watcher.ts'
export * from './host/pid-session-map.ts'
export * from './host/reclaim-audit.ts'
export * from './host/reclaim-kill.ts'
export * from './host/tier1-signal.ts'
