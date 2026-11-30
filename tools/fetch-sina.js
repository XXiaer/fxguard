/* 拉取新浪财经外汇实时快照：node tools/fetch-sina.js
 * 说明：新浪提供当日真实的 开/高/低/现价/昨收 快照，但**不提供历史序列**。
 *      历史日线仍以 ECB 收盘为准，本脚本只补"最新一根"的真实开高低。
 * 输出：app/js/fx-sina.js
 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const SYMBOLS = {
  USD: 'fx_susdcny', EUR: 'fx_seurcny', JPY: 'fx_sjpycny', GBP: 'fx_sgbpcny',
  AUD: 'fx_saudcny', CAD: 'fx_scadcny', CHF: 'fx_schfcny', NZD: 'fx_snzdcny',
  HKD: 'fx_shkdcny', SGD: 'fx_ssgdcny', BRL: 'fx_sbrlcny', THB: 'fx_sthbcny',
  KRW: 'fx_skrwcny', ZAR: 'fx_szarcny'
};
// 低面值货币按 100 单位报价，与 fx-history 保持一致
const SCALE = { JPY: 100, KRW: 100 };

async function main() {
  const list = Object.values(SYMBOLS).join(',');
  const res = await fetch('https://hq.sinajs.cn/list=' + list, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  // 名称是 GBK，这里只取数字字段，用 latin1 解码避免乱码干扰
  const text = buf.toString('latin1');

  const quotes = {};
  const re = /hq_str_(fx_s\w+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const sym = m[1];
    const cur = Object.keys(SYMBOLS).find(function (k) { return SYMBOLS[k] === sym; });
    const f = m[2].split(',');
    if (f.length < 9) continue;
    const k = SCALE[cur] || 1;
    const bid = Number(f[1]) * k;
    const ask = Number(f[2]) * k;
    const prev = Number(f[3]) * k;
    const open = Number(f[5]) * k;
    const high = Number(f[6]) * k;
    const low = Number(f[7]) * k;
    const last = Number(f[8]) * k;
    if (!(last > 0)) continue;
    quotes[cur] = {
      time: f[0],
      bid: bid, ask: ask,
      open: open, high: high, low: low,
      prevClose: prev, last: last
    };
  }

  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const out = { source: 'Sina FX snapshot', fetchedAt: new Date().toISOString(), asOf: today, quotes: quotes };

  const js = '/* 自动生成：tools/fetch-sina.js ｜ 新浪外汇当日快照（真实开高低现价） */\n' +
    '(function (global) {\n  global.FX_SINA = ' + JSON.stringify(out) + ';\n})(window);\n';
  const p = path.join(__dirname, '..', 'app', 'js', 'fx-sina.js');
  fs.writeFileSync(p, js, 'utf8');

  console.log('OUT=' + p + ' asOf=' + today + ' symbols=' + Object.keys(quotes).join(','));
  Object.keys(quotes).forEach(function (k) {
    const q = quotes[k];
    console.log('  ' + k + ' O=' + q.open + ' H=' + q.high + ' L=' + q.low + ' C=' + q.last + ' prev=' + q.prevClose);
  });
}

main().catch(function (e) { console.error('FAIL ' + e.message); process.exit(1); });