# dsh-session-freeze

[English](README.md) | 中文

DSH Web 的会话冻结链（`freeze-out-fsm-1216`）：冻结侧会话投影、双阈值内存
地板监视器、冻结排序与回收击杀——整链从 `dsh-task-fsm` 摘出，让 FSM 废弃
（L8b 批4，fsm 包已删）不把冻结链一起带走。host + browser（会话行冻结 client 随 L8b 批3d
落地），不发 npm；host 面由 freeze 插件入口挂载——遗留 `/api/task-fsm/*`
半边批4 前仍留 fsm host 入口。

## 功能

- 冻结侧会话投影（`src/host/freeze-side.ts`）：每会话的冻结/清醒状态，
  经投影 store 写入
- 双阈值内存地板监视器（`src/host/mem-floor-watcher.ts`）：进场线（kill 腿）
  与唤醒线共用同一读数评估；自动冻腿随批4 退役（ask-l8b-1 甲）
- 醒/杀排序（`src/host/freeze-order.ts`）：哪个冻结会话先醒、哪个 pid 先杀
  （自动冻排序与 §6.2 权限表随批4 退役 = fsm-retire-closeout-1219）
- 回收击杀（`src/host/reclaim-kill.ts`）配 pid-会话映射与 tier-1 信号源
- `/api/session-freeze/*` 四端点（`POST wake`/`freeze`/`freeze-control` +
  `GET session`）——由 freeze 插件入口的 `makeFreezeApiRoutes` 组装挂载
  （遗留 `/api/task-fsm/{freeze,wake}` 半边随批4 退役）

## 依赖方向

- 两侧都无 workspace 依赖：单向运行时边 `dsh-task-fsm → dsh-session-freeze`
  与反向类型具名导入缝（`dsh-task-fsm/src/...` 经 tsconfig `paths`）都随
  fsm 包在批4 消亡——本包自含。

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
