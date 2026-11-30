const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'calendar.js'), 'utf8');

const els = {};
function mk(id) {
  return els[id] || (els[id] = {
    id, innerHTML: '', textContent: '', _l: {},
    addEventListener(t, fn) { this._l[t] = fn; },
    querySelectorAll() { return []; },
    getAttribute() { return null; }
  });
}
const document = {
  getElementById: mk,
  querySelectorAll: () => []
};
const window = { document, location: { protocol: 'file:' } };
window.window = window;
new Function('window', 'document', 'location', src)(window, document, window.location);

window.initCalendar();
const html = mk('calTable').innerHTML;
let pass = 0, fail = 0;
function check(name, ok) { console.log((ok ? 'PASS ' : 'FAIL ') + name); ok ? pass++ : fail++; }

check('calendar fallback rendered', html.indexOf('cal-row') >= 0);
check('calendar has stars', (html.match(/class="star/g) || []).length >= 6);
check('calendar has country chip', html.indexOf('class="cal-flag"') >= 0);
check('calendar marks offline sample', /离线示例/.test(mk('calSrc').textContent));
check('calendar note explains fallback', /示例/.test(mk('calNote').textContent));
check('calendar columns complete', ['公布值', '预测值', '前值'].every(h => html.indexOf(h) >= 0));
console.log('TOTAL=' + (pass + fail) + ' FAILED=' + fail);
process.exit(fail ? 1 : 0);
