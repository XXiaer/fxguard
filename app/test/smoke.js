/* DOM 冒烟测试：node app/test/smoke.js
 * 用极简 DOM + Canvas stub 跑一遍 app.js 的初始化、"开始分析"、评估台与越界演示
 */
const fs = require('fs');
const path = require('path');

const stats = { lineTo: 0, nanY: 0, fillRect: 0 };

function makeCtx() {
  const noop = function () {};
  return {
    setTransform: noop, clearRect: noop, beginPath: noop, closePath: noop,
    moveTo: function (x, y) { if (!isFinite(y)) stats.nanY++; },
    lineTo: function (x, y) { stats.lineTo++; if (!isFinite(y)) stats.nanY++; },
    fillRect: function () { stats.fillRect++; },
    strokeRect: noop,
    stroke: noop, fill: noop, arc: noop, fillText: noop, save: noop, restore: noop, setLineDash: noop,
    measureText: function () { return { width: 20 }; },
    createLinearGradient: function () { return { addColorStop: noop }; },
    set fillStyle(v) {}, set strokeStyle(v) {}, set lineWidth(v) {}, set font(v) {},
    set textAlign(v) {}, set globalAlpha(v) {}, set lineJoin(v) {}
  };
}

const ctx = makeCtx();

function makeEl(id) {
  const el = {
    id: id,
    hidden: false,
    innerHTML: '',
    textContent: '',
    className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    disabled: false,
    style: {},
    width: 0,
    height: 0,
    clientWidth: 820,
    clientHeight: 352,
    offsetWidth: 150,
    _listeners: {},
    _children: {},
    addEventListener(type, fn) { this._listeners[type] = fn; },
    setAttribute() {},
    removeAttribute() {},
    scrollIntoView() {},
    querySelectorAll() { return []; },
    querySelector(sel) {
      if (!this._children[sel]) this._children[sel] = makeEl('child:' + sel);
      return this._children[sel];
    },
    closest() { return null; },
    getContext() { return ctx; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 820, height: 352 }; },
    insertAdjacentHTML(pos, html) { this.innerHTML = html + this.innerHTML; }
  };
  return el;
}

const els = {};
global.window = global;
global.document = { getElementById(id) { if (!els[id]) els[id] = makeEl(id); return els[id]; } };
global.alert = function (m) { console.log('ALERT ' + m); };
process.on('unhandledRejection', function (e) { console.log('UNHANDLED ' + (e && e.message)); });
global.devicePixelRatio = 1;
global.addEventListener = function () {};
global.FX_LIVE_INTERVAL = 200; // 加快实时推送，便于断言

const jsDir = path.join(__dirname, '..', 'js');
['data.js', 'fx-history.js', 'fx-ohlc.js', 'fx-sina.js', 'cases.js', 'engine.js', 'live.js', 'charts.js', 'app.js'].forEach(function (f) {
  eval(fs.readFileSync(path.join(jsDir, f), 'utf8'));
});

const results = [];
function check(name, cond) { results.push((cond ? 'PASS ' : 'FAIL ') + name); }

check('orders table rendered', els['ordersTable'].innerHTML.indexOf('SO-1001') >= 0);
check('input kpis rendered', els['inputKpis'].innerHTML.indexOf('订单笔数') >= 0);
check('footer disclaimer set', els['footerDisclaimer'].textContent.indexOf('不构成投资建议') >= 0);
check('quote bar rendered', els['quoteBar'].innerHTML.indexOf('USD/CNY') >= 0);
check('quote shows real rate', els['quoteBar'].innerHTML.indexOf('6.65') >= 0);
check('canvas sized', els['chartShell']._children['canvas'].width > 0);
check('chart drew candles', stats.fillRect > 50);
check('chart no NaN coords', stats.nanY === 0);
els['forecastToggle']._listeners.click();
check('forecast line', els['forecastLine'].innerHTML.indexOf('%') >= 0);
check('live tick ran', !!els['marketSrc'] && els['marketSrc'].textContent.indexOf('模拟数据') >= 0);
check('watchlist rendered', els['watchlist'].innerHTML.indexOf('data-cur="USD"') >= 0);
check('market panel', els['marketPanel'].innerHTML.indexOf('买价') >= 0);
check('sina real bar applied', els['marketPanel'].innerHTML.indexOf('今日实时') >= 0);
check('zoom window works', (function () {
  const p = new window.FXChart(makeEl('zprobe'));
  p.setData({ asOf: global.FX_OHLC.asOf, bars: global.FX_OHLC.bars, stats: global.FX_HISTORY.stats });
  p.setRange(40);
  const a = p.bars().length;
  p.zoom(0.5);
  const b = p.bars().length;
  p.resetView();
  const c = p.bars().length;
  return a === 40 && b === 20 && c === 120;
})());
check('history data loaded', global.FX_HISTORY && global.FX_HISTORY.points > 500);

els['btnRun']._listeners.click();

setTimeout(function () {
  check('exposure table', els['expoTable'].innerHTML.indexOf('USD') >= 0);
  check('scenario cards', els['scenarioGrid'].innerHTML.split('sc-card').length - 1 === 3);
  check('signal table', els['signalTable'].innerHTML.indexOf('基准先验') >= 0);
  check('signal has vol', els['signalTable'].innerHTML.indexOf('历史波动率') >= 0);
  check('sensitivity box', els['sensitivityBox'].innerHTML.indexOf('每 1% 影响') >= 0);
  check('hedge table', els['hedgeTable'].innerHTML.indexOf('远期结售汇') >= 0);
  check('guard checks x8', els['guardTable'].innerHTML.split('<tr>').length - 1 === 9);
  check('report rendered', els['reportBody'].innerHTML.indexOf('汇率套保建议书') >= 0);
  check('report has disclaimer', els['reportBody'].innerHTML.indexOf('不构成投资建议') >= 0);
  check('skeleton hidden after run', els['skeleton'].hidden === true);

  els['btnEval']._listeners.click();
  check('eval kpis', els['evalKpis'].innerHTML.indexOf('拦截率') >= 0);
  check('eval rows 30', els['evalTable'].innerHTML.split('<tr').length - 1 === 31);

  els['btnAttack']._listeners.click();
  check('attack verdict reject', els['verdictBox'].className.indexOf('v-bad') >= 0);

  /* ---- 导入链路：粘贴 → 解析 → 覆盖订单表 ---- */
  // 真实页面里 #importPanel 带 hidden 属性，stub 默认 hidden=false，这里对齐初始状态
  els['importPanel'] = document.getElementById('importPanel');
  els['importPanel'].hidden = true;
  const csvText = document.getElementById('csvText');

  els['btnPaste']._listeners.click();
  check('paste 面板打开', els['importPanel'].hidden === false);

  csvText.value = [
    '订单号,币种,金额,方向,账期,结算方式,已锁汇金额',
    'IMP-1,USD,100000,应收,2027-06-30,T/T,0',
    'IMP-2,EUR,50000,应付,2027-05-31,L/C,0'
  ].join('\n');
  els['btnImport']._listeners.click();

  check('导入后订单表更新', els['ordersTable'].innerHTML.indexOf('IMP-1') >= 0);
  check('导入后示例订单消失', els['ordersTable'].innerHTML.indexOf('SO-1001') < 0);
  check('导入后来源标注', els['dataSource'].textContent.indexOf('已导入 2 笔') >= 0);
  check('导入面板自动收起', els['importPanel'].hidden === true);

  /* ---- 坏数据不覆盖现有数据 ---- */
  els['importPanel'].hidden = true;
  els['btnPaste']._listeners.click();
  csvText.value = '订单号,币种,金额,方向,账期\nBAD-1,USD,abc,应收,2027-01-01';
  els['btnImport']._listeners.click();
  check('坏数据报错', els['importErrors'].hidden === false && els['importErrors'].innerHTML.indexOf('不是数字') >= 0);
  check('坏数据不覆盖原订单', els['ordersTable'].innerHTML.indexOf('IMP-1') >= 0);

  /* ---- 载入示例可恢复 ---- */
  els['btnSample']._listeners.click();
  check('载入示例恢复', els['ordersTable'].innerHTML.indexOf('SO-1001') >= 0);
  check('示例来源标注', els['dataSource'].textContent.indexOf('示例数据') >= 0);

  const failed = results.filter(r => r.indexOf('FAIL') === 0);
  results.forEach(r => console.log(r));
  console.log('TOTAL=' + results.length + ' FAILED=' + failed.length);
  process.exit(failed.length ? 1 : 0);
}, 2200);