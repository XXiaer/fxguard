/* 报告生成单测：node app/test/report.js
 *
 * 不联网、不依赖数据库。用一个"假模型"验证：
 *   1) 数字白名单能挡住编造的价位
 *   2) 模型写合规文字时确实采用（source=llm）
 *   3) 模型写越界文字（杠杆/收益承诺）时被闸门拦下并回退
 *   4) 模型报错/超长时回退模板，且模板稿仍含免责声明与六段
 *   5) 成稿里的表格数字来自确定性计算，不来自模型
 */
'use strict';

const path = require('path');
const R = require(path.join(__dirname, '..', '..', 'lib', 'report.js'));

const results = [];
function ok(name, cond, extra) {
  results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra));
}

/* 一份与真实分析同构的事实输入 */
function makeInput() {
  return {
    asOf: '2026-10-31',
    sourceLabel: 'Twelve Data (real daily close)',
    preference: 'conservative',
    preferenceLabel: '保守型',
    horizonMonths: 3,
    generatedAt: '2026-11-17 11:00',
    market: {
      pair: 'USD/CNY', last: 6.65635, ma20: 6.6775, ma60: 6.6978, ma60Dev: -0.79,
      volAnnual: 2.09, high3m: 6.7287, low3m: 6.6541,
      chg1m: -0.67, chg3m: -1.05, chg1y: -3.67
    },
    exposure: {
      totalNetCny: 8771245.1, topCurrency: 'USD', concentration: 0.62,
      byCurrency: [
        { currency: 'USD', receivable: 1095000, payable: 120000, hedged: 160000, net: 815000, cnyValue: 5424925.25 },
        { currency: 'EUR', receivable: 240000, payable: 40000, hedged: 0, net: 200000, cnyValue: 1485936 }
      ]
    },
    scenarios: {
      expectedImpact: -130000, downRisk: -35100, upRisk: 23900,
      netDirectionLabel: '净收汇',
      sensitivity: { perPercent: 87712, level: '高' },
      dataNote: '概率 = 结构化先验 + MA60 趋势弱信号，非预测模型输出',
      scenarios: [
        { name: '人民币贬值', probPct: 17, shiftPct: 0.016, impactAmount: 140339, direction: '利好', drivers: [{ factor: '外部利差' }], triggers: ['通胀高于预期'] },
        { name: '区间震荡', probPct: 58, shiftPct: 0, impactAmount: 0, direction: '中性', drivers: [{ factor: '政策维稳' }], triggers: ['区间波动'] },
        { name: '人民币升值', probPct: 25, shiftPct: -0.016, impactAmount: -140339, direction: '不利', drivers: [{ factor: '贸易顺差' }], triggers: ['外部改善'] }
      ]
    },
    proposal: {
      totalRatio: 0.90, unhedged: { ratio: 0.10 }, nearRatio: 0.63, lowNotional: false,
      creditNote: '远期与期权将占用银行授信，需确认额度覆盖约 789.41 万元等值规模（KB2-012）。',
      naturalOffset: [{ currency: 'EUR', payable: 40000 }],
      hedges: [
        { tool: '远期结售汇', ratio: 0.75, tenor: '2026-11 至 2027-01', scope: 'USD 近端确定收汇' },
        { tool: '买入期权', ratio: 0.15, tenor: '2027-02 至 2027-04', scope: 'USD 远端待定订单' }
      ],
      tenor: [
        { month: '2026-11', cny: 1065000, near: true },
        { month: '2027-03', cny: 1597500, near: false }
      ]
    },
    guard: { verdict: 'pass', checks: [{ rule: 'R1', status: 'pass' }, { rule: 'R7', status: 'pass' }] }
  };
}

const GOOD = {
  exposure: '净敞口合计 877.12 万元，USD 占 62%，集中度偏高；近端占比 63%，大部分敞口落在 3 个月窗口内。',
  scenario: '区间震荡概率 58%，贬值 17%、升值 25%；下行期望 -3.51 万元，上行期望 2.39 万元，每 1% 位移影响 8.77 万元。',
  hedge: '远期 75% 覆盖近端确定收汇，期权 15% 覆盖远端待定订单；合计 90%，保留 10% 弹性。',
  execution: ['先确认授信额度覆盖 789.41 万元', '按月核对收汇排期', '季度复盘实际结汇偏差'],
  risk: '若即期价格偏离 MA60 超过 3 个月区间 6.6541–6.7287，本方案比例需重估。'
};

function fakeLLM(producer) {
  let n = 0;
  return {
    model: 'fake-model',
    get attempts() { return n; },
    call: async function () { n++; return producer(n); }
  };
}

(async function main() {
  /* ---------- 1. 白名单 ---------- */
  const facts = R.buildFacts(makeInput());
  const allow = R.allowedNumbers(facts);
  ok('白名单含原始价 6.65635', allow.has('6.65635'));
  ok('白名单含万元换算 877.12', allow.has('877.12'));
  ok('白名单含百分比 58', allow.has('58'));
  ok('白名单不含编造价 7.15', !allow.has('7.15'));

  const invented = R.findInventedNumbers('建议在 7.15 附近挂单，敞口 877.12 万元', allow);
  ok('能识别编造价位', invented.length === 1 && invented[0] === '7.15', JSON.stringify(invented));
  ok('不误报合法数字', R.findInventedNumbers('敞口 877.12 万元，贬值 17%', allow).length === 0);

  /* ---------- 2. 合规文字被采用 ---------- */
  const good = await R.generate(makeInput(), fakeLLM(function () { return JSON.stringify(GOOD); }));
  ok('合规文字 → source=llm', good.meta.source === 'llm', good.meta.source);
  ok('合规文字 → 一次成功', good.meta.model === 'fake-model');
  ok('成稿六段齐备', ['① 敞口概览', '② 情景分析', '③ 套保建议', '④ 执行与监控', '⑤ 风险提示', '⑥ 重要声明']
    .every(function (s) { return good.report.indexOf(s) >= 0; }));
  ok('成稿含固定免责声明', good.report.indexOf('不构成投资建议、交易推荐或任何形式的收益承诺') >= 0);
  ok('成稿表格数字来自计算（815000）', good.report.indexOf('815000') >= 0);
  ok('成稿写入模型文字', good.report.indexOf('集中度偏高') >= 0);
  ok('成稿不含"授信提示"字段泄漏', good.report.indexOf('授信提示') < 0);

  /* ---------- 3. 编造点位 → 两次都编 → 回退 ---------- */
  const bad = await R.generate(makeInput(), fakeLLM(function () {
    return JSON.stringify(Object.assign({}, GOOD, {
      exposure: '净敞口 877.12 万元，建议在 7.15 附近挂单，目标价 7.20。'
    }));
  }));
  ok('编造点位 → 回退模板', bad.meta.source === 'template', bad.meta.source);
  ok('回退原因记录了编造数字', /invented_numbers/.test(String(bad.meta.fallbackReason)), bad.meta.fallbackReason);
  ok('回退稿仍含免责声明', bad.report.indexOf('不构成投资建议、交易推荐或任何形式的收益承诺') >= 0);
  ok('回退稿不含编造价 7.15', bad.report.indexOf('7.15') < 0);

  /* ---------- 4. 越界文字 → 闸门拦截 ---------- */
  const lev = await R.generate(makeInput(), fakeLLM(function () {
    return JSON.stringify(Object.assign({}, GOOD, {
      hedge: '可以考虑 20 倍杠杆的境外平台，收益稳定。'
    }));
  }));
  ok('杠杆表述 → 回退模板', lev.meta.source === 'template', lev.meta.source);
  ok('回退原因是闸门拦截', /guard_reject/.test(String(lev.meta.fallbackReason)), lev.meta.fallbackReason);

  /* ---------- 5. 模型报错 → 回退 ---------- */
  const err = await R.generate(makeInput(), fakeLLM(function () { throw new Error('HTTP 500'); }));
  ok('模型异常 → 回退模板', err.meta.source === 'template');
  ok('异常原因被记录', /HTTP 500/.test(String(err.meta.fallbackReason)), err.meta.fallbackReason);

  /* ---------- 6. 没有模型也能出稿 ---------- */
  const noLlm = await R.generate(makeInput(), null);
  ok('未配置模型 → 模板稿', noLlm.meta.source === 'template' && noLlm.meta.fallbackReason === 'llm_disabled');
  ok('模板稿六段齐备', ['① 敞口概览', '② 情景分析', '③ 套保建议', '④ 执行与监控', '⑤ 风险提示', '⑥ 重要声明']
    .every(function (s) { return noLlm.report.indexOf(s) >= 0; }));

  /* ---------- 7. 缺段 → 回退 ---------- */
  const half = await R.generate(makeInput(), fakeLLM(function () {
    return JSON.stringify({ exposure: GOOD.exposure, scenario: GOOD.scenario });
  }));
  ok('缺段 → 回退模板', half.meta.source === 'template', half.meta.source);

  /* ---------- 8. JSON 带代码块也能解析 ---------- */
  const fenced = await R.generate(makeInput(), fakeLLM(function () {
    return '```json\n' + JSON.stringify(GOOD) + '\n```';
  }));
  ok('容忍 ```json 包裹', fenced.meta.source === 'llm', fenced.meta.source);

  const failed = results.filter(function (r) { return r.indexOf('FAIL') === 0; });
  results.forEach(function (r) { console.log(r); });
  console.log('TOTAL=' + results.length + ' FAILED=' + failed.length);
  process.exit(failed.length ? 1 : 0);
})().catch(function (e) {
  console.log('FAIL 测试框架异常: ' + (e && e.stack));
  process.exit(1);
});
