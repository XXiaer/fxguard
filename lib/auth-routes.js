/* FxGuard 鉴权与数据接口
 *
 * 安全要点（对比旧版）：
 *  1. 企业租户不再由"用户自填信用代码"直接决定；新企业首次注册即成为 owner，
 *     之后加入必须凭 invite_code，或由 owner 审批。杜绝"填别家代码看别家数据"。
 *  2. 会话令牌只存哈希；退出/改密可吊销。
 *  3. 登录失败按 IP 与邮箱双维度限流，Map 有上限与 TTL 淘汰（旧版可被打爆内存）。
 *  4. 所有写操作校验 Origin（配合 SameSite=Lax 防 CSRF）。
 *  5. 分析记录的 orgId 只从服务端的成员关系取，永不信任请求体。
 */
'use strict';

const db = require('./db');
const A = require('./auth');

const FAIL_MAX = 5;
const FAIL_WINDOW = 10 * 60 * 1000;
const SWEEP_AT = 4096;

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limitBytes) {
  const max = Number(limitBytes) || 256 * 1024;
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error('BODY_TOO_LARGE'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function readJson(req, limitBytes) {
  const raw = await readBody(req, limitBytes);
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (e) {
    throw Object.assign(new Error('BAD_JSON'), { code: 400 });
  }
}

/* ---------------- 限流（有界 + TTL） ---------------- */

const buckets = new Map(); // key -> {count, resetAt}

function sweepBuckets() {
  const now = Date.now();
  for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  // 仍然过大就丢最老的，避免内存被打爆
  if (buckets.size > SWEEP_AT) {
    const keys = Array.from(buckets.keys()).slice(0, buckets.size - SWEEP_AT);
    for (const k of keys) buckets.delete(k);
  }
}

function hit(key, max, windowMs) {
  const now = Date.now();
  if (buckets.size > SWEEP_AT) sweepBuckets();
  let rec = buckets.get(key);
  if (!rec || rec.resetAt <= now) {
    rec = { count: 0, resetAt: now + windowMs };
    buckets.set(key, rec);
  }
  rec.count += 1;
  if (rec.count > max) return { ok: false, retryAfter: Math.ceil((rec.resetAt - now) / 1000) };
  return { ok: true, remaining: max - rec.count };
}

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xf) return xf.slice(0, 64);
  const ra = req.socket && (req.socket.remoteAddress || '');
  return String(ra).replace(/^::ffff:/, '').slice(0, 64);
}

/* ---------------- 会话缓存（有界 + TTL） ---------------- */

const SESSION_TTL = 30 * 1000;
const SESSION_CACHE_MAX = 2048;
const sessionCache = new Map(); // tokenHash -> {user, ts}

function cachePut(key, user) {
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const first = sessionCache.keys().next().value;
    if (first) sessionCache.delete(first);
  }
  sessionCache.set(key, { user: user, ts: Date.now() });
}

/** 当前用户 + 组织（orgId 只来自服务端成员表） */
async function currentUser(req) {
  const th = A.getTokenHash(req);
  if (!th) return null;
  const hitc = sessionCache.get(th);
  if (hitc && Date.now() - hitc.ts < SESSION_TTL) return hitc.user;

  let s;
  try { s = await db.findSession(th); } catch (e) { return null; }
  if (!s || s.status === 'disabled') {
    sessionCache.delete(th);
    if (s && s.status === 'disabled') { try { await db.dropSession(th); } catch (e) {} }
    return null;
  }

  let member = null;
  try { member = await db.findMembership(s.id); } catch (e) { member = null; }

  const u = {
    id: s.id,
    role: s.role,
    email: s.email,
    displayName: s.display_name,
    companyName: s.company_name,
    creditCode: s.credit_code,
    orgId: member && member.status === 'active' ? member.orgId : null,
    orgRole: member && member.status === 'active' ? member.role : null,
    orgName: member && member.status === 'active' ? member.name : null,
    pendingOrg: member && member.status === 'pending' ? { orgId: member.orgId, name: member.name } : null,
    tokenHash: th
  };
  cachePut(th, u);
  return u;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, role: u.role, email: u.email, displayName: u.displayName,
    companyName: u.companyName, creditCode: u.creditCode,
    org: u.orgId ? { id: u.orgId, name: u.orgName, role: u.orgRole } : null,
    pendingOrg: u.pendingOrg || null
  };
}

function needsAuth(pathname) {
  if (!pathname.startsWith('/api/')) return false;
  if (pathname.startsWith('/api/auth/')) return false;
  return true;
}

/** 写操作的 Origin 校验：有 Origin 就必须同源 */
function sameOrigin(req) {
  const m = req.method;
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器客户端，靠 cookie + SameSite 兜底
  try {
    const o = new URL(origin);
    const host = req.headers.host || '';
    return o.host === host;
  } catch (e) { return false; }
}

/* ---------------- 路由 ---------------- */

async function handle(req, res, url) {
  const p = url.pathname;
  const ip = clientIp(req);

  if (!sameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: '来源校验失败' });
    return true;
  }

  /* ---------- 注册 ---------- */
  if (p === '/api/auth/register' && req.method === 'POST') {
    // 注册限流：同一 IP 每小时 10 次
    const rl = hit('reg:' + ip, 10, 60 * 60 * 1000);
    if (!rl.ok) {
      sendJson(res, 429, { ok: false, error: '注册过于频繁，请稍后再试' });
      return true;
    }

    let body;
    try { body = await readJson(req); } catch (e) {
      sendJson(res, e.code || 400, { ok: false, error: e.code === 413 ? '提交内容过大' : '请求格式不对' });
      return true;
    }

    const v = A.validateRegister(body);
    if (!v.ok) { sendJson(res, 400, { ok: false, error: v.error }); return true; }

    const exists = await db.findUserByEmail(v.value.email);
    if (exists) { sendJson(res, 409, { ok: false, error: '该邮箱已注册，直接登录即可' }); return true; }

    let orgId = null;
    let orgRole = null;
    let joinedBy = '';

    if (v.value.role === 'enterprise') {
      if (v.value.inviteCode) {
        // 凭邀请码加入既有企业
        const org = await db.findOrgByInviteCode(v.value.inviteCode);
        if (!org) { sendJson(res, 400, { ok: false, error: '邀请码无效' }); return true; }
        orgId = org.id;
        orgRole = 'member';
        joinedBy = 'invite';
      } else {
        // 无邀请码：只有该信用代码尚未建 org 时才能新建，否则拒绝
        const org = await db.findOrgByCreditCode(v.value.creditCode);
        if (org) {
          sendJson(res, 409, {
            ok: false,
            error: '该企业已有账号。请联系企业管理员索取邀请码；若你确实是管理员，请用原账号进入「团队成员」获取邀请码'
          });
          return true;
        }
        orgRole = 'owner';
        joinedBy = 'create';
      }
    }

    const { salt, hash } = A.hashPassword(v.value.password);
    const userId = await db.createUser({
      ...v.value, salt, hash, orgId: null
    });

    if (v.value.role === 'enterprise') {
      if (joinedBy === 'create') {
        orgId = await db.createOrg(v.value.companyName, v.value.creditCode, userId);
      }
      await db.addMember(orgId, userId, orgRole, 'active');
      await db.pool.query('UPDATE users SET org_id = ? WHERE id = ?', [orgId, userId]);
    }

    const token = A.newToken();
    await db.createSession(A.hashToken(token), userId, A.expiresAt(), { ip: ip, ua: req.headers['user-agent'] });
    await db.audit({ userId: userId, orgId: orgId, action: 'register', target: v.value.email, detail: joinedBy, ip: ip });

    const user = await db.findUserById(userId);
    res.setHeader('Set-Cookie', A.sessionCookie(req, token));
    const member = orgId ? await db.findMembership(userId) : null;
    sendJson(res, 200, {
      ok: true,
      user: {
        id: user.id, role: user.role, email: user.email, displayName: user.display_name,
        companyName: user.company_name, creditCode: user.credit_code,
        org: member ? { id: member.orgId, name: member.name, role: member.role } : null
      }
    });
    return true;
  }

  /* ---------- 登录 ---------- */
  if (p === '/api/auth/login' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) {
      sendJson(res, e.code || 400, { ok: false, error: '请求格式不对' });
      return true;
    }
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!email || !password) { sendJson(res, 400, { ok: false, error: '请填写邮箱和密码' }); return true; }

    // 双维度限流：同一 IP 与同一邮箱各自计数
    const ipRl = hit('li:' + ip, 20, FAIL_WINDOW);
    const mailRl = hit('le:' + email, FAIL_MAX, FAIL_WINDOW);
    if (!ipRl.ok) {
      sendJson(res, 429, { ok: false, error: '尝试次数过多，请 ' + Math.ceil(ipRl.retryAfter / 60) + ' 分钟后再试' });
      return true;
    }
    if (!mailRl.ok) {
      sendJson(res, 429, { ok: false, error: '该账号尝试次数过多，请 ' + Math.ceil(mailRl.retryAfter / 60) + ' 分钟后再试' });
      return true;
    }

    const row = await db.findUserByEmail(email);
    if (!row || row.status === 'disabled') {
      A.fakeVerify();
      sendJson(res, 401, { ok: false, error: '邮箱或密码不正确' });
      return true;
    }
    if (!A.verifyPassword(password, row.pwd_salt, row.pwd_hash)) {
      await db.audit({ userId: row.id, action: 'login_fail', target: email, ip: ip });
      sendJson(res, 401, { ok: false, error: '邮箱或密码不正确' });
      return true;
    }

    await db.touchLogin(row.id);
    const token = A.newToken();
    await db.createSession(A.hashToken(token), row.id, A.expiresAt(), { ip: ip, ua: req.headers['user-agent'] });
    await db.audit({ userId: row.id, action: 'login', target: email, ip: ip });

    const member = await db.findMembership(row.id);
    const u = {
      id: row.id, role: row.role, email: row.email, displayName: row.display_name,
      companyName: row.company_name, creditCode: row.credit_code,
      orgId: member && member.status === 'active' ? member.orgId : null,
      orgRole: member && member.status === 'active' ? member.role : null,
      orgName: member && member.status === 'active' ? member.name : null,
      pendingOrg: member && member.status === 'pending' ? { orgId: member.orgId, name: member.name } : null
    };
    res.setHeader('Set-Cookie', A.sessionCookie(req, token));
    sendJson(res, 200, { ok: true, user: publicUser(u) });
    return true;
  }

  /* ---------- 退出 ---------- */
  if (p === '/api/auth/logout' && req.method === 'POST') {
    const th = A.getTokenHash(req);
    if (th) {
      try { await db.dropSession(th); } catch (e) {}
      sessionCache.delete(th);
    }
    res.setHeader('Set-Cookie', A.clearCookie(req));
    sendJson(res, 200, { ok: true });
    return true;
  }

  /* ---------- 当前用户 ---------- */
  if (p === '/api/auth/me' && req.method === 'GET') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, user: null }); return true; }
    sendJson(res, 200, { ok: true, user: publicUser(u) });
    return true;
  }

  /* ---------- 修改密码 ---------- */
  if (p === '/api/auth/password' && req.method === 'POST') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    // 改密是敏感操作，单独限流
    const rl = hit('pw:' + u.id, 5, 60 * 60 * 1000);
    if (!rl.ok) { sendJson(res, 429, { ok: false, error: '操作过于频繁，请稍后再试' }); return true; }

    let body;
    try { body = await readJson(req); } catch (e) { sendJson(res, 400, { ok: false, error: '请求格式不对' }); return true; }
    const oldPwd = String(body.oldPassword || '');
    const newPwd = String(body.newPassword || '');

    const problem = A.passwordProblem(newPwd);
    if (problem) { sendJson(res, 400, { ok: false, error: problem }); return true; }

    const row = await db.findUserByEmail(u.email);
    if (!row || !A.verifyPassword(oldPwd, row.pwd_salt, row.pwd_hash)) {
      sendJson(res, 400, { ok: false, error: '原密码不正确' });
      return true;
    }
    const { salt, hash } = A.hashPassword(newPwd);
    await db.pool.query('UPDATE users SET pwd_salt = ?, pwd_hash = ? WHERE id = ?', [salt, hash, u.id]);
    // 改密后吊销其他会话（保留当前这条）
    await db.pool.query('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [u.id, u.tokenHash]);
    await db.audit({ userId: u.id, orgId: u.orgId, action: 'password_change', ip: ip });
    sendJson(res, 200, { ok: true });
    return true;
  }

  /* ---------- 分析记录 ---------- */
  if (p === '/api/analyses' && req.method === 'GET') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    const rows = await db.listAnalyses(u, u.orgId, url.searchParams.get('limit'));
    sendJson(res, 200, { ok: true, scope: u.orgId ? 'enterprise' : 'personal', items: rows });
    return true;
  }

  if (p === '/api/analyses' && req.method === 'POST') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    const rl = hit('an:' + u.id, 30, 60 * 60 * 1000);
    if (!rl.ok) { sendJson(res, 429, { ok: false, error: '保存过于频繁，请稍后再试' }); return true; }

    let body;
    try { body = await readJson(req, 2 * 1024 * 1024); } catch (e) {
      sendJson(res, e.code || 400, { ok: false, error: e.code === 413 ? '分析数据过大' : '请求格式不对' });
      return true;
    }
    const id = await db.addAnalysis(u, u.orgId, {
      title: String(body.title || '未命名分析').trim(),
      inputJson: body.input ? JSON.stringify(body.input) : null,
      resultJson: body.result ? JSON.stringify(body.result) : null,
      verdict: body.verdict || null,
      totalNetCny: body.totalNetCny
    });
    await db.audit({ userId: u.id, orgId: u.orgId, action: 'analysis_save', target: String(id), ip: ip });
    sendJson(res, 200, { ok: true, id: id });
    return true;
  }

  const mAna = p.match(/^\/api\/analyses\/(\d+)$/);
  if (mAna && req.method === 'GET') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    const row = await db.getAnalysis(u, u.orgId, mAna[1]);
    if (!row) { sendJson(res, 404, { ok: false, error: '记录不存在或无权访问' }); return true; }
    sendJson(res, 200, {
      ok: true,
      item: {
        id: row.id, title: row.title, createdAt: row.created_at,
        input: row.input_json ? JSON.parse(row.input_json) : null,
        result: row.result_json ? JSON.parse(row.result_json) : null
      }
    });
    return true;
  }

  if (mAna && req.method === 'DELETE') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    const ok = await db.deleteAnalysis(u, u.orgId, mAna[1]);
    if (!ok) { sendJson(res, 404, { ok: false, error: '记录不存在或无权访问' }); return true; }
    await db.audit({ userId: u.id, orgId: u.orgId, action: 'analysis_delete', target: mAna[1], ip: ip });
    sendJson(res, 200, { ok: true });
    return true;
  }

  /* ---------- 团队成员 ---------- */
  if (p === '/api/org' && req.method === 'GET') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    if (!u.orgId) {
      if (u.pendingOrg) { sendJson(res, 200, { ok: true, org: null, pendingOrg: u.pendingOrg }); return true; }
      sendJson(res, 200, { ok: true, org: null });
      return true;
    }
    const members = await db.listMembers(u.orgId);
    const org = await db.getOrg(u.orgId);
    const canManage = u.orgRole === 'owner' || u.orgRole === 'admin';
    sendJson(res, 200, {
      ok: true,
      org: {
        id: org.id, name: org.name, creditCode: org.credit_code,
        inviteCode: canManage ? org.invite_code : null,
        role: u.orgRole
      },
      members: members.map(function (m) {
        return { userId: m.user_id, email: m.email, displayName: m.display_name, role: m.role, status: m.status, joinedAt: m.created_at };
      })
    });
    return true;
  }

  if (p === '/api/org/invite' && req.method === 'POST') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    if (!u.orgId || (u.orgRole !== 'owner' && u.orgRole !== 'admin')) {
      sendJson(res, 403, { ok: false, error: '只有企业管理员可以重新生成邀请码' });
      return true;
    }
    const code = await db.rotateInviteCode(u.orgId);
    await db.audit({ userId: u.id, orgId: u.orgId, action: 'invite_rotate', ip: ip });
    sendJson(res, 200, { ok: true, inviteCode: code });
    return true;
  }

  const mMem = p.match(/^\/api\/org\/members\/(\d+)$/);
  if (mMem && req.method === 'DELETE') {
    const u = await currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return true; }
    if (!u.orgId || (u.orgRole !== 'owner' && u.orgRole !== 'admin')) {
      sendJson(res, 403, { ok: false, error: '只有企业管理员可以移除成员' });
      return true;
    }
    const target = Number(mMem[1]);
    if (target === u.id) { sendJson(res, 400, { ok: false, error: '不能移除自己' }); return true; }
    const members = await db.listMembers(u.orgId);
    const t = members.find(function (x) { return x.user_id === target; });
    if (!t) { sendJson(res, 404, { ok: false, error: '成员不存在' }); return true; }
    if (t.role === 'owner') { sendJson(res, 400, { ok: false, error: '不能移除企业所有者' }); return true; }
    await db.removeMember(u.orgId, target);
    await db.dropUserSessions(target);
    await db.audit({ userId: u.id, orgId: u.orgId, action: 'member_remove', target: String(target), ip: ip });
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

module.exports = {
  handle, currentUser, needsAuth, publicUser, sendJson, readBody, readJson,
  clientIp, hit, sameOrigin, sessionCache
};
