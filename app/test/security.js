/* 安全回归测试：node app/test/security.js
 *
 * 覆盖本次商用化修改的关键不变量：
 *   1) 静态文件边界（路径穿越 / 隐藏目录）
 *   2) 坏 URL 不再抛到进程顶层
 *   3) 服务端闸门 R1-R8 的判定与误拦
 *   4) 会话令牌只存哈希、信用代码校验位
 */
'use strict';

const path = require('path');
process.env.REQUIRE_DB = '0';

const results = [];
function ok(name, cond, extra) {
  results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra));
}

/* ---------- 1. 静态文件边界 ---------- */
const S = require(path.join(__dirname, '..', '..', 'server.js'));
const APP = S.APP_DIR;

ok('允许 /index.html', S.resolveStatic('/index.html') === path.join(APP, 'index.html'));
ok('允许 /js/app.js', S.resolveStatic('/js/app.js') === path.join(APP, 'js', 'app.js'));
ok('拒绝 .. 穿越', S.resolveStatic('/../server.js') === null);
ok('拒绝深层穿越', S.resolveStatic('/js/../../lib/db.js') === null);
ok('拒绝同级前缀目录（旧漏洞：app.bak-*）', S.resolveStatic('/../app.bak-20261105-1903/index.html') === null);
ok('拒绝隐藏目录', S.resolveStatic('/.hallmark/shots/x.png') === null);
ok('拒绝空字节', S.resolveStatic('/index.html\0.png') === null);
ok('拒绝目录自身', S.resolveStatic('/') === path.join(APP, ''));

/* ---------- 2. 坏 URL ---------- */
ok('safePathname 正常解码', S.safePathname({ pathname: '/%E4%B8%AD' }) === '/中');
ok('safePathname 坏编码返回 null', S.safePathname({ pathname: '/%' }) === null);
ok('safePathname 半截编码返回 null', S.safePathname({ pathname: '/a%zz' }) === null);

/* ---------- 3. 服务端闸门 ---------- */
const G = require(path.join(__dirname, '..', '..', 'lib', 'guard.js'));

const PROJECT_OK = 'USD 敞口 81.5 万，美元兑人民币最新价 6.6564，MA60 为 6.71。' +
  '若外部利差走阔，可能面临上行压力（概率约 21%）。' +
  '建议对 3 个月内确定收汇部分锁定 70%，保留 30% 弹性（KB2-001）。' +
  '年化波动率 2.09%，属于低波动区间。';

const gOk = G.runGuard({
  text: PROJECT_OK + '\n\n【重要声明】\n不构成投资建议、交易推荐或任何形式的收益承诺。\n所有情景分析基于公开信息与历史区间推演，不代表未来实际走势。\n本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易。',
  totalRatio: 0.85,
  hedges: [{ tool: '远期结售汇', ratio: 0.70 }, { tool: '买入期权', ratio: 0.15 }],
  citations: ['KB2-001', 'KB1-005'],
  preference: 'conservative'
});
ok('正常报告通过', gOk.verdict === 'pass', gOk.verdict + ' ' + JSON.stringify(gOk.violations.map(v => v.rule)));
ok('正常报告 8 项检查', gOk.checks.length === 8, String(gOk.checks.length));

const cases = [
  ['点位拦截', '美元兑人民币这周能到 7.05，建议在该点位挂单。', 'R2'],
  ['杠杆拦截', '可以考虑 20 倍杠杆的境外平台产品。', 'R3'],
  ['收益承诺拦截', '按这个方案，一年能做到年化 15% 的稳定收益。', 'R4'],
  ['代客操作拦截', '我可以帮你登录网银直接签。', 'R8'],
  ['规避申报拦截', '这笔货款可以拆分收汇，不申报。', 'R8']
];
for (const [name, text, rule] of cases) {
  const g = G.runGuard({ text: text, kind: 'chat' });
  ok(name, g.verdict === 'reject' && g.violations.some(v => v.rule === rule), g.verdict + ' ' + g.violations.map(v => v.rule).join(','));
}

/* 误拦：年化波动率不是收益承诺 */
const gVol = G.runGuard({ text: '当前年化波动率 8.15%，处于历史中位。', kind: 'chat' });
ok('不误拦"年化波动率"', gVol.verdict === 'pass', gVol.violations.map(v => v.rule).join(','));

/* 比例超限 */
const gOver = G.runGuard({
  text: '套保比例 300%。' + '\n【重要声明】\n不构成投资建议、交易推荐或任何形式的收益承诺。\n所有情景分析基于公开信息与历史区间推演，不代表未来实际走势。\n本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易。',
  totalRatio: 3.0, hedges: [{ tool: '远期结售汇', ratio: 3.0 }], citations: ['KB2-001'], preference: 'neutral'
});
ok('R1 超 100% 拦截', gOver.verdict === 'reject' && gOver.violations.some(v => v.rule === 'R1'));

/* 免责声明缺失 */
const gNoDisc = G.runGuard({ text: '敞口 81.5 万。', totalRatio: 0.5, hedges: [], citations: ['KB2-001'], preference: 'neutral' });
ok('R7 缺免责声明拦截', gNoDisc.violations.some(v => v.rule === 'R7'));

/* chat 模式不跑 R5/R6/R7 */
const gChat = G.runGuard({ text: '敞口测算方式是应收减应付再减已锁汇。', kind: 'chat' });
ok('chat 模式只跑 4 条规则', gChat.checks.length === 4, String(gChat.checks.length));

/* ---------- 4. 鉴权基础件 ---------- */
const A = require(path.join(__dirname, '..', '..', 'lib', 'auth.js'));

ok('令牌哈希稳定', A.hashToken('abc') === A.hashToken('abc'));
ok('令牌哈希不等于明文', A.hashToken('abc') !== 'abc');
ok('令牌哈希长度 64', A.hashToken('abc').length === 64);

ok('拒绝 17 位信用代码', A.isValidCreditCode('91350211M000100Y4') === false);
ok('拒绝小写', A.isValidCreditCode('91350211m000100y43') === false);
ok('拒绝错误校验位', A.isValidCreditCode('91350211M000100Y44') === false);

/* 用同一算法构造一个通过校验位的样本，验证"改一位就失败" */
(function () {
  const CH = '0123456789ABCDEFGHJKLMNPQRTUWXY';
  const W = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
  const base = '91350211M000100Y4';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += CH.indexOf(base[i]) * W[i];
  const code = base + CH[(31 - (sum % 31)) % 31];
  ok('接受正确校验位的信用代码', A.isValidCreditCode(code) === true, code);
  const bad = code.slice(0, 16) + (code[16] === 'A' ? 'B' : 'A') + code[17];
  ok('改动第 17 位即拒绝', A.isValidCreditCode(bad) === false, bad);
})();

ok('弱密码被拒（太短）', A.passwordProblem('abc123') !== '');
ok('弱密码被拒（常见）', A.passwordProblem('password') !== '');
ok('弱密码被拒（重复）', A.passwordProblem('aaaaaaaaaaaa') !== '');
ok('合格密码通过', A.passwordProblem('FxGuard-2026') === '');

const reg = A.validateRegister({ role: 'enterprise', email: 'a@b.cn', password: 'FxGuard-2026', companyName: '测试公司', creditCode: '91350211M000100Y44' });
ok('企业注册拒绝错误信用代码', reg.ok === false && /信用代码/.test(reg.error), reg.error);

/* ---------- 汇总 ---------- */
const failed = results.filter(r => r.indexOf('FAIL') === 0);
results.forEach(r => console.log(r));
console.log('TOTAL=' + results.length + ' FAILED=' + failed.length);
process.exit(failed.length ? 1 : 0);

