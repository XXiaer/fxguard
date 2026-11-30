# -*- coding: utf-8 -*-
"""生成 AgentArts 部署工具包（agentarts/deploy-kit/）。

从仓库现有素材派生，不手写内容：
  · 知识库上传文件  ← data/knowledge/KB1..KB4
  · 提示词粘贴版    ← agentarts/prompts/01..05（剥掉标题区与「自检」段落）
  · 试运行输入      ← data/samples/orders-demo.csv + app/js/fx-ohlc.js 末根收盘
  · 闸门代码节点    ← docs/08-AgentArts搭建手册.md §5.1 的 python 代码块

改素材后重跑本脚本，不要手改 deploy-kit 里的文件。
"""
import csv
import json
import os
import re
import shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KIT = os.path.join(ROOT, "agentarts", "deploy-kit")
KB_OUT = os.path.join(KIT, "01-知识库上传")
PR_OUT = os.path.join(KIT, "02-提示词粘贴版")

PROMPTS = [
    ("00-supervisor.md", "00-编排主控.txt"),
    ("01-exposure.md", "01-敞口测算.txt"),
    ("02-scenario.md", "02-市场情景.txt"),
    ("03-hedge.md", "03-套保策略.txt"),
    ("04-guard.md", "04-风控闸门.txt"),
    ("05-report.md", "05-报告生成.txt"),
]

# 给人看、不该喂给模型的段落
DROP_SECTIONS = ("自检",)


def strip_for_paste(text):
    """去掉标题+元信息区块，再删掉「## 自检」这类只给开发者看的段落。"""
    lines = text.splitlines()
    # 第一处 '## ' 之前的内容（# 标题 + > 挂载位置说明）全部丢弃
    start = next(i for i, l in enumerate(lines) if l.startswith("## "))
    body = lines[start:]

    out, skipping = [], False
    for line in body:
        if line.startswith("## "):
            title = line[3:].strip()
            skipping = any(k in title for k in DROP_SECTIONS)
        if not skipping:
            out.append(line)
    # 折叠 3 行以上空行
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip() + "\n"


def load_fx():
    """从 fx-ohlc.js 取最新收盘，换算成「每 1 单位」报价（与提示词输入示例一致）。"""
    src = open(os.path.join(ROOT, "app", "js", "fx-ohlc.js"), encoding="utf-8").read()
    raw = src[src.find("global.FX_OHLC"):]
    raw = raw.split("=", 1)[1].lstrip()
    data, _ = json.JSONDecoder().raw_decode(raw)
    out = {}
    for cur, bars in data["bars"].items():
        last = bars[-1][4]
        # 序列里 JPY / KRW 是每 100 单位，提示词契约要每 1 单位
        out[cur] = round(last / 100, 6) if cur in ("JPY", "KRW") else round(last, 6)
    return out, data["asOf"]


def build_orders():
    path = os.path.join(ROOT, "data", "samples", "orders-demo.csv")
    rows = []
    with open(path, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            rows.append({
                "order_id": r["order_id"],
                "currency": r["currency"],
                "amount": float(r["amount"]),
                "direction": r["direction"],
                "settle_date": r["settle_date"],
                "method": r["method"],
                "hedged": r["hedged"].strip().lower() == "true",
                "hedged_amount": float(r["hedged_amount"] or 0),
            })
    return rows


def extract_guard_code():
    doc = open(os.path.join(ROOT, "docs", "08-AgentArts搭建手册.md"), encoding="utf-8").read()
    m = re.search(r"### 5\.1.*?```python\n(.*?)```", doc, re.S)
    if not m:
        raise SystemExit("没在手册里找到 5.1 的 python 代码块")
    return m.group(1).rstrip() + "\n"


def main():
    os.makedirs(KB_OUT, exist_ok=True)
    os.makedirs(PR_OUT, exist_ok=True)

    # 1) 知识库上传文件
    for kb in ("KB1", "KB2", "KB3", "KB4"):
        src = os.path.join(ROOT, "data", "knowledge", kb)
        for fn in os.listdir(src):
            if fn.endswith(".md"):
                shutil.copy(os.path.join(src, fn), os.path.join(KB_OUT, fn))
                print("KB  ", fn)

    # 2) 提示词粘贴版
    for src_name, out_name in PROMPTS:
        text = open(os.path.join(ROOT, "agentarts", "prompts", src_name),
                    encoding="utf-8").read()
        cleaned = strip_for_paste(text)
        open(os.path.join(PR_OUT, out_name), "w", encoding="utf-8").write(cleaned)
        print("PROMPT", out_name, len(cleaned), "字")

    # 3) 试运行输入
    fx, as_of = load_fx()
    orders = build_orders()
    payload = {
        "_说明": "JPY/KRW 为每 1 单位报价（如 0.0422），与 01-敞口测算 提示词的输入示例一致；"
                "页面上标注的 100 单位报价是它的 100 倍。",
        "_预期": "total_net_cny 约 877 万元，USD 为主导敞口",
        "orders": orders,
        "fx_rates": {c: fx[c] for c in ("USD", "EUR", "GBP", "JPY")},
        "as_of": as_of,
    }
    with open(os.path.join(KIT, "03-试运行输入.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print("INPUT 03-试运行输入.json", len(orders), "笔订单，as_of", as_of)

    # 4) 闸门代码节点
    code = extract_guard_code()
    open(os.path.join(KIT, "04-闸门代码节点.py"), "w", encoding="utf-8").write(code)
    print("CODE  04-闸门代码节点.py", len(code), "字节")

    print("\n输出目录：", KIT)


if __name__ == "__main__":
    main()
