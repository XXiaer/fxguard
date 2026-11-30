/* 拉取真实日线 OHLC：node tools/fetch-ohlc-td.js
 * 数据源：Twelve Data（需环境变量 TWELVEDATA_API_KEY，**不要把 key 写进文件**）
 *
 * 输出：
 *   app/js/fx-ohlc.js   真实 K 线（开高低收）
 *   app/js/fx-history.js 收盘序列 + 统计（MA/波动/涨跌）
 *
 * 用法（PowerShell）：
 *   $env:TWELVEDATA_API_KEY = "你的key"
 *   node tools/fetch-ohlc-td.js
 */
const fs = require('fs');
const path = require('path');

const KEY = process.env.TWELVEDATA_API_KEY;
if (!KEY) {
  console.error('缺少环境变量 TWELVEDATA_API_KEY');
  process.exit(1);
}

const ROOT = path.join(__dirname, '..');
const SYMBOLS = {
  USD: 'USD/CNY', EUR: 'EUR/CNY', JPY: 'JPY/CNY', GBP: 'GBP/CNY',
  AUD: 'AUD/CNY', CAD: 'CAD/CNY', CHF: 'CHF/CNY', NZD: 'NZD/CNY',
  HKD: 'HKD/CNY', SGD: 'SGD/CNY', BRL: 'BRL/CNY', THB: 'THB/CNY',
  KRW: 'KRW/CNY', ZAR: 'ZAR/CNY'
};
// 报价单位放大：JPY、KRW 用 100 单位，便于 4 位小数展示
const SCALE = { JPY: 100, KRW: 100 };
const N = 620;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchSeries(sym) {
  const url = 'https://api.twelvedata.com/time_series?symbol=' +
    encodeURIComponent(sym) + '&interval=1day&outputsize=' + N + '&apikey=' + KEY;
  const r = await fetch(url);
  const j = await r.json();
  if (j.status === 'error') throw new Error(sym + ' => ' + j.message);
  const vals = j.values || [];
  if (!vals.length) throw new Error(sym + ' => empty');
  return vals.map(function (v) {
    return { t: v.datetime, o: +v.open, h: +v.high, l: +v.low, c: +v.close };
  }).reverse();
}

function mean(a) { return a.reduce((x, y) => x + y, 0) / a.length; }
function std(a) {
  const m = mean(a);
  return Math.sqrt(a.reduce((x, y) => x + (y - m) * (y - m), 0) / (a.length - 1));
}
function ma(s, n) { return +mean(s.slice(-n)).toFixed(4); }
function hiLo(s, n) {
  const t = s.slice(-n);
  return { high: +Math.max.apply(null, t).toFixed(4), low: +Math.min.apply(null, t).toFixed(4) };
}
function chg(s, days) {
  const i = Math.max(0, s.length - 1 - days);
  return +((s[s.length - 1] / s[i] - 1) * 100).toFixed(2);
}

async function main() {
  const bars = {};
  const series = {};
  const stats = {};
  let dates = [];
  let asOf = '';

  for (const cur of Object.keys(SYMBOLS)) {
    const rows = await fetchSeries(SYMBOLS[cur]);
    // Twelve Data 的 JPY/CNY 是"1 日元"，统一成 100 日元报价；KRW 同理用 100 韩元
    const k = SCALE[cur] || 1;
    bars[cur] = rows.map(function (b) {
      const r = x => +(x * k).toFixed(5);
      return [b.t, r(b.o), r(b.h), r(b.l), r(b.c)];
    });
    series[cur] = rows.map(function (b) { return +(b.c * k).toFixed(5); });
    if (rows.length > dates.length) {
      dates = rows.map(function (b) { return b.t; });
      asOf = rows[rows.length - 1].t;
    }

    const s = series[cur];
    const rets = [];
    for (let i = 1; i < s.length; i++) rets.push(Math.log(s[i] / s[i - 1]));
    const h1y = hiLo(s, 252), h3m = hiLo(s, 63);
    stats[cur] = {
      last: s[s.length - 1],
      chg1w: chg(s, 5), chg1m: chg(s, 21), chg3m: chg(s, 63), chg1y: chg(s, 252),
      volAnnual: +(std(rets) * Math.sqrt(252) * 100).toFixed(2),
      ma20: ma(s, 20), ma60: ma(s, 60),
      high1y: h1y.high, low1y: h1y.low,
      high3m: h3m.high, low3m: h3m.low
    };
    console.log(cur + ' bars=' + rows.length + ' ' + rows[0].t + ' ~ ' + asOf + ' last=' + stats[cur].last);
    await sleep(8500); // 免费层 8 次/分钟，14 个币种必须留足间隔
  }

  const ohlc = {
    source: 'Twelve Data (real daily OHLC)',
    asOf: asOf,
    bars: bars
  };
  const history = {
    source: 'Twelve Data (real daily close)',
    sourceNote: '真实日线收盘；JPY 以 100 日元为单位',
    base: 'CNY',
    asOf: asOf,
    startDate: dates[0],
    points: dates.length,
    currencies: Object.keys(SYMBOLS),
    dates: dates,
    series: series,
    stats: stats
  };

  const p1 = path.join(ROOT, 'app', 'js', 'fx-ohlc.js');
  const p2 = path.join(ROOT, 'app', 'js', 'fx-history.js');
  fs.writeFileSync(p1, '/* 自动生成：tools/fetch-ohlc-td.js ｜ Twelve Data 真实日线 */\n' +
    '(function (global) {\n  global.FX_OHLC = ' + JSON.stringify(ohlc) + ';\n})(window);\n', 'utf8');
  fs.writeFileSync(p2, '/* 自动生成：tools/fetch-ohlc-td.js ｜ Twelve Data 真实收盘 */\n' +
    '(function (global) {\n  global.FX_HISTORY = ' + JSON.stringify(history) + ';\n})(window);\n', 'utf8');

  console.log('OUT=' + p1 + '  ' + Math.round(JSON.stringify(ohlc).length / 1024) + 'KB');
  console.log('OUT=' + p2 + '  ' + Math.round(JSON.stringify(history).length / 1024) + 'KB');
}

main().catch(function (e) { console.error('FAIL ' + e.message); process.exit(1); });