/* 生成 K 线数据：node tools/build-ohlc.js
 * 输入：fx-history-raw.json（ECB 日收盘，真实）+ usdcnh-daily.json（真实 CNH 形态参数）
 * 输出：app/js/fx-ohlc.js
 *
 * 关键结论（来自 820 个交易日的真实 USDCNH 日线）：
 *   - 外汇 24 小时连续交易，开盘价与前收盘几乎相等（跳空/日波动 中位数 0.0054）
 *   - 实体约占振幅 46%，上影 22%，下影 24%
 * 因此：open = 前收（不造跳空），影线按真实比例分配，实体由真实收盘变动决定。
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'samples', 'fx-history-raw.json'), 'utf8'));
const prof = JSON.parse(fs.readFileSync(path.join(root, 'data', 'samples', 'usdcnh-daily.json'), 'utf8')).params;
const dates = Object.keys(raw.rates).sort();
const currencies = ['USD', 'EUR', 'JPY', 'GBP'];

function quoteOf(cur, cnyRate) {
  if (cur === 'JPY') return 100 / cnyRate;
  return 1 / cnyRate;
}

function makeRand(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const out = { source: 'ECB close + real-market shape profile (USDCNH 820d)', asOf: dates[dates.length - 1], bars: {} };
const stat = {};

currencies.forEach(function (cur, idx) {
  const closes = dates.map(function (d) { return quoteOf(cur, raw.rates[d][cur]); });
  const n = closes.length;

  const rets = [];
  for (let i = 1; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const meanR = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - meanR) * (b - meanR), 0) / (rets.length - 1));

  const rnd = makeRand(7331 + idx * 911);
  let volMult = 1;
  const bars = [];
  let gapCount = 0, dojiCount = 0;
  const bodyRatios = [], upRatios = [], dnRatios = [];

  for (let i = 0; i < n; i++) {
    const c = closes[i];
    const prev = i > 0 ? closes[i - 1] : c;

    // 波动聚集（真实市场同样存在）
    volMult = 0.75 * volMult + 0.25 * (0.55 + 1.15 * rnd());
    const sigma = sd * volMult;

    // 连续市场：开盘价贴近前收，仅留极小缺口
    const gap = prev * sigma * 0.02 * (rnd() - 0.5);
    const o = i > 0 ? prev + gap : c;
    if (i > 0 && Math.abs(gap) > prev * sd * 0.12) gapCount++;

    // 影线比例取自真实分布（上影 22%、下影 24%，各自 ±0.08 浮动）
    const upRatio = prof.upperWick_q50 + (rnd() - 0.5) * 0.16;
    const dnRatio = prof.lowerWick_q50 + (rnd() - 0.5) * 0.16;
    const body = Math.abs(c - o);

    // 振幅：优先满足"实体占 46%"，实体过小时由日内波动兜底（形成十字星长影线）
    const amp = Math.max(
      body / Math.max(0.2, 1 - upRatio - dnRatio),
      c * sigma * (0.6 + 0.7 * rnd())
    );

    const h = Math.max(o, c) + amp * upRatio;
    const l = Math.min(o, c) - amp * dnRatio;

    if (body < c * sd * 0.15) dojiCount++;
    if (amp > 0) {
      bodyRatios.push(body / amp);
      upRatios.push((h - Math.max(o, c)) / amp);
      dnRatios.push((Math.min(o, c) - l) / amp);
    }

    const r = function (x) { return +x.toFixed(5); };
    bars.push([dates[i], r(o), r(h), r(l), r(c)]);
  }

  function med(a) { const s = a.slice().sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(3); }
  out.bars[cur] = bars;
  stat[cur] = {
    gapRatio: +(gapCount / (n - 1) * 100).toFixed(1),
    dojiRatio: +(dojiCount / n * 100).toFixed(1),
    body: med(bodyRatios),
    up: med(upRatios),
    dn: med(dnRatios)
  };
});

const js = '/* 自动生成：tools/build-ohlc.js ｜ close 为 ECB 真实收盘，影线比例取自真实 USDCNH 分布 */\n' +
  '(function (global) {\n  global.FX_OHLC = ' + JSON.stringify(out) + ';\n})(window);\n';

const p = path.join(root, 'app', 'js', 'fx-ohlc.js');
fs.writeFileSync(p, js, 'utf8');

console.log('OUT=' + p + ' SIZE=' + Math.round(js.length / 1024) + 'KB BARS=' + out.bars.USD.length);
console.log('真实基准: body=0.461 up=0.221 dn=0.239 gap≈0.5%');
currencies.forEach(function (c) {
  const s = stat[c];
  console.log('  ' + c + ' body=' + s.body + ' up=' + s.up + ' dn=' + s.dn + ' gap=' + s.gapRatio + '% doji=' + s.dojiRatio + '%');
});
const last = out.bars.USD.slice(-3);
last.forEach(function (b) {
  const amp = b[2] - b[3];
  console.log('  ' + b[0] + ' O=' + b[1] + ' H=' + b[2] + ' L=' + b[3] + ' C=' + b[4] +
    '  body%=' + (Math.abs(b[4] - b[1]) / amp * 100).toFixed(0));
});