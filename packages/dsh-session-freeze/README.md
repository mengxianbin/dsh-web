# dsh-session-freeze

English | [中文](README.zh.md)

Session freeze chain for DSH Web (`freeze-out-fsm-1216`): the freeze-side
session projection, the dual-threshold memory-floor watcher, freeze ordering
and the reclaim kill, extracted out of `dsh-task-fsm` so the FSM deprecation
(L8b 批4 — the fsm package is now gone) does not take the freeze chain with it. Host + browser (the
session-row freeze client landed with L8b 批3d), no npm release; the host
face is mounted by the freeze plugin entry — the legacy `/api/task-fsm/*`
half stays on the fsm host entry until 批4.

## What it does

- Freeze-side session projection (`src/host/freeze-side.ts`): frozen/awake
  state per session, written through the projection store
- Dual-threshold memory-floor watcher (`src/host/mem-floor-watcher.ts`):
  the enter line (kill leg) and the wake line evaluated against one reading;
  the auto-freeze leg retired with 批4 (ask-l8b-1 甲)
- Wake/kill ordering (`src/host/freeze-order.ts`): which frozen session wakes
  first and which pid dies first (the auto-freeze order and the §6.2 权限表
  retired with 批4 = fsm-retire-closeout-1219)
- Reclaim kill (`src/host/reclaim-kill.ts`) with the pid-to-session map and
  the tier-1 signal feed
- The four freeze endpoints under `/api/session-freeze/*` (`POST wake`,
  `POST freeze`, `POST freeze-control`, `GET session`) — assembled by
  `makeFreezeApiRoutes` on the freeze plugin entry (the legacy
  `/api/task-fsm/{freeze,wake}` half retired with 批4)

## Dependency direction

- No workspace dependency either way: the one-way runtime edge
  `dsh-task-fsm → dsh-session-freeze` and the reverse type-only name-import
  seam (`dsh-task-fsm/src/...` through tsconfig `paths`) both died with the
  fsm package in 批4 — this package is self-contained.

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
