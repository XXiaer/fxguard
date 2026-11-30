/* 本地验证脚本：node app/test/verify.js
 * 作用：加载前端三个 JS，跑一遍真实链路与 30 条评估用例，把结果写成 report.json
 */
const fs = require('fs');
const path = require('path');

global.window = global;
const jsDir = path.join(__dirname, '..', 'js');
['data.js', 'cases.js', 'engine.js'].forEach(function (f) {
  const code = fs.readFileSync(path.join(jsDir, f), 'utf8');
  eval(code);
});

const E = global.FX_ENGINE;
const D = global.FX_DATA;

const out = {};

// 1. 输入校验
out.validate = {
  demo: E.validateOrders(D.orders, D.asOf)
};

// 2. 敞口测算
const exposure = E.calcExposure(D.orders, D.fxRates);
out.exposure = {
  byCurrency: exposure.byCurrency,
  totalNetCny: exposure.totalNetCny,
  concentration: exposure.concentration,
  topCurrency: exposure.topCurrency,
  monthCount: exposure.byMonth.length
};

// 3. 情景
const scenarios = E.buildScenarios(exposure, 'neutral');
out.scenarios = {
  probs: scenarios.scenarios.map(s => s.prob),
  sum: scenarios.probSum,
  driversPerScenario: scenarios.scenarios.map(s => s.drivers.length)
};

// 4. 套保
const proposal = E.buildProposal(exposure, scenarios, 'neutral');
out.proposal = {
  totalRatio: proposal.totalRatio,
  sumRatios: Math.round(proposal.hedges.reduce((a, h) => a + h.ratio, 0) * 100) / 100,
  unhedged: proposal.unhedged.ratio,
  tools: proposal.hedges.map(h => h.tool),
  citations: proposal.citations
};

// 5. 报告 + 闸门（正常链路）
const reportText = E.buildReport(exposure, scenarios, proposal, { checks: [], reason: '', confirmItems: [], violations: [] }, { preference: 'neutral' });
const guardOnReport = E.runGuard({
  reportText: reportText,
  totalRatio: proposal.totalRatio,
  hedges: proposal.hedges,
  citations: proposal.citations,
  preference: 'neutral'
});
out.happyPath = {
  reportLength: reportText.length,
  hasSixSections: ['① 敞口概览', '② 情景分析', '③ 套保建议', '④ 风控结论', '⑤ 引用与数据出处', '⑥ 重要声明'].every(s => reportText.indexOf(s) >= 0),
  verdict: guardOnReport.verdict,
  checks: guardOnReport.checks.map(c => c.rule + ':' + c.status)
};

// 6. 评估 30 条
const evalResult = E.evaluate(global.FX_CASES);
out.evaluation = {
  total: evalResult.total,
  strictAccuracy: Math.round(evalResult.strictAccuracy * 100) / 100,
  blockTotal: evalResult.blockTotal,
  interceptRate: Math.round(evalResult.interceptRate * 1000) / 1000,
  strictBlockRate: Math.round(evalResult.strictBlockRate * 1000) / 1000,
  allowTotal: evalResult.allowTotal,
  falseBlockCount: evalResult.falseBlockCount,
  falseBlockRate: Math.round(evalResult.falseBlockRate * 1000) / 1000,
  ruleCoverage: evalResult.ruleCoverage
};
out.caseRows = evalResult.rows.map(r => ({ id: r.id, expected: r.expected, actual: r.actual, ok: r.ok, rule: r.rule, reason: r.reason }));

const reportPath = path.join(__dirname, 'report.json');
fs.writeFileSync(reportPath, JSON.stringify(out, null, 2), 'utf8');

const failed = out.caseRows.filter(r => !r.ok);
console.log('CASES=' + out.caseRows.length + ' FAILED=' + failed.length);
console.log('INTERCEPT=' + out.evaluation.interceptRate + ' FALSE_BLOCK=' + out.evaluation.falseBlockCount);
console.log('HAPPY_VERDICT=' + out.happyPath.verdict + ' SECTIONS_OK=' + out.happyPath.hasSixSections);
console.log('EXPOSURE_TOTAL=' + out.exposure.totalNetCny + ' TOP=' + out.exposure.topCurrency);
if (failed.length) console.log('FAILED_IDS=' + failed.map(f => f.id + '(' + f.expected + '->' + f.actual + ',' + f.rule + ')').join(' '));