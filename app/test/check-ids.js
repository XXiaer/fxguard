/* 静态检查：HTML 中的 id 是否覆盖 app.js 引用的所有元素 */
const fs = require('fs');
const path = require('path');
const base = path.join(__dirname, '..');

const html = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
const ids = new Set();
const idRe = /id="([^"]+)"/g;
let m;
while ((m = idRe.exec(html))) ids.add(m[1]);

const js = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
const parts = js.split("$('");
const used = new Set();
for (let i = 1; i < parts.length; i++) {
  const end = parts[i].indexOf("'");
  if (end > 0) used.add(parts[i].slice(0, end));
}

const missing = [...used].filter(x => !ids.has(x));
console.log('IDS_IN_HTML=' + ids.size);
console.log('REFERENCED=' + used.size);
console.log('MISSING=' + (missing.length ? missing.join(',') : 'none'));

// 同时检查 index.html 引用的脚本与样式文件是否存在
const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(x => x[1]).filter(x => x.endsWith('.js') || x.endsWith('.css'));
assets.forEach(a => {
  const p = path.join(base, a);
  console.log((fs.existsSync(p) ? 'ASSET_OK ' : 'ASSET_MISSING ') + a);
});
process.exit(missing.length ? 1 : 0);