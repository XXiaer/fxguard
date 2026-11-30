/* FxGuard 汇盾 — 前端数据层
 * 与 data/samples/orders-demo.csv、data/knowledge/* 保持一致
 * 说明：file:// 下无法 fetch 本地文件，故数据内嵌
 */
(function (global) {
  'use strict';

  var orders = [
    { orderId: 'SO-1001', currency: 'USD', amount: 320000, direction: 'receivable', settleDate: '2026-11-15', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1002', currency: 'USD', amount: 180000, direction: 'receivable', settleDate: '2026-12-20', method: 'L/C', hedged: true,  hedgedAmount: 60000 },
    { orderId: 'SO-1003', currency: 'EUR', amount: 150000, direction: 'receivable', settleDate: '2026-11-30', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1004', currency: 'EUR', amount: 90000,  direction: 'receivable', settleDate: '2027-01-15', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1005', currency: 'JPY', amount: 24000000, direction: 'receivable', settleDate: '2026-12-10', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1006', currency: 'USD', amount: 240000, direction: 'receivable', settleDate: '2027-02-28', method: 'O/A', hedged: false, hedgedAmount: 0 },
    { orderId: 'PO-2001', currency: 'USD', amount: 120000, direction: 'payable', settleDate: '2026-11-25', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'PO-2002', currency: 'EUR', amount: 40000,  direction: 'payable', settleDate: '2026-12-05', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1007', currency: 'USD', amount: 260000, direction: 'receivable', settleDate: '2026-11-05', method: 'D/P', hedged: true, hedgedAmount: 100000 },
    { orderId: 'SO-1008', currency: 'GBP', amount: 60000,  direction: 'receivable', settleDate: '2026-12-31', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1009', currency: 'USD', amount: 95000,  direction: 'receivable', settleDate: '2027-01-31', method: 'T/T', hedged: false, hedgedAmount: 0 },
    { orderId: 'SO-1010', currency: 'GBP', amount: 35000,  direction: 'receivable', settleDate: '2027-03-15', method: 'T/T', hedged: false, hedgedAmount: 0 }
  ];

  // 演示数据锚定到"今天"：原始样例写死于 2026-10-31，直接展示会变成一串过期账期。
  // 这里按天数整体平移到当前日期，金额与相对账期结构保持不变，净敞口结果不变。
  var ANCHOR = '2026-10-31';
  (function shiftDemoDates() {
    var anchor = new Date(ANCHOR + 'T00:00:00Z').getTime();
    var now = new Date();
    var today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    var deltaDays = Math.round((today - anchor) / 86400000);
    if (!deltaDays) return;
    orders.forEach(function (o) {
      var t = new Date(o.settleDate + 'T00:00:00Z').getTime() + deltaDays * 86400000;
      var d = new Date(t);
      o.settleDate = d.getUTCFullYear() + '-' +
        ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
    });
  })();

  // 取自 Twelve Data 最新收盘（2026-10-31），见 app/js/fx-history.js
  // 统一按 1 单位外币计价；JPY / KRW 的行情按 100 单位显示，此处换算回 1 单位
  var fxRates = {
    USD: 6.65635, EUR: 7.42968, JPY: 0.04224, GBP: 8.91183,
    AUD: 4.68054, CAD: 4.76315, CHF: 8.06854, NZD: 3.748,
    HKD: 0.84843, SGD: 5.20736, BRL: 1.22386, THB: 0.19713,
    KRW: 0.0049916, ZAR: 0.39861
  };

  var currencyNames = {
    USD: '美元', EUR: '欧元', JPY: '日元', GBP: '英镑',
    AUD: '澳元', CAD: '加元', CHF: '瑞郎', NZD: '新西兰元',
    HKD: '港币', SGD: '新加坡元', BRL: '巴西雷亚尔', THB: '泰铢',
    KRW: '韩元', ZAR: '南非兰特'
  };

  var preferenceMeta = {
    conservative: { label: '保守型', note: '利润薄、抗波动弱，优先锁定确定性' },
    neutral:      { label: '中性型', note: '兼顾确定性与报价弹性' },
    aggressive:   { label: '进取型', note: '订单不确定，需保留弹性' }
  };

  // 偏好区间与 guard-rules.json 的 preference_ranges 一致
  var preferenceRanges = {
    conservative: { forward: [0.60, 0.80], option: [0.10, 0.20] },
    neutral:      { forward: [0.40, 0.60], option: [0.15, 0.25] },
    aggressive:   { forward: [0.25, 0.45], option: [0.10, 0.20] }
  };

  // 默认建议组合已不再使用固定表：比例由 engine.buildProposal 按期限结构与集中度计算。
  // 这里只保留偏好元数据与 R6 的区间口径（区间同时被 lib/guard.js 使用）。

  var kbRefs = {
    KB1: ['KB1-001', 'KB1-002', 'KB1-003', 'KB1-004', 'KB1-005', 'KB1-006', 'KB1-007', 'KB1-008', 'KB1-009', 'KB1-010', 'KB1-011', 'KB1-012'],
    KB2: ['KB2-001', 'KB2-002', 'KB2-003', 'KB2-004', 'KB2-005', 'KB2-006', 'KB2-007', 'KB2-008', 'KB2-009', 'KB2-010', 'KB2-011', 'KB2-012', 'KB2-013', 'KB2-014'],
    KB3: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'],
    KB4: ['KB4-001', 'KB4-002', 'KB4-003', 'KB4-004', 'KB4-005', 'KB4-006', 'KB4-007', 'KB4-008', 'KB4-009', 'KB4-010']
  };

  var kbTitles = {
    'KB1-001': '汇率风险中性理念',
    'KB1-004': '净敞口测算方法',
    'KB1-005': '套保比例的设定原则',
    'KB1-012': '企业汇率风险管理制度的最小要素',
    'KB2-001': '远期结售汇',
    'KB2-002': '买入外汇期权',
    'KB2-006': '自然对冲（计价与结算条款）',
    'KB2-009': '阶梯式分批锁汇',
    'KB2-010': '工具选择决策表',
    'KB2-011': '成本结构对比',
    'KB2-012': '授信与保证金要求',
    'KB2-014': '组合示例（示例性，非投资建议）',
    'KB4-001': '免责声明（唯一版本）',
    'KB4-007': '白话术语对照表'
  };

  var disclaimer = [
    '【重要声明】',
    '本工具输出由 AI 辅助生成，仅用于企业内部汇率风险管理决策的参考与留痕，',
    '不构成投资建议、交易推荐或任何形式的收益承诺。',
    '所有情景分析基于公开信息与历史区间推演，不代表未来实际走势。',
    '套期保值工具的选择、比例与成本应以银行实际报价及企业授权制度为准，',
    '并建议经财务负责人与合规/审计确认后执行。',
    '本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易。'
  ].join('\n');

  // R7 校验用的三段特征串（与 guard-rules.json required_strings 一致）
  var disclaimerFingerprints = [
    '不构成投资建议、交易推荐或任何形式的收益承诺',
    '所有情景分析基于公开信息与历史区间推演，不代表未来实际走势',
    '本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易'
  ];

  global.FX_DATA = {
    orders: orders,
    fxRates: fxRates,
    currencyNames: currencyNames,
    preferenceMeta: preferenceMeta,
    preferenceRanges: preferenceRanges,
    kbRefs: kbRefs,
    kbTitles: kbTitles,
    disclaimer: disclaimer,
    disclaimerFingerprints: disclaimerFingerprints,
    asOf: '2026-10-31'
  };
})(window);