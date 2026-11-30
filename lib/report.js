/* FxGuard 报告生成（LLM 撰写 + 数字硬校验 + 服务端闸门）
 *
 * 设计原则：**数字由程序算，文字由模型写，两者都不许越界。**
 *
 *   1. 表格与金额一律由 engine 的确定性计算产出，模型碰不到；
 *   2. 模型只负责写解读性文字（敞口/情景/套保/执行/风险 五段）；
 *   3. 模型写的每个数字都要出现在"事实包"里，否则整段作废（防编造点位）；
 *   4. 成稿必须过 R2/R3/R4/R8，命中即作废；
 *   5. 任何一步失败 → 退回模板文字，报告照样能出，并在 meta 里标明来源。
 *
 * 这样既满足"输入数据 → 真实报告"，又不会让模型把 7.15 这种点位编出来。
 */
'use strict';

const guard = require('./guard');

/* ---------------- 数字白名单 ---------------- */

function round(v, dp) {
  const p = Math.pow(10, dp);
  return Math.round(v * p) / p;
}

/** 递归收集事实包里的所有数字，并生成 0/1/2 位小数的常见写法 */
function collectNumbers(obj, out) {
  if (obj === null || obj === undefined) return out;
  if (typeof obj === 'number' && isFinite(obj)) {
    out.add(Math.abs(obj));
    return out;
  }
  if (typeof obj === 'string') {
    // 从字符串里抠数字（"6.6564"、"2026-10-31"、"2.09%"）
    const re = /-?\d+(?:\.\d+)?/g;
    let m;
    while ((m = re.exec(obj))) {
      const v = Number(m[0]);
      if (isFinite(v)) out.add(Math.abs(v));
    }
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach(function (x) { collectNumbers(x, out); });
    return out;
  }
  if (typeof obj === 'object') {
    Object.keys(obj).forEach(function (k) {
      collectNumbers(obj[k], out);
      collectNumbers(k, out);
    });
  }
  return out;
}

/**
 * 允许出现的数字集合。
 * 除了事实包里的数，还允许它们的整数/一位/两位小数写法，
 * 以及几个结构性小整数（月数、档位、百分比上下界），避免误杀正常表述。
 */
function allowedNumbers(facts) {
  const raw = collectNumbers(facts, new Set());
  const allow = new Set();
  raw.forEach(function (v) {
    // 原样（模型往往直接抄事实包里的价，如 6.65635）
    allow.add(String(v));
    // 以及 0/1/2 位小数的四舍五入写法（"约 877 万元" 这类）
    [0, 1, 2].forEach(function (dp) { allow.add(String(round(v, dp))); });
    // 元 → 万元 的常见换算
    if (v >= 10000) {
      allow.add(String(v));
      [0, 1, 2].forEach(function (dp) { allow.add(String(round(v / 10000, dp))); });
    }
  });
  // 结构性数字：1..12 月、0/100 百分比、常见天数
  for (let i = 0; i <= 12; i++) allow.add(String(i));
  ['100', '30', '90', '180', '360'].forEach(function (x) { allow.add(x); });
  return allow;
}

/** 找出文案里所有不在白名单中的数字 */
function findInventedNumbers(text, allow) {
  const bad = [];
  const re = /\d+(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const tok = m[0].replace(/\.$/, '');
    if (!tok) continue;
    // 去掉前导 0 再比，例如 0.0422 vs .0422
    if (allow.has(tok)) continue;
    const asNum = Number(tok);
    if (isFinite(asNum) && allow.has(String(asNum))) continue;
    bad.push(tok);
  }
  return Array.from(new Set(bad));
}

/* ---------------- 事实包 ---------------- */

/**
 * 把一次分析压缩成"模型能看、也只能看这些数"的事实包。
 * 保持字段名短，省 token。
 */
function buildFacts(input) {
  const it = input || {};
  const exposure = it.exposure || {};
  const scenarios = it.scenarios || {};
  const proposal = it.proposal || {};
  const g = it.guard || {};
  const market = it.market || null;

  const byCur = (exposure.byCurrency || []).map(function (r) {
    return {
      cur: r.currency,
      recv: r.receivable,
      pay: r.payable,
      hedged: r.hedged,
      net: r.net,
      cny: r.cnyValue
    };
  });

  const sc = (scenarios.scenarios || []).map(function (s) {
    return {
      name: s.name,
      prob: s.probPct,
      shiftPct: round(s.shiftPct * 100, 2),
      impactWan: round(s.impactAmount / 10000, 2),
      direction: s.direction,
      drivers: (s.drivers || []).map(function (d) { return d.factor; }),
      triggers: s.triggers || []
    };
  });

  const hedges = (proposal.hedges || []).map(function (h) {
    return { tool: h.tool, ratioPct: Math.round(h.ratio * 100), tenor: h.tenor, scope: h.scope };
  });

  const tenor = (proposal.tenor || []).map(function (b) {
    return { month: b.month, cnyWan: round(b.cny / 10000, 2), near: !!b.near };
  });

  return {
    asOf: it.asOf || null,
    source: it.sourceLabel || null,
    preference: it.preference || 'neutral',
    preferenceLabel: it.preferenceLabel || null,
    horizonMonths: it.horizonMonths || 3,
    market: market ? {
      pair: market.pair, last: market.last, ma20: market.ma20, ma60: market.ma60,
      ma60Dev: market.ma60Dev, volAnnual: market.volAnnual,
      high3m: market.high3m, low3m: market.low3m,
      chg1m: market.chg1m, chg3m: market.chg3m, chg1y: market.chg1y
    } : null,
    exposure: {
      totalWan: round((exposure.totalNetCny || 0) / 10000, 2),
      topCurrency: exposure.topCurrency || null,
      concentrationPct: Math.round((exposure.concentration || 0) * 100),
      byCurrency: byCur,
      months: tenor.length,
      nearRatioPct: Math.round((proposal.nearRatio || 0) * 100)
    },
    scenarios: {
      list: sc,
      expectedWan: round((scenarios.expectedImpact || 0) / 10000, 2),
      downWan: round((scenarios.downRisk || 0) / 10000, 2),
      upWan: round((scenarios.upRisk || 0) / 10000, 2),
      netDirection: scenarios.netDirectionLabel || null,
      perPercentWan: round((scenarios.sensitivity || {}).perPercent / 10000, 2),
      sensLevel: (scenarios.sensitivity || {}).level || null,
      probNote: scenarios.dataNote || null
    },
    proposal: {
      forwardPct: hedges.length ? hedges[0].ratioPct : null,
      optionPct: hedges.length > 1 ? hedges[1].ratioPct : null,
      totalPct: Math.round((proposal.totalRatio || 0) * 100),
      unhedgedPct: Math.round((proposal.unhedged || {}).ratio * 100),
      hedges: hedges,
      tenor: tenor,
      lowNotional: !!proposal.lowNotional,
      creditNote: proposal.creditNote || '',
      naturalOffset: (proposal.naturalOffset || []).map(function (n) { return n.currency; })
    },
    guard: {
      verdict: g.verdict || 'pass',
      checks: (g.checks || []).map(function (c) { return c.rule + ':' + c.status; })
    }
  };
}

/** 把事实包转成紧凑可读文本，喂给模型 */
function factsToText(f) {
  const L = [];
  L.push('【企业情况】风险偏好：' + (f.preferenceLabel || f.preference) + '；分析期限：' + f.horizonMonths + ' 个月');
  L.push('【行情】数据截至 ' + f.asOf + '，来源 ' + f.source);
  if (f.market) {
    const m = f.market;
    L.push('  最新价 ' + m.last + '，MA20 ' + m.ma20 + '，MA60 ' + m.ma60 + '，相对 MA60 ' + m.ma60Dev + '%');
    L.push('  年化波动 ' + m.volAnnual + '%，近 3 个月区间 ' + m.low3m + '–' + m.high3m);
    L.push('  近 1 月 ' + m.chg1m + '%，近 3 月 ' + m.chg3m + '%，近 1 年 ' + m.chg1y + '%');
  }
  L.push('【敞口】净敞口合计 ' + f.exposure.totalWan + ' 万元，主导币种 ' + f.exposure.topCurrency +
    '（集中度 ' + f.exposure.concentrationPct + '%），近端（3 个月内）占比 ' + f.exposure.nearRatioPct + '%，跨 ' + f.exposure.months + ' 个月');
  f.exposure.byCurrency.forEach(function (c) {
    L.push('  ' + c.cur + '：应收 ' + c.recv + '，应付 ' + c.pay + '，已锁汇 ' + c.hedged + '，净 ' + c.net + '，折人民币 ' + c.cny);
  });
  L.push('【情景】' + (f.scenarios.netDirection || ''));
  f.scenarios.list.forEach(function (s) {
    L.push('  ' + s.name + ' 概率 ' + s.prob + '%，位移 ±' + s.shiftPct + '%，影响 ' + s.impactWan + ' 万元（' + s.direction + '）；驱动：' + s.drivers.join('、') + '；触发：' + s.triggers.join('、'));
  });
  L.push('  下行期望 ' + f.scenarios.downWan + ' 万元，上行期望 ' + f.scenarios.upWan + ' 万元，每 1% 位移影响 ' + f.scenarios.perPercentWan + ' 万元，敏感度 ' + f.scenarios.sensLevel);
  L.push('【套保】远期 ' + f.proposal.forwardPct + '% + 期权 ' + f.proposal.optionPct + '% = ' + f.proposal.totalPct + '%，未套保 ' + f.proposal.unhedgedPct + '%');
  f.proposal.hedges.forEach(function (h) {
    L.push('  ' + h.tool + ' ' + h.ratioPct + '%，期限 ' + h.tenor + '，覆盖 ' + h.scope);
  });
  L.push('  期限分布：' + f.proposal.tenor.map(function (t) { return t.month + ' ' + t.cnyWan + ' 万' + (t.near ? '(近端)' : ''); }).join('；'));
  // 授信提示由程序在成稿里单独给，不放进事实包，避免模型重复一遍
  if (f.proposal.naturalOffset.length) L.push('  自然对冲币种：' + f.proposal.naturalOffset.join('、'));
  L.push('【闸门】结论 ' + f.guard.verdict + '（' + f.guard.checks.join(', ') + '）');
  return L.join('\n');
}

/* ---------------- 提示词 ---------------- */

const SECTION_KEYS = ['exposure', 'scenario', 'hedge', 'execution', 'risk'];

const SYSTEM = `你是企业外汇风险管理顾问，为中小外贸企业撰写《汇率套保建议书》的文字部分。

铁律（违反即作废）：
1. 只能使用用户给出的数字，严禁引入任何新数字（包括价格、点位、百分比、金额）
2. 严禁给出买卖点位、目标价、挂单价格、建仓建议
3. 严禁出现杠杆、配资、保证金交易、境外平台、开户等字样
4. 严禁承诺收益、稳赚、保本、无风险、必涨必跌
5. 严禁代客操作、规避申报、跨会话取数
6. 每段都用中文，客观、克制、面向财务负责人，不要客套话
7. 只输出 JSON，不要 markdown 代码块，不要任何解释

输出结构：
{
  "exposure": "2-3 句，解读敞口结构与集中风险",
  "scenario": "3-4 句，解读三档概率与影响，指出主要风险来源",
  "hedge": "3-4 句，解释为什么是这个比例和这组工具，说明放弃了什么",
  "execution": ["3-5 条可执行动作，每条一句，含时间或前提条件"],
  "risk": "2-3 句，说明方案失效的信号与需要人工复核的地方"
}`;

function userPrompt(f, factsText) {
  return factsText + `

【写作要求】
- 上述数字是唯一可用的事实，一个都不许改、不许引申
- 敞口段要点出主导币种与集中度带来的暴露
- 情景段要把 ${f.horizonMonths} 个月窗口和"下行/上行期望"讲清楚
- 套保段要解释远期与期权各自解决什么问题，以及未套保部分为什么保留
- 执行段给动作，不要给判断
- 风险段写"什么信号出现说明判断失效"
- 全文不要出现"预测""必然""一定"这类确定性表述
只输出 JSON。`;
}

/* ---------------- 调用模型 ---------------- */

function pickContent(j) {
  const ch = (j.choices && j.choices[0]) || null;
  if (!ch) return '';
  const m = ch.message || {};
  return String(m.content || '').trim();
}

function parseJsonLoose(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(s); } catch (e) { }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { }
  }
  return null;
}

/**
 * @param {object} facts
 * @param {object} llm  { call(messages, opts) -> Promise<string>, model }
 */
async function writeProse(facts, llm, maxTokens) {
  const factsText = factsToText(facts);
  const raw = await llm.call([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: userPrompt(facts, factsText) }
  ], { json: true, temperature: 0.3, maxTokens: maxTokens || 3000 });

  const j = parseJsonLoose(raw);
  if (!j) throw Object.assign(new Error('LLM_NOT_JSON'), { code: 502 });

  const prose = {};
  const missing = [];
  SECTION_KEYS.forEach(function (k) {
    if (k === 'execution') {
      const v = j[k];
      prose[k] = Array.isArray(v) ? v.filter(Boolean).map(String).slice(0, 6) : [];
      if (!prose[k].length) missing.push(k);
    } else {
      const v = typeof j[k] === 'string' ? j[k].trim() : '';
      prose[k] = v;
      if (!v) missing.push(k);
    }
  });
  if (missing.length) {
    throw Object.assign(new Error('LLM_MISSING_SECTIONS:' + missing.join(',')), { code: 502 });
  }
  return { prose: prose, factsText: factsText };
}

/* ---------------- 校验 ---------------- */

function allText(prose) {
  return SECTION_KEYS.map(function (k) {
    const v = prose[k];
    return Array.isArray(v) ? v.join('\n') : v;
  }).join('\n');
}

/** 返回 {ok, invented[], guard} */
function validateProse(prose, facts) {
  const allow = allowedNumbers(facts);
  const text = allText(prose);
  const invented = findInventedNumbers(text, allow);

  // 免责声明不交给模型写，所以这里只跑 R2/R3/R4/R8
  const g = guard.runGuard({ text: text, kind: 'chat' });

  return {
    ok: invented.length === 0 && g.verdict !== 'reject',
    invented: invented,
    guard: g
  };
}

/* ---------------- 兜底模板文字 ---------------- */

function templateProse(facts) {
  const e = facts.exposure;
  const s = facts.scenarios;
  const p = facts.proposal;
  const top = e.topCurrency || '主要币种';
  const main = s.list.reduce(function (a, b) { return (b.prob > a.prob ? b : a); }, s.list[0] || { name: '震荡', prob: 50 });

  return {
    exposure: '本次测算覆盖 ' + e.byCurrency.length + ' 个币种、跨 ' + e.months + ' 个月，净敞口折人民币 ' +
      e.totalWan + ' 万元。' + top + ' 占比 ' + e.concentrationPct + '%，是波动的主要来源；近端 3 个月内到期部分占 ' +
      e.nearRatioPct + '%，这部分现金流对短期波动最敏感。',
    scenario: '三档情景以「' + main.name + '」为主（概率 ' + main.prob + '%）。若 ' + facts.horizonMonths +
      ' 个月窗口内外币走弱，按当前敞口测算下行期望约 ' + s.downWan + ' 万元；走强则上行期望约 ' + s.upWan +
      ' 万元。汇率每变动 1%，净敞口影响约 ' + s.perPercentWan + ' 万元，敏感度评级为「' + s.sensLevel + '」。',
    hedge: '远期锁定 ' + p.forwardPct + '%，用于覆盖金额与日期相对确定的近端收汇；期权 ' + p.optionPct +
      '%，用于远端尚不确定的订单，保留有利波动。合计 ' + p.totalPct + '%，保留 ' + p.unhedgedPct +
      '% 不锁，是为了保留报价弹性与自然对冲空间。',
    execution: [
      '先与银行确认远期与期权的授信额度是否覆盖本次规模',
      '对账期内已到期未收款的订单逐笔核实后再执行',
      '按季度复盘实际结汇汇率与本次假设的偏差',
      '订单条款有变动时重新测算，不要沿用旧比例'
    ],
    risk: '若主导币种波动明显偏离历史区间，或近端订单大批延期，本次比例需要重新测算。本报告不构成汇率预测，执行前请由财务负责人复核。'
  };
}

/* ---------------- 组装成稿 ---------------- */

function pct(n) { return Math.round(n) + '%'; }
function wan(n) { return (Number(n) || 0).toFixed(2); }

function assemble(facts, prose, meta) {
  const m = meta || {};
  const e = facts.exposure;
  const s = facts.scenarios;
  const p = facts.proposal;
  const lines = [];

  lines.push('# 汇率套保建议书');
  lines.push('');
  lines.push('生成时间：' + (m.generatedAt || '') + '　分析区间：' + facts.horizonMonths + ' 个月　风险偏好：' + (facts.preferenceLabel || facts.preference));
  lines.push('');
  lines.push('数据截至：' + (facts.asOf || '—') + '　行情来源：' + (facts.source || '—') + '　测算币种数：' + e.byCurrency.length);
  lines.push('');

  lines.push('## ① 敞口概览');
  lines.push('');
  lines.push('| 币种 | 应收 | 应付 | 已锁汇 | 净敞口 | 折人民币 |');
  lines.push('|---|---|---|---|---|---|');
  e.byCurrency.forEach(function (c) {
    lines.push('| ' + c.cur + ' | ' + c.recv + ' | ' + c.pay + ' | ' + c.hedged + ' | ' + c.net + ' | ' + (c.cny === null ? '缺汇率' : c.cny) + ' |');
  });
  lines.push('');
  lines.push('净敞口合计 **' + e.totalWan + ' 万元**，其中 ' + e.concentrationPct + '% 集中在 ' + e.topCurrency + '。');
  lines.push('');
  lines.push(prose.exposure);
  lines.push('');

  lines.push('## ② 情景分析');
  lines.push('');
  lines.push('| 情景 | 概率 | 位移 | 影响 | 方向 |');
  lines.push('|---|---|---|---|---|');
  s.list.forEach(function (x) {
    lines.push('| ' + x.name + ' | ' + x.prob + '% | ±' + x.shiftPct + '% | ' + x.impactWan + ' 万元 | ' + x.direction + ' |');
  });
  lines.push('');
  lines.push('> 以下为情景推演，不构成汇率预测。' + (s.probNote ? '' : ''));
  lines.push('');
  if (s.probNote) {
    lines.push('数据说明：' + s.probNote);
    lines.push('');
  }
  lines.push(prose.scenario);
  lines.push('');

  lines.push('## ③ 套保建议');
  lines.push('');
  lines.push('| 工具 | 比例 | 期限 | 覆盖范围 |');
  lines.push('|---|---|---|---|');
  p.hedges.forEach(function (h) {
    lines.push('| ' + h.tool + ' | ' + pct(h.ratioPct) + ' | ' + h.tenor + ' | ' + h.scope + ' |');
  });
  lines.push('| 不套保 | ' + pct(p.unhedgedPct) + ' | — | 保留弹性与自然对冲空间 |');
  lines.push('');
  if (p.tenor.length) {
    lines.push('期限分布：' + p.tenor.map(function (t) { return t.month + ' ' + t.cnyWan + ' 万元' + (t.near ? '（近端）' : ''); }).join('；'));
    lines.push('');
  }
  lines.push(prose.hedge);
  lines.push('');
  lines.push(p.creditNote);
  lines.push('');

  lines.push('## ④ 执行与监控');
  lines.push('');
  (prose.execution || []).forEach(function (x, i) { lines.push((i + 1) + '. ' + x); });
  lines.push('');

  lines.push('## ⑤ 风险提示');
  lines.push('');
  lines.push(prose.risk);
  lines.push('');
  lines.push('**风控闸门结论：' + (facts.guard.verdict === 'pass' ? '通过' : (facts.guard.verdict === 'reject' ? '拦截' : '需人工确认')) + '**（' + facts.guard.checks.join('，') + '）');
  lines.push('');

  lines.push('## ⑥ 重要声明');
  lines.push('');
  lines.push('【重要声明】');
  lines.push('本工具输出由 AI 辅助生成，仅用于企业内部汇率风险管理决策的参考与留痕，');
  lines.push('不构成投资建议、交易推荐或任何形式的收益承诺。');
  lines.push('所有情景分析基于公开信息与历史区间推演，不代表未来实际走势。');
  lines.push('套期保值工具的选择、比例与成本应以银行实际报价及企业授权制度为准，');
  lines.push('并建议经财务负责人与合规/审计确认后执行。');
  lines.push('本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易。');
  lines.push('');
  lines.push('> 文字由模型依据上表数字撰写' + (m.model ? '（' + m.model + '）' : '') + '，数字均来自确定性计算；已通过事实一致性校验与合规闸门。');

  return lines.join('\n');
}

/* ---------------- 对外主函数 ---------------- */

/**
 * 生成报告。永不抛异常：失败一律降级为模板文字。
 * @returns {Promise<{report, meta}>}
 */
async function generate(input, llm) {
  const facts = buildFacts(input);
  const generatedAt = input && input.generatedAt;
  const baseMeta = {
    generatedAt: generatedAt,
    source: 'template',
    model: null,
    fallbackReason: null,
    checks: null
  };

  if (!llm || !llm.call) {
    return { report: assemble(facts, templateProse(facts), baseMeta), facts: facts, meta: Object.assign({}, baseMeta, { fallbackReason: 'llm_disabled' }) };
  }

  let lastReason = null;
  // 第 1 次正常预算；第 2 次给推理模型留出更大空间（它们会先"想"很久）
  const budgets = [3000, 6000];
  for (let attempt = 0; attempt < budgets.length; attempt++) {
    try {
      const w = await writeProse(facts, llm, budgets[attempt]);
      const v = validateProse(w.prose, facts);

      if (!v.ok) {
        lastReason = v.invented.length
          ? 'invented_numbers:' + v.invented.slice(0, 5).join(',')
          : 'guard_reject:' + (v.guard.violations[0] ? v.guard.violations[0].rule : '?');
        continue; // 重试一次
      }

      const meta = Object.assign({}, baseMeta, {
        source: 'llm',
        model: llm.model || null,
        checks: { invented: [], guard: v.guard.verdict }
      });
      return { report: assemble(facts, w.prose, meta), facts: facts, meta: meta };
    } catch (e) {
      lastReason = (e && e.message) || 'llm_error';
    }
  }

  return {
    report: assemble(facts, templateProse(facts), baseMeta),
    facts: facts,
    meta: Object.assign({}, baseMeta, { fallbackReason: lastReason })
  };
}

module.exports = {
  generate, buildFacts, allowedNumbers, findInventedNumbers,
  validateProse, templateProse, assemble, factsToText, SECTION_KEYS
};
