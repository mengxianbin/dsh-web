# progress · 归档门 4T 两处假绿口修复（archive-gate-fakegreen-1203）

date 实读 = win_bash `date` → 2026-12-03（CST）；taskRef = `content/tech/ai/dsh/tasks.md#archive-gate-fakegreen-1203`；
判据源 = 2026-12-03 14:07 CST ask 回执（Q1=C 加第三源、Q2=授权接线 `--commits`），T2 裁定在案、施工中不回问。

## 1. 施工顺序 1 · 附带读数（裁定条件：拿不到不许跳过）

读数脚本 = 本树 `.tmp/read-none-sources.mjs`（全程只读：归档台账 + 活 bindings API + FSM 状态文件 + 转录 zstd 解帧）；
实读时间 = 2026-12-03T06:57:16Z（= 14:57 CST）。

- 近 **N=100** 次归档（台账共 734 条）中：**双源皆无 = 49 / 100**（源A 快账无记录 ∧ 源B FSM 无记录；四维门上线 2026-11-26 后的占 47）。
- 49 例里**转录现存 = 20**、转录已被 reaper 删掉 = 29。
- **转录现存的 20 例：20/20 含 taskRef、20/20 有收口痕迹（SAVE_STATUS=）**——即「其实干过活」= **20/20**；
  最大一例 501 条消息（asst 476），`source=auto` 绿归 17 例 = 现行代码全部判 `4t-non-task` 放行。
- **C 案直接命中面 = 20**（转录含 taskRef → 改走四维）；taskRef 分布：`taskbook-closeout-source-1124` 17、
  `lamp-wiring-1126` 1、`freshness-pill-1201` 2、`docs/architecture.md#application-launch` 1（doc 标题锚 = 已识别的
  误拦面，方向 = 宁误拦不误放，_ascii slug 形状无法与板行锚区分_）。
- 转录已删的 29 例 = 第三源 git 腿兜底面（其转录证据已随 reaper 消失，正是「三重易失」实证；git 腿命中率未量化 =
  这些会话的 workspace 归属多数已随物理删除离册，生产路径落 `unreadable → UNKNOWN → 拦`，不再假绿放行）。
- **结论：C 的收益 = 近 100 次归档里至少 20 例「干过活的会话被当非任务删掉」被拦下改判四维（占双源皆无的 41%）**；
  没有这个数无法证明加第三源不是过度设计——现读数在场。

## 2. 两处短路的修法（裁定方案原样落地，零改道）

- **口① = C · 加第三源**（`archive-verdict.ts` dim1）：`binding=none ∧ FSM 可读无命中` 不再直接 `nonTask`——
  先 grep **转录**（`transcriptTaskRef`，多帧 zstd 解码后按 `<path>.md#<slug>` 形状取首个 taskRef），
  未中再 grep **workspace git commit**（`commitTaskRef`，`git log --format=%B` 全史 0.275s/2.2MB 实测）。
  命中 = 是任务 → 带该 taskRef 走正常四维（contract 读数 `transcript-taskref` / `commit-taskref`）；
  两腿都读净且无命中 → 才 `nonTask` 放行（A-3 语义不变）；任一腿读不到 → `third-source-unreadable` → `UNKNOWN → 拦`
  （availability④ 宁误拦不误放）。**fold 规则本体零改**（`unreadable → UNKNOWN → 拦` 本来就对，本单只堵绕过它的短路）。
- **口④ = 接线 `--commits`**（dim4）：debt 维改吃 save 行 `hashes=`（`saveHashesOf` 解析）作提交轴——
  有 hashes → `debt-scan.py --json --root <r> --commits <h1,h2,…>`（`debtScanArgs` 纯函数导出可单测）；
  `hashes=` 空 = 真·无提交 → 不带 `--commits` 走暂存档 → `diff 为空` 才 pass。
  memo 键随轴改 `debt:<root>|<commits>`（同请求同轴仍只扫一次，dedup 断言不回归）。
- **边界遵守**：debt-scan.py 词表与判定零改（只传参）；e8 / pushed 两维零动；不重启 dsh web；dsh-web 主检出只读、专树施工。

## 3. 施工与门（2026-12-03 实读，全部带用户豁免 token `heavy-io-skip-until-optimize-1201` 过 heavy-io 闸）

- 代码 = 本树 `packages/dsh-session-archive/src/host/archive-verdict.ts`（第三源 + `--commits` 接线 + `debtScanArgs`/`saveHashesOf` 纯函数导出）、
  `seal.ts`（导出 `decodeBuffer`，零行为改动）、`janitor.ts`（接 `sessionDir` 档位）；夹具 = `tests/fixtures.ts`（`taskRefEvidence` 两腿可配）+
  `tests/archive-verdict.spec.ts` 新增 13 条（第三源 4 / debt 接线 4 / 生产真腿 3 / 真 debt-scan.py 端到端 2）。
- **判据 5 门读数**：
  - `pnpm --filter @linxin666/dsh-session-archive typecheck` = **exit 0**（`tsgo` src + test 双 program）。
  - 包测试 `vitest run` = **431/431 全绿（36 文件，exit 0，16:18 实读）**；此前 3 次并行跑各挂 1 条、
    每次红的都是与本单零交集的负载敏感既有探针（`seal-gitprobe` 21 轮冷判 p95 探针 / `routes` 响应缓存头），
    单跑复核全绿（`seal-batch p50=223ms p95=249ms`、`routes 20/20`）——机房 IO 冻结期抖动，非回归。
  - 主 spec 单跑 = **38/38**，判据①②③④逐条绿（含真 python + 真 git + 真 `debt-scan.py` 端到端：
    验收③ `debt-markers-1 → 4t-red-debt`、验收④ `hashes= 空 → no-diff-to-scan → DONE`）。
  - `oxlint`（改动 5 文件 scoped）= **11 条，与 dev 主检出同 11 条逐条同款**（行号仅随 import 平移）= **本单零新增**；
    整仓 `pnpm lint` 与 `test:standards`（`archive-verdict.spec.ts` 27/2 两组）在 **dev 基线即红**（既有债，`#existing-red-sweep-1202` 同面）。
  - `docs:check` / `i18n:check`（16 err）/ `emoji:check` = **dev 同款红**（mimo-relogin README 配对、他包 i18n、
    `check-mainline-direct-commit.py` 自带 ⛔ 字符）——全部为既有、与本单零交集。
- 施工插曲留痕：① 首装依赖被矩阵 10 拦裸 `pnpm install` → 改 heavy-io-gate 排队；再遇 `heavy-freeze-1130` 硬冻结
  freeze-hold 428s → 按在案用户豁免 token（2026-12-01 原话「被 heavy-io 拦住就授权跳过」）过闸（history.log
  `freeze-pass reason=allow-token` 留痕）；② `test:standards`/`lint` 全量走 full-cold 短票准入，scoped 对账证明零新增后不再全量。
