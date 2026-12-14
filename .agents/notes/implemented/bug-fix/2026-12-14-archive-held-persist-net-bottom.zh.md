# Agent Note: ARCHIVE-HELD 押后意图持久化 + 轮 end 补归网底认账

Status: implemented

## 问题（Problem）

归档腿刻意把 POST 从 E8 押到 E17 save 背书那一笔（archive-abort-save-1202：落 `done` 就 POST 会在 10 秒内打断 push/merge、代码困死 worktree）。但「押后」本身只有一行 `console.warn`（`ARCHIVE-HELD ... reason=no-E17-yet`）加一个内存里的指望——轮 end 网底会来补。网底（`janitor.ts` 的 `releaseDeferred`）只查 `readFsmDoneRows`：会话要在轮 end 被补归，前提是它的 FSM 记录**当时仍是 `done` 且仍点名该会话**。

派发竞态打破了这个前提（2026-12-14 实证 = `session-fe64a5c0`）：E8 落于 05:32:28Z，67 秒后新 fire 把记录重绑（E22 backlog + E1 active，挂 `session-a3d69b27`），轮 end 那一刻已找不到点名 `session-fe64a5c0` 的 done 行——意图随 warn 一起蒸发，会话留在未归档面，只剩人工点归档或 7 天 `unarchived-stale-episode` 升级两条路，正是 auto-repair 线要消灭的注意力税。自归档旁路按设计封死：身份三分类表（R16）判 `bot-worker` 什么都不归，冒充 `manual` 同裁定明令禁止。

## 决定（Decision）

两处协同改动：

1. **押后意图落在 FSM 记录本体**（`packages/dsh-task-fsm`）：`TaskRecord` 新增可选字段 `heldArchive: { sessionId, at }[]`，在 `RecordSchema` 里声明为 `.default(undefined)`（schemastery 裸数组缺键会注 `[]`，3.18 实测 —— 必须显式 undefined default 才是真缺位、不给老账注入空数组；在位则 fail-closed 校验形状）。`routes.ts` 在交归档腿的三个点记账：E8 且历史已含 E17（当场 POST）、E8 无 E17（押后窗口）、E17 放行分支（其 POST fail-open）。条目 sticky —— 永不主动清 —— 同会话去重、只留最近 8 条，长寿记录不会无限增长。
2. **补归网底认这笔账**（`packages/dsh-session-archive`）：`reconcile.ts` 新增 `parseFsmArchiveIntents` / `readFsmArchiveIntents`（一次读、一遍扫，done 扫描 + **任意状态**记录上的押后行；`parseFsmDoneRows` / `readFsmDoneRows` 变为行为逐字等价的视图，既有调用方零改动），`releaseDeferred` 在 done 行命中**或**持久化押后意图命中时补归，留痕 `SERIAL-NET ... via=done|held`。

sticky 之所以安全，是因为台账早退在前：已归档的会话在扫描前就返回，重复放行由 `already-archived` 兜底。所有既有闸原样生效 —— 身份闸（`serial-release` 按通道名解析为 human）、托管档闸（`bot-*` 默认托管）、收口闸、串行 `noStopTurn` 重放规则。

## 测试（Testing）

- `dsh-task-fsm/tests/archive-leg.spec.ts`：新例钉完整竞态形 —— E8 押后零 POST + warn 留痕、意图从 store 读回（写盘 → `RecordSchema` 往返）、E17 照旧放行 POST 且 sticky 条目仍在、E22 重绑后条目仍在（`...record` 展开保全）。
- `dsh-task-fsm/tests/schema-store.spec.ts`：`parseFsmFile` 往返 `heldArchive`、缺键保持缺位（`.default(undefined)`；schemastery 裸数组会注 `[]`）、坏形状 fail-closed 拒收。
- `dsh-session-archive/tests/janitor.spec.ts`：网底仅凭持久化意图就归档被重绑（非 done）的记录（`SERIAL-NET ... via=held`）、无 done 行无意图的会话轮 end 不被动、已归档的押后意图在台账早退（零 net 留痕）。
- `dsh-session-archive/tests/half-states.spec.ts`：组合解析从任意状态收押后行并归一 id、逐条残缺容错不炸、整档损坏照旧响亮（错误与拆分前逐字一致）、done 扫描与旧行为逐字同源。

## 备选与否决（Alternatives considered）

- **另立 `$DSH_HOME` 下的押后意图文件。** 否决：`dsh-task-fsm` 写、`dsh-session-archive` 读 = 在 FSM 台账（janitor 本来就读它）旁边再立第二本跨包事实源，原子性与生命周期都要另讲一遍；记录本体已经是双方都在碰的唯一持久工件。
- **E17 放行 POST 时清掉条目。** 否决：那个 POST 本就 fail-open（失败只留痕、不回滚 FSM 写入），发即清 = 恰好把它要覆盖的失败路径重新变回丢意图；改用台账让 sticky 条目无害化。
- **把网底放宽成从记录历史推断意图**（「该会话曾绑过曾 done 的记录」）。 否决：没有显式承诺的启发式，跨重绑链难推理，还会归档压根没交给归档腿的会话。
- **让 bot-worker 会话自归档。** 否决：身份三分类表（R16）是用户裁定 —— `bot-worker` 什么都不归 —— 冒充 `manual` 绕表被同一裁定明令禁止。
- **当运维问题靠重启/手工清。** 否决：此处重启恒归人，重启只清一次内存态（下一次竞态照样造孤儿），而这条任务线存在的意义就是消灭这一类注意力税。

## 后果（Consequences）

- E8→E17 窗口竞态不再孤儿化值守会话：记录被重绑后轮 end 补归仍能找到持久化意图，未来的竞态自愈，不再以 7 天升级的形式烧人工。
- 本改动之前已孤儿的会话（含 `session-fe64a5c0`）没有持久化意图、不受影响 —— 仍需一次人工归档或走 stale-episode 路径。
- sticky 条目随记录长寿；归档后台账早退使其惰性，同会话去重 + 8 条上限兜住增长。
- 改动要等用户重启 DSH 服务（host 代码）才生效；本工作不执行任何重启。
