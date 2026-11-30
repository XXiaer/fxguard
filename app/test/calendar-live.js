const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'calendar.js'), 'utf8');

const els = {};
function mk(id) {
  return els[id] || (els[id] = { id, innerHTML: '', textContent: '', _l: {}, addEventListener(t, f) { this._l[t] = f; }, querySelectorAll() { return []; }, getAttribute() { return null; } });
}
const document = { getElementById: mk, querySelectorAll: () => [] };
const window = { document, location: { protocol: 'http:' } };
window.window = window;

const realFetch = global.fetch;
global.fetch = function (u, o) { return realFetch('http://localhost:5173' + u, o); };

new Function('window', 'document', 'location', 'fetch', src)(window, document, window.location, global.fetch);
window.initCalendar();

setTimeout(function () {
  const html = mk('calTable').innerHTML;
  let pass = 0, fail = 0;
  const check = (n, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + n); ok ? pass++ : fail++; };
  check('live source label', /ForexFactory/.test(mk('calSrc').textContent));
  check('live table rendered', html.indexOf('cal-row') >= 0 || html.indexOf('cal-empty') >= 0);
  check('not fallback', !/离线示例/.test(mk('calSrc').textContent));
  console.log('TODAY_ROWS=' + (html.match(/cal-row/g) || []).length);
  console.log('TOTAL=' + (pass + fail) + ' FAILED=' + fail);
  process.exit(fail ? 1 : 0);
}, 2500);
