/* 下载真实 USDCNH 小时数据并聚合为日线：node tools/fetch-cnh.js
 * 来源：Yuan-Public-Data（y.ntnl.io，公开免费）
 * 用途：从真实市场数据中拟合 K 线形态参数，供 build-ohlc.js 使用
 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0';
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'samples', 'usdcnh-daily.json');

async function get(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(url + ' => ' + r.status);
  return r.text();
}

async function main() {
  const index = await get('https://y.ntnl.io/Yuan-Public-Data/index');
  const files = index.split('\n').map(s => s.trim())
    .filter(l => /OHLC\/USDCNH\/PT1H\//.test(l));
  console.log('H1_FILES=' + files.length);

  const rows = [];
  for (const f of files) {
    const csv = await get('https://y.ntnl.io/Yuan-Public-Data/' + f);
    const lines = csv.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const p = lines[i].split(',');
      if (p.length < 6) continue;
      rows.push({
        t: p[0], o: +p[1], h: +p[2], l: +p[3], c: +p[4]
      });
    }
    console.log('  ' + f.split('/').slice(-1)[0] + ' rows=' + lines.length);
  }

  rows.sort((a, b) => a.t < b.t ? -1 : 1);
  console.log('TOTAL_H1=' + rows.length + ' ' + rows[0].t + ' ~ ' + rows[rows.length - 1].t);

  // 按 UTC 日期聚合
  const map = new Map();
  for (const r of rows) {
    const d = r.t.slice(0, 10);
    const cur = map.get(d);
    if (!cur) map.set(d, { t: d, o: r.o, h: r.h, l: r.l, c: r.c, n: 1 });
    else {
      cur.h = Math.max(cur.h, r.h);
      cur.l = Math.min(cur.l, r.l);
      cur.c = r.c;
      cur.n++;
    }
  }
  const daily = [...map.values()].sort((a, b) => a.t < b.t ? -1 : 1);

  // 拟合形态参数
  const gaps = [], wickUp = [], wickDn = [], bodyRatio = [];
  const rets = [];
  for (let i = 1; i < daily.length; i++) {
    const b = daily[i], p = daily[i - 1];
    const sigma = Math.abs(b.c - p.c) / p.c;
    const gap = Math.abs(b.o - p.c) / p.c;
    if (sigma > 1e-6) gaps.push(gap / sigma);
    const body = Math.abs(b.c - b.o);
    const amp = b.h - b.l || 1;
    wickUp.push((b.h - Math.max(b.o, b.c)) / amp);
    wickDn.push((Math.min(b.o, b.c) - b.l) / amp);
    bodyRatio.push(body / amp);
    rets.push(Math.log(b.c / p.c));
  }

  function quantile(arr, q) {
    const s = arr.slice().sort((a, b) => a - b);
    return +s[Math.floor((s.length - 1) * q)].toFixed(4);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1));

  const params = {
    source: 'Yuan-Public-Data USDCNH H1 aggregated to daily',
    range: daily[0].t + ' ~ ' + daily[daily.length - 1].t,
    days: daily.length,
    dailySigma: +(sd * 100).toFixed(4),
    gapRatio_q50: quantile(gaps, 0.5),
    gapRatio_q75: quantile(gaps, 0.75),
    gapRatio_q90: quantile(gaps, 0.9),
    upperWick_q50: quantile(wickUp, 0.5),
    lowerWick_q50: quantile(wickDn, 0.5),
    bodyRatio_q50: quantile(bodyRatio, 0.5),
    bodyRatio_q25: quantile(bodyRatio, 0.25)
  };

  fs.writeFileSync(OUT, JSON.stringify({ params, daily }, null, 0), 'utf8');
  console.log('OUT=' + OUT);
  console.log('PARAMS ' + JSON.stringify(params));
}

main().catch(function (e) { console.error('FAIL ' + e.message); process.exit(1); });