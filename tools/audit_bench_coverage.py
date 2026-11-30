#!/usr/bin/env python3
"""审计现有测试集的覆盖率和区分度：分数是不是"刷到顶了"。

只读工作区里已经落盘的结果文件，不调用模型：

  * `work/bench/results/*.jsonl`                      —— 真实 `dsh headless` 会话跑 SWE-bench / LOONG / τ²（静态适配器）的逐格结果
  * `benchmarks/tau2-bench/data/simulations/*/results.json` —— 官方 `tau2 run` 的逐个模拟
  * `work/sac_pareto/reports/long_test40.json`、`long_test80.json` —— 40 / 80 条记录记忆测试的落盘表

用法：`python3 tools/audit_bench_coverage.py`。

对每个评测面给出四个判断：
  覆盖    实际用到的题数 / 测试集总题数
  天花板  基线（FHA）与插件是否都接近满分（该评测面已分不出好坏）
  未触发  插件运行里有多少次一次都没折叠（此时它与 FHA 是同一组请求，分数相同是必然的）
  噪声    臂间差是否能与同配置两次运行的差（A/A）区分开
"""
from __future__ import annotations

import collections
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "work" / "bench" / "results"
SIMS = ROOT / "benchmarks" / "tau2-bench" / "data" / "simulations"
LONG = ROOT / "work" / "sac_pareto" / "reports"

FULL_SIZE = {"swe": 500, "loong": 1600, "tau2": 184}
SMOKE_PREFIXES = ("smoke", "iter0test", "probe")
P13_FILES = ("p1_", "p3_", "p4_", "p5_")
ROUND_LABEL = {"q27": "SAC 1.2.0 那一轮（184 题）", "p1": "1.3.0 第 1 轮（36 题）", "p2": "第 2 轮（36 题）", "p3": "第 3 轮（36 题）"}


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    d = 1 + z * z / n
    c = p + z * z / (2 * n)
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return (max(0.0, (c - h) / d), min(1.0, (c + h) / d))


def mcnemar_exact(b: int, c: int) -> float:
    """精确 McNemar 检验的双侧 p 值：b、c 是只有一侧过的题数。"""
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    return min(1.0, 2 * sum(math.comb(n, i) for i in range(0, k + 1)) / 2 ** n)


def folds(r: dict) -> int:
    m = r.get("metrics") or {}
    return (m.get("compactions") or 0) + (m.get("inline_folds") or 0) + (m.get("paper_folds") or 0)


def peak(r: dict) -> int:
    return (r.get("metrics") or {}).get("peak_context") or 0


def never_ran(r: dict) -> bool:
    """这一格模型一次都没被调用（代理 500/429、重试窗口内全败）：它不是分数，是基础设施故障。"""
    m = r.get("metrics") or {}
    return (m.get("requests") or 0) == 0 or peak(r) == 0


def is_fha(r: dict) -> bool:
    return str(r.get("profile", "")).startswith("fha") or str(r.get("arm", "")) == "fha"


# ---------------------------------------------------------------- 1. 静态适配器

def audit_static() -> list[tuple[str, int, int, int]]:
    print("\n## 1. SWE-bench Verified / LOONG / τ²（静态适配器，真实 dsh headless 会话）\n")
    recs: list[dict] = []
    for f in sorted(RESULTS.glob("*.jsonl")):
        if f.name.startswith(SMOKE_PREFIXES):
            continue
        for line in f.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                r["_file"] = f.name
                recs.append(r)
    print(f"读取 {len(recs)} 格结果（`work/bench/results/`，已剔除冒烟与探测文件）。\n")

    # 2026-11-29 复核（reports/REPORT-BENCH-COVERAGE.md §1.4）：11 道题里 9 道的 0 分是测试台造成的，
    # 其中 4 道是模型一次都没调通（iter0 当晚代理 500，5 次重试在 16 秒内全败）。这些格子从分类里剔除、单独计数。
    dead = [r for r in recs if never_ran(r)]
    live = [r for r in recs if not never_ran(r)]
    if dead:
        by_file = collections.Counter(r["_file"] for r in dead)
        print(f"剔除 **{len(dead)} 格「模型没调通」**（requests=0 / peak_context=0；按文件：{dict(by_file)}），"
              f"它们不计入天花板 / 地板的判断。\n")

    per_task: list[tuple[str, str, list, list]] = []
    for bench in ("swe", "loong", "tau2"):
        B = [r for r in live if r["bench"] == bench]
        for t in sorted({r["task_id"] for r in B}):
            per_task.append((bench, t, [r for r in B if r["task_id"] == t and is_fha(r)], [r for r in B if r["task_id"] == t and not is_fha(r)]))

    def kind(F: list, S: list) -> str:
        fpr = statistics_mean([float(r["score"]) >= 0.999 for r in F]) if F else None
        spr = statistics_mean([float(r["score"]) >= 0.999 for r in S]) if S else None
        if fpr is None or spr is None:
            return "只有一臂跑过"
        if fpr >= 0.999 and spr >= 0.999:
            return "天花板：两边全过"
        if fpr <= 0.10 and spr <= 0.10:
            return "地板：两边都几乎不过"
        return "有区分度"

    print("### 1.1 覆盖率与逐题分类\n")
    print("| 测试集 | 总题数 | 跑过的题（有效） | 覆盖率 | 模型没调通的格 | 天花板 | 地板 | 有区分度 |")
    print("|---|---|---|---|---|---|---|---|")
    summary = []
    for bench in ("swe", "loong", "tau2"):
        rows = [x for x in per_task if x[0] == bench]
        kinds = [kind(F, S) for _, _, F, S in rows]
        used = [k for k in kinds if k != "只有一臂跑过"]
        c = collections.Counter(used)
        sig = c.get("有区分度", 0)
        dead_bench = sum(1 for r in dead if r["bench"] == bench)
        summary.append((bench, len(rows), sig, c.get("天花板：两边全过", 0), c.get("地板：两边都几乎不过", 0)))
        print(f"| {bench} | {FULL_SIZE[bench]:,} | {len(rows)} | {len(rows) / FULL_SIZE[bench]:.1%} | {dead_bench} | {c.get('天花板：两边全过', 0)} | "
              f"{c.get('地板：两边都几乎不过', 0)} | **{sig}** |")

    print("\n### 1.2 逐题：FHA 与插件各自跑了几次、过了几次\n")
    print("| 测试集 | 题 | FHA 过/跑 | 插件 过/跑 | 插件运行里 0 次折叠 | FHA 最大峰值上下文 | 插件最大峰值上下文 | 分类 |")
    print("|---|---|---|---|---|---|---|---|")
    for bench, t, F, S in per_task:
        fp = sum(1 for r in F if float(r["score"]) >= 0.999)
        sp = sum(1 for r in S if float(r["score"]) >= 0.999)
        name = t if len(t) <= 40 else t[:37] + "…"
        print(f"| {bench} | `{name}` | {fp}/{len(F)} | {sp}/{len(S)} | {sum(1 for r in S if folds(r) == 0)}/{len(S)} | "
              f"{max([peak(r) for r in F] or [0]):,} | {max([peak(r) for r in S] or [0]):,} | {kind(F, S)} |")

    print("\n### 1.3 SAC 1.3.0 最终代码、出厂配置原样（`p5_final.jsonl`，8 格，GLM-5.3-Inner）\n")
    p5 = RESULTS / "p5_final.jsonl"
    if p5.exists():
        rows = [json.loads(x) for x in p5.read_text(encoding="utf-8").splitlines() if x.strip()]
        zero = sum(1 for r in rows if folds(r) == 0)
        print(f"- 通过 {sum(1 for r in rows if float(r['score']) >= 0.999)}/{len(rows)}；8 格里一共折叠 {sum(folds(r) for r in rows)} 次，"
              f"**{zero}/{len(rows)} 格一次都没折**——这些格与 FHA 是同一组请求，分数相同是必然的。")
        fha_peak = max([peak(r) for r in recs if is_fha(r) and r["_file"].startswith(P13_FILES)] or [0])
        print(f"- 同晚 FHA 对照的最大峰值上下文 {fha_peak:,} token；GLM-5.3-Inner 的窗口是 1M，出厂水位是「固定提示 + 32K」。"
              "对 1M 窗口的模型，这 8 个任务短到压缩几乎无从发生。")
    return summary


def statistics_mean(xs: list) -> float:
    return sum(xs) / len(xs)


# ---------------------------------------------------------------- 2. τ² 官方编排器

def audit_tau2() -> None:
    print("\n## 2. τ²-bench v1.0.1（官方 `tau2 run`，qwen3.8-27b，seed 300）\n")
    # 每个 (tag, arm, domain, trial) 一组模拟；任务键用 (domain, task_id)，三个域的题号是各自编号的
    cells: dict[tuple, list[dict]] = collections.defaultdict(list)
    ntasks: dict[tuple, int] = {}
    for d in sorted(SIMS.iterdir()):
        if not d.is_dir() or d.name.endswith("_badjudge") or d.name.startswith(("smoke", "q27pilot", "full4", "pilot4")):
            continue
        parts = d.name.split("_")
        tag, arm, domain = parts[0], "_".join(parts[1:-1]), parts[-1]
        p = d / "results.json"
        if not p.exists():
            continue
        j = json.loads(p.read_text(encoding="utf-8"))
        ntasks[(tag, arm, domain)] = len(j.get("tasks") or [])
        for s in j.get("simulations") or []:
            rw = (s.get("reward_info") or {}).get("reward")
            infra = "infrastructure" in str(s.get("termination_reason", "")).lower()
            cells[(tag, arm, domain, str(s.get("trial")))].append({"task": str(s.get("task_id")), "ok": rw is not None and float(rw) >= 0.999, "valid": rw is not None and not infra})

    domains_by = collections.defaultdict(set)
    for (tag, arm, domain) in ntasks:
        domains_by[(tag, arm)].add(domain)

    # 完整 trial：每个域里有效模拟数 == 该域题数，且题号齐全
    result: dict[tuple, dict] = {}
    for (tag, arm), doms in domains_by.items():
        trials = sorted({k[3] for k in cells if k[0] == tag and k[1] == arm})
        per: dict = {}
        per_trial_ok = {}
        for t in trials:
            ok_list = []
            complete = True
            trial_per: dict = {}
            for dom in sorted(doms):  # 固定域的顺序：集合的遍历顺序随哈希种子变化，会让输出不可复现
                V = [x for x in cells[(tag, arm, dom, t)] if x["valid"]]
                if len(V) != ntasks[(tag, arm, dom)] or len({x["task"] for x in V}) != ntasks[(tag, arm, dom)]:
                    complete = False
                    break
                for x in V:
                    trial_per[(t, dom, x["task"])] = x["ok"]
                    ok_list.append(x["ok"])
            if complete:  # 只把完整的 trial 计入合并结果；不完整的 trial 一个域都不留
                per.update(trial_per)
                per_trial_ok[t] = sum(ok_list)
        result[(tag, arm)] = {"per_trial": per_trial_ok, "per": per, "n": sum(ntasks[(tag, arm, d)] for d in doms)}

    print("| 轮次 | 臂 | 完整的 trial | 逐 trial 成功/题 | 合并 | 95% Wilson |")
    print("|---|---|---|---|---|---|")
    for (tag, arm), R in sorted(result.items()):
        if not R["per_trial"]:
            continue
        P = R["per"]
        k, n = sum(P.values()), len(P)
        lo, hi = wilson(k, n)
        per_txt = "、".join(str(R["per_trial"][t]) for t in sorted(R["per_trial"]))
        note = "" if R["n"] == 36 or tag == "q27" else f"（只跑了 {R['n']} 题，提前停止）"
        print(f"| {ROUND_LABEL.get(tag, tag)} | `{arm}` | {len(R['per_trial'])} | {per_txt}（每 trial {R['n']} 题）{note} | {k}/{n}（{k / n:.1%}） | {lo:.1%}–{hi:.1%} |")

    fha_p1 = result[("p1", "fha")]["per"]
    fha_trials = sorted({t for (t, _, _) in fha_p1})

    print(f"\n**A/A 噪声底：同一晚的 FHA 自己对自己（{result[('p1', 'fha')]['n']} 题，{len(fha_trials)} 个 trial 两两比较）**\n")
    print("| 对比 | 不一致的题 | 占比 |")
    print("|---|---|---|")
    disc = []
    for i in range(len(fha_trials)):
        for j in range(i + 1, len(fha_trials)):
            a, b = fha_trials[i], fha_trials[j]
            keys = [k[1:] for k in fha_p1 if k[0] == a]
            d = sum(1 for (dom, task) in keys if fha_p1[(a, dom, task)] != fha_p1.get((b, dom, task), fha_p1[(a, dom, task)]))
            disc.append(d)
            print(f"| trial {a} vs {b} | {d} | {d / len(keys):.0%} |")

    print("\n**各臂对 FHA（同题、同 trial 序号逐题配对，精确 McNemar）：**\n")
    print("| 轮次 | 臂 | 配对数 | 两边都过 | 只有臂过 | 只有 FHA 过 | 都没过 | p | 判断 |")
    print("|---|---|---|---|---|---|---|---|---|")
    fha_q27 = result[("q27", "fha")]["per"]
    for (tag, arm), R in sorted(result.items()):
        if arm == "fha":
            continue
        base = fha_q27 if tag == "q27" else fha_p1
        both = only_arm = only_fha = neither = 0
        for key, a in R["per"].items():
            f = base.get(key)
            if f is None:
                continue
            both += a and f
            only_arm += a and not f
            only_fha += f and not a
            neither += not a and not f
        if both + only_arm + only_fha + neither == 0:
            continue
        p = mcnemar_exact(only_arm, only_fha)
        print(f"| {ROUND_LABEL.get(tag, tag)} | `{arm}` | {both + only_arm + only_fha + neither} | {both} | {only_arm} | {only_fha} | {neither} | {p:.2f} | "
              f"{'与噪声分不开' if p > 0.05 else '有统计差异'} |")

    full = result[("q27", "fha")]["n"]
    sub = result[("p3", "margin32flash")]["n"]
    print(f"\n- 184 题全集只在 **SAC 1.2.0** 那一轮（`q27`）跑过；**SAC 1.3.0 从未在全集上跑过**，三轮都只在 {sub} 题子集上（占全集 {sub / full:.0%}）。")
    rates = [(arm, sum(R["per"].values()) / len(R["per"])) for (tag, arm), R in sorted(result.items()) if R["per"] and tag == "q27"]
    print("- 全集上各臂成功率：" + "；".join(f"`{arm}` {v:.1%}" for arm, v in rates) + "。没有一臂接近满分，"
          "所以 τ² 的问题不是「分数到顶」，而是「臂间差小于同一配置两次运行的差」。")


# ---------------------------------------------------------------- 3. 记忆测试

def audit_long() -> None:
    print("\n## 3. 自制记忆测试（每步读一个文件，读完写出全部事实 + 总额）\n")
    for fn, facts in (("long_test40.json", 120), ("long_test80.json", 240)):
        p = LONG / fn
        if not p.exists():
            print(f"- 未找到 `{p.relative_to(ROOT)}`")
            continue
        d = json.loads(p.read_text(encoding="utf-8"))
        rows = []
        for name, r in d.items():
            low = name.lower()
            # 运行名以 sac12 结尾的是 SAC 1.2.0；`sac12Kflash` 等是 1.3.0 的 12K 水位臂
            if "fha" in low:
                fam = "FHA"
            elif low.endswith("sac12"):
                fam = "SAC 1.2.0"
            else:
                fam = "SAC 1.3.0"
            rows.append((fam, name, str(r.get("score", "")).startswith(f"{facts}/{facts}"), r))
        print(f"### `{fn}`（{facts} 个事实）\n")
        print("| 臂 | 运行次数 | 全对次数 | 全对比例 | 重复读取（逐次） | 折叠次数（逐次） |")
        print("|---|---|---|---|---|---|")
        for fam in ("FHA", "SAC 1.3.0", "SAC 1.2.0"):
            R = [x for x in rows if x[0] == fam]
            if R:
                print(f"| {fam} | {len(R)} | {sum(1 for x in R if x[2])} | {sum(1 for x in R if x[2]) / len(R):.0%} | "
                      f"{'、'.join(str(x[3].get('rep', 0)) for x in R)} | {'、'.join(str(x[3].get('folds', {}).get('llm', 0)) for x in R)} |")


# ---------------------------------------------------------------- 4. 检验效能

def mcnemar_power(pairs: int, d: float, q: float, alpha: float = 0.05) -> float:
    """McNemar 精确检验的效能。每对以 d 的概率结果不一致；不一致时以 q 的概率是「压缩臂过、FHA 不过」。
    净效应 = (2q − 1) × d（成功率的百分点差）。用对数概率避免大组合数溢出。"""
    pw = 0.0
    for m in range(0, pairs + 1):
        lg_pm = math.lgamma(pairs + 1) - math.lgamma(m + 1) - math.lgamma(pairs - m + 1) + m * math.log(d) + (pairs - m) * math.log(1 - d)
        pm = math.exp(lg_pm)
        if pm < 1e-13:
            continue
        for b in range(0, m + 1):
            if mcnemar_exact(b, m - b) <= alpha:
                lg_pb = math.lgamma(m + 1) - math.lgamma(b + 1) - math.lgamma(m - b + 1) + b * math.log(q) + (m - b) * math.log(1 - q)
                pw += pm * math.exp(lg_pb)
    return min(1.0, pw)


def audit_power() -> None:
    print("\n## 4. 要多少配对才看得出差别（τ² 式逐题配对设计的检验效能）\n")
    d = 0.20
    print(f"不一致率取实测的 20%（36 题上 FHA 自己对自己是 14–31%）；α = 0.05（双侧精确 McNemar）。"
          f"表里的净效应是压缩臂真实成功率比 FHA 高多少个百分点。\n")
    qs = (0.60, 0.65, 0.70, 0.80)
    print("| 配对数（题数 × trial 数） | " + " | ".join(f"净效应 {int(round((2 * q - 1) * 100 * d)):+d} pp" for q in qs) + " |")
    print("|---|" + "---|" * len(qs))
    for pairs, note in ((36, "36 题 × 1 trial"), (108, "36 题 × 3 trial，1.3.0 实际做到的"), (144, "36 题 × 4 trial"),
                        (184, "184 题 × 1 trial，1.2.0 那一轮"), (368, "184 题 × 2 trial"), (736, "184 题 × 4 trial"), (1472, "184 题 × 8 trial")):
        print(f"| {pairs} 对（{note}） | " + " | ".join(f"{mcnemar_power(pairs, d, q):.0%}" for q in qs) + " |")
    print("\n- 1.3.0 实际做到的 108 对：真实差 +7 pp 时只有约三成的机会检出（29%），+8 pp 约四成（38%），+12 pp 才接近八成（77%）；"
          "而各报告里看到的臂间差是 +1 到 +3 pp，在这种样本量下不可能与噪声区分。")
    print("- 要稳定检出 ±6 pp，需要 184 题 × 4 个 trial（约 736 对）；想检出 ±3 pp，τ² 这种不一致率的基准本身就不合适，"
          "应换成「不一致率低、单题判分确定」的基准，或改用每题都稳定出现的指标（token、峰值上下文、重复调用）。")


def main() -> int:
    print("# 现有测试集审计：覆盖率与区分度\n")
    print("> 由 `tools/audit_bench_coverage.py` 从落盘结果重新计算，不调用模型。\n")
    audit_static()
    audit_tau2()
    audit_long()
    audit_power()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
