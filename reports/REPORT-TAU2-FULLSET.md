# τ²-bench 全集 184 题：1.4.0 vs 1.3.0（27K 水位），2026-12-01

> 结论：**无差异（噪声带内）**。`r140`（1.4.0 出厂）160/184，`sac130`（1.3.0 策略，水位改写到 27K 绝对值）163/184；逐题配对差 −0.016，95% bootstrap 区间 [−0.060, +0.027]，符号检验 7/10（167 题两臂同分），p = 0.63。
> 模型：代理 **DeepSeek-V4-Flash-0731**；用户模拟器与判分 `openai/Qwen3.8-27B`（经本地 SSE→JSON 转换层）；seed 300；每题 1 个 trial。
> 数据：`work/goal_sac140/bench/results/tau2_full1_report.md` / `.json`（`tau2_full_report.py` 生成；本文的表格原样贴入，没有手改数字）。
> 这是两个版本**第一次**跑 184 题全集；单一代理模型、单一一夜（2026-12-01 00:13–01:55）。
> 公开版说明：文中的 `work/goal_sac140/…`、`results/…`、`bench/…`、`backup/…` 路径与会话短号属于开发机的本地仓库与工作目录，未包含在本发布仓库中；内部代理、服务商与账号名称已改为中性表述，数字与结论未作改动。

## 0. 一页结论

1. **无差异（噪声带内）。** 184 题逐题配对：r140 160/184（0.870），sac130 163/184（0.886）；差 −0.016，95% bootstrap 区间 [−0.060, +0.027] 跨 0；符号检验 7/10（167 题持平），p = 0.63。工具调用 8.37 对 8.23 次/题（p = 0.14）、prompt 78.5K 对 77.5K/题、峰值上下文最大 25,456 对 25,483——每题都稳定出现的指标也都在噪声带内。
2. **为什么没差异：在 27K 水位下 τ² 的题几乎不折叠。** 368 个仿真里只有 2 个发生过折叠（每臂 1 个）：r140 共 1 次（0 次模型 recap / 1 次 harness 摘要），sac130 共 4 次（1 / 3）。其余 366 个仿真不折叠，与不压缩是同一组请求。
3. **这是两个版本第一次跑全集。** 此前 184 题全集只在 SAC 1.2.0 那一轮（`q27`，qwen 代理）跑过一次，1.3.0 从未在全集上跑过（`REPORT-BENCH-COVERAGE.md`（未包含在发布仓库中） §2.1）。
4. **两臂代码逐字节相同，只差 6 个策略键**：`stateMaxTokensThinking` 8192 对 4096、`mechanicalFirst`、`recapDiet`、`factTable`、`recapFallbackDigest`、`keepLastObservationMaxTokens` 6000 对 0；水位两臂都是绝对 27000 / 20000 / 29000。
5. **能下的结论只有一条**：在 27K 水位下，1.4.0 相对 1.3.0@27K 没有把 τ² 拖坏，也没有量到收益。记忆测试上那个数量级的差距（[`REPORT-SAC-130-factory-vs-140.md`](REPORT-SAC-130-factory-vs-140.md)）要在折叠真正发生的负载上才量得到。

## 1. 设置

| 项 | 值 |
|---|---|
| 代理 | DeepSeek-V4-Flash-0731（推理模型），DSH profile `tau2-r140` / `tau2-sac130`（`bench/tau2_arms.py` 写出） |
| 用户模拟器 / 判分 | `openai/Qwen3.8-27B`，经本地 SSE→JSON 转换层（`bench/sse2json.py`）调用；启动前 preflight 核对应答里的 model 名（两臂 7/7 PASS，名字不符即拒绝启动） |
| 任务 | τ²-bench v1.0.1：airline `base` 50 题、telecom `small` 20 题、retail `base` 114 题，共 184 题 |
| trial / seed | 每题 1 个 trial，`--seed 300` |
| 并发 / 时长 | 两臂并行（错开 60 秒），各 `--max-concurrency 3`；r140 00:13:34 开跑、01:45:25 三个域跑完，sac130 00:14:34 → 01:45:38（各约 1.5 小时）；telecom 的 4 个仿真 01:51–01:55 用 `--auto-resume` 补跑（第 2 节），合计约 1.7 小时 |
| 两臂不同的 6 个键 | `stateMaxTokensThinking` 8192 对 4096；`mechanicalFirst` true 对 false；`recapDiet` true 对 false；`factTable` true 对 false；`recapFallbackDigest` true 对 false；`keepLastObservationMaxTokens` 6000 对 0 |
| 两臂相同的 | 水位 `foldAboveTokens 27000 / foldBelowTokens 20000 / contextBudgetTokens 29000`（`foldMarginTokens 0`）；模型、路由、重试策略、τ² 桥接插件；代码文件 `index.js`、`lib/sac-policy.js` 与 `plugins/dsh-sac-compact`（1.4.0）逐字节相同（`dsh --dump-config` 逐行比对，见 `results/tau2_full_plan.md` §1） |
| 一处需要知道的小差异 | `r140` 臂把 `recapReasoning` 钉为 `''`（出厂 bundle 现为 `'off'`）；τ² profile 的路由没有声明推理档位，`'off'` 会回退到默认，所以两者在 τ² 上等价 |
| 口径 | 分数 = 官方 reward（pass = reward 1）；折叠、峰值上下文、token 从每个仿真的 DSH 会话日志读取（`score.analyse`）；「模拟器实际应答的 model」从 results.json 的用户消息读取 |

## 2. 完成情况

| arm | 域 | 期望题数 | 已完成仿真 | 其中基础设施错误 | 端点截断的回合（429 等） | 找到的 DSH 会话日志 | 模拟器实际应答的 model |
|---|---|---|---|---|---|---|---|
| r140 | airline | 50 | 50 | 0 | 0 | 50 | {'Qwen3.8-27B': 283} |
| r140 | telecom | 20 | 20 | 0 | 0 | 20 | {'Qwen3.8-27B': 202} |
| r140 | retail | 114 | 114 | 0 | 0 | 114 | {'Qwen3.8-27B': 611} |
| **r140** | **合计** | **184** | **184** | 0 | 0 | 184 | {'Qwen3.8-27B': 1096} |
| sac130 | airline | 50 | 50 | 0 | 0 | 50 | {'Qwen3.8-27B': 267} |
| sac130 | telecom | 20 | 20 | 0 | 0 | 20 | {'Qwen3.8-27B': 214} |
| sac130 | retail | 114 | 114 | 0 | 0 | 114 | {'Qwen3.8-27B': 613} |
| **sac130** | **合计** | **184** | **184** | 0 | 0 | 184 | {'Qwen3.8-27B': 1094} |

- 两臂 184/184 仿真都完成、全部 `user_stop`；最终结果里 0 个基础设施错误、0 个被端点截断的回合；368 份 DSH 会话日志全部找到。
- **首轮 telecom 有 4 个仿真以基础设施错误结束**（r140 1 个、sac130 3 个）：代理的小时窗口限额（`代理限流: hour 窗口 token 额度不足`）打在了编排器这一侧的模拟器调用上，编排器自己的 3 次重试没等到窗口。首轮日志：r140 `{'user_stop': 19, 'infrastructure_error': 1}`，sac130 `{'user_stop': 17, 'infrastructure_error': 3}`（`results/tau2_full_r140.log`、`results/tau2_full_sac130.log`）。01:51–01:55 用 `--auto-resume` 只补这 4 个仿真（`results/tau2_full_resume_telecom.log`），补跑后两臂都是 `{'user_stop': 20}`。
- 模拟器实际应答的 model：两臂 1,096 / 1,094 条用户消息全部是 `Qwen3.8-27B`（上表末列）；两份运行日志里 litellm 的应答 model 行全部是 `model=Qwen3.8-27B`、0 条 GLM。

## 3. 各臂 × 各域，逐题配对

### 各臂 × 各域（均值只计已评估的仿真）

| arm | 域 | 已评估 | 平均 reward | 通过 (reward=1) | 部分分 | 0 分 | 结束原因 | 用户轮数/题 | 工具调用/题 | 折叠合计 (LLM/摘要) | 有折叠的仿真 | 峰值上下文 max / 均值 | prompt / fresh / cached / 输出 token 合计 | prompt token/题 | 墙钟合计 (均值/中位/最大 秒) | 429 重试 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| r140 | airline | 50 | 0.840 | 42 | 0 | 8 | {'user_stop': 50} | 5.36 | 9.08 | 1 (0/1) | 1 | 25,456 / 13,086 | 4,143,394 / 745,762 / 3,397,632 / 273,736 | 82,868 | 5,027 (101/85/233) | 0 |
| r140 | telecom | 20 | 1.000 | 20 | 0 | 0 | {'user_stop': 20} | 10.05 | 9.05 | 0 (0/0) | 0 | 12,178 / 10,832 | 1,499,678 / 207,134 / 1,292,544 / 46,299 | 74,984 | 2,181 (109/68/417) | 20 |
| r140 | retail | 114 | 0.860 | 98 | 0 | 16 | {'user_stop': 114} | 5.30 | 7.94 | 0 (0/0) | 0 | 19,262 / 11,667 | 8,808,345 / 1,604,761 / 7,203,584 / 426,647 | 77,266 | 8,371 (73/69/151) | 5 |
| **r140** | **合计** | 184 | **0.870** | **160** | 0 | 24 | {'user_stop': 184} | 5.83 | 8.37 | 1 (0/1) | 1 | 25,456 / 11,962 | 14,451,417 / 2,557,657 / 11,893,760 / 746,682 | 78,540 | 15,579 (85/72/417) | 25 |
| sac130 | airline | 50 | 0.880 | 44 | 0 | 6 | {'user_stop': 50} | 4.98 | 8.76 | 4 (1/3) | 1 | 25,483 / 13,045 | 3,895,411 / 739,443 / 3,155,968 / 276,997 | 77,908 | 4,922 (98/79/321) | 0 |
| sac130 | telecom | 20 | 1.000 | 20 | 0 | 0 | {'user_stop': 20} | 10.60 | 9.25 | 0 (0/0) | 0 | 12,031 / 10,881 | 1,602,856 / 212,008 / 1,390,848 / 46,640 | 80,143 | 2,008 (100/63/440) | 18 |
| sac130 | retail | 114 | 0.868 | 99 | 0 | 15 | {'user_stop': 114} | 5.29 | 7.82 | 0 (0/0) | 0 | 21,807 / 11,748 | 8,760,656 / 1,589,840 / 7,170,816 / 434,034 | 76,848 | 8,634 (76/70/188) | 14 |
| **sac130** | **合计** | 184 | **0.886** | **163** | 0 | 21 | {'user_stop': 184} | 5.78 | 8.23 | 4 (1/3) | 1 | 25,483 / 12,006 | 14,258,923 / 2,541,291 / 11,717,632 / 757,671 | 77,494 | 15,564 (85/74/440) | 32 |

最坏口径成本（全部 prompt 按 cache-miss 峰时价 0.30 USD/M、输出 1.20 USD/M，×7.2；含折叠调用）：r140 37.67 RMB，sac130 37.35 RMB。超过 32,768 token 上限的请求数：r140 0，sac130 0。LLM 重试次数（含 429）：r140 25，sac130 32；最长限流等待 161 / 158 秒。

### 逐题配对（184 题两臂都已评估；差异 = r140 − sac130）

| 指标 | r140 均值 | sac130 均值 | 平均差 | 95% 配对 bootstrap 区间 | 符号检验 +/− | p |
|---|---|---|---|---|---|---|
| reward 差（r140 − sac130） | 0.8696 | 0.8859 | -0.0163 | [-0.0598, 0.0272] | 7/10（持平 167） | 0.6291 |
| pass（reward=1）差 | 0.8696 | 0.8859 | -0.0163 | [-0.0598, 0.0272] | 7/10（持平 167） | 0.6291 |
| 工具调用数 / 题 差 | 8.37 | 8.23 | 0.14 | [-0.16, 0.43] | 45/31（持平 108） | 0.1354 |
| 用户轮数 / 题 差 | 5.83 | 5.78 | 0.05 | [-0.18, 0.28] | 51/44（持平 89） | 0.5384 |
| prompt token / 题 差 | 78,540 | 77,494 | 1,046 | [-2,229, 4,259] | 92/92（持平 0） | 1.0000 |
| 输出 token / 题 差 | 4,058 | 4,118 | -60 | [-264, 143] | 83/101（持平 0） | 0.2100 |
| 峰值上下文 token / 题 差 | 11,962 | 12,006 | -45 | [-246, 148] | 93/91（持平 0） | 0.9413 |
| 折叠次数 / 题 差 | 0.005 | 0.022 | -0.016 | [-0.065, 0.016] | 1/1（持平 182） | 1.0000 |
| 墙钟秒 / 题 差 | 84.7 | 84.6 | 0.1 | [-4.0, 4.4] | 95/89（持平 0） | 0.7125 |

pass（reward=1）四格表：两臂都过 153，仅 r140 过 7，仅 sac130 过 10，都不过 14。bootstrap：10,000 次有放回重采样，seed 300；符号检验为双侧精确二项检验。

按域：

| 域 | 配对题数 | reward r140 | reward sac130 | 差 | pass r140/sac130 | 仅A过/仅B过 | 符号 p |
|---|---|---|---|---|---|---|---|
| airline | 50 | 0.840 | 0.880 | -0.040 | 42/44 | 0/2 | 0.5000 |
| retail | 114 | 0.860 | 0.868 | -0.009 | 98/99 | 7/8 | 1.0000 |
| telecom | 20 | 1.000 | 1.000 | 0.000 | 20/20 | 0/0 | 1.0000 |

逐题明细（184 行）在 `results/tau2_full1_report.md` 的折叠块里，本文不重复。

## 4. 读法

1. **只发生过折叠的两个仿真，不能下结论。** airline/21：r140 折了 1 次（harness 摘要，0 次模型 recap）、18 次工具调用、0 分；sac130 没折、12 次、1 分。airline/23：sac130 折了 4 次（1 次模型 recap + 3 次摘要）、峰值 24,566、0 分；r140 峰值 25,456（差一点到 27K 水位）没折、也是 0 分。一个样本各朝一边，与噪声一致。
2. **27K 水位下 τ² 不折是设计使然。** τ² 的固定提示约 6–8K、每题 5–10 个用户轮，峰值上下文均值 12.0K；两臂各只有 1 个仿真越过水位。不折 = 与不压缩是同一组请求，所以 1.4.0 的事实表、recap 瘦身、摘要兜底都没有被触发——τ² 全集回答的是「1.4.0 会不会拖坏短任务」，回答不了「折叠发生时谁更好」；后者由第 8 轮（水位压到 8K 强制折叠，12 道 airline 题 × 2 trial）与记忆测试回答。
3. **与 `q27` 的 81.5% 不可比。** `q27` 是 SAC 1.2.0 那一轮的全集运行（qwen 代理：FHA 150/184 = 81.5%，各臂 81.5%–87.5%）；这次是 DeepSeek 代理，0.870 / 0.886 落在那个区间里，但代理模型不同，不能拿来评版本优劣。
4. **A/A 噪声带。** 同一配置两次运行之间，36 题子集上 FHA 自己对自己的不一致率是 14–31%（`REPORT-BENCH-COVERAGE.md` §2.2）；按该审计的效能表，184 对 × 1 trial 对真实 +6 pp 的差只有 38% 的检出率（§4）。本次观测到的 −1.6 pp 在这个噪声带内。

## 5. 事实更正：模拟器的 model 名区分大小写

- 代理按**区分大小写**匹配模型名，对不认识的名字**静默回退到默认模型 GLM-5.4-Inner**。旧脚本 `tau2_run.sh` / `tau2_compare.sh` 写的是小写的 `openai/qwen3.8-27b`，所以 1.4.0 报告第 8 轮（`tau2_t14_*`：出厂 19/24、活动段免费摘要 16/24）的**用户模拟器实际跑在 GLM-5.4-Inner 上**；只有判分（`openai/Qwen3.8-27B`）是真 Qwen。证据：`results/tau2_t14_trial2.log` 里 166 条 `model isn't mapped yet. model=GLM-5.4-Inner`（litellm 每次响应都打印这一行）；直接调用转换层的对照见 `results/tau2_full_plan.md` §2（请求 `qwen3.8-27b` → 应答 model = GLM-5.4-Inner、同一提示 24 个 prompt token；请求 `Qwen3.8-27B` → Qwen3.8-27B、73 个）。
- **影响**：那一组是两臂同条件的消融（`r140t` 对 `r3ct`，模拟器都是 GLM），「活动段免费摘要让工具调用 +29%、token +35%，不设为默认」的结论不变；但 1.4.0 报告 §0.7、§4 第 8 轮、§8 里「模拟器走 qwen」的说法是错的，已在该报告加更正标记。`full1` 与 t14 的数字不是同一个用户模拟器，不能直接比。
- **本轮的证据**：`tau2_full.sh` 启动前 preflight 直接打印应答的 model 名（两臂 `user … answer carries model='Qwen3.8-27B'`、`judge … model='Qwen3.8-27B'`）；报告第 1 节末列 r140 `{'Qwen3.8-27B': 1096}`、sac130 `{'Qwen3.8-27B': 1094}`；两份运行日志里 litellm 的应答 model 行全部是 `Qwen3.8-27B`、0 条 GLM。

## 6. 成本

| | r140 | sac130 |
|---|---|---|
| DeepSeek token（fresh / cached / 输出；含折叠调用） | 2,557,657 / 11,893,760 / 746,682 | 2,541,291 / 11,717,632 / 757,671 |
| 最坏口径（全部 prompt 按未命中峰价、输出按峰价，×7.2） | 37.67 元 | 37.35 元 |
| 实际（含缓存命中、谷时） | 6.24 元 | 6.27 元 |

记账：`bench/tau2_ledger.py --tag full1 --arms r140 sac130 --write` 把两行写进 `bench/ledger.jsonl`（`run_id = tau2/full1_r140`、`tau2/full1_sac130`）；两个 pilot 另计（最坏 0.29 + 0.32 元，实际 0.047 + 0.056 元）。模拟器与判分的 Qwen token 不属于 DeepSeek 账本，未计价。本轮之后账本累计：实际 132.23 元 / 最坏口径 325.39 元（预算 1,000 元；本轮 ≈ 21 / ≈ 131 元）。

## 7. 可信度边界

- **每题 1 个 trial。** 184 对 × 1 trial 的设计对真实 +6 pp 的差只有约 38% 的检出率（`REPORT-BENCH-COVERAGE.md` §4），所以本报告只能说「无差异（噪声带内）」，不能说「相等」。
- **判分是 Qwen 上的 NL 断言**（retail 的 reward 依赖它；airline 没有 NL 断言，判分模型不触发）。判分模型与模拟器模型相同，是这套 bench 的既有做法。
- **4 个 telecom 仿真**首轮因代理小时限额以基础设施错误结束，用 `--auto-resume` 补跑后才计入；补跑是独立的仿真，时间戳与其它 180 个不同。
- 单一代理模型、单一一夜。`sac130` 是 27K 绝对水位下的 1.3.0 策略（1.4.0 代码），**不是出厂配置**——出厂 1.3.0 配置在记忆测试上的对照见 [`REPORT-SAC-130-factory-vs-140.md`](REPORT-SAC-130-factory-vs-140.md)，τ² 上没有跑。
- 限流：LLM 重试（含 429）r140 25 次、sac130 32 次，最长等待 161 / 158 秒，主要在 telecom；重试由 profile 的重试策略等过去，没有仿真因此失败。
- 重新生成报告时，第 1–3 节的完成度、各臂 × 各域、reward / pass 的配对行逐字相同；次要指标（工具调用、prompt 等）的 bootstrap 区间末位可能差 1（如 [−0.16, 0.43] 对 [−0.15, 0.43]），telecom 的逐题行顺序也可能不同——Python 哈希顺序所致，不影响结论（12-01 02:52 用 `--out /tmp/…` 重新生成并比对过）。

## 8. 复现命令

```bash
cd sac-single-action-compaction
# 运行（两臂并行；用户模拟器与判分 openai/Qwen3.8-27B 经本地转换层，转换层要先启动：bench/sse2json.py）
nohup bash work/goal_sac140/bench/tau2_full.sh r140   full1 > work/goal_sac140/bench/results/tau2_full_r140.log   2>&1 &
nohup bash work/goal_sac140/bench/tau2_full.sh sac130 full1 > work/goal_sac140/bench/results/tau2_full_sac130.log 2>&1 &
# 某个域有基础设施错误：原样重跑，--auto-resume 只补没完成的仿真（本轮只补 telecom）
DOMAINS=telecom bash work/goal_sac140/bench/tau2_full.sh r140 full1
DOMAINS=telecom bash work/goal_sac140/bench/tau2_full.sh sac130 full1
# 报告与记账
python3 work/goal_sac140/bench/tau2_full_report.py --tag full1 --arms r140 sac130 --json   # results/tau2_full1_report.md + .json
python3 work/goal_sac140/bench/tau2_ledger.py --tag full1 --arms r140 sac130            # dry run；加 --write 才追加到 ledger.jsonl
cd work/goal_sac140/bench && python3 cost.py                                             # 账本累计与余额
```

数据来源：`benchmarks/tau2-bench/data/simulations/full1_<arm>_<domain>/results.json`（官方编排器结果）；`work/goal_sac140/dshhome/sessions/*/<session id>/session.v4.jsonl.zstd`（DSH 会话日志：折叠、峰值上下文、token）；`work/goal_sac140/bench/results/tau2_full1_report.md` / `.json`；`results/tau2_full_r140.log`、`tau2_full_sac130.log`、`tau2_full_resume_telecom.log`；`results/tau2_full_plan.md`（可行性、pilot、模拟器 model 的证据）；`bench/ledger.jsonl`。相关报告：[`REPORT-SAC-130-factory-vs-140.md`](REPORT-SAC-130-factory-vs-140.md)（同夜的出厂 1.3.0 对照）、[`REPORT-SAC-1.4.0.md`](REPORT-SAC-1.4.0.md)（九轮迭代与第 8 轮 τ² 子集）。
