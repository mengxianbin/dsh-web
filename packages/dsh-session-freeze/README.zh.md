# dsh-session-freeze

[English](README.md) | 中文

DSH Web 的会话冻结链（`freeze-out-fsm-1216`）：冻结侧会话投影、双阈值内存
地板监视器、冻结排序与回收击杀——整链从 `dsh-task-fsm` 摘出，让即将到来的
FSM 废弃不把冻结链一起带走。仅 host 侧——无 browser 半区、不发 npm；由 fsm
的 host 入口挂载。

## 功能

- 冻结侧会话投影（`src/host/freeze-side.ts`）：每会话的冻结/清醒状态，
  经投影 store 写入
- 双阈值内存地板监视器（`src/host/mem-floor-watcher.ts`）：重派地板与回收
  地板共用同一读数评估
- 冻结排序与权限（`src/host/freeze-order.ts`、`src/host/freeze-permission.ts`）：
  谁先冻结、谁有权冻结
- 回收击杀（`src/host/reclaim-kill.ts`）配 pid-会话映射与 tier-1 信号源
- `POST /api/task-fsm/freeze` 与 `POST /api/task-fsm/wake` 路由——行为不变，
  由 fsm host 入口组装挂载

## 依赖方向

- 运行时单向边：`dsh-task-fsm` 依赖 `dsh-session-freeze`（workspace 依赖），
  反向永远不成立
- 反向缝只走类型具名导入（`dsh-task-fsm/src/...`），经 tsconfig `paths`
  解析——无 package.json 边、无 workspace 环

## 开发

```bash
pnpm --filter dsh-session-freeze typecheck
pnpm --filter dsh-session-freeze test
pnpm --filter dsh-session-freeze build
```

fsm 侧需要已构建的 `dsh-session-freeze` 类型时，在仓根跑 `pnpm -r build`
——拓扑序会先建本包。

## 许可证

Apache-2.0。
