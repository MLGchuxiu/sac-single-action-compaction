# 更新日志 / Changelog

本文件记录两个包的逐版本改动：`@local/dsh-sac-compact`（压缩插件，[`plugins/dsh-sac-compact`](plugins/dsh-sac-compact/README.md)）
和 `@local/dsh-sac-preset`（GUI 预设，[`plugins/dsh-sac-preset`](plugins/dsh-sac-preset/README.md)）。两条版本线的对应关系见
[docs/VERSIONS.md](docs/VERSIONS.md)。

- **[1.4.0](#140--2026-12-01)** — harness 事实表 + 32K 上限 + 精简 recap（出厂 1.3.0 对照、τ² 全集）
- **[1.3.0](#130--2026-11-28)** — 成本感知折叠 + 预设对齐出厂策略 + 离线更新包
  - 内含 **[1.2.0](#120--2026-11-25)** — 多轮会话修复（上一个发布版本是 1.1.0，所以 1.2.0 的改动也在这里）
- **[English](#english)**

---

## 1.4.0 — 2026-12-01

> 代码定稿于 2026-11-30（九轮迭代）；出厂 1.3.0 对照与 τ²-bench 全集补于 2026-12-01。模型：DeepSeek-V4-Flash-0731（推理模型）。
> 取证与实验全文：[`reports/REPORT-SAC-1.4.0.md`](reports/REPORT-SAC-1.4.0.md)；补充对照：[`reports/REPORT-SAC-130-factory-vs-140.md`](reports/REPORT-SAC-130-factory-vs-140.md)、[`reports/REPORT-TAU2-FULLSET.md`](reports/REPORT-TAU2-FULLSET.md)。

**一句话**：把「精确值」从模型手里拿走——harness 从工具结果里抽出 `key: value` / JSON 对 / 编号，写进一张只增不减的**事实表**，每个 checkpoint 原样渲染，模型只写简短交接；配合绝对水位（整个请求 27K 折、折到 20K、硬保险 29K），**每一次请求都不超过 32,768 token**。同一个推理模型上，1.3.0 的出厂策略过不了 40 条记录的记忆测试，而且按设计守不住这个上限。

### 为什么要改：1.3.0 在 32K 上限下的失效动力学

约束是「任何一次请求的上下文峰值 ≤ 32,768 token」。把 1.3.0 的水位从「固定提示 + 32K」改成绝对值 27K 后，40 条记录的记忆测试（每步读一条 2.7K token 的记录，最后写出全部精确值 + 总额）3 条轨迹全部失败：

| 折叠 | surface 上还在的已读 id | 保留率 | recap 输出 token | 备注 |
|---|---|---|---|---|
| 1–4 | 全部 | 1.00 | 1.5K–2.3K | paper 模板每次重写目标 / 事实 / 修改 / 验证 / 死胡同 / 计划 / 契约 + 整张表 |
| 5 | 32 → 25 | 0.78 | 5.5K | 首试在 4096 截断、重试 |
| 7 | 40 → 26 | 0.65 | 7.6K | 截断 + 重试 |
| 8–12 | 18–28 | 0.45–0.70 | 5.6K–8.1K | 每次都截断重试；代理重读，重读的内容又被折叠又丢 |

82 步里 41 次重读、29/40 个文件被读了两到三遍，最后一分不得。2026-12-01 补的对照说明根因**不是水位改写**：出厂配置的 1.3.0（`sac130f`）1/3、备份的 1.3.0 代码（`sac130c`）0/2——四条失败轨迹的第 4 次折叠首试都在 4,096 处被截断且可见文本为 0；水位只决定从第几次折叠开始（27K：第 5 次；出厂水位：第 4 次）。出厂 1.3.0 按设计守不住上限（峰值 34,468–37,896，mem40 每次运行 6–23 个请求超上限）。「模型抄表」是单点故障：推理模型会把输出预算全花在隐藏推理上，而精确值本来就不需要模型来记。

### 改进了什么：11 个机制，每个都是一个配置键

| 机制（配置键） | 改了什么 / 为什么 |
|---|---|
| **绝对水位**（`foldAboveTokens 27000` / `foldBelowTokens 20000` / `contextBudgetTokens 29000`；`foldMarginTokens 0`） | 每个 request 都在 32,768 以内；估算器偏低约 4%，由余量吸收；实测峰值 mem40 24,286–24,575、mem80 25,025–25,591（直接复测 11 次峰值最高 26,901）。128K 窗口改 100000 / 70000 / 110000。 |
| **harness 写的事实表**（`factTable`，`factPerResult 12` / `factChars 160` / `factMax 1200` / `factBudgetTokens 10000`） | 从每个被折叠片段的工具结果抽 `key: value` / JSON 对 / `INV-138683` 类编号，按来源文件或命令标注，只增不减，每个 checkpoint 原样渲染为 `[SAC FACTS]`；recap 请求附表并要求不再抄。保留率按构造为 1.00。抽取器先在 15 个真实会话上离线审计（收紧为「单标识符键 + 数据形态的值 + 非记录型结果最多取 3 对」）：每会话 11–400 条、64–2,275 token，中位约 500 token。 |
| **recap 瘦身**（`recapDiet`） | 请求已逐字钉在 surface 上，recap 不再重述目标 / 输出契约 / 环境，值一行一个，累计值只留最新一个。mem12：checkpoint 文本 1,512 字符（paper 模板 2,848），折叠 2 → 1 次，折叠耗时 33.8 → 16.8 s。 |
| **先机械后模型**（`mechanicalFirst`） | 尺寸触发下，harness 能自己写的折叠（已结束轮次、重复 goal 轮）先于模型 recap，中间重新计量；mt60 上两次免费摘要先于模型 recap（决策日志 `frozen:mechanical`）。 |
| **摘要兜底**（`recapFallbackDigest`） | 两次状态更新都被截断或为空 → checkpoint 改为 harness 写的摘要行，而不是半截 recap。 |
| **recap 首试上限 8192**（`stateMaxTokensThinking` 4096 → 8192） | 推理模型的隐藏推理不会因为 recap 变短而变短：mem40 截断重试 3/18 → 0/12；recap 输出 8.8K–14.9K（中位 12.9K）→ 4.7K token / 次；折叠耗时合计中位 129 s → 53 s。只宣称「少一次重试、recap 更短」，不宣称墙钟。 |
| **超大动作折叠 + 请求级硬保险**（`keepLastObservationMaxTokens 6000`；`contextBudgetTokens` 按整个请求计量） | 15 个真实长会话（5,574 步）影子重放：32K 上限让模型 recap 从 535 次涨到 1,219 次、prompt 总量 191.2M → 137.7M（−28%）——上限是用折叠次数买的，所以每次折叠必须便宜。折后请求仍曾达 42–50K：`keepLastObservation` 把「最新的观测」原样留着，而它可能是 30–47K 字符的工具结果或一段 6 万字符的隐藏推理。超过 6K token 的动作改为随片段折成 harness 摘要行（头部与事实留在表里），硬保险按整个请求（含系统提示与工具定义）计量：重放峰值 50.0K → 38.8K，多数会话 ≤ 31.5K。在线 big12：模型折叠 4 → 1 次、prompt 270K → 233K，仍 37/37、0 重读。 |
| **非推理 recap**（`recapReasoning: 'off'`） | 路由声明 `off` 档位时，recap 调用带 `off`：recap 输出 4.8K / 7.5K → 0.9K token / 次（每次 120–221），折叠耗时合计 54 / 76 s → 19 s（中位 3.1 s），墙钟 211 / 236 s → 172 s；mem80 折叠输出 18.0K / ~190 s → 2.7K / 50 s。路由不认则回退一次并记住。 |
| **按内容加权的估算器**（代码，无键） | JSON 2.5、中文 1.6、英文 3.5 字符每 token。1,689 个真实步骤上校准：1.3.0 的 `chars/3.5` 在 2 步上低估 11–13%（一次 `write` 写出 20K 字符 JSON 再读回 7.7K，估算 26.5K < 27K 没折，真实 30.4K）；新估算器最差低估 3.6%、中位 +9%（略早折，换上限的安全边际）。mem80 峰值 30.4K → 25.2K。 |
| **决策日志**（代码） | 每个 pre-step 的决策（请求大小对水位、计划折叠或不折）写进下一次折叠的 `rawOutput`（`[sac-decisions …]`）；超水位折不动 3 步即告警——此前两个机制曾静默失效。 |
| **事实表上限**（`factMax 1200` / `factBudgetTokens 10000`） | mem160（480 个事实）在 factMax 400 下第 25 次折叠起淘汰最老事实、第 33 次后表里只剩 rec_49–160，代理读完发现前面的没了、从头重读再被淘汰：0/481。改后 481/481、峰值 25,074、31 次折叠、0 重读、175 次请求；真实会话每会话 7–300 个事实，1200 留有余量。 |

四个开关（`mechanicalFirst`、`recapDiet`、`factTable`、`recapFallbackDigest`）关掉、上限改回 4096、`keepLastObservationMaxTokens 0`、水位改回 1.3.0 = 1.3.0 行为（但按内容加权的估算器、`digestClip` 透传、决策日志与请求级硬保险是代码改动，关不掉；对照里另跑了备份的 1.3.0 代码本身）。

### 修复了什么

- **事实表在进程边界丢失**。新一轮是新的 `dsh --session-id` 进程，内存里的表是空的；旧恢复逻辑按 `source.kind` 找 checkpoint，而后端回放给 summarize 的消息不带 `source`，于是没恢复，回合边界的 checkpoint 里只剩 4 条事实——mt60 曾 **0/181**、第 2 轮重读 18 个文件。GUI 里重启客户端后续跑旧会话走的是同一条路径。改为按 `[SAC FACTS]` 标记恢复（先片段、再整个 surface），新测试走完整钩子链路；修复后 r3c / r140 都是 181/181，表在 13 次折叠里 6 → 60 条单调增长（跨 4 个进程）。
- **mem160 事实淘汰重读循环**：见上表末行。
- **上限漏洞**：折完之后请求仍有 42–50K——见上表「超大动作折叠」。
- **`digestClip` 没传到钩子**：规划器为缩小的摘要算出的逐结果裁剪从未到达摘要。`resolveFold` 透传，并加走完整链路的测试。
- 顺手修的：携带的旧摘要把「Earlier steps, recorded by the harness」标题再写一遍（1.3.0 小缺陷）；τ² 静态适配器的分数改为动作名召回（`info_recall` 降为诊断项）；τ² profile 加同一套重试策略（代理按小时窗口限 token，DSH 默认 16 s 就放弃重试）。

### 实测效果

**mem40（40 条记录、121 项精确值 + 总额；每臂中位数，括号内为运行次数）**

| 臂 | 满分 | 折叠（模型 / 机械 / 截断） | 模型为 recap 写的 token | 折叠耗时合计 | prompt token | 峰值上下文 | 超 32,768 的请求 | 保留率（最差） | 重读 | 墙钟 |
|---|---|---|---|---|---|---|---|---|---|---|
| **1.4.0 出厂**（`r140`，5 次） | **5/5** | 6 / 0 / 0 | **5,444** | **60.8 s** | **732,879** | **24,479** | **0** | **1.00** | **0** | **211 s** |
| 1.3.0 策略，水位改到绝对 27K（`sac130`，1 次） | 0/1 | 12 / 0 / 3 | 55,704 | 805.9 s | 1,426,648 | 27,671 | 0 | 0.45 | 41 | 1,571 s |
| 1.3.0 **出厂配置**（`sac130f`，3 次） | 1/3 | 17 / 0 / 5 | 84,977 | 982.5 s | 3,544,065 | 36,202 | 18 | 0.33 | 121 | 1,456 s |
| 1.3.0 **出厂代码 + 出厂配置**（`sac130c`，2 次） | 0/2 | 16.5 / 0 / 7 | 93,596 | 1,158.7 s | 3,640,515 | 37,152 | 22 | 0.05 | 121 | 1,839 s |

出厂 1.3.0 按设计不守 32K 上限（请求到「固定提示 + 32K」才折），所以有请求超过 32,768。读法：1.3.0 的失效由推理模型的 recap 截断驱动——四条失败轨迹的第 4 次折叠首试都在 4,096 的输出上限处被截断且可见文本为 0——与水位无关；水位只决定从第几次折叠开始（27K：第 5 次；出厂水位：第 4 次）。1.3.0 自己报告里出厂水位 6/6 满分是在 qwen / GLM 上量的。

**mem80（80 条记录、241 项精确值 + 总额；每臂 1–2 次，逐次列出）**

| 臂 | 满分 | 折叠（模型 / 机械 / 截断） | 模型为 recap 写的 token | 折叠耗时合计 | prompt token | 峰值上下文 | 超 32,768 的请求 | 保留率（最差） | 重读 | 墙钟 |
|---|---|---|---|---|---|---|---|---|---|---|
| **1.4.0 出厂**（`r140`，2 次） | **2/2** | 14 / 0 / 0；15 / 0 / 0 | 12,092；10,227 | 138.4 s；122.1 s | 1,435,051；1,503,420 | 25,025；25,591 | 0；0 | 1.00；1.00 | 0；0 | 428 s；464 s |
| 1.3.0 出厂代码 + 出厂配置（`sac130c`，1 次） | 1/1 | 11 / 0 / 7 | 52,958 | 758.9 s | 2,084,034 | 37,603 | 14 | 0.23 | 0 | 1,157 s |

出厂 1.3.0 代码的这 1 次满分不是靠 recap：11 次折叠 7 次截断，保留率最低 0.234，最后是代理用 `grep` 从测试台放在工作目录的进度文件里把早先的值找回来的（n = 1）。相对同夜的 1.4.0（`r140` 第 2 次）：prompt +39%、墙钟 2.49×、折叠耗时 758.9 s 对 122.1 s。

同一测试台的其它任务（出厂配置 `r140`）：mt60（4 轮会话）**181/181 ×4**（含跨进程恢复后）；big12（3 条大 10 倍的记录）37/37、3 次折叠（1 模型 / 2 机械）、233K prompt、0 重读；mem160 **481/481**（`factMax 1200` 后）；出厂配置直接复测 **11 次 1,523/1,523 事实、0 重读、峰值最高 26,901**；1.4.0 的全部运行里超过 32,768 的只有 FHA 参照那一格（42,941）。

**τ²-bench 全集 184 题（airline 50 / telecom 20 / retail 114）· 每题 1 trial · seed 300 · 代理 DeepSeek-V4-Flash-0731 · 用户模拟器与判分 Qwen3.8-27B · 2026-12-01**

| 臂 | 通过 | 成功率 | airline | telecom | retail | 工具调用 / 题 | prompt token / 题 | 峰值上下文（最大） | 折叠（LLM / 摘要；有折叠的仿真） | 超 32,768 的请求 |
|---|---|---|---|---|---|---|---|---|---|---|
| **1.4.0 出厂**（`r140`） | **160/184** | 0.870 | 42/50 | 20/20 | 98/114 | 8.37 | 78,540 | 25,456 | 1（0 / 1；1 个） | 0 |
| 1.3.0 策略，水位改到绝对 27K（`sac130`） | 163/184 | 0.886 | 44/50 | 20/20 | 99/114 | 8.23 | 77,494 | 25,483 | 4（1 / 3；1 个） | 0 |

逐题配对（184 对）：reward 差 −0.016，95% bootstrap 区间 [−0.060, +0.027]；符号检验 7 / 10（167 题两臂同分），p = 0.63——**无差异（噪声带内）**。两臂代码相同、只差 6 个策略键；27K 水位下 τ² 几乎不折叠（368 个仿真里 2 个），所以全集回答的是「1.4.0 不会把短任务拖坏」，回答不了「折叠发生时谁更好」。两臂 184/184 仿真全部 `user_stop`。这是两个版本第一次跑全集（此前只在 1.2.0 那一轮用另一个代理模型跑过一次）。

**预算**：1,000 元（DeepSeek 官网价格，峰谷价与缓存命中价都算）。1.4.0 全部实验（九轮迭代 + 2026-12-01 的出厂 1.3.0 对照与 τ² 全集；真实会话重放不调模型）账本累计**实际 132.23 元 / 最坏口径 325.39 元**，其中 2026-12-01 这一轮 ≈ 21 元 / ≈ 131 元（出厂 1.3.0 对照 8.59 / 55.54 元，τ² 含两个 pilot 12.62 / 75.63 元）。「最坏口径」= 全部 prompt 按未命中峰价、输出按峰价、忽略缓存。

**实测但不设为默认：`mechanicalSegments: all`**（活动段也交给免费摘要）。记忆测试上更优（mem40 墙钟 181 s 对 r2 的 320 s、模型 recap 6 → 1 次），但记忆测试是线性任务，测不到「每步摘要工作区会让代理重做」；τ² 上（12 道 airline 题 × 2 trial，水位压到 8K 强制折叠）出厂配置 19/24、19.2 次工具调用 / 题，免费摘要 16/24、24.8 次（+29%）、token +35%。`frozen` 保持出厂默认。（第 8 轮 τ² 子集的用户模拟器实际运行在 GLM-5.4-Inner 上——模型服务对模型名区分大小写、对不认识的名字静默回退——两臂同条件、消融结论不变；全集已改用正确大小写的名字并核对过应答。）

### 兼容性与回退

- **出厂配置就是这套策略**（[`cordis.patch.yml`](plugins/dsh-sac-compact/cordis.patch.yml)），预设与 bundle 逐键相同（57 个键）。
- **回到 1.3.0 的行为**：`mechanicalFirst`、`recapDiet`、`factTable`、`recapFallbackDigest` 置 `false`；`stateMaxTokensThinking 4096`；`keepLastObservationMaxTokens 0`；水位改回 `foldMarginTokens 32000`、`foldAboveTokens 0`、`foldBelowTokens 0`、`contextBudgetTokens 96000`。
- **128K 窗口**：`foldAboveTokens 100000 / foldBelowTokens 70000 / contextBudgetTokens 110000`。
- `recapReasoning: 'off'` 在路由没有声明 `off` 档位时自动回退并记住，不影响其它路由。
- 1.2.0 的多轮修复（指令逐条钉住）与 1.3.0 的成本感知折叠不变；短对话仍然一次都不折。

### 升级须知

- **预设组合在会话创建时固化。** 更新后要**完全退出并重启客户端，再新建会话**；已有会话仍然固定在旧组合（含旧配置）上。
- 其它机器用离线更新包 `sac-deploy-kit-v1.4.0.zip`（挂在本仓库的 GitHub Release v1.4.0 下）：`update-sac.cmd -check` 只看不改（退出码 10 = 需要更新）→ `update-sac.cmd` 更新（agent / 脚本运行加 `-yes`）→ `update-sac.cmd -rollback` 撤销上一次更新。macOS 把 `update-sac.cmd` 换成 `./update-sac.sh`。
- **可选：非推理 recap**。预设不拥有 provider 配置；对手写声明的 DeepSeek 路由，在用户 profile 的 provider 段声明推理档位，适配器才会发送 `thinking: {type: disabled}`（`reasoningEfforts` 含 `off`、`compat.thinkingFormat: deepseek`），代理自身的 `reasoning` 档位不变。写法见 [`cordis.patch.yml`](plugins/dsh-sac-compact/cordis.patch.yml) 的注释。
- 要带更多精确值的长任务：调大 `factMax` / `factBudgetTokens`（插件 README「Limitations」）。

### 离线更新包（`deploy/`、`tools/`）

流程与 1.3.0 相同（检查现状 → 备份 → 逐文件写入并校验 → 从目标机器的 standard 预设现场生成 SAC 预设 → 注册 → 自检，任一步失败自动还原）。1.4.0 的包载荷 19 个文件（1.3.0 为 18，多一个 `test/v140.test.js`），[`deploy/tests/kit_e2e.sh`](deploy/tests/kit_e2e.sh) 改为从 manifest 读这个数。构建：`python3 tools/build_sac_deploy_kit.py`（先跑 132 个测试）。

### 已知局限

- **样本小、单一模型。** 全部在 DeepSeek-V4-Flash-0731 上；mem40 上 `r140` 5 次、`sac130f` 3 次、`sac130c` 2 次、r2 3 次、r1 / r4 各 2 次、其余 1 次；mem80 每臂 1–2 次；mt60 每臂样本少。分数与保留率是确定性指标；墙钟的 A/A 带约 ±15–20%（r4 在 mem40 上的 194 / 203 s 落在带外但 mem80 没有复现）。
- **τ² 只能回答「不拖坏短任务」。** 全集 184 题每题 1 trial，27K 水位下 368 个仿真只有 2 个发生折叠；结论是「无差异（噪声带内）」而不是「相等」（184 对 × 1 trial 对真实 +6 pp 的差只有约 38% 的检出率）。
- **`recapReasoning: 'off'` 依赖路由声明档位**；P3「推理过期」在 DeepSeek 上不可行（带 `tools` 的请求必须完整回放 `reasoning_content`），推理块的体积只能靠超大动作折叠与代理侧降低 `reasoning_effort` 控制。
- 事实表的 1.00 保留率按构造成立：保证「读过的值还在」，不保证模型用对。
- 多轮会话里已结束轮次的摘要互不合并（r3b 在 mt60 上折了 31 次、prompt +20%）——下一步的改进项。
- `bash` 在 headless 沙箱里不可用，记忆测试里代理算总额只能手算；两臂相同，不影响对比。
- 更新包的 Windows 专属部分仍只经过把平台模拟成 win32 的流程测试，没有在真机上测过；第一次在内网跑请先 `-check`。

### 测试

| 包 | 1.3.0 | 1.4.0 |
|---|---|---|
| `@local/dsh-sac-compact` | 108 | **125**（`sac-policy` 18、`integration` 30、`multiturn-policy` 16、`multiturn-integration` 14、`adaptive` 30、`v140` 17） |
| `@local/dsh-sac-preset` | 7 | **7**（期望改到 32K 水位） |
| `@local/dsh-tau2-bridge` | 4 | 4 |
| 部署包端到端回归 | 89 | 89 |

`v140.test.js` 覆盖：真实 `read` 工具格式（行号、标签、JSON 字符串参数）下的事实抽取、走完整钩子链路的 `digestClip`、事实表跨进程恢复、超大动作折叠、非推理 recap 回退。

```bash
cd plugins/dsh-sac-compact && node --test test/*.test.js
cd ../dsh-sac-preset    && node --test test/*.test.js
```

### 仓库里新增的内容

| 路径 | 内容 |
|---|---|
| [`reports/REPORT-SAC-1.4.0.md`](reports/REPORT-SAC-1.4.0.md) | 1.4.0 的取证：九轮迭代、帕累托前沿、第 10 轮出厂 1.3.0 对照 |
| [`reports/REPORT-SAC-130-factory-vs-140.md`](reports/REPORT-SAC-130-factory-vs-140.md) | 出厂 1.3.0（配置与备份代码）对 1.4.0 的同夜对照：失效动力学、超上限请求数、逐次运行表 |
| [`reports/REPORT-TAU2-FULLSET.md`](reports/REPORT-TAU2-FULLSET.md) | τ²-bench 全集 184 题的 1.4.0 对 1.3.0@27K：逐题配对、噪声带、模拟器 model 名更正 |
| [`harness/bench/tau2.py`](harness/bench/tau2.py) | τ² 静态适配器分数改为动作名召回 |
| [`harness/tau2/make_profiles.py`](harness/tau2/make_profiles.py) | τ² profile 加重试策略（代理按小时窗口限 token） |
| [`tools/audit_bench_coverage.py`](tools/audit_bench_coverage.py) | 评测集覆盖率与区分度审计（只读落盘结果，不调模型） |

### 发布版说明

延续本仓库既有的公开标准：内部代理、服务商与账号名称改为中性表述，会话短号与机器路径不包含在发布仓库中；报告里提到的 `work/goal_sac140/…`、`results/…`、`backup/…` 路径属于开发机的本地仓库，未发布；数字与结论未作改动。

---

## 1.3.0 — 2026-11-28

> 代码定稿于 2026-11-27。取证与实验全文：[`reports/REPORT-SAC-PARETO.md`](reports/REPORT-SAC-PARETO.md)。

**一句话**：折叠从「按动作数」改成「按代价」——短对话一次都不折（与不压缩时是同一组请求），长会话才折，而且折得完整、不再让代理「折掉了再读一遍」。
同时修复了 GUI 预设的配置漂移：此前在 GUI 里选 SAC 预设的会话其实一直跑的是旧行为。

### 为什么要改：1.2.0 的问题不是折得不够，而是折得太勤、折得太差

把 1.2.0 在 τ²-bench 184 题（qwen3.8-27b，思考模式）上的每一次折叠拆开看：

| 事实 | 数字 | 含义 |
|---|---|---|
| 折叠尝试 | 820 次：620 次成功、186 次被后端判为「摘要不比原文小」、13 次没有产出正文、1 次其它 | **24% 的尝试白付一次模型调用** |
| 被替换的片段 / 写出的 recap | 中位 1,212 / 613 token | recap 约占被替换片段的 51% |
| 每次状态更新 | ≈4.2K token（输入 ≈2.2K + 推理输出 ≈2.0K），全部是新输入 | — |
| 每次折叠的收益 | 上下文省 ≈600 token，约 3.8 个请求受益 ≈2.3K token，且多数命中缓存 | **花 4.2K 新 token，省 2.3K 多为缓存的 token** |
| 输出触顶 | 620 次「成功」里 340 次输出正好停在 2,048 的上限，其中 147 份 recap 被截断 | 1.2.0 不看结束原因，截断的 recap 被静默接受 |
| 预算二次截断 | 620 份 checkpoint 里 156 份带 `[state truncated to budget]` | 自适应预算把已经写好的 recap 再掐头去尾一次 |
| 前缀缓存 | 不压缩时 82–86% 的输入命中缓存；1.2.0 只有 57–72% | 折叠让前缀缓存失效 |
| 重复劳动 | 对话最长的 36 题上，27–29% 的工具调用是「折掉了再读一遍」 | 「折掉 → 再读一遍」正是它更贵的原因 |
| 账面成本 | 184 题上折算账面 token 是不压缩的 1.75×，而平均上下文只有 0.87× | 上下文变小，账单变大 |

一句话：「每 2 个动作折叠一次」对 300 步的编码会话是对的，对 10 步的对话是错的。

对照 13 篇相关文献（Folio、ReFold、CADOC、TurnCost、Compact-Bench 等，见报告第 2 节）归纳出四条设计原则：
**(1) 不该折的时候不折；(2) 能由 harness 写的就别叫模型写；(3) 模型写的 recap 必须完整、且不比片段大；(4) 触发点由成本决定，而不是由动作数决定。**

### 改进了什么：11 个机制，每个都是一个配置键

| 机制 | 配置键 | 改进 / 修复了什么 |
|---|---|---|
| **按大小触发 + 滞回** | `foldTrigger: size`、`foldMarginTokens`（或 `foldAboveTokens`）、`foldBelowTokens`、`maxFoldsPerStep` | 不再按动作数折叠。整个请求（系统提示 + 工具定义 + surface）超过高水位才折，折到低水位为止。**短对话不再为折叠付费**。水位相对「固定提示」写，所以同一套配置既适合 5K 的客服提示，也适合 20K 的编码代理提示 |
| **收益门槛** | `foldMinGainTokens`、`recapExpectedTokens` | 模型写的 recap 只替换「至少比它大一截」的片段。修掉了「片段比 recap 还小、被后端拒绝」的 24% |
| **机械折叠（harness 写摘要行，不调模型）** | `mechanicalFoldMaxTokens`、`mechanicalSegments`、`mechanicalMinGainTokens`、`digestResultChars`、`digestReplyChars`、`digestMaxChars` | 片段的逐字摘要行够小时，由 harness 自己写 checkpoint：此前的状态原样带下去，每个动作一行（`- tool(args)` / `  → result`），回复原文引用。**每次折叠 4.2K token → 0**；隐藏的推理被顺手丢掉（服务商会在之后每个请求里回放它）。JSON 结果按结构压缩而不是截断，保留项的键、id、数字保持精确。摘要行不阻塞，所以能在模型对新请求迈出第一步之前就释放上一轮 |
| **重的最终回复随轮折叠** | `replyReasoningFoldChars` | 一个 13K token 的最终回复节点（95% 是隐藏推理）此前为了 300 字的可见文本整段留在上下文里；现在随该轮的摘要行一起折，可见文本保留 |
| **recap 按片段限长** | `recapMaxRatio` | recap 不得超过其片段的一定比例（按后端自己的 token 计量）。交给模型的字数上限和对其输出的硬上限都跟着走，**后端不再拒绝「摘要不比原文小」**；有了这个上限，早折时的状态预算不再二次截断（它此前把 620 份 recap 里的 156 份掐头去尾） |
| **截断检测与重试** | `stateMaxTokensThinking`、`stateMaxTokensCeiling` | 状态更新读取流的结束原因。在输出上限处被截断或没有返回正文的 recap，会带着更紧的字数限制和翻倍的上限重试一次，翻倍后的上限在本会话内保持。代理的消息自带推理时，首次尝试就从更大的上限起步。修掉了「24% 的截断 recap 被静默接受」 |
| **recap 的字数契约跟着片段走** | `recapMaxRatio` 生效时 | 交给摘要器的字数上限是片段的一半（不超过 4 × `stateMaxWords`、不超过预算），而不是固定的 400 词；截断重试不再压低字数（输出上限已经翻倍）；提示里要求把已有的精确值整份带下去。修掉了「固定 400 词让摘要器把累积到 60 条的记录表换成『已提取 60 条』」 |
| **摘要行收缩到预算** | `digestShrinkToBudget` | 一轮结束时有 20 个读取结果，摘要行按每结果 2,000 字符放不进预算，此前只能整轮交给模型写；现在每个结果只留开头，仍然由 harness 写 |
| **独立的摘要路由** | `stateProvider`、`stateModel` | recap 可以交给更便宜的非推理模型写（实测每次约 4–7 秒，思考模型 21–75 秒） |
| **goal 重投去重** | `goalDedupe` | goal 模式每个自动轮次重投一次 `<goal_round>`，一个 27 轮的会话不压缩时 surface 上有 27 份目标副本；现在重投的那一轮即使没有工具动作也折成摘要行，副本至多 2 份 |
| **其它** | `standingSourceKinds` | 工作区指令（AGENTS.md，harness 在折叠后会重新补上）不进状态更新的输入；子代理的收尾消息在摘要行里整段保留；每条等待中的用户指令一到，就把上一轮当作已结束 |

**出厂配置就是这套策略**（[`cordis.patch.yml`](plugins/dsh-sac-compact/cordis.patch.yml) 末尾的那组键）：固定提示 + 32K / + 16K、收益门槛 400、recap ≤ 60%、4K 以内的摘要行由 harness 写、摘要行只折已结束的轮次、思考模型首轮 4,096 上限。

### 修复：GUI 预设的配置漂移（`@local/dsh-sac-preset` 1.3.0）

压缩插件 1.3.0 的成本感知策略写在插件自己的 bundle 配置里，而**预设走的是另一份配置**（预设 bundle 的 `cordis.patch.yml`）。更新前那份配置只有 1.1.0 / 1.2.0 的键，而代码里的默认值（`SAC_DEFAULTS`）仍是 1.2.0 的行为——
所以在 GUI 里选「SAC 单动作压缩」预设的会话，一直按「每 2 个动作折叠一次」运行，正是上面测出来不划算的那套。

- 预设升到 **1.3.0**：`sac-compact` 的 47 个配置键与压缩插件 bundle **逐键相同，键序也相同**（用真实的 YAML 解析器核对）。
- 新增 [`test/preset-policy.test.js`](plugins/dsh-sac-preset/test/preset-policy.test.js)（7 个用例）直接读取两个 YAML 做比较：任何一边改了另一边没改，测试就失败。
- 用真实 DSH 加载器（`dsh --dump-config`）合成 profile 树验证：`preset-sac` 的配置与出厂配置一致。

### 实测效果

| 场景 | 不压缩（FHA） | SAC 1.2.0 | **SAC 1.3.0（出厂水位 32K）** |
|---|---|---|---|
| τ²-bench 36 题子集，在线，qwen3.8-27b，1–4 个 trial | 成功 75.0%（108/144），峰值 prompt 38.3K | 账面 token **1.88×**，27% 重复调用，170 次折叠里 50 次失败 | 108 个会话里**只折了 2 次**；总 token 0.94×、账面 0.92×；折叠失败 0。分数 71.3%（77/108），与 FHA 的差在 A/A 噪声带内（FHA 自己四个 trial 是 29 / 28 / 25 / 26 题） |
| 40 条记录的记忆测试（读 40 步后回答 120 个事实 + 总额） | 120/120；3.28M token；平均 7.5 万、峰值 14.4 万 | qwen3.8-27b 上 **74/120、总额答错**，把 40 个文件全部重读（40 次折叠累计阻塞 22 分钟） | **6/6 次 120/120**（qwen ×4、GLM ×2）；1.08M token（**−67%**）；平均 2.3 万、峰值 3.5–4.1 万；**0 次重复读取** |
| 80 条记录（GLM-5.3-Inner） | 240/240；1,157 万 token；峰值 26.9 万 | **陷入重读循环**：49 分钟、387 个请求、238 次重复读取，被停掉时仍没有答案 | 三次里两次 **240/240 且不重读**：211–228 万 token（**−81%**），峰值 3.8–3.9 万 |
| 60 条记录 × 4 个用户回合（GLM-5.3-Inner） | 全对；638–685 万 token | — | 四次里三次全对且不重读（127–198 万 token）；「改口」的指令每次都被遵守 |
| SWE-bench Verified（3 实例）+ LOONG（5 题），GLM，每格 1 次 | 6/8，974K token，780 s | 7/8，1.29M token，35 次折叠，1,839 s | **7/8**，1.13M token，**3 次折叠**，737 s |
| 13 个真实长会话 / goal 会话（影子重放） | 21.9 亿 token，峰值 138 万 | 1.19 亿 token，2,558 次模型 recap | **1.89 亿 token（−91%）**，峰值 5.2 万，**503 次模型 recap**；最新指令与最近 3 条指令在 5,269 个模型步里 0 步不可见 |
| goal 模式真实运行（6 轮的小任务） | 目标副本 5 份 | 14 次折叠里 **11 次失败**，目标副本 5 份 | 折叠失败 **0**，目标副本 ≤ 2，surface 收在 10 个节点 |

读法：**短对话上压缩换不回钱**（FHA 的前缀缓存让重发历史只按一折计价，而每次折叠要付一次不带缓存的 recap，并让其后的缓存失效），所以 1.3.0 在这类负载上与 FHA 是同一组请求，分数相同是应有之义；**长会话上压缩是必需的**，此时 1.3.0 省得和 1.2.0 相近，但它记得住、调模型的次数只有约 1/5、没有一次折叠失败、没有一次 recap 被截断。

在线实测里 τ² 一行以「出厂水位 + 非推理模型写 recap」为代表；SWE / LOONG 一行是出厂配置原样。

### 最重要的反例：摘要行只用于已结束的轮次

第 1 轮实验把**当前轮的工作区**也做成摘要行（每步都折、不调模型）。结果 τ² 上 53–57% 的工具调用在重复自己、模型步数是不压缩的 1.7–2.0 倍，SWE-bench 上把 17 个请求能做完的任务拖到 43–120 个请求。
摘要行剪掉的是代理还要用的中间结果（文件内容、测试输出），而模型写的 recap 会把它们提炼成「已确认事实」保留下来。
所以出厂配置是 `mechanicalSegments: frozen`：摘要行只折已结束的轮次，当前轮仍然交给模型写 recap。

### 兼容性与回退

- **代码默认值仍是 1.2.0 的行为。** 所有新机制默认关闭；成本感知策略只在 bundle 的 `cordis.patch.yml` 里启用。宿主如果不带 bundle 配置直接挂载插件，拿到的还是 1.2.0 的行为。
- **1.3.0 的代码 + 1.2.0 的配置 = 1.2.0。** 在 820 次日志折叠决策上逐次重放，差 0 次。
- **回到 1.2.0 的行为**：`foldTrigger: actions`，并把 `foldMarginTokens`、`foldMinGainTokens`、`recapMaxRatio`、`mechanicalFoldMaxTokens`、`replyReasoningFoldChars`、`stateMaxTokensThinking` 归零（写法见 [`cordis.patch.yml`](plugins/dsh-sac-compact/cordis.patch.yml) 末尾的注释）。
- `contextBudgetTokens`（出厂 96000）仍是硬保险；1.2.0 的多轮修复（指令逐条钉住）不变。
- 想要更小的上下文：把 `foldMarginTokens` 降到 `24000`（长会话再省约 13% token，模型 recap 多 45%）或 `12000`（上下文最小，但 τ² 上开始每题都折，模型 recap 约为出厂的 3 倍，且有下面「已知局限」里的边界）。
- 想要折叠更快：`stateProvider` / `stateModel` 指向一个非推理模型。

### 升级须知

- **预设组合在会话创建时固化。** 更新后要**完全退出并重启客户端，再新建会话**；已有会话仍然固定在旧组合（含旧配置）上。
- 仓库里的 `plugins/` 不等于机器上已安装的副本。其它机器用离线更新包 `sac-deploy-kit-v1.3.0.zip`（挂在本仓库的 GitHub Release v1.3.0 下）：
  `update-sac.cmd -check` 只看不改（退出码 10 = 需要更新）→ `update-sac.cmd` 更新（agent / 脚本运行加 `-yes`）→ `update-sac.cmd -rollback` 撤销上一次更新。macOS 把 `update-sac.cmd` 换成 `./update-sac.sh`。
- 1.3.0 按请求大小折叠：**短对话里看不到 `dsh-sac-compact: folded` 日志是正常的**。

### 离线更新包（`deploy/`、`tools/`）

给不能联网的内网机器用，Windows / macOS 都可以，不需要 npm / pnpm / python / 网络 / 管理员权限。

- **更新过程**：检查现状 → 备份现有插件文件与 profile 注册信息 → 逐个文件写入并做 SHA-256 校验 → **从目标机器客户端自带的 standard 预设现场生成 SAC 预设**（预设必须完整枚举客户端的插件，写死一份换个版本就加载失败）→ 注册 + 链接 + lockfile → 校验（含「当前生效的配置必须等于出厂策略」）并跑一遍插件自带的测试。任何一步失败都会用备份自动还原。
- **只读诊断** `diagnose-sac.cmd` / `diagnose-sac.sh`：版本 → profile 注册 → 链接 → 插件文件 → 当前生效的配置 → 客户端能力 → 预设覆盖。
- **给 agent 的说明** `AGENT.md`：把其中的提示词整段粘给内网机器上的 DSH agent 即可代为更新。
- **顺手修了旧安装器的一个 bug**：v1.1.0 部署包的 lockfile 注入从未生效（正则没考虑 pnpm 在 `importers:` 后留的空行）。
- **回归**：[`deploy/tests/kit_e2e.sh`](deploy/tests/kit_e2e.sh) 在一次性的 DSH 目录里覆盖全新安装、从 v1.1.0 升级、重复执行、回滚、撤销回滚、失败自动回滚、把平台模拟成 win32 的流程、macOS 启动器，以及真实 DSH 加载器合成 profile 树，共 89 项。
- **重新打包**：`python3 tools/build_sac_deploy_kit.py`（会先跑测试，并用真正的 YAML 解析器核对预设与 bundle 两份配置）。
- 更新前给客户端实装做快照：`tools/sac_client_backup.py`。

### 已知局限

如实列出，细节见报告第 6 节：

- **样本小。** τ² 子集只有 36 题（刻意选的是对话最长的题），每臂 1–4 个 trial；同一配置两次运行之间就有 5–11 题不一致，所以分数只能下「噪声带内」的结论。SWE / LOONG 每格只跑 1 次。
- **长会话的数字来自影子重放**：模型和工具的事件按原日志回放，只换折叠策略。它回答的是「请求会变成多大、花多少次 recap」，不含「模型在短上下文里会不会做得不一样」。
- **端点与模型单一**：τ² 全部在 qwen3.8-27b（思考模式）上，SWE / LOONG 在 GLM-5.3-Inner 上；非推理模型写 recap 只在一家服务商的 deepseek-v4.1-flash 上验证过。别的模型上「思考模型写 recap 会截断」「每步摘要行有害」这两条需要重测。
- **「要带很多精确值的长任务」是模型写 recap 的已知边界。** 80 条记录的测试里，GLM 写的 recap 有时会把累积的事实表丢掉一部分，代理随后重读自愈（3 次里 1 次；60 条 × 4 回合的测试里 4 次里 1 次），那两次的 token 与不压缩相当。最直接的下一步是把插件里已有的 `ledger`（harness 写的结果开头清单）接到 1.3.0 的策略上。
- **`maxPinnedInstructions` 不是硬上限**（184 个会话结束时 48 个钉着 5–9 条）；`recall` 工具在 1.3.0 策略下的收益、128K 窗口下的实测，这一轮都没有重跑。
- **更新包的 Windows 专属部分（junction、`tasklist`、`.cmd`）没有在真机上测过**，只通过了把平台模拟成 win32 的流程测试。第一次在内网跑请先 `-check`。

### 测试

| 包 | 1.1.0 | 1.3.0 |
|---|---|---|
| `@local/dsh-sac-compact` | 48 | **108**（`sac-policy` 18、`integration` 30、`multiturn-policy` 16、`multiturn-integration` 14、`adaptive` 30） |
| `@local/dsh-sac-preset` | 0 | **7** |
| `@local/dsh-tau2-bridge` | — | 4 |

```bash
cd plugins/dsh-sac-compact && node --test test/*.test.js
cd ../dsh-sac-preset    && node --test test/*.test.js
```

### 仓库里新增的内容

| 路径 | 内容 |
|---|---|
| [`reports/REPORT-SAC-PARETO.md`](reports/REPORT-SAC-PARETO.md) | 1.3.0 的取证与帕累托对照：1.2.0 的 820 次折叠逐次取证、文献对照、11 个机制、四轮实验、水位扫描与推荐配置 |
| [`plugins/dsh-tau2-bridge/`](plugins/dsh-tau2-bridge/README.md)、[`harness/tau2/`](harness/tau2/) | τ²-bench 官方多轮编排器的测试台：把 τ² 的领域工具与 policy 接进 DSH，让 DSH + SAC 作为被测 agent |
| [`harness/session_replay/`](harness/session_replay/README.md) | 离线重放工具：用导出的会话日志复现模型每一步看到的 surface、逐点比对折叠范围、做 before/after 仿真（不调用模型） |
| [`deploy/`](deploy/templates/README.md)、[`tools/`](tools/build_sac_deploy_kit.py) | 离线更新包的模板、端到端回归与构建脚本 |
| [`docs/TEST-PLAN-TAU2-MULTITURN.md`](docs/TEST-PLAN-TAU2-MULTITURN.md) | τ²-bench 184 题官方跑法、环境、指标与判读 |

### 发布版说明

延续本仓库既有的公开标准：未获公开授权的验证任务数据、真实会话的原始日志、内网端点与本机路径都不包含在发布仓库中。
1.2.0 取证报告里的真实任务内容已改写为中性描述，数字与结论未变；报告里提到的提交号与 `work/…` 路径属于开发机的本地仓库。

---

## 1.2.0 — 2026-11-25

> 取证、根因、修复与验证全文：[`reports/REPORT-SAC-MULTITURN.md`](reports/REPORT-SAC-MULTITURN.md)；
> τ²-bench 184 题官方脚本对照：[`reports/REPORT-TAU2-SAC120-MULTITURN.md`](reports/REPORT-TAU2-SAC120-MULTITURN.md)。

**一句话**：论文的设定是一个会话一个任务，真实会话不是。1.1.0 及之前只把**第一条**用户消息当任务锚点，用户后面说的话被当成普通内容折进摘要——
表现为「用户换了目标，代理仍围着头一个目标转」。1.2.0 起**每一条用户指令都钉在上下文里，只折叠指令之间的工作**。

### 修复了什么

两个真实的多轮会话里，后续指令分别只被 **2 / 429、2 / 294、2 / 222、2 / 39** 次模型回复看到原文，真正的任务只被 **3 / 274** 次看到。根因有四条，逐条修掉：

| 问题 | 修复 |
|---|---|
| **后续用户消息被当成普通内容折叠**：新消息落在可折叠区间里，凑够 2 个动作就随区间一起被摘要替换 | **每条用户指令都是锚点**（`source.kind` 为 `user`，或 goal 插件的 `goal`）。surface 被切成「指令之间的工作段」：最新的叫 active，之前的叫 frozen（已结束的回合），最老的指令之前叫 archive。**折叠范围永远不含指令**（`pinInstructions`、`instructionSourceKinds`） |
| **状态更新根本看不到用户指令**：lean 模式下状态更新的输入只有「上一份状态 + 最近两步动作」，359 次状态更新里只有 8 次的输入含用户原话，于是 recap 的 Objective 跟着最近两步漂移 | 状态更新**以所属指令的原文为锚**（指令原文放在被折叠片段之前），模板改为「Objective 取自这条指令，绝不取自最近的动作」。frozen 段的折叠以它自己那条指令为锚 |
| **锚点选错**：取「第一条 user/message」不管是谁发的，一条系统通知成了锚点，真正的任务在第 1 次折叠就被吃掉 | `runtime-context`、`skill-catalog`、`time-context`、`tool-jobs`、`user-approval`、`working-directory` 这些 harness 通知不是锚点，照旧可折叠 |
| **输出契约被凭空发明**：两个会话里用户都没有要求过格式，模型仍在 46 份 recap 里写出 JSON 契约，之后的每一份 recap 都忠实地继承它 | 用户没要求格式时写 `(none)`，不要发明 |

其余改动：

- **归档**：最多 `maxPinnedInstructions`（默认 4）条指令保持原样；更早的连同它的状态并入一段归档，归档里仍然**逐字引用**这些指令（机器维护的 `[SAC EARLIER USER REQUESTS]` 段，`instructionChars` 上限），所以用户写下的话永远不会被摘要掉。应用重启后这份列表从 surface 上的 checkpoint 读回。
- **goal 轮次的重发不算新锚点**：`<goal_round>` 去掉 `Round: n/m` 这一行后文本相同的，是同一个目标；改过目标文本的才算新指令。
- **回答用户的第一步永远不被一次折叠拖慢**：frozen / archive 的折叠只在 active 没东西可折的步骤里做，并且要等模型对新请求至少做过 1 个动作（硬预算触发时不受此限）。
- **重试熔断**：被后端判为「not smaller」的 frozen / archive 折叠每段最多试 2 次，不再每步重试一次白付一次模型调用。
- **后端自己发起的折叠**（压力恢复、`/compact`）没有计划：以范围内最新的指令为锚，范围内的每条指令都逐字带进新 checkpoint。
- **遥测**新增 `frozenFolds`、`archiveFolds`、`carriedRequests`、`refusedFolds`；日志行新增 `segment=active|frozen|archive request=<seq> released=<n>`。
- **逃生口**：`pinInstructions: false` 完整退回 1.1.0 的单锚点行为。

### 怎么验证的

- **78 个测试**（原 48 个全部保留并通过，新增 30 个）。其中一条把 0–5 个动作 × 有无结尾回复的单任务 surface 逐个比对两种策略的计划：`deepEqual`。
- **回放保真**：基线插件在两份日志里复现 360 / 360 次折叠；修复后恰好只在 8 处不同——正是范围里含用户请求的那 8 次。
- **反事实仿真**（不调用模型）：两份日志里「折叠范围含用户请求」的次数 **5 → 0**；后续请求被看到原文的回复数 2/429、2/294、2/222、2/39 → **全部**；goal 被 3/274 → **274/274**。
- **真实运行时冒烟**：3 轮的小会话里 4 次折叠没有一次包含用户消息；之后的 surface 正是设计里的形状 `system · 请求1 · 状态1 · 回复1 · 请求2 · 状态2 · 回复2 · 请求3 · 工作区`。
- **τ²-bench 184 题（官方脚本）**：521 条后续用户消息 **100%** 在到达之后的每一个模型步都原样在请求里（旧版 1.1.0 把 347 条折进了摘要，平均只在 54.1% 的模型步里可见）。
  成功率 152 / 184，与不压缩的 150 没有可分辨的差异（+1.1 pp，p = 0.86）。逐轮评审里「忘了用户已经说过的、重复旧内容、或者接着做用户已经放弃的请求」这类记忆类失误：SAC 1.2.0 **0.14%**，论文式的 EoCC 2.56%。

### 代价，以及它引出了 1.3.0

- **单任务会话不受影响**：一条指令、一份滚动状态，折叠范围与之前逐 span 相同，成本不变。
- **多轮会话**：每个被钉住的回合多占「它的状态 + 它的最终回复」，约 1.5K token。想更省就把 `maxPinnedInstructions` 调成 1（只留手上这条指令加归档）。
- **但折叠本身变贵了**：τ² 184 题上账面 token 是不压缩的 1.75×，24% 的折叠尝试失败。把它逐次拆开看，就是 1.3.0 的出发点（见上）。

---

## English

This file records the changes of two packages: `@local/dsh-sac-compact` (the compaction plugin) and `@local/dsh-sac-preset` (the GUI preset). The sections above are the full Chinese changelog; what follows is the English summary of the same facts.

### 1.4.0 — 2026-12-01

**In one sentence**: exact values are taken away from the model — the harness extracts `key: value` pairs, JSON pairs and identifiers from tool outputs into an append-only fact table rendered verbatim in every checkpoint, and the model writes a short handoff only. With absolute water marks (fold at 27K, down to 20K, hard net 29K on the whole request) **no request exceeds 32,768 tokens**. On the same reasoning model (DeepSeek-V4-Flash-0731) 1.3.0's shipped policy fails the 40-record memory test and, by design, does not respect the ceiling.

- **Why.** Under a 32K ceiling 1.3.0's recaps grew from 1.5K to 8K output tokens; from the fifth fold on ids visible on the surface fell to 0.45 and the agent re-read 29 of 40 files (0/121 in 3 of 3 runs). The 2026-12-01 control shows the cause is the model, not the water marks: 1.3.0's shipped configuration scored 1/3 and the backed-up 1.3.0 code 0/2, with the fourth fold's first recap cut off at the 4,096 cap and no visible text; the shipped 1.3.0 also lets 6–23 requests per mem40 run exceed 32,768 (peaks 34.5K–37.9K).
- **What changed.** Harness-written fact table (`factTable`, `factPerResult 12`, `factChars 160`, `factMax 1200`, `factBudgetTokens 10000`; retention 1.00 by construction); lean recaps (`recapDiet`); free harness digests before model recaps (`mechanicalFirst`); a digest when both recap attempts are cut off or empty (`recapFallbackDigest`); first recap attempt at an 8,192 cap (`stateMaxTokensThinking`, truncation retries 3/18 → 0/12); actions over 6K tokens fold as digests and the hard net measures the whole request (`keepLastObservationMaxTokens 6000`; 15-session replay peak 50.0K → 38.8K); `recapReasoning: 'off'` on routes that declare it (fold time 54–76 s → 19 s); a content-weighted request estimator (worst under-estimate 13% → 3.6% on 1,689 steps); a per-step decision trail.
- **Fixed.** Fact table lost at process boundaries (now recovered by the `[SAC FACTS]` marker); mem160 eviction loop (`factMax` 400 → 1200, 0/481 → 481/481); ceiling leak on oversized tool results; `digestClip` never reaching the digest.
- **Measured** (DeepSeek-V4-Flash-0731, 2026-11-30 – 12-01). mem40: 1.4.0 shipped **5/5** (121/121), 0 requests over the ceiling, retention 1.00, 0 re-reads, 732,879 prompt tokens and 211 s wall (medians), against 1.3.0 shipped configuration 1/3 (3.54M prompt tokens, 121 re-reads, 18 requests over the ceiling) and the backed-up 1.3.0 code 0/2. mem80: **2/2** (241/241). mt60 181/181 ×4. τ²-bench full set (184 tasks, 1 trial each): 1.4.0 160/184 against 1.3.0@27K 163/184 — paired difference −0.016, 95% bootstrap [−0.060, +0.027], no difference (within noise); at 27K only 2 of 368 simulations folded at all. `mechanicalSegments: all` is measured but not shipped (29% more tool calls per task on τ²).
- **Upgrade.** Same kit flow as 1.3.0, then restart the client and create a new session. Changed keys: `foldMarginTokens 32000 → 0`, `foldAboveTokens 0 → 27000`, `foldBelowTokens 0 → 20000`, `contextBudgetTokens 96000 → 29000`, `stateMaxTokensThinking 4096 → 8192`. New keys: `mechanicalFirst`, `recapDiet`, `factTable` (+ `factPerResult`, `factChars`, `factMax`, `factBudgetTokens`), `recapFallbackDigest`, `keepLastObservationMaxTokens`, `recapReasoning`.
- **Tests.** Plugin 108 → 125, preset 7, τ² bridge 4, deploy-kit end-to-end regression 89 — all passing. Reports: [REPORT-SAC-1.4.0.md](reports/REPORT-SAC-1.4.0.md), [REPORT-SAC-130-factory-vs-140.md](reports/REPORT-SAC-130-factory-vs-140.md), [REPORT-TAU2-FULLSET.md](reports/REPORT-TAU2-FULLSET.md) (Chinese).

### 1.3.0 — 2026-11-28

**In one sentence**: folding is now triggered by cost instead of by action count — a short dialogue never folds (it sends the same requests as full history), a long session folds and keeps the request near the water mark, and recaps are complete instead of making the agent re-read what was folded away. It also fixes a configuration drift in the GUI preset, which had kept running the old behaviour.

**Why.** On the 184-task τ²-bench run (qwen3.8-27b, thinking mode) every fold of 1.2.0 was a bad trade: 820 attempts, of which 186 were refused as "not smaller" and 13 returned no text (24% paid a model call for nothing); a model-written recap cost ≈4.2K tokens and gave back a median 600 tokens of context; 147 of the 620 "successful" recaps were cut off at the output cap and accepted silently, and 156 more were cut again by the early-fold budget; folding invalidated the prefix cache (57–72% cache hits against 82–86% for full history); on the 36 longest dialogues 27–29% of the tool calls repeated an earlier call. Billed cost was 1.75× full history for an average context of 0.87×. Folding after every two actions is right for a 300-step coding session and wrong for a ten-step dialogue.

Four design principles, drawn from 13 papers: (1) do not fold when a fold does not pay; (2) whatever the harness can write, do not ask the model to; (3) a model-written recap must be complete and no larger than its span; (4) the trigger is cost, not action count.

**What changed** (11 mechanisms, each a config key; see the table above for the keys):

- **Size trigger with hysteresis** — nothing folds while the whole request is under the high-water mark; above it the policy folds down to the low-water mark. The marks are relative to the fixed prompt (system prompt + tool schemas), so one setting fits a 5K customer-service prompt and a 20K coding-agent prompt.
- **Gain guard** — a model recap only replaces a span that frees at least the recap plus a margin.
- **Mechanical folds** — when the verbatim digest of a span is small enough the harness writes the checkpoint itself (earlier state carried forward, one line per action, structured JSON results compacted instead of cut) and makes no model call. A mechanical fold costs no waiting, so it may free an earlier turn before the model's first step on a new request.
- **Heavy final replies fold** with their turn's digest; the visible text stays.
- **Bounded recaps** (`recapMaxRatio`) — the recap must stay under a share of its span, so the backend no longer refuses folds as "not smaller", and the early-fold budget no longer cuts a complete recap.
- **Cut-off detection and retry** — the state update reads the stream's finish reason; a cut-off or empty recap is retried once with a doubled output cap that stays up for the session. Thinking models start from a larger cap.
- **The recap's word contract follows the span** — half the span in words (never more than 4 × `stateMaxWords`, never more than the budget) instead of a fixed 400, and a cut-off retry no longer asks for fewer words. A fixed 400-word contract had made the summarizer replace an accumulated table of 60 records with a count of it.
- **Digest shrink to budget**, a **separate summarizer route** (`stateProvider` / `stateModel`, a non-reasoning model writes the recaps in about 5 s instead of 20–70 s), **goal-round dedupe** (`goalDedupe`: a goal re-delivered 27 times leaves at most 2 copies on the surface instead of 27), and **standing instructions** kept out of the state update (`standingSourceKinds`).

The shipped bundle config **is** this policy (the keys at the end of `cordis.patch.yml`): fixed prompt + 32K / + 16K, gain 400, recap ≤ 60%, harness-written digests up to 4K for finished turns only, 4,096 first cap for thinking models.

**Fixed: the GUI preset's configuration drift.** The 1.3.0 policy lives in the compaction bundle's config, but the preset carries a separate copy of the `sac-compact` config, and that copy still had only the 1.1.0 / 1.2.0 keys. Because the code defaults are still the 1.2.0 behaviour, sessions created with the "SAC" preset in the GUI kept folding after every two actions — the policy the measurements had just shown to be a bad trade. The preset is now 1.3.0: its 47 config keys are identical to the bundle's, in the same order, and a new test (`preset-policy.test.js`, 7 cases) reads both YAML files and fails on any drift. Verified with the real DSH loader (`dsh --dump-config`).

**Measured.**

| Scenario | Full history (FHA) | SAC 1.2.0 | SAC 1.3.0 (shipped, 32K) |
|---|---|---|---|
| τ²-bench 36-task subset, online, qwen3.8-27b | 75.0% (108/144), peak prompt 38.3K | billed 1.88×, 27% repeated calls, 50 of 170 folds failed | 2 folds in 108 sessions; tokens 0.94×, billed 0.92×, 0 failed folds; score 71.3% (77/108), within the A/A noise band (FHA's own four trials: 29 / 28 / 25 / 26) |
| 40-record memory test (120 facts + a total) | 120/120; 3.28M tokens; peak 144K | **74/120** on qwen3.8-27b, wrong total, re-read all 40 files | **120/120 in 6 of 6 runs**; 1.08M tokens (**−67%**); peak 35–41K; **no repeated reads** |
| 80 records (GLM-5.3-Inner) | 240/240; 11.57M tokens; peak 269K | stuck in a re-read loop (387 requests, 238 repeated reads, no answer) | 240/240 with no re-read in 2 of 3 runs: 2.11–2.28M tokens (**−81%**), peak 38–39K |
| 60 records × 4 user turns (GLM-5.3-Inner) | all correct; 6.38–6.85M | — | clean in 3 of 4 runs (1.27–1.98M); a changed instruction was obeyed every time |
| SWE-bench Verified (3) + LOONG (5), GLM, n = 1 | 6/8, 974K tokens, 780 s | 7/8, 1.29M, 35 folds, 1,839 s | **7/8**, 1.13M, **3 folds**, 737 s |
| 13 real long / goal sessions (shadow replay) | 2.19B tokens, peak 1.38M | 119M tokens, 2,558 model recaps | **189M tokens (−91%)**, peak 52K, **503 model recaps**; latest instruction visible in all 5,269 model steps |

**The most important counter-example.** Digesting the *working* state after every step (no model call at all) made the agent redo its work: 53–57% repeated tool calls on τ²-bench and 1.7–2.0× the model steps, and a 17-request SWE task stretched to 43–120 requests. A digest cuts the intermediate results the agent still needs, whereas a model recap keeps them as established facts. The shipped config therefore digests **finished turns only** (`mechanicalSegments: frozen`).

**Compatibility.** Every mechanism is off in the code defaults (`SAC_DEFAULTS` are still the 1.2.0 values), so a host that mounts the plugin without the bundle config gets the old behaviour. 1.3.0 code with the 1.2.0 configuration reproduced all 820 logged fold decisions with 0 differences. To get the 1.2.0 behaviour back: `foldTrigger: actions` and zero the margin, gain, ratio, digest and thinking-cap keys (the recipe is in the comments at the end of `cordis.patch.yml`). `contextBudgetTokens` (96000) remains the hard safety net.

**Upgrade notes.** A preset composition is fixed when a session is created: fully quit and restart the client, then create a new session. On other machines use the offline kit `sac-deploy-kit-v1.3.0.zip` attached to the GitHub Release (`update-sac.cmd -check` → `update-sac.cmd` → `update-sac.cmd -rollback`; `./update-sac.sh` on macOS). Not seeing a `dsh-sac-compact: folded` line in a short dialogue is expected.

**Known limitations.** Small samples (36 τ² tasks, 1–4 trials per arm, so scores are only "within noise"; SWE / LOONG one run per cell). The long-session numbers come from shadow replay. One model family per benchmark; the non-reasoning summarizer route was validated on one provider only. On tasks that must carry many exact values for a long time, a GLM-written recap sometimes drops part of the accumulated table and the agent re-reads to recover (1 of 3 runs at 80 records); wiring the existing `ledger` into the 1.3.0 policy is the likely fix. `maxPinnedInstructions` is not a hard cap (48 of 184 sessions ended with 5–9 pinned). The Windows-specific parts of the deploy kit were exercised through a simulated win32 platform, not on a real Windows machine.

**Tests.** `@local/dsh-sac-compact` 48 → **108**; `@local/dsh-sac-preset` **7**; `@local/dsh-tau2-bridge` 4.

### 1.2.0 — 2026-11-25

**In one sentence**: the paper assumes one task per conversation; a real session does not. Up to 1.1.0 only the *first* user message was the task anchor, so every later message was ordinary foldable content and was summarized away after two actions — the agent kept working on the first task after the user changed the goal. From 1.2.0 **every user instruction is pinned and only the work between instructions is folded**.

In two real multi-turn sessions the later requests were seen verbatim by only 2 / 429, 2 / 294, 2 / 222 and 2 / 39 model replies, and the actual goal by 3 / 274. Four causes, each fixed:

| Problem | Fix |
|---|---|
| Later user messages were folded as ordinary content | Every user instruction is an anchor (`source.kind` `user`, or the goal plugin's `goal`). The surface is split into the work segments between instructions — active, frozen (finished turns), archive — and **a folded span never contains an instruction** (`pinInstructions`, `instructionSourceKinds`) |
| The state update never saw the instruction (lean mode sends only the folded span), so the recap's Objective drifted with the last two actions | The state update is **anchored on the request it belongs to** (quoted verbatim in front of the span); the objective is taken from that request, never from the last actions |
| The anchor was chosen without checking who sent the message, so a harness notice became the anchor and the task was folded at the first fold | Harness notices (`runtime-context`, `skill-catalog`, `time-context`, `tool-jobs`, `user-approval`, `working-directory`) are not anchors and fold as before |
| The summarizer invented an output contract the user never asked for (46 recaps carried a JSON contract that later recaps inherited) | The paper template writes `(none)` when the user did not specify a format |

Also: at most `maxPinnedInstructions` (default 4) requests stay verbatim and older ones merge into an archive state that still **quotes them verbatim** (a machine-maintained section, `instructionChars`), so nothing the user wrote is ever paraphrased away; a re-delivered `<goal_round>` is not a new anchor; the model's first reply to a new request is never held up by a fold; spans refused as "not smaller" get two attempts instead of one call per step; folds the backend starts on its own (pressure recovery, `/compact`) quote every request inside the span into the new checkpoint; new telemetry (`frozenFolds`, `archiveFolds`, `carriedRequests`, `refusedFolds`) and a `segment=… request=…` log field. `pinInstructions: false` restores the 1.1.0 behaviour.

**Verified.** 78 tests (was 48). The baseline plugin reproduces 360 / 360 logged folds; the fixed plugin differs in exactly 8 places, the folds whose span contained a user request. In counterfactual simulation "folds containing a user request" went 5 → 0, and every later request was visible to every reply. On τ²-bench (184 tasks, official scripts) all 521 follow-up user messages were verbatim in every model step (1.1.0 folded 347 of them away), with no distinguishable score difference from full history (152 vs 150); memory-class mistakes were 0.14% against 2.56% for the paper-style EoCC.

**Cost.** Single-task sessions are unchanged. In a multi-turn session each pinned turn costs about 1.5K tokens (its state plus its final reply); set `maxPinnedInstructions: 1` to keep only the request in hand plus the archive. Folding itself, however, had become expensive — billed tokens 1.75× full history on τ²-bench and 24% failed fold attempts — which is where 1.3.0 starts.
