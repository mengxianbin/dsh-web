# dsh-session-dispatch

[English](README.md) | 中文

DSH Web 的纯 REST 会话派发：`POST /api/session-dispatch` 通过 Host 自身的会话服务
创建钉住指定工作区的会话并排入首条提示词，响应 `{ ok: true, sessionId }`。派发可
携带不透明的 `taskRef` 用于防撞：该 taskRef 仍有活会话时同样的派发被 `409` 拒绝。
快账（`$DSH_HOME/dispatch-bindings.json`）的写者已摘（bindings-writer-drop-1203）：
派发不再向快账追加绑定，文件不再随派发增长；快账只剩回归门读口（findAlive）——
`GET /api/session-dispatch/bindings` 端点已随 bindings-retire-consumers-1202 摘除，
读方改走原生面 `GET /api/session.query`。
`POST /api/session-send` 向既有会话投递一条提示词（默认 queue；可选 `mode`
字段可 steer 注入运行中 turn 的下一步边界）。`POST /api/session-stop` 取消既有会话的当前 turn——排队
输入保留，会话可再经 session-send 唤醒。每次派发还会向会话自身的扩展区
（`extensions.attention`，经 `sessionController.updateExtensions` 写入、由 harness
持久化为该会话的 `state.json`——session-attention-ext-1228；设备级
`$DSH_HOME/session-attention.json` 账本由一次性启动迁移退役，置顶腿全废）
声明一个 `sessionClass`（默认 `human`；bot 值班会话为 `bot-boss`；bot 派发的任务
工作为 `bot-worker`；旧字面 `bot` 归一为 `bot-worker`），且每条落账的分类都会折入 `sessionClass` 会话投影，
使该值随 `SessionSummary.projectionValues` 走——与会话 id 同一条列表通道。
仅 Host 侧——本包不声明 `dsh.client` 面，浏览器花名册中
不出现任何条目。

## 动机

程序化派发过去要经独立 CDP Chrome 驱动 Web UI（悬停工作区行、DOM 点击「新建会
话」、向输入框注入任务书、点击发送）。该通道每次派发都要拉起一个浏览器，且布局
一变即碎。本插件用一次回环围栏内的 POST 取代它：无浏览器、无 cookie 铸造、无
UI 耦合。

## 安装

本地 link 安装（本包不发布 npm）：

```powershell
dsh plugin --profile <name> add link:<repo>/packages/dsh-session-dispatch
```

单条 bundle 行（`session-dispatch`）挂载 Host 路由。重启 Host（或依赖 live
patch reload）后激活。

## API

所有路由仅回环可达（RFC 5735 127/8、`::1`、IPv4-mapped，加同源标记）；远程
socket 一律 `403`。

### `POST /api/session-dispatch`

请求体（JSON，至多 1 MiB）：

| 字段 | 类型 | 必填 | 含义 |
|------|------|------|------|
| `workspaceId` | string | 是 | 新会话加入的工作区（钉住工作目录） |
| `prompt` | string | 是 | 首条用户消息，与输入框发送同语义排队 |
| `title` | string | 否 | 会话标题，经 rename 命令应用 |
| `mode` | string | 否 | 传给会话创建的 agent 预设 id |
| `permission` | string | 否 | `read-only`、`workspace-write`、`danger-full-access` 三者之一；提示词前用 `/permission` 钉定 |
| `taskRef` | string | 否 | 调用方自选的不透明任务引用（推荐形如 `<板路径>#<条目锚>`）；拦截重派——活会话判定读原生 `GET /api/session.query` 活行（fsm-retire L8b 批3a 换源）+ 快账活绑定回归门，不再写快账；`bot-boss` 或无锚派发豁免不进闸（boss 轮换不被双跑拦）。`bot-worker` 派发必须携带（worker 有单底线，no-ticket-scan-1203②）：缺失 = `400 TICKET_REQUIRED`，带锚但板行不存在 = `400 BOARD_ROW_BLOCKED`（fail-closed，拒在任何会话动作之前） |
| `sessionClass` | string | 否 | `human`、`bot-boss`、`bot-worker` 三者之一（缺省 = `human`；旧字面 `bot` 按 `bot-worker` 接受）：会话的注意力分类，落为该会话自身的 `extensions.attention` 记录（session-attention-ext-1228），供归档身份门、托管档缺省与悬停卡读用；已退役的默认置顶腿不再应用任何置顶（用户裁定 2026-12-28「UI pin 已废」） |

响应：`200 { ok, sessionId }`、`400` 请求体非法、Host 命令被拒、或 worker 单
被拒（`TICKET_REQUIRED` / `BOARD_ROW_BLOCKED`）、`403` 非回
环、`404` 工作区不存在、`405` 方法错误、`409 { ok, taskRef, sessionId }`
（该 taskRef 仍有活会话；死绑定——会话已归档或已删除——不拦截）。门到投递
整段按 taskRef 在进程内逐个执行：同一 taskRef 并发双派恰一 `200` 一 `409`。
`human` / `bot-boss` 不带 `taskRef` 的派发行为与此前完全一致；
`bot-worker` 不带 `taskRef` 一律 `400` 拒。快账写者已摘
（bindings-writer-drop-1203）：派发不再写快账，响应不再携带
`bindingRecorded` / `bindingError`，绑定写失败分支随写者一并退役，派发只有
一种 `200` 形状。注意力账本写入失败响应 `200` 附 `attentionRecorded: false`。

#### 注意力记录（扩展区载体）

注意力账本把会话分类写进各自的扩展区（`extensions.attention`，每会话一条
string-JSON 记录）：宿主启动 pass 给所有尚无记录的当期工作区成员补 `human`
记录（无出身声明的存量会话按 `human` 计），派发声明在会话创建时当场落账
（记录不同时覆盖——声明是最新的事实），首条真人用户消息兜底前两者漏掉的
会话。**无置顶**：默认置顶腿随设备级账本一并退役（用户裁定 2026-12-28
「UI pin 已废」）。子代理子会话、侧线程与分叉（从不入工作区成员表）既不
记录。行面读不到（`session.query` 挂）时 pass 响亮跳过、绝不覆盖已存分类；
而派发声明——针对本次调用刚创建的会话——即使读回空也照写。

设备级 `$DSH_HOME/session-attention.json` 账本在启动时一次性处理
（`src/host/legacy-attention.ts`）：当期工作区成员的记录经同一条
`updateExtensions` 写路折入各自会话（会话侧较新记录优先，非成员记录按设计
丢弃），随后文件改名为
`session-attention.json.retired-<epoch>`；损坏文档则隔离为 `.corrupt-<epoch>`。
任何一步未落定都保留文件并响亮告警——下次启动重试（⛔ 绝不静默半迁移）。

账本落账的每个分类还会折入 **`sessionClass` 会话投影**
（`src/host/class-projection.ts`，记录类型 `plugin:session-dispatch/attention`）：
活会话经账本的 `onClassSettled` 缝把分类追加进会话自身日志；每次启动一次的回填
pass 把所有已记录分类镜像到记录之前的存量会话——检查点已带该值时零 I/O 跳过，
否则一次写打开追加（仅当记录缺失）加一次冷重折刷新检查点（新投影键不会触发
控制器的冷修复，该回写由回填承担）。此后该值随 `SessionSummary
.projectionValues` 下发，`GET /api/session-dispatch/attention` 保留为诊断读面，
消费方读列表快照。

### `POST /api/session-send`

向既有会话投递一条提示词——等价于在活会话的输入框里人工打字（跨会话投递：
一个会话的产出成为另一个会话的输入）。请求体（JSON，至多 1 MiB）：

| 字段 | 类型 | 必填 | 含义 |
|------|------|------|------|
| `sessionId` | string | 是 | 目标既有会话（此前创建、仍然存活） |
| `prompt` | string | 是 | 要投递的消息 |
| `mode` | string | 否 | `"queue"`（默认）或 `"steer"`；其他取值 400 并点名该字段 |

投递语义：`queue`——默认值，与字段出现之前的线上行为逐字节一致——会话忙时该
消息在当前 turn 跑完后作为独立新 turn 消费，空闲会话直接开 turn；`steer` 把
消息注入当前 turn 的下一步边界，忙会话在它正在跑的 turn 内就读到它，空闲或
已停止的会话保持唤醒开 turn 的既有路径。每笔投递成功的 `steer` 都从投递时刻
跟踪到真正读到它的模型首响，输出一行结构化 `[steer-ack]` 日志。响应：
`200 { ok, sessionId }`——目标会话有未结 ask 卡时另附
`parked: "user-question"` 与 `hint: "已入队，待 ask 结清"`（消息已入 durable
inbox 但被 ask 闸 park，结清后才消费；session-send-park-visibility-1201，
无卡时两字段缺席、与旧响应逐字节一致）、`400` 请求体非法（含未知 `mode`）或
`session/*`
Host 拒绝（会话不存在、已归档或已 dispose）、`403` 非回环、`405` 方法错误。
长正文指针纪律：先落 git（commit），send 只带路径 + 一句指令——900,000 字符
上限是天花板，不是预期用法。

### `POST /api/session-stop`

取消既有会话的当前 turn——面向程序化调用方的 Stop 按钮镜像（继任掐醒卡死的前代、
看门狗在 save/归档跳转前解卡）。Host 侧 cancel 协作式中止活 turn 并保留排队输入，
因此会话可再经 `POST /api/session-send` 唤醒；请求不携带 stop-entry，持久成因保持
entry-less。请求体（JSON，至多 1 MiB）：

| 字段 | 类型 | 必填 | 含义 |
|------|------|------|------|
| `sessionId` | string | 是 | 目标既有会话，其当前 turn 被取消 |
| `actor` | string | 否 | 仅审计标签，写进一行结构化 `[session-stop]` 日志；永不到达 cancel 调用 |

响应：`200 { ok: true, accepted: true }`、`400` 请求体非法或 `session/*`
Host 拒绝（目标不在 attach = `session/not-found`、subagent 归属拒绝）、`403`
非回环、`405` 方法错误。`actor` 只记日志：不扩任何台账 schema。

### `GET /api/session-dispatch/health`

重启核验用存活探针：`200 { ok: true, service: "dsh-session-dispatch" }`。

### `GET /api/session-dispatch/bindings`（已摘除）

端点已随 bindings-retire-consumers-1202 摘除：读方改走原生面
`GET /api/session.query`。快账文件本身保留（append-only 历史；409 回归门
仍经 `findAlive` 读活绑定）。

## 结构

- `src/index.ts`——插件入口：注入 `webServer`、`sessionController`、
  `workspaceRegistry`，注册派发、健康、session-send 与 session-stop
  四条路由；运行注意力启动 pass、首条消息分类钩子与紧随其后的 `sessionClass`
  回填 pass。
- `src/host/class-projection.ts`——`sessionClass` 投影：从
  `plugin:session-dispatch/attention` 记录折出三值分类、活会话追加缝，以及每
  启动一次的账本 → 日志回填（检查点快速路径跳过、写打开追加、冷重折）。
- `src/host/routes.ts`——请求体校验、`taskRef`/绑定契约与路由工厂（派发、
  健康、绑定、session-send、session-stop）。
- `src/host/bindings.ts`——快账：`$DSH_HOME` 下的原子绑定持久化、实时活性查
  询、损坏账本 fail-open 重建。
- `src/host/attention.ts`——注意力账本：每会话一条 `extensions.attention`
  记录，批量读自 `GET /api/session.query?ids=`、经
  `sessionController.updateExtensions` 写入（harness 持久化为该会话的
  `state.json`）；工作区成员门、启动/声明/首条消息三条落账路径，行面读
  不到时 fail-open。
- `src/host/legacy-attention.ts`——设备级 `$DSH_HOME/session-attention.json`
  账本的一次性迁移与退役（成员范围折入、退役/隔离改名、绝不静默半迁移）。
- `src/host/loopback.ts`、`src/host/http.ts`、`src/dsh-home.ts`、
  `src/mount-once.ts`——仓内共享 host 模块的生成副本（改 `shared/host/*` 后运行
  `node scripts/sync-shared.mjs`）。

## 许可证

Apache-2.0
