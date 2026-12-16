# dsh-session-freeze

English | [中文](README.zh.md)

Session freeze chain for DSH Web (`freeze-out-fsm-1216`): the freeze-side
session projection, the dual-threshold memory-floor watcher, freeze ordering
and the reclaim kill, extracted out of `dsh-task-fsm` so the upcoming FSM
deprecation does not take the freeze chain with it. Host-side only — no
browser half, no npm release; the package is mounted from the fsm host entry.

## What it does

- Freeze-side session projection (`src/host/freeze-side.ts`): frozen/awake
  state per session, written through the projection store
- Dual-threshold memory-floor watcher (`src/host/mem-floor-watcher.ts`):
  the redisp floor and the reclaim floor evaluated against one reading
- Freeze ordering and permission (`src/host/freeze-order.ts`,
  `src/host/freeze-permission.ts`): which session freezes first and who may
  freeze it
- Reclaim kill (`src/host/reclaim-kill.ts`) with the pid-to-session map and
  the tier-1 signal feed
- The `POST /api/task-fsm/freeze` and `POST /api/task-fsm/wake` routes —
  behavior unchanged, assembled and mounted by the fsm host entry

## Dependency direction

- One-way runtime edge: `dsh-task-fsm` depends on `dsh-session-freeze`
  (workspace dependency), never the other way around
- The reverse seam is type-only name imports (`dsh-task-fsm/src/...`)
  resolved through tsconfig `paths` — no package.json edge, no workspace
  cycle

## Development

```bash
pnpm --filter dsh-session-freeze typecheck
pnpm --filter dsh-session-freeze test
pnpm --filter dsh-session-freeze build
```

When the fsm side needs the built `dsh-session-freeze` types, run
`pnpm -r build` from the repository root — the topological order builds this
package first.

## License

Apache-2.0.
