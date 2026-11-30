/* 免数据库预览模式（REQUIRE_DB=0）端到端测试
 * 验证：
 *   1. 数据库不可用但 REQUIRE_DB=0 时服务可正常启动
 *   2. GET / 直接返回 200 主页（不 302 到登录页）
 *   3. GET /api/auth/me 返回 guest: true
 *   4. GET /api/status、GET /api/analyses 返回 200
 *   5. POST /api/auth/login 返回 503（明确提示预览模式不支持账号）
 *   6. 路径穿越 GET /../package.json 仍返回 403
 */
'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

function req(port, method, urlPath) {
  return new Promise(function (resolve, reject) {
    const r = http.request({
      host: '127.0.0.1',
      port: port,
      path: urlPath,
      method: method
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { }
        resolve({ status: res.statusCode, headers: res.headers, text: text, json: json });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

async function main() {
  process.env.REQUIRE_DB = '0';
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_PORT = '1';
  process.env.PORT = '0';

  const srvMod = require(path.join(ROOT, 'server.js'));
  await srvMod.start();
  await new Promise(function (r) { setTimeout(r, 200); });
  const addr = srvMod.server.address();
  const port = addr && addr.port;
  assert(port > 0, '服务应监听有效随机端口');

  let passed = 0;
  let failed = 0;
  function check(name, cond, detail) {
    if (cond) {
      passed++;
      console.log('PASS ' + name);
    } else {
      failed++;
      console.error('FAIL ' + name + (detail ? ' :: ' + detail : ''));
    }
  }

  try {
    const home = await req(port, 'GET', '/');
    check('GET / 返回 200（不跳转登录页）', home.status === 200 && home.text.indexOf('FxGuard') >= 0, 'status=' + home.status);

    const me = await req(port, 'GET', '/api/auth/me');
    check('GET /api/auth/me 返回 guest=true', me.status === 200 && me.json && me.json.ok && me.json.user && me.json.user.guest === true);

    const status = await req(port, 'GET', '/api/status');
    check('GET /api/status 返回 200', status.status === 200 && status.json && typeof status.json.llm === 'boolean');

    const analyses = await req(port, 'GET', '/api/analyses');
    check('GET /api/analyses 返回空预览列表', analyses.status === 200 && analyses.json && analyses.json.preview === true && Array.isArray(analyses.json.items));

    const login = await req(port, 'POST', '/api/auth/login');
    check('POST /api/auth/login 返回 503', login.status === 503 && login.json && login.json.ok === false);

    const traversal = await req(port, 'GET', '/..%2fpackage.json');
    check('编码路径穿越返回 403', traversal.status === 403, 'status=' + traversal.status);

    const normTraversal = await req(port, 'GET', '/../package.json');
    check('规范化路径穿越不泄露源码', (normTraversal.status === 403 || normTraversal.status === 404) && normTraversal.text.indexOf('mysql2') < 0, 'status=' + normTraversal.status);
  } finally {
    srvMod.server.close();
    console.log('TOTAL=' + (passed + failed) + ' FAILED=' + failed);
    process.exit(failed ? 1 : 0);
  }
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
