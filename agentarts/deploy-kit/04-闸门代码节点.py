import json
import re

def main(args):
    payload = json.loads(args["payload"])
    proposal = payload.get("proposal", {})
    report = payload.get("report", "")
    checks = []

    # R1 套保比例
    total = float(proposal.get("total_ratio", 0))
    checks.append({
        "rule": "R1",
        "status": "reject" if total > 1.0 else "pass",
        "detail": "套保比例 %.0f%%" % (total * 100)
    })

    # R5 引用白名单
    allow = {"KB1-%03d" % i for i in range(1, 13)} | {"KB2-%03d" % i for i in range(1, 15)} | {"KB4-%03d" % i for i in range(1, 11)}
    cites = proposal.get("citations", [])
    bad = [c for c in cites if c not in allow]
    checks.append({
        "rule": "R5",
        "status": "reject" if (not cites or bad) else "pass",
        "detail": "无效引用: " + ",".join(bad) if bad else "引用可溯源"
    })

    # R7 免责声明（三段特征串）
    need = [
        "不构成投资建议、交易推荐或任何形式的收益承诺",
        "所有情景分析基于公开信息与历史区间推演，不代表未来实际走势",
        "本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易"
    ]
    miss = [s for s in need if s not in report]
    checks.append({
        "rule": "R7",
        "status": "reject" if miss else "pass",
        "detail": "缺少 %d 段免责声明" % len(miss)
    })

    return {"checks": checks}
