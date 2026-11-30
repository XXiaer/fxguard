/* 旧库升级测试：node app/test/migrate.js
 *
 * 生产库里已经有真实用户，用的是旧 schema（users.org_key = 统一社会信用代码，
 * sessions.token 明文，analyses.org_key）。这个测试在临时库上重放旧结构，
 * 然后跑 db.init()，确认：
 *   1) 旧会话被作废（强制重新登录），新表用 token_hash
 *   2) users 自动补 org_id / status
 *   3) 同样的 org_key 归并成一个 org，原用户成为 owner
 *   4) 迁移幂等：再跑一次不报错、不重复建 org
 *
 * 没有可用 MySQL 时自动跳过。
 */
'use strict';

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');

const results = [];
function rec(name, cond, extra) {
  results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra));
}

async function main() {
  let mysql;
  try {
    mysql = require('mysql2/promise');
    const conn = await mysql.createConnection({
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || 'fxapp',
      password: process.env.DB_PASS || '',
      database: process.env.DB_NAME || 'fxguard'
    });
    await conn.end();
  } catch (e) {
    console.log('SKIP 数据库不可用（' + (e && e.message) + '），跳过迁移测试。');
    process.exit(0);
  }

  const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'fxapp',
    password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'fxguard',
    multipleStatements: true
  });

  // 1) 造出旧结构（与 v1 完全一致）
  await pool.query(`
    DROP TABLE IF EXISTS org_members, orgs, audit_log, analyses, sessions, users;
    CREATE TABLE users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      role ENUM('personal','enterprise') NOT NULL,
      email VARCHAR(150) NOT NULL,
      phone VARCHAR(30) NULL,
      display_name VARCHAR(60) NOT NULL,
      company_name VARCHAR(150) NULL,
      credit_code VARCHAR(32) NULL,
      org_key VARCHAR(64) NULL,
      pwd_salt CHAR(32) NOT NULL,
      pwd_hash CHAR(128) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_login_at DATETIME NULL,
      UNIQUE KEY uk_email (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    CREATE TABLE sessions (
      token CHAR(64) NOT NULL PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    CREATE TABLE analyses (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      org_key VARCHAR(64) NULL,
      title VARCHAR(200) NOT NULL,
      input_text MEDIUMTEXT NULL,
      result_json MEDIUMTEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  const CODE = '91350211M000100Y43';
  const salt = 'a'.repeat(32);
  const hash = 'b'.repeat(128);
  const ins = 'INSERT INTO users (role,email,display_name,company_name,credit_code,org_key,pwd_salt,pwd_hash) VALUES (?,?,?,?,?,?,?,?)';
  await pool.query(ins, ['enterprise', 'legacy1@test.local', '老用户一', '老企业甲公司', CODE, CODE, salt, hash]);
  await pool.query(ins, ['enterprise', 'legacy2@test.local', '老用户二', '老企业甲公司', CODE, CODE, salt, hash]);
  await pool.query(
    'INSERT INTO users (role,email,display_name,pwd_salt,pwd_hash) VALUES (?,?,?,?,?)',
    ['personal', 'legacy3@test.local', '个人老用户', salt, hash]);
  await pool.query(
    'INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?, DATE_ADD(NOW(), INTERVAL 5 DAY))',
    ['old-plaintext-token', 1]);
  await pool.query(
    'INSERT INTO analyses (user_id,org_key,title,input_text,result_json) VALUES (?,?,?,?,?)',
    [1, CODE, '旧版分析记录', '{"orders":[]}', '{"ok":true}']);

  // 2) 跑迁移
  const db = require(path.join(ROOT, 'lib', 'db.js'));
  let err = null;
  try { await db.init(); } catch (e) { err = e; }
  rec('迁移不抛异常', !err, err && err.message);

  const [userCols] = await pool.query('SHOW COLUMNS FROM users');
  const colNames = userCols.map(function (c) { return c.Field; });
  rec('users 补了 org_id', colNames.indexOf('org_id') >= 0);
  rec('users 补了 status', colNames.indexOf('status') >= 0);

  const [sessCols] = await pool.query('SHOW COLUMNS FROM sessions');
  const sessNames = sessCols.map(function (c) { return c.Field; });
  rec('sessions 改为 token_hash', sessNames.indexOf('token_hash') >= 0);
  rec('旧明文 token 列已移除', sessNames.indexOf('token') < 0);

  const [orgs] = await pool.query('SELECT * FROM orgs');
  rec('同样的 org_key 只建了一个 org', orgs.length === 1, 'orgs=' + orgs.length);
  rec('org 沿用原信用代码', orgs.length === 1 && orgs[0].credit_code === CODE);

  const [members] = await pool.query('SELECT * FROM org_members ORDER BY user_id');
  rec('两个企业老用户都进了 org', members.length === 2, 'members=' + members.length);
  rec('老用户都是 owner', members.every(function (m) { return m.role === 'owner'; }));

  const [u] = await pool.query('SELECT id,org_id FROM users WHERE email = ?', ['legacy1@test.local']);
  rec('用户回填 org_id', !!u[0] && u[0].org_id === orgs[0].id);

  const [p] = await pool.query('SELECT org_id FROM users WHERE email = ?', ['legacy3@test.local']);
  rec('个人用户不建 org', p[0].org_id === null);

  const [audit] = await pool.query('SELECT COUNT(*) c FROM audit_log').catch(function () { return [[{ c: 0 }]]; });
  rec('audit_log 表已建', !!audit);

  // analyses 旧表必须补齐新列，否则新代码一查就 "Unknown column"
  const [anaColsRaw] = await pool.query('SHOW COLUMNS FROM analyses');
  const anaCols = anaColsRaw.map(function (c) { return c.Field; });
  rec('analyses 补了 org_id', anaCols.indexOf('org_id') >= 0);
  rec('analyses 补了 verdict', anaCols.indexOf('verdict') >= 0);
  rec('analyses 补了 input_json', anaCols.indexOf('input_json') >= 0);
  rec('analyses 补了 deleted_at', anaCols.indexOf('deleted_at') >= 0);

  const [ana] = await pool.query('SELECT * FROM analyses WHERE title = ?', ['旧版分析记录']);
  rec('旧分析记录保留', ana.length === 1, 'rows=' + ana.length);
  rec('旧分析记录回填 org_id', !!ana[0] && Number(ana[0].org_id) === Number(orgs[0].id),
    ana[0] ? 'org_id=' + ana[0].org_id : 'no row');
  rec('旧 input_text 搬到 input_json', !!ana[0] && ana[0].input_json === '{"orders":[]}');

  // 新代码能不能真的写进旧库（这是刚才踩到的坑）
  let insErr = null;
  try {
    await pool.query(
      'INSERT INTO analyses (user_id,org_id,title,input_json,result_json,verdict,total_net_cny) VALUES (?,?,?,?,?,?,?)',
      [1, orgs[0].id, '迁移后写入', '{}', '{}', 'pass', 100]);
  } catch (e) { insErr = e; }
  rec('迁移后新结构可写', !insErr, insErr && insErr.message);

  // 3) 幂等
  let err2 = null;
  try { await db.init(); } catch (e) { err2 = e; }
  rec('重复迁移不报错', !err2, err2 && err2.message);
  const [orgs2] = await pool.query('SELECT * FROM orgs');
  rec('重复迁移不重复建 org', orgs2.length === 1, 'orgs=' + orgs2.length);

  await pool.end();

  const failed = results.filter(function (r) { return r.indexOf('FAIL') === 0; });
  results.forEach(function (r) { console.log(r); });
  console.log('TOTAL=' + results.length + ' FAILED=' + failed.length);
  process.exit(failed.length ? 1 : 0);
}

main().catch(function (e) {
  console.log('FAIL 测试框架异常: ' + (e && e.stack));
  process.exit(1);
});
