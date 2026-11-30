/* 构建前端汇率数据：node tools/build-history.js
 * 输入 data/samples/fx-history-raw.json（frankfurter.dev / ECB 参考汇率，CNY 为基准）
 * 输出 app/js/fx-history.js（兑 CNY 报价序列 + 统计量）
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const rawPath = path.join(root, 'data', 'samples', 'fx-history-raw.json');
const outPath = path.join(root, 'app', 'js', 'fx-history.js');

const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
const dates = Object.keys(raw.rates).sort();
const currencies = ['USD', 'EUR', 'JPY', 'GBP'];

// 统一成"1 单位外币 = ? CNY"；JPY 用 100 日元更可读
function quoteOf(cur, cnyRate) {
  if (cur === 'JPY') return +(100 / cnyRate).toFixed(4);
  return +(1 / cnyRate).toFixed(4);
}

const series = {};
currencies.forEach(function (cur) {
  series[cur] = dates.map(function (d) { return quoteOf(cur, raw.rates[d][cur]); });
});

function mean(arr) { return arr.reduce(function (a, b) { return a + b; }, 0) / arr.length; }
function std(arr) {
  const m = mean(arr);
  return Math.sqrt(arr.reduce(function (a, b) { return a + (b - m) * (b - m); }, 0) / (arr.length - 1));
}
function pctChange(s, days) {
  const i = Math.max(0, s.length - 1 - days);
  return +((s[s.length - 1] / s[i] - 1) * 100).toFixed(2);
}
function ma(s, n) {
  const tail = s.slice(Math.max(0, s.length - n));
  return +mean(tail).toFixed(4);
}
function hiLo(s, n) {
  const tail = s.slice(Math.max(0, s.length - n));
  return { high: +Math.max.apply(null, tail).toFixed(4), low: +Math.min.apply(null, tail).toFixed(4) };
}

const stats = {};
currencies.forEach(function (cur) {
  const s = series[cur];
  // 日收益率 → 年化波动率
  const rets = [];
  for (let i = 1; i < s.length; i++) rets.push(Math.log(s[i] / s[i - 1]));
  const volAnnual = +(std(rets) * Math.sqrt(252) * 100).toFixed(2);
  const h1y = hiLo(s, 252);
  const h3m = hiLo(s, 63);
  stats[cur] = {
    last: s[s.length - 1],
    chg1w: pctChange(s, 5),
    chg1m: pctChange(s, 21),
    chg3m: pctChange(s, 63),
    chg1y: pctChange(s, 252),
    volAnnual: volAnnual,
    ma20: ma(s, 20),
    ma60: ma(s, 60),
    high1y: h1y.high, low1y: h1y.low,
    high3m: h3m.high, low3m: h3m.low
  };
});

const payload = {
  source: 'frankfurter.dev (ECB reference rates)',
  sourceNote: '欧洲央行工作日参考汇率，非交易报价；JPY 以 100 日元为报价单位',
  base: 'CNY',
  asOf: dates[dates.length - 1],
  startDate: dates[0],
  points: dates.length,
  currencies: currencies,
  dates: dates,
  series: series,
  stats: stats
};

const js = '/* 自动生成：tools/build-history.js，请勿手改\n' +
  ' * 数据源：' + payload.source + '\n' +
  ' * 区间：' + payload.startDate + ' ~ ' + payload.asOf + '（' + payload.points + ' 个交易日）\n' +
  ' */\n' +
  '(function (global) {\n' +
  '  global.FX_HISTORY = ' + JSON.stringify(payload) + ';\n' +
  '})(window);\n';

fs.writeFileSync(outPath, js, 'utf8');

console.log('OUT=' + outPath);
console.log('POINTS=' + payload.points + ' RANGE=' + payload.startDate + '~' + payload.asOf + ' SIZE=' + Math.round(js.length / 1024) + 'KB');
currencies.forEach(function (c) {
  const st = stats[c];
  console.log(c + ' last=' + st.last + ' 1y=' + st.chg1y + '% vol=' + st.volAnnual + '% 3mH/L=' + st.high3m + '/' + st.low3m + ' ma20=' + st.ma20);
});