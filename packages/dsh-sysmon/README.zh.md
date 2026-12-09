# @linxin666/dsh-client-ui-sysmon

[English](README.md) | 中文

DSH web GUI 插件 sysmon——composer 行与会话头部的实时系统指标读数。它展示宿主
每秒采样的 CPU、内存与磁盘活动，外加低频探测的网络质量读数，并把连续多秒处于
阈值上方的指标染红，让你不用离开对话就能看到机器是否被打满、网络是否健康。

## 能力

- 在 `conversation.composer.dock.trailing` 槽——输入卡下方一行的最右端（21%
  上下文表之后）——挂一枚紧凑 chip，第一行从此只属于会话标题：四个等宽数字读数
  （CPU 忙碌 %、内存占用 %、磁盘忙碌 %、网络），悬停 tooltip 展示磁盘吞吐、
  内存绝对值与网络明细。dock 副本去掉胶囊底色、读数降到与旁边统计药丸一致的
  三级灰，每秒重绘不再抢眼；告警指标仍保持语义错误色全强度——平时安静、出事才
  扎眼。每个数值格带数字位宽下限，读数跨位数变化（15% → 100%）不会带动整行位移。
- 把本地挂钟（`WED MM-DD HH:MM`，2026-10-29 裁定——全屏工作藏掉了系统任务栏时钟；
  星期固定英文三字母、秒数只挂 hover 面，2026-12-09 ask `q34-clock`）
  单独挂进 `conversation.session.header.utilities`、order -20：右侧控件组的首格、
  紧贴 open-in-app 文件夹控件左侧。挂钟走自己的 1s 定时器、不随宿主载荷：宿主卡死时指标读数
  冻结，时间照走，路由 404 也停不了钟。
- 同一枚 chip 同时镜像到 `conversation.header.leading`——无会话时唯一仍渲染的
  头部单元格，空会话隐藏工具行时它也保持可见。两个 chip 座位经模块级挂载信号
  互斥，任何时刻只画一份：dock 副本在两者都会挂载时优先。兜底副本自带挂钟格，
  因为这些状态没有工具行可读。
- 宿主每秒采样：CPU 来自 `os.cpus()` 差分，内存来自 `os.totalmem()` /
  `os.freemem()`，磁盘来自一个常驻 `typeperf` 子进程经 stdout 流式输出的三个
  `PhysicalDisk(_Total)` 计数器。
- **网络质量读数（A 案，2026-10-28 判定）**：延迟半区 = 低频**主动 ICMP
  探测**——宿主每 60 秒对固定国内参照点（`netProbeTarget`，默认
  `api.deepseek.com`）发一个 `ping` 单包，取往返毫秒数；这是与
  `ping <目标>` 同一个单纯概念（纯网络层往返），DNS/TCP/TLS 握手、代理
  隧道与服务端排队**刻意排除在语义之外**（此前连接段口径把这几段叠加成
  500ms 级读数，正是本次换口径的原因）。**展示只此一格**：`19ms` 或
  `—`——10 分钟窗口失败计数、`⚠n` 徽标与网络格红色已于同日「撤失败数
  展示」裁定一并退出展示（窗口太长代表不了当下；失败仍纯被动计数进载荷，
  仅不再渲染）。探测失败不更新读数、**15 秒后快速重试**（成功才回到 60 秒
  节奏，瞬时丢包不再把读数拖成几分钟的 `—`），最后实测值超过 150 秒自然
  老化显 `—`，绝不展示陈旧值；tooltip 明示测量口径（到哪个目标的 ICMP
  往返）。正常节奏每分钟 1 包、32 字节，流量可忽略，`netProbeTarget: ''`
  可整体禁用（显 `—`）。
- 宿主内存里保留十分钟环形缓冲（600 个样本），藏在 `GET /api/sysmon/samples`
  后面，将来加历史视图无需改宿主。
- 告警按「连续样本」而非「单点尖峰」触发：某指标只有连续 `warnStreak` 个样本
  （默认 3）都在阈值上方才染红。
- 各自独立降级：宿主半区关闭时路由 404、读数自隐藏（挂钟不随载荷，照常走时）；
  磁盘子进程停摆超过 5 秒则磁盘读数显示 `—` 而非陈旧值；轮询失败保留上一帧并在
  下个 tick 重试。

## 安装

本包仅支持 link 安装，不发 npm，也不进 `dsh-web-all` 聚合包（其 `typeperf`
采样是 Windows 专属）。

### 从本仓库（开发）

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm install
pnpm --filter @linxin666/dsh-client-ui-sysmon build
dsh plugin --profile web add link:$(pwd)/packages/dsh-sysmon
```

## 配置

插件暴露 schemastery 配置；在 profile 的 `cordis.patch.yml` 插件行覆盖任一键，
然后重启 DSH 服务。

| 键 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 采样器、网络观察者与路由的总开关。 |
| `cpuWarnPercent` | number | `90` | 触发 CPU 染红的忙碌百分比。 |
| `memWarnPercent` | number | `90` | 触发内存染红的占用百分比。 |
| `diskWarnPercent` | number | `90` | 触发磁盘染红的忙碌百分比。 |
| `warnStreak` | number | `3` | 告警所需的连续采样个数。 |
| `netWarnFailures` | number | `1` | 载荷 `net.warn` 标志的窗口失败数阈值（chip 已不据此染红——2026-10-28 撤展示裁定）；`0` 关闭该标志。 |
| `netProbeTarget` | string | `api.deepseek.com` | ICMP 探测的固定参照点（国内、路由稳定）；空字符串禁用探测（RTT 半区显 `—`）。 |

## 安全模型

`GET /api/sysmon/samples` 是只读路由，走共享的 pair-access 栅栏：loopback 请求
恒过，配了 remote-web-ui 的配对设备 cookie 也过；未配对的局域网或隧道请求一律
`403` 拒绝。链路上不传任何凭据、路径或进程名——只有每秒聚合计数器与网络
读数（探测往返毫秒 + 参照点目标名、失败计数、失败来源的 provider 路由名，
如 `deepseek`——路由标识，非端点 URL、非密钥，且后两者仅随载荷传输、chip
不再渲染；`connMs`/`connAt`/`connVia`/`ttftMs` 为已撤读数留下的恒空兼容桩
字段）。

## 已知限制

- 磁盘指标依赖 Windows（`typeperf`）；其他平台上磁盘读数为 `—`，CPU 与内存
  仍可用。
- `_Total` 的 `% Disk Time` 在多队列盘上可能超过 100；显示钳到 100，历史保留
  原值。
- 环形缓冲在内存里，重启即失；尚无视图化历史。
- 兜底副本坐在头部 leading 单元格，因此跨状态时 chip 会从左边缘（无会话 / 空会话）
  移到 composer 行最右端（活动会话），挂钟也随之前移到头部工具行。
- 逐进程归因不在范围内；需要定位真凶时跑 m-note 的
  `scripts/common/io-attribution.ps1`。

## 许可证

Apache-2.0.
