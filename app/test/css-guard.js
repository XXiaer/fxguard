/* CSS 契约：hidden 属性必须压过组件 display
 * node app/test/css-guard.js
 */
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');

let pass = 0, fail = 0;
function check(n, ok) { console.log((ok ? 'PASS ' : 'FAIL ') + n); ok ? pass++ : fail++; }

const rule = css.match(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important[^}]*\}/);
check('[hidden] rule with !important', !!rule);

const idxRule = rule ? css.indexOf(rule[0]) : -1;
const idxPanel = css.indexOf('.ai-panel {');
check('rule declared after .ai-panel', idxRule > idxPanel && idxPanel >= 0);
check('.ai-panel uses display:flex', /\.ai-panel\s*\{[^}]*display:\s*flex/.test(css));

['.live-toggle', '.fc-badge'].forEach(function (sel) {
  const re = new RegExp(sel.replace('.', '\\.') + '\\s*\\{[^}]*display:');
  check(sel + ' has display declared (would break hidden)', re.test(css));
});

console.log('TOTAL=' + (pass + fail) + ' FAILED=' + fail);
process.exit(fail ? 1 : 0);
