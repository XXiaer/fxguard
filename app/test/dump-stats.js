global.window = global;
require('../js/fx-history.js');
require('../js/fx-ohlc.js');
const H = global.FX_HISTORY, O = global.FX_OHLC;
console.log('CURS=' + H.currencies.join(','));
console.log('POINTS=' + H.points + ' ASOF=' + H.asOf);
console.log('OHLC_CURS=' + Object.keys(O.bars).join(','));
for (const c of H.currencies) {
  const s = H.stats[c];
  const nb = (O.bars[c] || []).length;
  console.log(c + ' last=' + s.last + ' vol=' + s.volAnnual + ' bars=' + nb + ' ma20=' + s.ma20 + ' ma60=' + s.ma60);
}
const bad = H.currencies.filter(c => !isFinite(H.stats[c].last) || !isFinite(H.stats[c].volAnnual));
console.log('BAD=' + (bad.join(',') || 'none'));
