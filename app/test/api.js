/* 接口集成测试：验证租户隔离与鉴权闭环
 *
 *   node app/test/api.js
 *
 * 需要可用的 MySQL（读 .env 或 DB_* 环境变量）。连不上时自动跳过并返回 0，
 * 这样本地没库也能跑；上线前请在服务器上跑一遍：
 *
 *   cd /opt/fxguard && node app/test/api.js
 *
 * 重点验证：
 *   1) 别人不能用同一信用代码注册进你的企业（旧版致命漏洞）
 *   2) 邀请码可以正常加入同一企业
 *   3) 同一企业成员可见、其他企业/个人不可见
 *   4) 未登录一律 401，坏 URL 不再崩进程
 *   5) 企业名下的分析记录带 verdict，个人看不到
 */
'use strict';

const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.COOKIE_INSECURE = '1'; // 测试走 http

const ROOT = path.join(__dirname, '..', '..');
const results = [];
let skipped = false;

function rec(name, cond, extra) {
  results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra));
}

/* 生成一个校验位正确的统一社会信用代码（GB 32100-2015） */
function makeCreditCode(seed) {
  const CH = '0123456789ABCDEFGHJKLMNPQRTUWXY';
  const W = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
  const base = '91' + String(seed).padStart(6, '0') + 'MA' + String(seed).padStart(5, '0') + 'X';
  const b17 = base.slice(0, 17).padEnd(17, 'A');
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += CH.indexOf(b17[i]) * W[i];
  return b17 + CH[(31 - (sum % 31)) % 31];
}

// 用 0 让系统分配端口：Windows 上 5400-5700 有一段被 Hyper-V 保留，写死会 EACCES
process.env.PORT = '0'; // 必须在 require server.js 之前设置（server 读 env）
let BASE = '';

function request(method, p, body, cookie) {
  return new Promise(function (resolve) {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (cookie) headers.Cookie = cookie;
    const req = http.request(BASE + p, { method: method, headers: headers }, function (res) {
      let buf = '';
      res.on('data', function (c) { buf += c; });
      res.on('end', function () {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({ status: res.statusCode, body: json, text: buf, cookies: setCookie, headers: res.headers });
      });
    });
    req.on('error', function (e) { resolve({ status: 0, error: e.message }); });
    if (data) req.write(data);
    req.end();
  });
}

function rawGet(p) {
  return new Promise(function (resolve) {
    const req = http.request(BASE + p, { method: 'GET' }, function (res) {
      let buf = '';
      res.on('data', function (c) { buf += c; });
      res.on('end', function () { resolve({ status: res.statusCode, text: buf }); });
    });
    req.on('error', function (e) { resolve({ status: 0, error: e.message }); });
    req.end();
  });
}

function sid(res) {
  const c = (res.cookies || []).find(function (x) { return x.indexOf('fxg_sid=') === 0; });
  return c ? c.split(';')[0] : '';
}

async function main() {
  // 先探一次库，连不上就跳过
  let db;
  try {
    db = require(path.join(ROOT, 'lib', 'db.js'));
    await db.pool.query('SELECT 1');
  } catch (e) {
    console.log('SKIP 数据库不可用（' + (e && e.message) + '），跳过接口集成测试。');
    console.log('     服务器上运行：cd /opt/fxguard && node app/test/api.js');
    process.exit(0);
  }

  const server = require(path.join(ROOT, 'server.js'));
  await server.start();
  // 等 listen 回调跑完，再取系统分配的实际端口
  await new Promise(function (r) { setTimeout(r, 400); });
  const addr = server.server.address();
  BASE = 'http://127.0.0.1:' + addr.port;

  const stamp = Date.now().toString().slice(-6);
  const codeA = makeCreditCode(stamp);
  const codeB = makeCreditCode(stamp.split('').reverse().join(''));
  const PW = 'FxGuard-2026!';

  try {
    /* ---- 1. 未登录 ---- */
    rec('未登录访问 /api/analyses → 401', (await request('GET', '/api/analyses')).status === 401);
    rec('未登录访问 /api/status → 401', (await request('GET', '/api/status')).status === 401);
    rec('/healthz 公开可用', (await rawGet('/healthz')).status === 200);

    /* ---- 2. 企业 A 注册成为 owner ---- */
    const regA = await request('POST', '/api/auth/register', {
      role: 'enterprise', email: 'a' + stamp + '@test.local', password: PW,
      companyName: '测试甲国际贸易有限公司', creditCode: codeA
    });
    rec('企业A注册成功', regA.status === 200 && regA.body && regA.body.ok, 'status=' + regA.status);
    rec('企业A注册后是 owner', !!(regA.body && regA.body.user && regA.body.user.org && regA.body.user.org.role === 'owner'),
      JSON.stringify(regA.body && regA.body.user && regA.body.user.org));
    const cookieA = sid(regA);

    /* ---- 3. 关键漏洞：用同一信用代码抢注 ---- */
    const steal = await request('POST', '/api/auth/register', {
      role: 'enterprise', email: 'evil' + stamp + '@test.local', password: PW,
      companyName: '冒充的公司', creditCode: codeA
    });
    rec('★ 同信用代码抢注被拒绝', steal.status === 409,
      'status=' + steal.status + ' body=' + (steal.body && steal.body.error));

    /* ---- 4. 邀请码加入 ---- */
    const orgA = await request('GET', '/api/org', null, cookieA);
    const invite = orgA.body && orgA.body.org && orgA.body.org.inviteCode;
    rec('owner 能拿到邀请码', !!(invite && invite.length >= 8), String(invite));

    const joinB = await request('POST', '/api/auth/register', {
      role: 'enterprise', email: 'b' + stamp + '@test.local', password: PW,
      companyName: '测试甲国际贸易有限公司', creditCode: codeA, inviteCode: invite
    });
    rec('凭邀请码加入同一企业', joinB.status === 200 && joinB.body.ok, 'status=' + joinB.status);
    rec('加入者是 member 不是 owner',
      !!(joinB.body && joinB.body.user && joinB.body.user.org && joinB.body.user.org.role === 'member'));
    const cookieB = sid(joinB);

    /* ---- 5. 另一家企业 C 与自己隔离 ---- */
    const regC = await request('POST', '/api/auth/register', {
      role: 'enterprise', email: 'c' + stamp + '@test.local', password: PW,
      companyName: '测试丙进出口有限公司', creditCode: codeB
    });
    const cookieC = sid(regC);
    rec('企业C注册成功且独立', regC.status === 200 && regC.body.user.org.id !== regA.body.user.org.id);

    /* ---- 6. 分析记录归属 ---- */
    const save = await request('POST', '/api/analyses', {
      title: '集成测试分析',
      verdict: 'pass',
      totalNetCny: 1234567.89,
      input: { orders: [{ orderId: 'X1', currency: 'USD', amount: 1000, direction: 'receivable', settleDate: '2027-01-01' }] },
      result: { ok: true }
    }, cookieA);
    rec('保存分析成功', save.status === 200 && save.body.ok, 'status=' + save.status);
    const anaId = save.body && save.body.id;

    const listA = await request('GET', '/api/analyses', null, cookieA);
    rec('A 能看到自己的记录', listA.body.items.some(function (x) { return x.id === anaId; }));

    const listB = await request('GET', '/api/analyses', null, cookieB);
    rec('同企业成员 B 可共享查看', listB.body.items.some(function (x) { return x.id === anaId; }));
    rec('共享范围标记为 enterprise', listB.body.scope === 'enterprise');

    const listC = await request('GET', '/api/analyses', null, cookieC);
    rec('★ 企业 C 看不到 A 的记录', !listC.body.items.some(function (x) { return x.id === anaId; }));

    const getC = await request('GET', '/api/analyses/' + anaId, null, cookieC);
    rec('★ 企业 C 直接按 ID 取也被拒', getC.status === 404, 'status=' + getC.status);

    /* ---- 7. 权限：只有管理员能移除成员 ---- */
    const delByB = await request('DELETE', '/api/org/members/' + regA.body.user.id, null, cookieB);
    rec('普通成员不能移除成员', delByB.status === 403, 'status=' + delByB.status);

    const rotateByB = await request('POST', '/api/org/invite', null, cookieB);
    rec('普通成员不能重发邀请码', rotateByB.status === 403, 'status=' + rotateByB.status);

    /* ---- 8. 个人账号看不到企业数据 ---- */
    const regP = await request('POST', '/api/auth/register', {
      role: 'personal', email: 'p' + stamp + '@test.local', password: PW, displayName: '个人用户'
    });
    const cookieP = sid(regP);
    const listP = await request('GET', '/api/analyses', null, cookieP);
    rec('个人账号记录为空且 scope=personal',
      listP.body.items.length === 0 && listP.body.scope === 'personal', JSON.stringify(listP.body.scope));

    /* ---- 9. 弱密码与坏信用代码被拒 ---- */
    const weak = await request('POST', '/api/auth/register', {
      role: 'personal', email: 'w' + stamp + '@test.local', password: '123456', displayName: '弱密码'
    });
    rec('弱密码注册被拒', weak.status === 400, 'status=' + weak.status);

    const badCode = await request('POST', '/api/auth/register', {
      role: 'enterprise', email: 'z' + stamp + '@test.local', password: PW,
      companyName: '坏码公司', creditCode: '91350211M000100Y44'
    });
    rec('错误信用代码被拒', badCode.status === 400, 'status=' + badCode.status);

    /* ---- 10. 崩溃与穿越 ---- */
    const bad = await rawGet('/%');
    rec('坏 URL 返回 400', bad.status === 400, 'status=' + bad.status);
    const alive = await rawGet('/healthz');
    rec('坏 URL 之后进程仍存活', alive.status === 200);
    const trav = await rawGet('/../package.json');
    rec('路径穿越未被直接读出', trav.text.indexOf('"name": "fxguard"') < 0);
    const loginPage = await rawGet('/login.html');
    rec('登录页可访问', loginPage.status === 200, 'status=' + loginPage.status);

    const hdr = await new Promise(function (resolve) {
      http.get(BASE + '/login.html', function (res) { resolve(res.headers); }).on('error', function () { resolve({}); });
    });
    rec('CSP 头存在', !!hdr['content-security-policy']);
    rec('nosniff 头存在', hdr['x-content-type-options'] === 'nosniff');
    rec('frame-ancestors 生效', String(hdr['content-security-policy'] || '').indexOf("frame-ancestors 'none'") >= 0);

  } catch (e) {
    rec('测试执行未抛异常', false, e && e.message);
  } finally {
    const failed = results.filter(function (r) { return r.indexOf('FAIL') === 0; });
    results.forEach(function (r) { console.log(r); });
    console.log('TOTAL=' + results.length + ' FAILED=' + failed.length);
    process.exit(failed.length ? 1 : 0);
  }
}

main();
