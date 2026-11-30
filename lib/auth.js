/* FxGuard 鉴权基础件
 *  - 密码：scrypt（Node 内置），不引原生依赖
 *  - 会话：cookie 里放随机令牌，库里只存 SHA-256，库被读走也不能直接登录
 *  - 统一社会信用代码：按 GB 32100-2015 校验位算法验证，不是只看长度
 */
'use strict';

const crypto = require('crypto');

const SESSION_COOKIE = 'fxg_sid';
const SESSION_DAYS = 7;
const N = 16384;
const KEYLEN = 64;
const PWD_MIN = 10;
const PWD_MAX = 64;

/* ---------------- 密码 ---------------- */

const WEAK = new Set([
  '1234567890', '12345678', 'password', 'password1', 'qwertyuiop', 'abc123456',
  '1111111111', '0000000000', '8888888888', 'admin12345', 'fxguard123', '123456789a'
]);

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, KEYLEN, { N, r: 8, p: 1 }).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  // 老库可能存的是别的长度，先比较长度再 timingSafeEqual，避免抛异常
  let a, b;
  try {
    a = Buffer.from(crypto.scryptSync(String(password), String(salt), KEYLEN, { N, r: 8, p: 1 }).toString('hex'), 'hex');
    b = Buffer.from(String(expectedHash || ''), 'hex');
  } catch (e) { return false; }
  if (a.length !== b.length || b.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 只是为了让"用户不存在"和"密码错"耗时接近，避免用响应时间枚举账号 */
function fakeVerify() {
  try { crypto.scryptSync('dummy-password', 'dummy-salt', KEYLEN, { N, r: 8, p: 1 }); } catch (e) {}
}

/* ---------------- 会话令牌 ---------------- */

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  raw.split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) {
      try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
    }
  });
  return out;
}

function isHttps(req) {
  if (!req) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'https') return true;
  return !!(req.socket && req.socket.encrypted);
}

/**
 * Cookie 的 Secure 默认打开：商业部署必须走 HTTPS。
 * 只有显式设置 COOKIE_INSECURE=1（本地 http 调试）才允许不带 Secure。
 */
function sessionCookie(req, token, maxAgeSec) {
  const parts = [
    SESSION_COOKIE + '=' + token,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + (maxAgeSec || SESSION_DAYS * 86400)
  ];
  const insecureAllowed = process.env.COOKIE_INSECURE === '1';
  if (isHttps(req) || !insecureAllowed) parts.push('Secure');
  return parts.join('; ');
}

function clearCookie(req) {
  const parts = [SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'];
  if (isHttps(req) || process.env.COOKIE_INSECURE !== '1') parts.push('Secure');
  return parts.join('; ');
}

function getToken(req) {
  return parseCookies(req)[SESSION_COOKIE] || '';
}

function getTokenHash(req) {
  const t = getToken(req);
  return t ? hashToken(t) : '';
}

function expiresAt() {
  return new Date(Date.now() + SESSION_DAYS * 86400 * 1000);
}

/* ---------------- 统一社会信用代码 ---------------- */

const USCC_CHARS = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];

/**
 * GB 32100-2015：18 位，第 18 位是校验码。
 * 只校验格式与校验位，不代表该企业真实存在（那要查工商登记）。
 */
function isValidCreditCode(code) {
  const s = String(code || '').toUpperCase();
  if (!/^[0-9A-HJ-NPQRTUWXY]{18}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const v = USCC_CHARS.indexOf(s[i]);
    if (v < 0) return false;
    sum += v * USCC_WEIGHTS[i];
  }
  const check = (31 - (sum % 31)) % 31;
  return USCC_CHARS[check] === s[17];
}

/* ---------------- 注册校验 ---------------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^1[3-9]\d{9}$/;

function passwordProblem(pwd) {
  const p = String(pwd || '');
  if (p.length < PWD_MIN) return '密码至少 ' + PWD_MIN + ' 位';
  if (p.length > PWD_MAX) return '密码最长 ' + PWD_MAX + ' 位';
  if (WEAK.has(p)) return '这个密码太常见，换一个';
  const distinct = new Set(p.split('')).size;
  if (distinct < 4) return '密码里不同字符太少，换一个';
  if (/^(.)\1+$/.test(p)) return '密码不能是同一个字符重复';
  return '';
}

function validateRegister(body) {
  const b = body || {};
  const role = b.role === 'enterprise' ? 'enterprise' : 'personal';
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const displayName = String(b.displayName || b.contact || '').trim().slice(0, 60);
  const phone = String(b.phone || '').trim();
  const companyName = String(b.companyName || '').trim().slice(0, 150);
  const creditCode = String(b.creditCode || '').trim().toUpperCase();
  const inviteCode = String(b.inviteCode || '').trim().toUpperCase();

  if (!EMAIL_RE.test(email)) return { ok: false, error: '邮箱格式不对' };
  const pwErr = passwordProblem(password);
  if (pwErr) return { ok: false, error: pwErr };
  if (phone && !PHONE_RE.test(phone)) return { ok: false, error: '手机号格式不对' };

  if (role === 'personal') {
    if (!displayName) return { ok: false, error: '请填写姓名' };
    return { ok: true, value: { role, email, password, phone, displayName, companyName: null, creditCode: null, inviteCode: '' } };
  }

  if (!companyName) return { ok: false, error: '请填写企业名称' };
  if (!isValidCreditCode(creditCode)) {
    return { ok: false, error: '统一社会信用代码校验不通过（18 位，含校验位），请核对营业执照' };
  }
  return {
    ok: true,
    value: {
      role, email, password, phone,
      displayName: displayName || companyName,
      companyName, creditCode, inviteCode
    }
  };
}

module.exports = {
  SESSION_COOKIE, SESSION_DAYS, PWD_MIN,
  hashPassword, verifyPassword, fakeVerify,
  newToken, hashToken, parseCookies, isHttps,
  sessionCookie, clearCookie, getToken, getTokenHash,
  expiresAt, isValidCreditCode, validateRegister, passwordProblem
};
