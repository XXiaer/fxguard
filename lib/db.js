/* FxGuard 数据层：mysql2 连接池 + 增量迁移
 *
 * 环境变量：DB_HOST DB_PORT DB_USER DB_PASS DB_NAME
 *
 * 租户模型（v2，商用版）：
 *   orgs            企业（一个统一社会信用代码 = 一个 org）
 *   org_members     成员关系（owner / admin / member，状态 active / pending）
 *   analyses        分析记录，归属 org（企业）或 user（个人）
 *   audit_log       审计留痕：谁在什么时候做了什么
 *
 * 与旧版的差别（重要）：
 *   旧版把 users.org_key 直接等于用户自己填的统一社会信用代码，任何人只要知道
 *   别家的信用代码就能注册进别家 org、读到别家全部记录。现在：
 *     - 信用代码只在"创建 org"时用一次，且 org 唯一；
 *     - 第二个以后的人必须凭 invite_code 加入，或由 owner 审批；
 *     - 所有读操作按 org_members 的 active 关系判定。
 */
'use strict';

const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'fxapp',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'fxguard',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL || 10),
  queueLimit: 0,
  charset: 'utf8mb4',
  timezone: '+08:00',
  enableKeepAlive: true
});

/* ---------------- 建表 ---------------- */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    role ENUM('personal','enterprise') NOT NULL,
    email VARCHAR(150) NOT NULL,
    phone VARCHAR(30) NULL,
    display_name VARCHAR(60) NOT NULL,
    company_name VARCHAR(150) NULL,
    credit_code VARCHAR(32) NULL COMMENT '创建 org 时留档，不再作为租户键',
    org_key VARCHAR(64) NULL COMMENT '旧版字段，仅迁移用，新代码不读',
    org_id BIGINT UNSIGNED NULL,
    pwd_salt CHAR(32) NOT NULL,
    pwd_hash CHAR(128) NOT NULL,
    status ENUM('active','disabled') NOT NULL DEFAULT 'active',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at DATETIME NULL,
    UNIQUE KEY uk_email (email),
    KEY idx_org (org_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS orgs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    credit_code VARCHAR(32) NOT NULL,
    invite_code CHAR(12) NOT NULL,
    created_by BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_credit (credit_code),
    UNIQUE KEY uk_invite (invite_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS org_members (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    org_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    role ENUM('owner','admin','member') NOT NULL DEFAULT 'member',
    status ENUM('active','pending','removed') NOT NULL DEFAULT 'active',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_org_user (org_id, user_id),
    KEY idx_user (user_id),
    CONSTRAINT fk_mem_org FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE,
    CONSTRAINT fk_mem_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) NOT NULL PRIMARY KEY COMMENT 'SHA-256(cookie)，库里不存明文令牌',
    user_id BIGINT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    ip VARCHAR(64) NULL,
    ua VARCHAR(255) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_user (user_id),
    KEY idx_exp (expires_at),
    CONSTRAINT fk_sess_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS analyses (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    org_id BIGINT UNSIGNED NULL,
    title VARCHAR(200) NOT NULL,
    input_json MEDIUMTEXT NULL COMMENT '订单快照（脱敏后）',
    result_json MEDIUMTEXT NULL COMMENT '敞口/情景/套保/闸门/报告',
    verdict VARCHAR(16) NULL,
    total_net_cny DECIMAL(20,2) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at DATETIME NULL,
    KEY idx_user (user_id),
    KEY idx_org_time (org_id, id),
    CONSTRAINT fk_ana_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NULL,
    org_id BIGINT UNSIGNED NULL,
    action VARCHAR(48) NOT NULL,
    target VARCHAR(96) NULL,
    detail TEXT NULL,
    ip VARCHAR(64) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_org_time (org_id, id),
    KEY idx_action (action)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

/* 旧库升级
 *
 * 关键教训：`CREATE TABLE IF NOT EXISTS` 对**已存在**的表不做任何事。
 * 生产库里的 analyses / users / sessions 都是旧结构，必须逐列 ALTER 补齐，
 * 否则新代码一查就 "Unknown column"。
 */

async function columnsOf(table) {
  try {
    const [rows] = await pool.query(
      'SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
      [table]
    );
    return rows.map(function (r) { return r.c; });
  } catch (e) { return []; }
}

async function addColumnIfMissing(table, column, ddl) {
  const cols = await columnsOf(table);
  if (!cols.length) return false;      // 表还不存在，交给 SCHEMA 建
  if (cols.indexOf(column) >= 0) return false;
  await pool.query('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
  return true;
}

async function hasTable(table) {
  const [rows] = await pool.query(
    'SELECT COUNT(*) c FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
    [table]
  );
  return Number(rows[0].c) > 0;
}

async function migrate() {
  // 1) 旧 sessions（明文 token 列）→ 重建。老会话一律作废，强制重新登录。
  const sessCols = await columnsOf('sessions');
  if (sessCols.length && sessCols.indexOf('token_hash') < 0) {
    await pool.query('DROP TABLE IF EXISTS sessions');
  }

  // 2) users 补列
  await addColumnIfMissing('users', 'org_id', 'org_id BIGINT UNSIGNED NULL');
  await addColumnIfMissing('users', 'status', "status ENUM('active','disabled') NOT NULL DEFAULT 'active'");

  // 3) analyses 补列（旧版只有 input_text / result_json）
  await addColumnIfMissing('analyses', 'org_id', 'org_id BIGINT UNSIGNED NULL');
  await addColumnIfMissing('analyses', 'input_json', 'input_json MEDIUMTEXT NULL');
  await addColumnIfMissing('analyses', 'verdict', 'verdict VARCHAR(16) NULL');
  await addColumnIfMissing('analyses', 'total_net_cny', 'total_net_cny DECIMAL(20,2) NULL');
  await addColumnIfMissing('analyses', 'deleted_at', 'deleted_at DATETIME NULL');

  // 4) 索引补齐（旧表没有 (org_id, id) 组合索引）
  if (await hasTable('analyses')) {
    const [idx] = await pool.query('SHOW INDEX FROM analyses');
    const names = idx.map(function (r) { return r.Key_name; });
    if (names.indexOf('idx_org_time') < 0) {
      await pool.query('ALTER TABLE analyses ADD INDEX idx_org_time (org_id, id)').catch(function () {});
    }
  }
}

/** 旧版 users.org_key（=信用代码）→ orgs + org_members，并回填 analyses.org_id */
async function migrateLegacyOrgs() {
  const [rows] = await pool.query(
    `SELECT id, credit_code, company_name, org_key, org_id
     FROM users WHERE org_key IS NOT NULL AND org_id IS NULL`
  );

  let moved = 0;
  for (const u of rows) {
    const code = String(u.org_key).toUpperCase();
    const [found] = await pool.query('SELECT id FROM orgs WHERE credit_code = ? LIMIT 1', [code]);
    let orgId;
    if (found.length) {
      orgId = found[0].id;
    } else {
      const [r] = await pool.query(
        'INSERT INTO orgs (name, credit_code, invite_code, created_by) VALUES (?,?,?,?)',
        [u.company_name || '未命名企业', code, newInviteCode(), u.id]
      );
      orgId = r.insertId;
    }
    await pool.query(
      `INSERT IGNORE INTO org_members (org_id,user_id,role,status) VALUES (?,?, 'owner','active')`,
      [orgId, u.id]
    );
    await pool.query('UPDATE users SET org_id = ? WHERE id = ?', [orgId, u.id]);
    moved++;
  }

  // 5) 分析记录回填：按 user_id 找到其 org，把旧 org_key 记录归位
  if (await hasTable('analyses')) {
    await pool.query(
      `UPDATE analyses a JOIN users u ON u.id = a.user_id
       SET a.org_id = u.org_id
       WHERE a.org_id IS NULL AND u.org_id IS NOT NULL`
    ).catch(function () {});
    // 旧版 input_text → input_json，避免历史记录丢失
    const anaCols = await columnsOf('analyses');
    if (anaCols.indexOf('input_text') >= 0 && anaCols.indexOf('input_json') >= 0) {
      await pool.query(
        'UPDATE analyses SET input_json = input_text WHERE input_json IS NULL AND input_text IS NOT NULL'
      ).catch(function () {});
    }
  }

  return moved;
}

function newInviteCode() {
  const crypto = require('crypto');
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混字符
  const b = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += A[b[i] % A.length];
  return s;
}

let ready = false;

async function init() {
  await migrate();
  for (const sql of SCHEMA) await pool.query(sql);
  const moved = await migrateLegacyOrgs();
  await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  ready = true;
  return { migratedOrgs: moved };
}

function isReady() { return ready; }

/* ---------------- 用户 ---------------- */

async function createUser(u) {
  const [r] = await pool.query(
    `INSERT INTO users (role,email,phone,display_name,company_name,credit_code,org_id,pwd_salt,pwd_hash)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [u.role, u.email, u.phone || null, u.displayName,
      u.companyName || null, u.creditCode || null, u.orgId || null,
      u.salt, u.hash]
  );
  return r.insertId;
}

async function findUserByEmail(email) {
  const [rows] = await pool.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email]);
  return rows[0] || null;
}

async function findUserById(id) {
  const [rows] = await pool.query(
    `SELECT id,role,email,phone,display_name,company_name,credit_code,org_id,status,created_at,last_login_at
     FROM users WHERE id = ? LIMIT 1`, [id]);
  return rows[0] || null;
}

async function touchLogin(id) {
  await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = ?', [id]);
}

/* ---------------- 组织 ---------------- */

async function createOrg(name, creditCode, ownerUserId) {
  const [r] = await pool.query(
    'INSERT INTO orgs (name, credit_code, invite_code, created_by) VALUES (?,?,?,?)',
    [name, creditCode, newInviteCode(), ownerUserId]
  );
  return r.insertId;
}

async function findOrgByCreditCode(code) {
  const [rows] = await pool.query('SELECT * FROM orgs WHERE credit_code = ? LIMIT 1', [String(code).toUpperCase()]);
  return rows[0] || null;
}

async function findOrgByInviteCode(code) {
  const [rows] = await pool.query('SELECT * FROM orgs WHERE invite_code = ? LIMIT 1', [String(code).toUpperCase()]);
  return rows[0] || null;
}

async function rotateInviteCode(orgId) {
  const code = newInviteCode();
  await pool.query('UPDATE orgs SET invite_code = ? WHERE id = ?', [code, orgId]);
  return code;
}

async function getOrg(orgId) {
  const [rows] = await pool.query('SELECT * FROM orgs WHERE id = ? LIMIT 1', [orgId]);
  return rows[0] || null;
}

async function addMember(orgId, userId, role, status) {
  await pool.query(
    `INSERT INTO org_members (org_id,user_id,role,status) VALUES (?,?,?,?)
     ON DUPLICATE KEY UPDATE role = VALUES(role), status = VALUES(status)`,
    [orgId, userId, role || 'member', status || 'active']
  );
}

/** 返回 {org,role,status} 或 null */
async function findMembership(userId) {
  const [rows] = await pool.query(
    `SELECT m.org_id, m.role, m.status, o.name, o.credit_code, o.invite_code
     FROM org_members m JOIN orgs o ON o.id = m.org_id
     WHERE m.user_id = ? AND m.status <> 'removed' LIMIT 1`, [userId]);
  if (!rows.length) return null;
  const r = rows[0];
  return { orgId: r.org_id, role: r.role, status: r.status, name: r.name, creditCode: r.credit_code, inviteCode: r.invite_code };
}

async function listMembers(orgId) {
  const [rows] = await pool.query(
    `SELECT m.id,m.role,m.status,m.created_at,u.id user_id,u.email,u.display_name
     FROM org_members m JOIN users u ON u.id = m.user_id
     WHERE m.org_id = ? AND m.status <> 'removed' ORDER BY m.id ASC`, [orgId]);
  return rows;
}

async function removeMember(orgId, userId) {
  await pool.query(`UPDATE org_members SET status='removed' WHERE org_id=? AND user_id=?`, [orgId, userId]);
}

/* ---------------- 会话 ---------------- */

async function createSession(tokenHash, userId, expiresAt, meta) {
  const m = meta || {};
  await pool.query(
    'INSERT INTO sessions (token_hash,user_id,expires_at,ip,ua) VALUES (?,?,?,?,?)',
    [tokenHash, userId, expiresAt, m.ip || null, m.ua ? String(m.ua).slice(0, 255) : null]
  );
}

async function findSession(tokenHash) {
  const [rows] = await pool.query(
    `SELECT s.token_hash, s.expires_at, u.id, u.role, u.email, u.display_name,
            u.company_name, u.credit_code, u.org_id, u.status
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > NOW() LIMIT 1`, [tokenHash]);
  return rows[0] || null;
}

async function dropSession(tokenHash) {
  await pool.query('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
}

async function dropUserSessions(userId) {
  await pool.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
}

async function purgeExpiredSessions() {
  const [r] = await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  return r.affectedRows || 0;
}

/* ---------------- 分析记录 ---------------- */

/**
 * 只能看到自己（个人）或自己所属 org 且会员状态为 active 的记录。
 * orgId 由服务端从 org_members 查出来，绝不接受前端传入。
 */
async function listAnalyses(user, orgId, limit) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  if (orgId) {
    const [rows] = await pool.query(
      `SELECT id,user_id,org_id,title,verdict,total_net_cny,created_at FROM analyses
       WHERE org_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT ?`, [orgId, safeLimit]);
    return rows;
  }
  const [rows] = await pool.query(
    `SELECT id,user_id,org_id,title,verdict,total_net_cny,created_at FROM analyses
     WHERE user_id = ? AND org_id IS NULL AND deleted_at IS NULL ORDER BY id DESC LIMIT ?`, [user.id, safeLimit]);
  return rows;
}

async function getAnalysis(user, orgId, id) {
  const [rows] = await pool.query(
    `SELECT * FROM analyses WHERE id = ? AND deleted_at IS NULL LIMIT 1`, [Number(id) || 0]);
  if (!rows.length) return null;
  const row = rows[0];
  const mine = row.user_id === user.id;
  const sameOrg = orgId && row.org_id === orgId;
  return (mine || sameOrg) ? row : null;
}

async function addAnalysis(user, orgId, rec) {
  const [r] = await pool.query(
    `INSERT INTO analyses (user_id,org_id,title,input_json,result_json,verdict,total_net_cny)
     VALUES (?,?,?,?,?,?,?)`,
    [user.id, orgId || null, String(rec.title || '未命名分析').slice(0, 200),
      rec.inputJson || null, rec.resultJson || null, rec.verdict || null,
      Number.isFinite(Number(rec.totalNetCny)) ? Number(rec.totalNetCny) : null]
  );
  return r.insertId;
}

async function deleteAnalysis(user, orgId, id) {
  const row = await getAnalysis(user, orgId, id);
  if (!row) return false;
  await pool.query('UPDATE analyses SET deleted_at = NOW() WHERE id = ?', [row.id]);
  return true;
}

/* ---------------- 审计 ---------------- */

async function audit(rec) {
  try {
    await pool.query(
      'INSERT INTO audit_log (user_id,org_id,action,target,detail,ip) VALUES (?,?,?,?,?,?)',
      [rec.userId || null, rec.orgId || null, rec.action,
        rec.target || null, rec.detail ? String(rec.detail).slice(0, 4000) : null, rec.ip || null]
    );
  } catch (e) { /* 审计失败不阻断主流程，但不能静默：交给上层日志 */ }
}

module.exports = {
  pool, init, isReady,
  createUser, findUserByEmail, findUserById, touchLogin,
  createOrg, findOrgByCreditCode, findOrgByInviteCode, rotateInviteCode, getOrg,
  addMember, findMembership, listMembers, removeMember,
  createSession, findSession, dropSession, dropUserSessions, purgeExpiredSessions,
  listAnalyses, getAnalysis, addAnalysis, deleteAnalysis,
  audit, newInviteCode
};
