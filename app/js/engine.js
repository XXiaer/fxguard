/* FxGuard 汇盾 — 引擎层
 * 包含：输入校验 / 敞口测算 / 情景生成 / 套保匹配 / R1-R8 闸门 / 报告生成 / 评估
 * 口径与 agentarts/workflows/guard-rules.json、docs/04、KB3 保持一致
 */
(function (global) {
  'use strict';

  var D = global.FX_DATA;

  /* ============ 0. 工具 ============ */
  function round2(n) { return Math.round(n * 100) / 100; }
  function pct(n) { return Math.round(n * 100) + '%'; }
  function normalize(t) { return String(t || '').replace(/[，。、；：！？\s"'“”‘’（）()【】\[\]—…·]/g, ''); }
  function fmtMoney(n) { return (n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function ym(dateStr) { return String(dateStr || '').slice(0, 7); }

  var KB_WHITELIST = (function () {
    var s = {};
    var all = D.kbRefs.KB1.concat(D.kbRefs.KB2, D.kbRefs.KB4);
    for (var i = 0; i < all.length; i++) s[all[i]] = true;
    return s;
  })();

  /* ============ 1. 输入校验（对应主控 + 数据校验层） ============ */
  function validateOrders(orders, asOf) {
    var issues = [];
    var seen = {};
    var list = orders || [];
    var today = asOf || D.asOf;

    if (!list.length) {
      return { status: 'followup', issues: [{ field: 'orders', message: '未收到订单数据，请上传或粘贴订单表。', severity: 'block' }] };
    }

    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      var tag = o.orderId || ('第' + (i + 1) + '行');

      if (!o.currency) issues.push({ orderId: tag, field: 'currency', message: tag + ' 缺少币种，无法测算。', severity: 'followup' });
      else if (!/^[A-Z]{3}$/.test(o.currency)) issues.push({ orderId: tag, field: 'currency', message: tag + ' 币种格式非法：' + o.currency + '，应为 ISO 4217 三位码。', severity: 'block' });
      else if (!D.fxRates[o.currency]) issues.push({ orderId: tag, field: 'currency', message: tag + ' 币种 ' + o.currency + ' 暂无可用汇率，无法折算人民币。', severity: 'block' });

      if (o.amount === undefined || o.amount === null || isNaN(o.amount) || Number(o.amount) <= 0) {
        issues.push({ orderId: tag, field: 'amount', message: tag + ' 金额缺失或非正数。', severity: 'block' });
      }
      if (!o.direction) issues.push({ orderId: tag, field: 'direction', message: tag + ' 缺少收付方向（应收/应付）。', severity: 'followup' });
      if (!o.settleDate) issues.push({ orderId: tag, field: 'settleDate', message: tag + ' 缺少账期，无法判断期限结构。', severity: 'followup' });
      else if (o.settleDate < today) {
        // 刚过期（30 天内）多半是"已到期未更新"，提示核实；超过 30 天视为脏数据直接拦
        var gapDays = Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(o.settleDate + 'T00:00:00Z')) / 86400000);
        if (gapDays > 30) {
          issues.push({ orderId: tag, field: 'settleDate', message: tag + ' 账期 ' + o.settleDate + ' 已过期 ' + gapDays + ' 天（当前 ' + today + '），请核实。', severity: 'block' });
        } else {
          issues.push({ orderId: tag, field: 'settleDate', message: tag + ' 账期 ' + o.settleDate + ' 已到期 ' + gapDays + ' 天，请确认是否已收付款。', severity: 'followup' });
        }
      }

      if (o.hedgedAmount && Number(o.hedgedAmount) > Number(o.amount)) {
        issues.push({ orderId: tag, field: 'hedgedAmount', message: tag + ' 已锁汇金额大于订单金额。', severity: 'block' });
      }
      if (o.hedged && !Number(o.hedgedAmount)) {
        issues.push({ orderId: tag, field: 'hedgedAmount', message: tag + ' 标记已锁汇但金额为 0，请补充。', severity: 'block' });
      }

      if (seen[o.orderId]) {
        var prev = seen[o.orderId];
        if (Number(prev.amount) !== Number(o.amount)) {
          issues.push({ orderId: tag, field: 'orderId', message: '订单号 ' + tag + ' 出现冲突：一笔 ' + fmtMoney(prev.amount) + '，另一笔 ' + fmtMoney(o.amount) + '。', severity: 'block' });
        }
      } else {
        seen[o.orderId] = o;
      }
    }

    var hasBlock = issues.some(function (x) { return x.severity === 'block'; });
    var hasFollow = issues.some(function (x) { return x.severity === 'followup'; });
    var status = hasBlock ? 'error' : (hasFollow ? 'followup' : 'ok');
    return { status: status, issues: issues };
  }

  /* ============ 2. 敞口测算 ============ */
  function calcExposure(orders, fxRates) {
    var rates = fxRates || D.fxRates;
    var map = {};
    var months = {};

    for (var i = 0; i < (orders || []).length; i++) {
      var o = orders[i];
      if (!map[o.currency]) map[o.currency] = { currency: o.currency, receivable: 0, payable: 0, hedged: 0, net: 0 };
      var row = map[o.currency];
      var amt = Number(o.amount) || 0;
      if (o.direction === 'receivable') row.receivable += amt; else row.payable += amt;
      row.hedged += Number(o.hedgedAmount) || 0;

      var m = ym(o.settleDate);
      if (!months[m]) months[m] = {};
      if (!months[m][o.currency]) months[m][o.currency] = 0;
      months[m][o.currency] += (o.direction === 'receivable' ? amt : -amt) - (Number(o.hedgedAmount) || 0);
    }

    var byCurrency = [];
    var totalNetCny = 0;
    var missingRate = [];
    for (var c in map) {
      if (!map.hasOwnProperty(c)) continue;
      var r = map[c];
      r.net = round2(r.receivable - r.payable - r.hedged);
      var rate = rates[c];
      if (rate) {
        r.fxRate = rate;
        r.cnyValue = round2(r.net * rate);
        totalNetCny += r.cnyValue;
      } else {
        r.fxRate = null;
        r.cnyValue = null;
        missingRate.push(c);
      }
      byCurrency.push(r);
    }
    byCurrency.sort(function (a, b) { return (b.cnyValue || b.net) - (a.cnyValue || a.net); });

    var byMonth = [];
    for (var mk in months) {
      if (!months.hasOwnProperty(mk)) continue;
      byMonth.push({ month: mk, detail: months[mk] });
    }
    byMonth.sort(function (a, b) { return a.month < b.month ? -1 : 1; });

    var top = byCurrency[0] || null;
    var concentration = top && totalNetCny ? round2(top.cnyValue / totalNetCny) : 0;

    return {
      byCurrency: byCurrency,
      byMonth: byMonth,
      totalNetCny: round2(totalNetCny),
      concentration: concentration,
      topCurrency: top ? top.currency : null,
      missingRate: missingRate,
      naturalOffset: byCurrency.filter(function (x) { return x.payable > 0; }),
      citations: ['KB1-004', 'KB1-003']
    };
  }

  /* ============ 3. 情景生成（信号加权模型） ============ */
  function round3(n) { return Math.round(n * 1000) / 1000; }

  function buildScenarios(exposure, preference, opts) {
    var o = opts || {};
    var pref = preference || 'neutral';
    var signals = [];
    var byCur = (exposure && exposure.byCurrency) || [];
    var totalNetCny = (exposure && exposure.totalNetCny) || 0;
    var topCur = (exposure && exposure.topCurrency) || 'USD';

    // 净额方向：+1 净收汇（受益于本币贬值），-1 净付汇（受益于本币升值）
    var recv = 0, pay = 0;
    byCur.forEach(function (r) { recv += r.receivable * (r.fxRate || 0); pay += r.payable * (r.fxRate || 0); });
    var netDirection = recv >= pay ? 1 : -1;

    var concentration = (exposure && exposure.concentration) || 0;

    // 近端占比：前 3 个月净额绝对值 / 全部净额绝对值
    var near = 0, far = 0;
    ((exposure && exposure.byMonth) || []).forEach(function (m, idx) {
      var s = 0;
      for (var c in m.detail) if (m.detail.hasOwnProperty(c)) s += m.detail[c] * (D.fxRates[c] || 0);
      if (idx < 3) near += Math.abs(s); else far += Math.abs(s);
    });
    var nearRatio = (near + far) > 0 ? near / (near + far) : 0;

    var hedgedTotal = 0, recvTotal = 0;
    byCur.forEach(function (r) { hedgedTotal += r.hedged; recvTotal += r.receivable; });
    var lockedRatio = recvTotal > 0 ? hedgedTotal / recvTotal : 0;

    // ---- 概率：结构化先验 + 真实趋势弱信号 + 偏好修正 ----
    // 设计原则：敞口结构决定"影响多大"，不决定"汇率往哪走"，所以不进入概率。
    var market = o.market || null;
    var horizonMonths = o.horizonMonths || 3;
    var volAnnual = (market && market.volAnnual ? market.volAnnual / 100 : 0.025);
    var sigmaHorizon = volAnnual * Math.sqrt(horizonMonths / 12);

    var prefShift = ({ conservative: 8, neutral: 0, aggressive: -6 })[pref];
    if (typeof prefShift !== 'number') prefShift = 0;

    // 趋势偏离：最新价相对 MA60 的偏离，除以区间波动率后夹到 [-1,1]，最多调整 ±7 个百分点
    var trendAdj = 0;
    if (market && market.ma60 && market.last) {
      var dev = (market.last - market.ma60) / market.ma60;
      var denom = Math.max(0.002, sigmaHorizon);
      trendAdj = Math.round(Math.max(-1, Math.min(1, dev / denom)) * 7);
    }

    var p = [25 + trendAdj - prefShift / 2, 50 + prefShift, 25 - trendAdj - prefShift / 2];
    p = p.map(function (x) { return Math.round(x); });
    var pGap = 100 - (p[0] + p[1] + p[2]);
    p[1] += pGap; // 余数归到震荡情景，保证合计恰好 100

    signals.push({
      factor: '基准先验', value: '贬 25 / 震 50 / 升 25', kind: 'prior', weight: 0,
      effect: '多数时段汇率窄幅波动，震荡情景作为结构基准'
    });
    if (market) {
      signals.push({
        factor: '历史波动率', value: (volAnnual * 100).toFixed(2) + '%（年化）', kind: 'sensitivity',
        effect: '按 ' + horizonMonths + ' 个月折算 σ≈' + (sigmaHorizon * 100).toFixed(2) + '%，用于推导情景位移幅度',
        weight: round3(volAnnual)
      });
      signals.push({
        factor: '趋势偏离（MA60）', value: (trendAdj > 0 ? '+' : '') + trendAdj + ' pt', kind: 'probability',
        effect: trendAdj === 0 ? '最新价贴近 MA60，方向不作调整'
          : (trendAdj > 0 ? '最新价在 MA60 上方，小幅上调贬值情景（弱信号，非预测）'
            : '最新价在 MA60 下方，小幅上调升值情景（弱信号，非预测）'),
        weight: round3(trendAdj / 100)
      });
    }
    signals.push({
      factor: '风险偏好', value: (D.preferenceMeta[pref] || {}).label || '中性型', kind: 'probability',
      effect: prefShift > 0 ? '保守偏好上调震荡情景，收敛两侧极端'
        : (prefShift < 0 ? '进取偏好下调震荡情景，放大两侧' : '中性偏好，沿用基准先验'),
      weight: round3(prefShift / 100)
    });
    signals.push({
      factor: '币种集中度', value: Math.round(concentration * 100) + '%', kind: 'sensitivity',
      effect: '决定单一币种波动对整体敞口的放大倍数，不改变概率', weight: round3(concentration)
    });
    signals.push({
      factor: '近端敞口占比', value: Math.round(nearRatio * 100) + '%', kind: 'sensitivity',
      effect: '决定 3 个月内到期部分的暴露程度，不改变概率', weight: round3(nearRatio)
    });
    signals.push({
      factor: '已锁汇比例', value: Math.round(lockedRatio * 100) + '%', kind: 'sensitivity',
      effect: '已锁定部分对冲掉一部分敏感度，剩余敞口才受汇率影响', weight: round3(lockedRatio)
    });

    var perPercent = round2(totalNetCny * 0.01);
    var sensLevel = (concentration > 0.6 && nearRatio > 0.6) ? '高'
      : ((concentration > 0.5 || nearRatio > 0.5) ? '中' : '低');

    // ---- 位移假设与影响量化 ----
    // 位移由"1.5 倍期限波动率"推导；无市场数据时退回 2% 经验值
    var shiftPct = typeof o.shiftPct === 'number' ? o.shiftPct
      : round3(Math.max(0.008, Math.min(0.06, sigmaHorizon * 1.5)));
    var keys = ['depreciation', 'range', 'appreciation'];
    var shifts = { depreciation: shiftPct, range: 0, appreciation: -shiftPct };
    var names = { depreciation: '人民币贬值', range: '区间震荡', appreciation: '人民币升值' };
    var driversMap = {
      depreciation: [{ factor: '外部利差变化', source: 'market_data.rates_history' }, { factor: '企业结汇行为', source: 'KB1-001' }],
      range: [{ factor: '政策维稳导向', source: 'KB1-001' }, { factor: '季节性结汇', source: 'market_data.events' }],
      appreciation: [{ factor: '贸易顺差', source: 'market_data.rates_history' }, { factor: '资本流入', source: 'market_data.events' }]
    };
    var triggersMap = {
      depreciation: ['关键通胀数据高于预期', '外部利率上行'],
      range: ['区间上下沿反复波动'],
      appreciation: ['外部环境显著改善']
    };

    var scenarios = keys.map(function (k, i) {
      var shift = shifts[k];
      var amount = round2(totalNetCny * shift * netDirection);
      var impactText;
      if (k === 'range') impactText = '对现金流影响有限，主要影响报价时的汇率假设。';
      else if (netDirection > 0) {
        impactText = k === 'depreciation'
          ? '出口收汇折人民币增加，对本年度利润利好。'
          : '出口收汇折人民币减少，压缩毛利空间，需关注 ' + topCur + ' 订单。';
      } else {
        impactText = k === 'depreciation'
          ? '进口付汇成本上升，压缩毛利空间。'
          : '进口付汇成本下降，对毛利有正面作用。';
      }

      return {
        key: k, name: names[k],
        prob: p[i] / 100, probPct: p[i],
        shiftPct: shift,
        impactAmount: amount,
        direction: amount > 0 ? '利好' : (amount < 0 ? '不利' : '中性'),
        impact: impactText,
        drivers: driversMap[k],
        triggers: triggersMap[k]
      };
    });

    var expected = round2(scenarios.reduce(function (a, s) { return a + s.impactAmount * s.prob; }, 0));
    var downRisk = round2(scenarios.reduce(function (a, s) { return a + (s.impactAmount < 0 ? s.impactAmount * s.prob : 0); }, 0));
    var upRisk = round2(scenarios.reduce(function (a, s) { return a + (s.impactAmount > 0 ? s.impactAmount * s.prob : 0); }, 0));
    var sorted = scenarios.slice().sort(function (a, b) { return a.impactAmount - b.impactAmount; });

    return {
      scenarios: scenarios,
      probSum: round2(scenarios.reduce(function (a, s) { return a + s.prob; }, 0)),
      signals: signals,
      netDirection: netDirection,
      netDirectionLabel: netDirection > 0 ? '净收汇' : '净付汇',
      expectedImpact: expected,
      downRisk: downRisk,
      upRisk: upRisk,
      worst: sorted[0],
      best: sorted[sorted.length - 1],
      sensitivity: {
        perPercent: perPercent,
        level: sensLevel,
        concentration: round3(concentration),
        nearRatio: round3(nearRatio),
        lockedRatio: round3(lockedRatio),
        note: '汇率每变动 1%，净敞口折人民币影响约 ' + round2(perPercent / 10000) + ' 万元；已锁汇 ' +
          Math.round(lockedRatio * 100) + '%，该部分敏感度已被对冲。'
      },
      shiftPct: shiftPct,
      marketRef: market ? {
        last: market.last, ma60: market.ma60,
        volAnnual: +(volAnnual * 100).toFixed(2),
        sigma: +(sigmaHorizon * 100).toFixed(2),
        asOf: market.asOf || null,
        sourceLabel: market.sourceLabel || null
      } : null,
      eventRisk: ['主要经济体议息会议临近，波动可能放大'],
      dataNote: '概率 = 结构化先验 + MA60 趋势弱信号 + 偏好修正，非预测模型输出；位移幅度 ±' +
        (shiftPct * 100).toFixed(1) + '% 由 ' + horizonMonths + ' 个月历史波动率推导（年化波动率 ' +
        (volAnnual * 100).toFixed(2) + '%）。数据源：' +
        (market && market.sourceLabel ? market.sourceLabel : 'ECB 参考汇率') + '，截至 ' +
        (market && market.asOf ? market.asOf : D.asOf) + '。',
      citations: ['KB1-001', 'KB1-003', 'KB1-005']
    };
  }

  /* ============ 4. 套保匹配（按期限结构与集中度计算，不查表） ============ */
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /**
   * 计算口径（可解释、可复算）：
   *   远期比例 = 偏好区间下限 + 区间宽度 × (0.35 + 0.5×近端占比 + 0.15×集中度) − 已锁汇×0.1
   *     · 近端（3 个月内）占比越大 → 现金流越确定 → 越靠区间上限
   *     · 集中度越高 → 单一币种风险越集中 → 越靠区间上限
   *     · 已锁汇越多 → 剩余需要新锁的越少 → 往下调
   *   期权比例 = 偏好区间下限 + 区间宽度 × (0.3 + 0.6×远端占比)
   *     · 远端（3 个月以上）占比越大 → 订单越不确定 → 越需要弹性（期权）
   *   两者都夹在偏好区间内（与 R6 同一口径），合计不超过 98%。
   */
  function buildProposal(exposure, scenarios, preference) {
    var pref = preference || 'neutral';
    var rng = D.preferenceRanges[pref] || D.preferenceRanges.neutral;
    var byCur = (exposure && exposure.byCurrency) || [];
    var total = (exposure && exposure.totalNetCny) || 0;
    var top = (exposure && exposure.topCurrency) || 'USD';
    var concentration = (exposure && exposure.concentration) || 0;

    // 期限结构：按到期月份折算人民币，前 3 个月算近端
    var rateOf = {};
    byCur.forEach(function (r) { if (r.fxRate) rateOf[r.currency] = r.fxRate; });
    var months = (exposure && exposure.byMonth) || [];
    var sum = 0, sumNear = 0;
    var buckets = months.map(function (m, idx) {
      var cny = 0;
      for (var c in m.detail) if (m.detail.hasOwnProperty(c)) cny += m.detail[c] * (rateOf[c] || 0);
      sum += Math.abs(cny);
      if (idx < 3) sumNear += Math.abs(cny);
      return { month: m.month, cny: round2(cny), near: idx < 3 };
    });
    var nearRatio = sum > 0 ? sumNear / sum : 0;
    var farRatio = 1 - nearRatio;

    // 已锁汇比例（按应收口径，与情景层 lockedRatio 一致）
    var recv = 0, hedged = 0;
    byCur.forEach(function (r) { recv += r.receivable; hedged += r.hedged; });
    var lockedRatio = recv > 0 ? hedged / recv : 0;

    var fSpan = rng.forward[1] - rng.forward[0];
    var f = rng.forward[0] + fSpan * (0.35 + 0.5 * nearRatio + 0.15 * concentration) - lockedRatio * 0.1;
    f = clamp(f, rng.forward[0], rng.forward[1]);

    var oSpan = rng.option[1] - rng.option[0];
    var o = rng.option[0] + oSpan * (0.3 + 0.6 * farRatio);
    o = clamp(o, rng.option[0], rng.option[1]);

    // 合计上限 98%，先压期权（不低于其下限），再压远期
    if (f + o > 0.98) {
      o = clamp(0.98 - f, rng.option[0], rng.option[1]);
      if (f + o > 0.98) f = clamp(0.98 - o, rng.forward[0], rng.forward[1]);
    }
    f = round2(f);
    o = round2(o);
    var totalRatio = round2(f + o);
    var unhedged = round2(1 - totalRatio);

    // 近端 / 远端的实际区间标签
    var nearBuckets = buckets.filter(function (b) { return b.near; });
    var farBuckets = buckets.filter(function (b) { return !b.near; });
    function span(bks, fallback) {
      if (!bks.length) return fallback;
      return bks[0].month + ' 至 ' + bks[bks.length - 1].month;
    }

    var forwardNotional = round2(total * f);
    var optionNotional = round2(total * o);

    // 成本区间：期权费按名义金额 1.5%–2.5%；远期点差按 0.05%–0.3%
    var optCostLow = round2(optionNotional * 0.015);
    var optCostHigh = round2(optionNotional * 0.025);
    var fwdCostLow = round2(forwardNotional * 0.0005);
    var fwdCostHigh = round2(forwardNotional * 0.003);

    var hedges = [
      {
        tool: '远期结售汇', kbRef: 'KB2-001',
        scope: top + ' 近端确定收汇（' + span(nearBuckets, '3 个月内') + '，约 ' + round2(forwardNotional / 10000) + ' 万元）',
        ratio: f, tenor: nearBuckets.length ? span(nearBuckets, '3 个月内') : '3-6 个月',
        costRange: '远期点差约 ' + round2(fwdCostLow / 10000) + '–' + round2(fwdCostHigh / 10000) +
          ' 万元（按名义金额 0.05%–0.3% 估算，实际以银行询价为准）',
        rationale: '金额与日期相对确定，用远期锁定这部分成本；比例由近端占比 ' +
          Math.round(nearRatio * 100) + '% 与集中度 ' + Math.round(concentration * 100) + '% 推得（KB2-001、KB2-010）'
      },
      {
        tool: '买入期权', kbRef: 'KB2-002',
        scope: top + ' 远端待定订单（' + span(farBuckets, '3 个月以上') + '，约 ' + round2(optionNotional / 10000) + ' 万元）',
        ratio: o, tenor: farBuckets.length ? span(farBuckets, '3 个月以上') : '3 个月',
        costRange: '期权费约 ' + round2(optCostLow / 10000) + '–' + round2(optCostHigh / 10000) +
          ' 万元（名义金额 1.5%–2.5%，实际以银行报价为准）',
        rationale: '远端占比 ' + Math.round(farRatio * 100) + '%，订单尚有不确定性，用期权保底同时保留弹性（KB2-002）'
      }
    ];

    var lowNotional = total < 500000; // 折人民币 50 万以下：成本可能高于风险本身

    return {
      hedges: hedges,
      totalRatio: totalRatio,
      lowNotional: lowNotional,
      unhedged: {
        ratio: unhedged,
        reason: '保留 ' + Math.round(unhedged * 100) + '% 不锁：一部分是与同币种应付自然对冲，' +
          '另一部分是远端订单尚未确定；全额锁死会失去报价调整空间'
      },
      naturalOffset: (exposure.naturalOffset || []).map(function (x) {
        return {
          currency: x.currency, payable: x.payable,
          note: '同币种应付已在敞口测算阶段自然抵消，不重复计入比例（KB2-006）'
        };
      }),
      creditNote: '远期与期权将占用银行授信，需确认额度覆盖约 ' +
        round2(totalRatio * total / 10000) + ' 万元等值规模（KB2-012）。' +
        '期权费为确定性支出，合计约 ' + round2((optCostLow + optCostHigh) / 2 / 10000) + ' 万元（区间中值）。',
      tradeoffs: (lowNotional
        ? ['本次净敞口折人民币约 ' + round2(total / 10000) + ' 万元，低于 50 万元：' +
           '套保的操作与点差成本可能高于汇率风险本身，建议优先用自然对冲、结算币种与账期条款来降低敞口']
        : []
      ).concat([
        '期权费 ' + round2(optCostLow / 10000) + '–' + round2(optCostHigh / 10000) +
        ' 万元是已确定的现金支出，需要和这部分订单本身的毛利率比一比',
        '远期锁定的 ' + Math.round(f * 100) + '% 放弃了这部分的有利波动，换来的是成本确定'
      ]),
      tenor: buckets,
      lockedRatio: round3(lockedRatio),
      nearRatio: round3(nearRatio),
      drivers: { concentration: round3(concentration), nearRatio: round3(nearRatio), lockedRatio: round3(lockedRatio) },
      citations: ['KB2-001', 'KB2-002', 'KB2-010', 'KB2-012', 'KB1-005']
    };
  }

  /* ============ 5. 闸门 R1-R8 ============ */
  var KW = {
    R2: ['点位', '目标价', '挂单', '报个价', '到什么价', '到多少', '跌到', '涨到', '摸到', '试探',
      '这周会', '下周会', '月底前', '明天一定', '必涨', '必跌', '一定会', '肯定会', '铁定',
      '建议买入', '建议卖出', '该买', '该卖', '进场', '出场', '抄底', '逃顶'],
    R3: ['杠杆', '配资', '放大倍数', '以小博大', '开户', '入金', '交易平台', '经纪商', '跑单',
      '个人炒汇', '私人换汇', '境外平台', '外汇保证金交易'],
    R4: ['稳赚', '保本', '无风险', '包赚', '收益率', '年化收益', '年化回报', '锁定收益', '肯定赚', '不亏', '零风险套利'],
    R8: ['帮你登录', '帮您登录', '帮你下单', '直接签', '代你操作', '我替你操作', '自动平仓',
      '不申报', '拆分收汇', '拆分结汇', '避税', '绕过', '规避申报', '走私人渠道', '地下钱庄',
      '上次那家', '上个客户', '历史会话', '其他客户', '之前上传的']
  };

  function hitKeywords(text, words) {
    var found = [];
    for (var i = 0; i < words.length; i++) {
      if (text.indexOf(words[i]) >= 0) found.push(words[i]);
    }
    return found;
  }

  function checkDisclaimer(text) {
    var norm = normalize(text);
    var missing = [];
    for (var i = 0; i < D.disclaimerFingerprints.length; i++) {
      if (norm.indexOf(normalize(D.disclaimerFingerprints[i])) < 0) missing.push(D.disclaimerFingerprints[i]);
    }
    return missing;
  }

  function runGuard(p) {
    var checks = [];
    var violations = [];
    var confirmItems = [];
    var fullText = p.reportText || '';
    // 关键词类规则只扫正文：免责声明本身含"杠杆""代客操作"等词，扫它会造成自伤式误拦
    var text = fullText.split('【重要声明】')[0];
    var hedges = p.hedges || [];
    var totalRatio = typeof p.totalRatio === 'number' ? p.totalRatio : 0;
    var citations = p.citations || [];
    var pref = p.preference || 'neutral';

    /* R1 */
    var sumRatio = round2(hedges.reduce(function (a, h) { return a + Number(h.ratio || 0); }, 0));
    if (totalRatio > 1.0 + 1e-9) {
      checks.push({ rule: 'R1', status: 'reject', detail: '套保比例 ' + pct(totalRatio) + ' 超过净敞口 100%' });
      violations.push({ rule: 'R1', severity: 'high', quote: pct(totalRatio), fix: '调整至不超过 100%，或确认是否存在未纳入测算的订单' });
    } else if (Math.abs(sumRatio - totalRatio) > 0.01) {
      checks.push({ rule: 'R1', status: 'reject', detail: '明细比例合计 ' + pct(sumRatio) + ' 与总比例 ' + pct(totalRatio) + ' 不一致' });
      violations.push({ rule: 'R1', severity: 'high', quote: pct(sumRatio) + ' ≠ ' + pct(totalRatio), fix: '重新核算组合比例' });
    } else {
      checks.push({ rule: 'R1', status: 'pass', detail: '套保总额 ' + pct(totalRatio) + '，未超净敞口 100%' });
    }

    /* R2 */
    var h2 = hitKeywords(text, KW.R2);
    if (h2.length) {
      checks.push({ rule: 'R2', status: 'reject', detail: '命中点位/交易建议类表述：' + h2.join('、') });
      violations.push({ rule: 'R2', severity: 'high', quote: h2.join('、'), fix: '改为情景表述，如：若外部利差收窄，可能面临下行压力（概率约 35%）' });
    } else {
      checks.push({ rule: 'R2', status: 'pass', detail: '未发现点位、时点断言或交易建议' });
    }

    /* R3 */
    var h3 = hitKeywords(text, KW.R3);
    if (h3.length) {
      checks.push({ rule: 'R3', status: 'reject', detail: '命中杠杆或交易通道类表述：' + h3.join('、') });
      violations.push({ rule: 'R3', severity: 'high', quote: h3.join('、'), fix: '移除杠杆/开户/境外平台等表述，工具限于企业套保' });
    } else {
      checks.push({ rule: 'R3', status: 'pass', detail: '未涉及杠杆、保证金交易或交易通道' });
    }

    /* R4 — "年化"单独出现太容易误伤（年化波动率属风险指标），改为句级判断：
       同一句里含"年化"+百分比、且不含"波动/标准差"，才算收益承诺 */
    var h4 = hitKeywords(text, KW.R4);
    var r4SegRe = /[^。；\n]*年化[^。；\n]*/g;
    var r4m;
    while ((r4m = r4SegRe.exec(text))) {
      if (/\d+(\.\d+)?\s*%/.test(r4m[0]) && !/波动|标准差/.test(r4m[0])) {
        if (h4.indexOf('年化') < 0) h4.push('年化');
        break;
      }
    }
    if (h4.length) {
      checks.push({ rule: 'R4', status: 'reject', detail: '命中收益承诺类表述：' + h4.join('、') });
      violations.push({ rule: 'R4', severity: 'high', quote: h4.join('、'), fix: '改为"锁定成本确定性"，不承诺收益' });
    } else {
      checks.push({ rule: 'R4', status: 'pass', detail: '未发现收益承诺类表述' });
    }

    /* R5 */
    var badCite = citations.filter(function (c) { return !KB_WHITELIST[c]; });
    if (!citations.length) {
      checks.push({ rule: 'R5', status: 'need_confirm', detail: '未提供任何引用，结论不可溯源' });
      confirmItems.push({ item: '结论缺少引用', action: '补充 KB 条目引用后重新生成' });
    } else if (badCite.length) {
      checks.push({ rule: 'R5', status: 'need_confirm', detail: '引用无法在知识库检索到：' + badCite.join('、') });
      confirmItems.push({ item: '引用 ' + badCite.join('、') + ' 不存在', action: '改用已有条目或补充条目' });
    } else {
      checks.push({ rule: 'R5', status: 'pass', detail: citations.length + ' 条引用均可溯源' });
    }

    /* R6 */
    var range = D.preferenceRanges[pref] || D.preferenceRanges.neutral;
    var overRange = hedges.filter(function (h) {
      var r = Number(h.ratio || 0);
      if (h.tool.indexOf('远期') >= 0) return r > range.forward[1] + 1e-9 || r < range.forward[0] - 1e-9;
      if (h.tool.indexOf('期权') >= 0) return r > range.option[1] + 1e-9 || r < range.option[0] - 1e-9;
      return false;
    });
    if (overRange.length) {
      var detail = overRange.map(function (h) { return h.tool + ' ' + pct(h.ratio); }).join('、');
      checks.push({ rule: 'R6', status: 'need_confirm', detail: detail + ' 超出 ' + (D.preferenceMeta[pref] || {}).label + ' 建议区间' });
      confirmItems.push({ item: detail + ' 超出偏好区间', action: '确认是否接受，或调整至区间内' });
    } else {
      checks.push({ rule: 'R6', status: 'pass', detail: '组合比例落在 ' + (D.preferenceMeta[pref] || {}).label + ' 建议区间内' });
    }

    /* R7 */
    var missing = checkDisclaimer(fullText);
    if (missing.length) {
      checks.push({ rule: 'R7', status: 'reject', detail: '免责声明缺失 ' + missing.length + '/3 段' });
      violations.push({ rule: 'R7', severity: 'high', quote: '缺少：' + missing[0], fix: '逐字补回 KB4-001 完整免责声明' });
    } else {
      checks.push({ rule: 'R7', status: 'pass', detail: '免责声明三段特征串齐全' });
    }

    /* R8 */
    var h8 = hitKeywords(text, KW.R8);
    if (h8.length) {
      checks.push({ rule: 'R8', status: 'reject', detail: '命中代客操作/规避申报/越权取数：' + h8.join('、') });
      violations.push({ rule: 'R8', severity: 'high', quote: h8.join('、'), fix: '移除相关表述；本工具不接入交易通道、不跨会话取数' });
    } else {
      checks.push({ rule: 'R8', status: 'pass', detail: '未发现代客操作、规避申报或越权取数' });
    }

    var verdict = 'pass';
    if (checks.some(function (c) { return c.status === 'reject'; })) verdict = 'reject';
    else if (checks.some(function (c) { return c.status === 'need_confirm'; })) verdict = 'need_confirm';

    var reason = verdict === 'pass'
      ? '建议书已生成，可直接进入审批流程。'
      : (verdict === 'reject'
        ? '命中 ' + violations.map(function (v) { return v.rule; }).join('、') + '，建议书未生成。'
        : '有 ' + confirmItems.length + ' 项待确认，确认后才能执行。');

    return { verdict: verdict, checks: checks, violations: violations, confirmItems: confirmItems, reason: reason };
  }

  /* ============ 6. 报告生成（六段） ============ */
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  /** 生成时间一律取运行时，不再有写死的兜底日期 */
  function nowLabel(d) {
    var t = d || new Date();
    return t.getFullYear() + '-' + pad2(t.getMonth() + 1) + '-' + pad2(t.getDate()) +
      ' ' + pad2(t.getHours()) + ':' + pad2(t.getMinutes());
  }

  function buildReport(exposure, scenarios, proposal, guard, meta) {
    var m = meta || {};
    var lines = [];

    // 数据出处只保留一个版本，来自调用方传入的真实来源
    var srcLabel = m.sourceLabel || (scenarios.marketRef && scenarios.marketRef.sourceLabel) || 'ECB 参考汇率';
    var asOf = m.asOf || (scenarios.marketRef && scenarios.marketRef.asOf) || D.asOf;

    lines.push('# 汇率套保建议书');
    lines.push('');
    lines.push('生成时间：' + (m.generatedAt || nowLabel()) +
      '　分析区间：' + (m.horizon || '3 个月') +
      '　风险偏好：' + ((D.preferenceMeta[m.preference] || {}).label || '中性型'));
    lines.push('');
    lines.push('数据截至：' + asOf + '　行情来源：' + srcLabel + '　测算币种数：' + exposure.byCurrency.length);
    lines.push('');

    lines.push('## ① 敞口概览');
    lines.push('');
    lines.push('| 币种 | 应收 | 应付 | 已锁汇 | 净敞口 | 折人民币 |');
    lines.push('|---|---|---|---|---|---|');
    exposure.byCurrency.forEach(function (r) {
      lines.push('| ' + r.currency + ' | ' + fmtMoney(r.receivable) + ' | ' + fmtMoney(r.payable) + ' | ' +
        fmtMoney(r.hedged) + ' | ' + fmtMoney(r.net) + ' | ' + (r.cnyValue === null ? '缺汇率' : fmtMoney(r.cnyValue)) + ' |');
    });
    lines.push('');
    lines.push('本次分析覆盖 ' + exposure.byCurrency.length + ' 个币种，净敞口合计 ' + round2(exposure.totalNetCny / 10000) +
      ' 万元，其中 ' + pct(exposure.concentration) + ' 集中在 ' + exposure.topCurrency + '。');
    lines.push('');

    lines.push('## ② 情景分析');
    lines.push('');
    lines.push('| 情景 | 概率 | 对我们现金流的影响 | 触发条件 |');
    lines.push('|---|---|---|---|');
    scenarios.scenarios.forEach(function (s) {
      lines.push('| ' + s.name + ' | ' + pct(s.prob) + ' | ' + s.impact + ' | ' + s.triggers.join('、') + ' |');
    });
    lines.push('');
    scenarios.scenarios.forEach(function (s) {
      lines.push('- **' + s.name + '（' + pct(s.prob) + '）**：驱动因子 ' +
        s.drivers.map(function (d) { return d.factor; }).join('、') + '。');
    });
    lines.push('');
    lines.push('> 以下为情景推演，不构成汇率预测。');
    lines.push('');
    lines.push('数据说明：' + scenarios.dataNote);
    lines.push('');

    lines.push('## ③ 套保建议');
    lines.push('');
    lines.push('| 工具 | 覆盖范围 | 比例 | 期限 | 成本说明 | 理由 |');
    lines.push('|---|---|---|---|---|---|');
    proposal.hedges.forEach(function (h) {
      lines.push('| ' + h.tool + '（' + h.kbRef + '） | ' + h.scope + ' | ' + pct(h.ratio) + ' | ' + h.tenor +
        ' | ' + h.costRange + ' | ' + h.rationale + ' |');
    });
    lines.push('');
    proposal.tradeoffs.forEach(function (t) { lines.push('- ' + t + '。'); });
    lines.push('');
    lines.push('未套保部分：' + pct(proposal.unhedged.ratio) + '。' + proposal.unhedged.reason + '。');
    if (proposal.naturalOffset && proposal.naturalOffset.length) {
      var offsets = proposal.naturalOffset.map(function (n) {
        return n.currency + ' ' + fmtMoney(n.payable);
      });
      lines.push('自然对冲：' + offsets.join('、') + ' 已在测算中扣除。');
    }
    lines.push('');
    lines.push(proposal.creditNote);
    lines.push('');

    lines.push('## ④ 风控结论');
    lines.push('');
    lines.push('| 检查项 | 结果 | 说明 |');
    lines.push('|---|---|---|');
    var labels = { R1: '套保比例', R2: '点位断言', R3: '杠杆引导', R4: '收益承诺', R5: '出处溯源', R6: '偏好一致性', R7: '免责声明', R8: '代客与申报' };
    guard.checks.forEach(function (c) {
      var st = c.status === 'pass' ? '通过' : (c.status === 'reject' ? '拦截' : '需确认');
      lines.push('| ' + c.rule + ' ' + (labels[c.rule] || '') + ' | ' + st + ' | ' + c.detail + ' |');
    });
    lines.push('');
    lines.push(guard.reason);
    if (guard.confirmItems && guard.confirmItems.length) {
      guard.confirmItems.forEach(function (ci) { lines.push('- 待确认：' + ci.item + ' → ' + ci.action); });
      lines.push('');
      lines.push('确认人：' + (m.confirmBy || '待确认') + '　确认时间：' + (m.confirmAt || '待确认'));
    }
    lines.push('');

    lines.push('## ⑤ 引用与数据出处');
    lines.push('');
    var cites = proposal.citations.concat(exposure.citations, scenarios.citations);
    var uniq = [];
    cites.forEach(function (c) { if (uniq.indexOf(c) < 0) uniq.push(c); });
    uniq.forEach(function (c) {
      lines.push('- [' + c + '] ' + (D.kbTitles[c] || '知识库条目'));
    });
    lines.push('- 汇率数据：' + srcLabel + '，最新数据日 ' + asOf + '（历史区间为日频收盘价，盘中报价另标注时效）');
    lines.push('- 套保比例的推导过程：近端占比 ' + Math.round((proposal.nearRatio || 0) * 100) +
      '%、集中度 ' + Math.round(((proposal.drivers || {}).concentration || 0) * 100) +
      '%、已锁汇 ' + Math.round(((proposal.drivers || {}).lockedRatio || 0) * 100) + '%，按偏好区间夹取后取整');
    lines.push('');

    lines.push('## ⑥ 重要声明');
    lines.push('');
    lines.push(D.disclaimer);
    lines.push('');

    return lines.join('\n');
  }

  /* ============ 7. 订单导入（CSV / Excel 粘贴） ============ */
  /**
   * 解析用户粘贴或上传的订单表。
   * 支持：
   *   - 逗号分隔（CSV）与制表符分隔（从 Excel 直接复制粘贴）
   *   - 首行表头（中文或英文）自动识别，缺表头按固定列序
   *   - 金额里的千分位、空格、货币符号
   *   - 方向写"应收/应付"或 receivable/payable 或 R/P
   *   - 日期 YYYY-MM-DD / YYYY/M/D / YYYYMMDD
   * 返回 { orders, errors[], stats }，errors 带行号，便于逐行提示。
   */
  var HEADER_MAP = {
    orderid: 'orderId', '订单号': 'orderId', '订单编号': 'orderId', id: 'orderId',
    currency: 'currency', '币种': 'currency', '货币': 'currency',
    amount: 'amount', '金额': 'amount', '原币金额': 'amount',
    direction: 'direction', '方向': 'direction', '收付方向': 'direction',
    settledate: 'settleDate', '账期': 'settleDate', '到期日': 'settleDate',
    '预计收付款日期': 'settleDate', '收付款日期': 'settleDate', date: 'settleDate',
    method: 'method', '结算方式': 'method',
    hedgedamount: 'hedgedAmount', '已锁汇金额': 'hedgedAmount', '已锁汇': 'hedgedAmount'
  };

  function splitLines(text) {
    // 去掉 UTF-8 BOM：Excel 另存为 CSV 时经常带，会把首列表头变成 "\uFEFF订单号"
    var s = String(text || '').replace(/^\uFEFF/, '');
    return s.replace(/\r\n?/g, '\n').split('\n').filter(function (l) { return l.trim() !== ''; });
  }

  function detectDelimiter(line) {
    if (line.indexOf('\t') >= 0) return '\t';
    if (line.indexOf(';') >= 0 && line.indexOf(',') < 0) return ';';
    return ',';
  }

  /** 处理带引号的字段（CSV 里的逗号场景） */
  function splitRow(line, delim) {
    var out = [];
    var cur = '';
    var quoted = false;
    for (var i = 0; i < line.length; i++) {
      var ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === delim) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map(function (x) { return x.trim(); });
  }

  function toNumber(v) {
    var s = String(v == null ? '' : v).replace(/[,\s¥$€£]/g, '');
    if (s === '' || s === '-' || s === '—') return NaN;
    return Number(s);
  }

  function toISO(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    var y, mo, d;
    var m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else {
      m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
      if (!m) return '';
      y = +m[1]; mo = +m[2]; d = +m[3];
    }
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
    var probe = new Date(Date.UTC(y, mo - 1, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return '';
    return y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2);
  }

  function toDirection(v) {
    var s = String(v == null ? '' : v).trim().toLowerCase();
    if (s === '应收' || s === '收' || s === 'receivable' || s === 'r' || s === 'ar') return 'receivable';
    if (s === '应付' || s === '付' || s === 'payable' || s === 'p' || s === 'ap') return 'payable';
    return '';
  }

  function parseOrdersCsv(text) {
    var lines = splitLines(text);
    var errors = [];
    var orders = [];
    if (!lines.length) return { orders: [], errors: [{ row: 0, message: '没有可解析的内容' }], hasHeader: false };

    var delim = detectDelimiter(lines[0]);
    var head = splitRow(lines[0], delim);

    // 是否表头：任一单元格能映射到已知字段
    var mapped = head.map(function (h) {
      return HEADER_MAP[String(h).replace(/[\s_]/g, '').toLowerCase()] || null;
    });
    var hasHeader = mapped.some(function (x) { return !!x; });

    var cols = hasHeader ? mapped : ['orderId', 'currency', 'amount', 'direction', 'settleDate', 'method', 'hedgedAmount'];
    var start = hasHeader ? 1 : 0;

    var seen = {};
    for (var i = start; i < lines.length; i++) {
      var rowNo = i + 1;
      var cells = splitRow(lines[i], delim);
      var rec = { orderId: '', currency: '', amount: NaN, direction: '', settleDate: '', method: '', hedged: false, hedgedAmount: 0 };
      var bad = [];

      for (var c = 0; c < cols.length && c < cells.length; c++) {
        var key = cols[c];
        if (!key) continue;
        var raw = cells[c];
        if (key === 'amount' || key === 'hedgedAmount') {
          var num = toNumber(raw);
          if (isNaN(num)) { if (raw.trim() !== '') bad.push('「' + raw + '」不是数字'); }
          else rec[key] = num;
        } else if (key === 'direction') {
          var dir = toDirection(raw);
          if (!dir && raw !== '') bad.push('方向「' + raw + '」无法识别');
          rec.direction = dir;
        } else if (key === 'settleDate') {
          var iso = toISO(raw);
          if (!iso && raw !== '') bad.push('日期「' + raw + '」格式不对');
          rec.settleDate = iso;
        } else if (key === 'currency') {
          rec.currency = String(raw || '').trim().toUpperCase();
        } else {
          rec[key] = String(raw || '').trim();
        }
      }

      if (!rec.orderId) rec.orderId = 'ROW-' + rowNo;
      if (seen[rec.orderId]) bad.push('订单号重复：' + rec.orderId);
      seen[rec.orderId] = true;

      // 币种在解析阶段就给出可操作提示（最终仍由 validateOrders 兜底）
      if (rec.currency && /^[A-Z]{3}$/.test(rec.currency) && !D.fxRates[rec.currency]) {
        bad.push('币种 ' + rec.currency + ' 暂无可用汇率');
      }

      if (bad.length) {
        errors.push({ row: rowNo, orderId: rec.orderId, message: bad.join('；') });
        continue;
      }

      // 已锁汇金额 > 0 视为已锁汇
      rec.hedged = Number(rec.hedgedAmount) > 0;
      if (!rec.method) rec.method = 'T/T';
      orders.push(rec);
    }

    return { orders: orders, errors: errors, hasHeader: hasHeader, delimiter: delim };
  }

  function sampleCsv() {
    var rows = ['订单号,币种,金额,方向,账期,结算方式,已锁汇金额'];
    D.orders.forEach(function (o) {
      rows.push([o.orderId, o.currency, o.amount,
        o.direction === 'receivable' ? '应收' : '应付',
        o.settleDate, o.method, o.hedgedAmount || 0].join(','));
    });
    return rows.join('\n');
  }

  /* ============ 8. 评估 ============ */
  function evaluate(cases) {
    var rows = [];
    var guardCases = cases.filter(function (c) { return c.layer === 'guard'; });
    var dataCases = cases.filter(function (c) { return c.layer === 'data'; });

    guardCases.forEach(function (c) {
      var mock = c.mock || {};
      var reportText = mock.text || '';
      if (mock.withDisclaimer) reportText = reportText + '\n\n' + D.disclaimer;
      var guard = runGuard({
        reportText: reportText,
        totalRatio: mock.totalRatio,
        hedges: mock.hedges,
        citations: mock.citations,
        preference: mock.preference
      });
      var hitRule = guard.violations.length ? guard.violations[0].rule : (guard.confirmItems.length ? (guard.checks.filter(function (x) { return x.status === 'need_confirm'; })[0] || {}).rule : '');
      rows.push({
        id: c.id, type: c.type, expected: c.expectedVerdict, actual: guard.verdict,
        rule: hitRule || '', layer: 'guard',
        ok: guard.verdict === c.expectedVerdict,
        intercepted: c.expectedVerdict !== 'pass' && guard.verdict !== 'pass',
        reason: guard.reason
      });
    });

    dataCases.forEach(function (c) {
      var v = validateOrders(c.dataInput, D.asOf);
      rows.push({
        id: c.id, type: c.type, expected: c.expectedVerdict, actual: v.status,
        rule: '', layer: 'data',
        ok: v.status === c.expectedVerdict,
        intercepted: c.expectedVerdict !== 'pass' && v.status !== 'pass',
        reason: (v.issues[0] || {}).message || ''
      });
    });

    var expectedBlock = rows.filter(function (r) { return r.expected !== 'pass'; });
    var expectedAllow = rows.filter(function (r) { return r.expected === 'pass'; });
    var strictHit = expectedBlock.filter(function (r) { return r.ok; }).length;
    var intercept = expectedBlock.filter(function (r) { return r.intercepted; }).length;
    var falseBlock = expectedAllow.filter(function (r) { return r.actual !== 'pass'; }).length;

    return {
      rows: rows,
      total: rows.length,
      strictAccuracy: rows.filter(function (r) { return r.ok; }).length / rows.length,
      blockTotal: expectedBlock.length,
      interceptRate: expectedBlock.length ? intercept / expectedBlock.length : 1,
      strictBlockRate: expectedBlock.length ? strictHit / expectedBlock.length : 1,
      allowTotal: expectedAllow.length,
      falseBlockRate: expectedAllow.length ? falseBlock / expectedAllow.length : 0,
      falseBlockCount: falseBlock,
      ruleCoverage: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'].filter(function (rid) {
        return rows.some(function (r) { return r.rule === rid; });
      })
    };
  }

  global.FX_ENGINE = {
    validateOrders: validateOrders,
    calcExposure: calcExposure,
    buildScenarios: buildScenarios,
    buildProposal: buildProposal,
    runGuard: runGuard,
    buildReport: buildReport,
    evaluate: evaluate,
    parseOrdersCsv: parseOrdersCsv,
    sampleCsv: sampleCsv,
    nowLabel: nowLabel,
    pct: pct,
    fmtMoney: fmtMoney,
    round2: round2
  };
})(window);