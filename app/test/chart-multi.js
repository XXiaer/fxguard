/* 多币种图表渲染：node app/test/chart-multi.js */
const fs = require('fs');
const path = require('path');
const stats = { fillRect: 0, nanY: 0, lineTo: 0 };
function makeCtx() {
  const noop = function () {};
  return {
    setTransform: noop, clearRect: noop, beginPath: noop, closePath: noop,
    moveTo: function (x, y) { if (!isFinite(y)) stats.nanY++; },
    lineTo: function (x, y) { stats.lineTo++; if (!isFinite(y)) stats.nanY++; },
    fillRect: function () { stats.fillRect++; }, strokeRect: noop,
    stroke: noop, fill: noop, arc: noop, fillText: noop, save: noop, restore: noop,
    setLineDash: noop, measureText: () => ({ width: 20 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    set fillStyle(v) {}, set strokeStyle(v) {}, set lineWidth(v) {}, set font(v) {},
    set textAlign(v) {}, set globalAlpha(v) {}, set lineJoin(v) {}
  };
}
const ctx = makeCtx();
function makeEl(id) {
  const el = { id, hidden: false, innerHTML: '', textContent: '', className: '', style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    width: 0, height: 0, clientWidth: 820, clientHeight: 352, offsetWidth: 150,
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [],
    querySelector() { return makeEl('child'); }, closest() { return null; },
    getContext() { return ctx; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 820, height: 352 }; } };
  return el;
}
const els = {};
global.window = global;
global.document = { getElementById(id) { return els[id] || (els[id] = makeEl(id)); } };
global.devicePixelRatio = 1;
global.addEventListener = function () {};

const jsDir = path.join(__dirname, '..', 'js');
['fx-history.js', 'fx-ohlc.js', 'charts.js'].forEach(f => eval(fs.readFileSync(path.join(jsDir, f), 'utf8')));

const chart = new window.FXChart(makeEl('probe'));
chart.setData({ asOf: global.FX_OHLC.asOf, bars: global.FX_OHLC.bars, stats: global.FX_HISTORY.stats });
chart.setRange(63);

let pass = 0, fail = 0;
function check(n, ok) { console.log((ok ? 'PASS ' : 'FAIL ') + n); ok ? pass++ : fail++; }

const curs = Object.keys(global.FX_OHLC.bars);
curs.forEach(function (c) {
  const f0 = stats.fillRect, n0 = stats.nanY;
  chart.setCurrency(c);
  const drew = stats.fillRect - f0;
  check(c + ' bars=' + global.FX_OHLC.bars[c].length + ' drew=' + drew, drew > 20 && stats.nanY === n0);
});
check('currency count is 14', curs.length === 14);
check('all stats finite', curs.every(c => isFinite(global.FX_HISTORY.stats[c].last)));
console.log('TOTAL=' + (pass + fail) + ' FAILED=' + fail);
process.exit(fail ? 1 : 0);
