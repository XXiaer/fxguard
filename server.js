/* FxGuard 服务端
 *
 * 1) 托管 app/ 静态页面
 * 2) /api/quotes   代理新浪外汇实时报价（每 8 秒拉一次并缓存）
 * 3) /api/forecast LLM 实时推演（真实行情 + 严格 JSON + 服务端闸门）
 * 4) /api/chat     小刀盾问答（真实行情 + 知识库，输出经服务端闸门）
 * 5) /healthz      健康检查（不需要登录，不泄露配置细节）
 *
 * 商用改动要点：
 *   - 任何未捕获异常都不再打死进程；坏 URL 不再崩
 *   - 静态文件按真实路径判定边界，`startsWith` 字符串前缀漏洞已修
 *   - 统一安全响应头（CSP / nosniff / frame-ancestors / HSTS）
 *   - LLM 输出必须过服务端闸门（R2/R3/R4/R8），不再只靠前端
 *   - 错误只回错误码，不回上游原文
 *   - 优雅退出、出站超时、按用户限流
 */
'use strict';

/* ---------------- 极简 .env 加载（零依赖） ---------------- */
(function loadEnv() {
  const fs = require('fs');
  const path = require('path');
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t[0] === '#') continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'")) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
})();

const http = require('http');
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { URL } = require('url');
const db = require('./lib/db');
const auth = require('./lib/auth-routes');
const guard = require('./lib/guard');
const report = require('./lib/report');

const PORT = Number(process.env.PORT || 5173);
// 绑定地址：默认监听所有网卡；生产建议设 BIND_HOST=127.0.0.1，由 Nginx 反代对外
const HOST = process.env.BIND_HOST || undefined;
const APP_DIR = path.resolve(__dirname, 'app');
const KB_DIR = path.join(__dirname, 'data', 'knowledge');
const INTERVAL = 8000;
const IS_PROD = process.env.NODE_ENV === 'production';

const LLM = {
  baseUrl: (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, ''),
  apiKey: process.env.LLM_API_KEY || '',
  model: process.env.LLM_MODEL || 'deepseek-chat',
  timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 25000),
  // 部分网关（如 opencode.ai/zen/go）要求 x-opencode-session 用于路由
  sessionHeader: process.env.LLM_SESSION_HEADER !== '0'
};

const SYMBOLS = {
  USD: 'fx_susdcny', EUR: 'fx_seurcny', JPY: 'fx_sjpycny', GBP: 'fx_sgbpcny',
  AUD: 'fx_saudcny', CAD: 'fx_scadcny', CHF: 'fx_schfcny', NZD: 'fx_snzdcny',
  HKD: 'fx_shkdcny', SGD: 'fx_ssgdcny', BRL: 'fx_sbrlcny', THB: 'fx_sthbcny',
  KRW: 'fx_skrwcny', ZAR: 'fx_szarcny'
};
const CURRENCIES = Object.keys(SYMBOLS);
const SCALE = { JPY: 100, KRW: 100 };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

const cache = { ts: 0, ok: false, quotes: {}, error: null };
let dbReady = false;
const GUEST_USER = {
  id: 0,
  email: 'guest@local',
  role: 'personal',
  displayName: '本地免库预览',
  guest: true
};

function isPreviewMode() {
  return !dbReady && process.env.REQUIRE_DB === '0';
}

/* ---------------- 出站请求：带超时 ---------------- */

async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(function () { ctl.abort(); }, ms || 10000);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: ctl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 行情 ---------------- */

function parseSina(text) {
  const out = {};
  const re = /hq_str_(fx_s\w+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const sym = m[1];
    const cur = CURRENCIES.find(function (k) { return SYMBOLS[k] === sym; });
    const f = m[2].split(',');
    if (!cur || f.length < 9) continue;
    const last = Number(f[8]);
    if (!(last > 0)) continue;
    const k = SCALE[cur] || 1;
    out[cur] = {
      time: f[0],
      open: Number(f[5]) * k,
      high: Number(f[6]) * k,
      low: Number(f[7]) * k,
      last: last * k,
      prevClose: Number(f[3]) * k,
      bid: Number(f[1]) * k,
      ask: Number(f[2]) * k
    };
  }
  return out;
}

let pulling = false;

async function pull() {
  if (pulling) return; // 单飞，避免慢请求叠加
  pulling = true;
  try {
    const list = CURRENCIES.map(function (c) { return SYMBOLS[c]; }).join(',');
    const r = await fetchWithTimeout('https://hq.sinajs.cn/list=' + list, {
      headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' }
    }, 8000);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const quotes = parseSina(buf.toString('latin1'));
    if (!Object.keys(quotes).length) throw new Error('parse empty');
    cache.ts = Date.now();
    cache.ok = true;
    cache.quotes = quotes;
    cache.error = null;
  } catch (e) {
    cache.error = e.message;
    if (IS_PROD) console.error('[quotes] pull failed:', e.message);
  } finally {
    pulling = false;
  }
}

/* ---------------- 历史数据 ---------------- */

let historyCache = null;

function loadHistory() {
  if (historyCache) return historyCache;
  const text = fs.readFileSync(path.join(APP_DIR, 'js', 'fx-history.js'), 'utf8');
  const m = text.match(/global\.FX_HISTORY = (\{[\s\S]*\});/);
  if (!m) throw new Error('HISTORY_ASSET_INVALID');
  historyCache = JSON.parse(m[1]);
  return historyCache;
}

/* ---------------- 知识库 ---------------- */

let kbCache = null;

function loadKb() {
  if (kbCache) return kbCache;
  const files = [['KB1', 'KB1-regulatory-principles.md'], ['KB2', 'KB2-hedge-instruments.md']];
  const parts = [];
  for (const [dir, file] of files) {
    try {
      const raw = fs.readFileSync(path.join(KB_DIR, dir, file), 'utf8');
      const start = raw.indexOf('## [');
      const end = raw.indexOf('## 检索测试对照');
      const body = raw.slice(start, end > 0 ? end : undefined);
      parts.push(body.slice(0, 6000));
    } catch (e) { /* 缺失文件不致命 */ }
  }
  kbCache = parts.join('\n\n');
  return kbCache;
}

/* ---------------- LLM ---------------- */

function llmReady() { return !!LLM.apiKey; }

async function llm(messages, opts) {
  if (!llmReady()) throw Object.assign(new Error('LLM_NOT_CONFIGURED'), { code: 503 });
  const o = opts || {};
  const body = {
    model: LLM.model,
    messages: messages,
    temperature: typeof o.temperature === 'number' ? o.temperature : 0.3,
    max_tokens: o.maxTokens || 900
  };
  if (o.json) body.response_format = { type: 'json_object' };

  const headers = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + LLM.apiKey
  };
  if (LLM.sessionHeader) headers['x-opencode-session'] = require('crypto').randomUUID();

  const r = await fetchWithTimeout(LLM.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(body)
  }, o.timeoutMs || LLM.timeoutMs);

  const text = await r.text();
  if (!r.ok) {
    // 细节只进日志，不回给客户端
    console.error('[llm] upstream ' + r.status + ': ' + String(text).slice(0, 300));
    throw Object.assign(new Error('LLM_UPSTREAM_ERROR'), { code: 502 });
  }
  let j;
  try { j = JSON.parse(text); } catch (e) { throw Object.assign(new Error('LLM_BAD_RESPONSE'), { code: 502 }); }
  const choice = (j.choices && j.choices[0]) || null;
  if (!choice) throw Object.assign(new Error('LLM_EMPTY'), { code: 502 });
  // 推理模型可能把预算全用在思考上，content 为空但 finish_reason=length
  if (choice.finish_reason === 'length') {
    throw Object.assign(new Error('LLM_TRUNCATED'), { code: 502 });
  }
  const content = choice.message && choice.message.content;
  if (!content) throw Object.assign(new Error('LLM_EMPTY'), { code: 502 });
  return String(content);
}

/* ---------------- 行情快照 ---------------- */

function marketSnapshot(cur) {
  const c = String(cur || '').toUpperCase();
  if (CURRENCIES.indexOf(c) < 0) throw Object.assign(new Error('UNKNOWN_CURRENCY'), { code: 400 });
  const H = loadHistory();
  const st = H.stats[c];
  if (!st) throw Object.assign(new Error('NO_STATS'), { code: 400 });
  const q = cache.quotes[c];
  const label = SCALE[c] ? c + '/CNY（100 单位报价）' : c + '/CNY';

  const last = q && q.last ? q.last : st.last;
  return {
    pair: label,
    date: H.asOf,
    last: last,
    open: q ? q.open : null,
    high: q ? q.high : null,
    low: q ? q.low : null,
    prevClose: q ? q.prevClose : null,
    ma20: st.ma20,
    ma60: st.ma60,
    volAnnual: st.volAnnual,
    high3m: st.high3m,
    low3m: st.low3m,
    chg1m: st.chg1m,
    chg3m: st.chg3m,
    chg1y: st.chg1y,
    ma60Dev: +(((last - st.ma60) / st.ma60) * 100).toFixed(2)
  };
}

function fmtSnapshot(s) {
  const lines = [
    '【市场数据 ' + s.pair + '】',
    '最新价 ' + s.last.toFixed(4) + '（' + s.date + '）',
    'MA20 ' + s.ma20.toFixed(4) + '｜MA60 ' + s.ma60.toFixed(4) + '｜相对 MA60 ' + s.ma60Dev + '%',
    '年化波动率 ' + s.volAnnual + '%',
    '近 3 个月区间 ' + s.low3m.toFixed(4) + ' – ' + s.high3m.toFixed(4) + '（截至 ' + s.date + '）',
    '近 1 月 ' + s.chg1m + '%｜近 3 月 ' + s.chg3m + '%｜近 1 年 ' + s.chg1y + '%'
  ];
  if (s.open != null) {
    lines.push('今日 开 ' + s.open.toFixed(4) + ' 高 ' + s.high.toFixed(4) + ' 低 ' + s.low.toFixed(4) + ' 昨收 ' + s.prevClose.toFixed(4));
  }
  return lines.join('\n');
}

/* ---------------- 推演 ---------------- */

const FORECAST_SYSTEM = `你是企业外汇风险管理顾问，为中小外贸企业做汇率情景推演。

严格规则：
1. 只能使用用户消息中给出的数字，禁止引用任何未提供的价格、数据或新闻
2. 三种情景的概率之和必须等于 100，且每个都不低于 10
3. 理由必须引用给定数据中的具体数字（写出数值与来源字段）
4. 禁止给出买卖点位、目标价、建仓建议、收益承诺
5. 只输出 JSON，不要任何解释文字或 markdown`;

function forecastPrompt(s, pref) {
  const prefMap = {
    conservative: '保守（优先确定性，能接受收益被锁死）',
    neutral: '中性（兼顾确定性与弹性）',
    aggressive: '进取（保留较多弹性）'
  };
  return fmtSnapshot(s) + `

【企业风险偏好】${prefMap[pref] || prefMap.neutral}

【任务】
基于上面的真实数据，推演未来 3 个月 ${s.pair} 的三种情景。输出 JSON：
{
  "prob": {"depreciation": 整数, "range": 整数, "appreciation": 整数},
  "primary": "depreciation|range|appreciation",
  "band": {"low": 数字, "high": 数字},
  "reasons": ["理由1（须引用具体数字）", "理由2", "理由3"],
  "invalidators": ["什么信号出现说明判断失效1", "信号2"]
}
其中 band 是 primary 情景下 3 个月后的合理区间上下沿。`;
}

function normalizeProbs(j) {
  const p = j.prob || {};
  let dep = Math.round(Number(p.depreciation) || 0);
  let rng = Math.round(Number(p.range) || 0);
  let app = Math.round(Number(p.appreciation) || 0);
  const sum = dep + rng + app;
  if (sum !== 100) {
    const fix = 100 - sum;
    if (j.primary === 'depreciation') dep += fix;
    else if (j.primary === 'appreciation') app += fix;
    else rng += fix;
  }
  return { depreciation: dep, range: rng, appreciation: app };
}

async function buildForecast(cur, pref) {
  const s = marketSnapshot(cur);
  const raw = await llm([
    { role: 'system', content: FORECAST_SYSTEM },
    { role: 'user', content: forecastPrompt(s, pref) }
  ], { json: true, temperature: 0.2, maxTokens: 700 });

  let j;
  try { j = JSON.parse(raw); } catch (e) {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw Object.assign(new Error('LLM_NOT_JSON'), { code: 502 });
    try { j = JSON.parse(m[0]); } catch (e2) { throw Object.assign(new Error('LLM_NOT_JSON'), { code: 502 }); }
  }

  j.prob = normalizeProbs(j);
  if (!j.band || typeof j.band.low !== 'number' || typeof j.band.high !== 'number' || !(j.band.low > 0) || !(j.band.high > j.band.low)) {
    throw Object.assign(new Error('LLM_BAD_BAND'), { code: 502 });
  }

  // 服务端闸门：模型输出的文字部分也要过 R2/R3/R4/R8
  const textToCheck = [].concat(j.reasons || [], j.invalidators || [], [String(j.comment || '')]).join('\n');
  const g = guard.runGuard({ text: textToCheck, kind: 'forecast' });
  if (g.verdict === 'reject') {
    const v = g.violations[0];
    throw Object.assign(new Error('GUARD_REJECT'), {
      code: 422,
      guard: { verdict: g.verdict, rule: v.rule, detail: v.detail, fix: v.fix }
    });
  }

  return {
    source: 'llm',
    model: LLM.model,
    generatedAt: new Date().toISOString(),
    market: s,
    guard: { verdict: g.verdict, checks: g.checks },
    forecast: j
  };
}

/* ---------------- 财经日历 ---------------- */

const CAL_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const CAL_TTL = 30 * 60 * 1000;
const calCache = { ts: 0, events: null, error: null, pending: null };

const CAL_COUNTRY = {
  USD: '美国', EUR: '欧元区', GBP: '英国', JPY: '日本', CNY: '中国',
  AUD: '澳大利亚', CAD: '加拿大', CHF: '瑞士', NZD: '新西兰',
  HKD: '中国香港', SGD: '新加坡', BRL: '巴西', MXN: '墨西哥',
  TRY: '土耳其', THB: '泰国', KRW: '韩国', ZAR: '南非'
};

function mapImpact(s) {
  const v = String(s || '').toLowerCase();
  if (v === 'high') return 3;
  if (v === 'medium') return 2;
  if (v === 'low') return 1;
  return 0;
}

function bjParts(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = function (n) { return String(n).padStart(2, '0'); };
  return {
    date: d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()),
    time: p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
  };
}

function normalizeCal(list) {
  return (list || []).map(function (e) {
    const ms = new Date(e.date).getTime();
    if (!(ms > 0)) return null;
    const bj = bjParts(ms);
    return {
      t: ms, date: bj.date, time: bj.time,
      country: e.country || '',
      countryName: CAL_COUNTRY[e.country] || e.country || '',
      title: e.title || '',
      impact: mapImpact(e.impact),
      forecast: e.forecast || '',
      previous: e.previous || '',
      actual: e.actual || ''
    };
  }).filter(Boolean).sort(function (a, b) { return a.t - b.t; });
}

async function pullCalendar() {
  if (calCache.events && Date.now() - calCache.ts < CAL_TTL) return;
  if (calCache.pending) return calCache.pending;
  calCache.pending = (async function () {
    try {
      const r = await fetchWithTimeout(CAL_URL, { headers: { 'User-Agent': UA } }, 10000);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      calCache.events = normalizeCal(await r.json());
      calCache.ts = Date.now();
      calCache.error = null;
    } catch (e) {
      calCache.error = e.message;
    } finally {
      calCache.pending = null;
    }
  })();
  return calCache.pending;
}

/* ---------------- HTTP 工具 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

function isHttpsReq(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'https') return true;
  return !!(req.socket && req.socket.encrypted);
}

function securityHeaders(res) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self'",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'"
    ].join('; ')
  };
  // HSTS 只在确实走 HTTPS 时下发，避免把纯 HTTP 部署锁死
  if (res.fxHttps) h['Strict-Transport-Security'] = 'max-age=15552000; includeSubDomains';
  return h;
}

function sendJson(res, code, obj) {
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, securityHeaders(res)));
  res.end(JSON.stringify(obj));
}

function readBodyRaw(req, limitBytes) {
  const max = Number(limitBytes) || 1024 * 1024;
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('BODY_TOO_LARGE'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

/** 安全解码：坏 URL 只回 400，不再抛到进程顶层 */
function safePathname(url) {
  try {
    return decodeURIComponent(url.pathname);
  } catch (e) {
    return null;
  }
}

function resolveStatic(rel) {
  // rel 形如 /js/app.js；统一按绝对路径做边界判定，禁止 . / .. 与隐藏文件
  if (rel.indexOf('\0') >= 0) return null;
  const segs = rel.split('/').filter(Boolean);
  for (const s of segs) {
    if (s === '.' || s === '..') return null;
    if (s[0] === '.') return null;
  }
  const target = path.resolve(APP_DIR, segs.join('/'));
  if (target !== APP_DIR && !target.startsWith(APP_DIR + path.sep)) return null;
  return target;
}

/* ---------------- 市场状态 ---------------- */

function marketState() {
  const q = cache.quotes.USD;
  if (!q || !q.time) return 'unknown';
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const day = now.getUTCDay();
  const parts = String(q.time).split(':').map(Number);
  if (parts.length < 2) return 'unknown';
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const qMin = parts[0] * 60 + parts[1];
  let diff = nowMin - qMin;
  if (diff < 0) diff += 1440;
  if (day === 0 || day === 6) return 'weekend';
  if (diff > 90) return 'stale';
  return 'open';
}

/* ---------------- 请求处理 ---------------- */

async function route(req, res) {
  res.fxHttps = isHttpsReq(req);
  const url = new URL(req.url, 'http://localhost');
  const pathname = safePathname(url);
  if (pathname === null) { sendJson(res, 400, { ok: false, error: '请求路径不合法' }); return; }

  // 健康检查：不要求登录，不暴露任何配置
  // 就绪判定只看"进程能服务请求 + 数据库可用"；行情源是第三方依赖，
  // 它挂了不等于服务挂了，所以只在 body 里体现，不判 503。
  if (pathname === '/healthz') {
    const dbOk = db.isReady();
    res.writeHead(dbOk ? 200 : 503, Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, securityHeaders(res)));
    res.end(JSON.stringify({
      ok: dbOk,
      db: dbOk,
      market: !!cache.ok,
      marketAge: cache.ts ? Math.round((Date.now() - cache.ts) / 1000) : null
    }));
    return;
  }

  if (pathname.startsWith('/api/')) {
    if (isPreviewMode()) {
      if (pathname === '/api/auth/me' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, user: GUEST_USER });
        return;
      }
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === '/api/analyses' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, items: [], preview: true });
        return;
      }
      if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/orgs') || pathname.startsWith('/api/analyses')) {
        sendJson(res, 503, {
          ok: false,
          error: '当前为免数据库预览模式（REQUIRE_DB=0），如需账号与历史落库请配置 MySQL'
        });
        return;
      }
      req.user = GUEST_USER;
      const handledPreviewApi = await handleApi(req, res, url, pathname, GUEST_USER);
      if (handledPreviewApi) return;
      sendJson(res, 404, { ok: false, error: 'NotFound' });
      return;
    }

    // 鉴权与业务接口
    let handled = false;
    try {
      handled = await auth.handle(req, res, url);
    } catch (e) {
      console.error('[auth] ' + (e && e.message));
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务异常' });
      return;
    }
    if (handled) return;

    // 其余 /api 一律要求登录
    const u = await auth.currentUser(req);
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return; }
    req.user = u;

    const handledApi = await handleApi(req, res, url, pathname, u);
    if (handledApi) return;
    sendJson(res, 404, { ok: false, error: 'NotFound' });
    return;
  }

  // 静态资源：白名单内公开，其余要求登录（免库预览模式直接放行）
  const isPublic = pathname === '/login.html' || pathname === '/styles.css' ||
    pathname === '/favicon.ico' || pathname.indexOf('/assets/') === 0;

  if (!isPublic && !isPreviewMode()) {
    const u = await auth.currentUser(req);
    if (!u) {
      res.writeHead(302, { Location: '/login.html' });
      res.end();
      return;
    }
  }

  const file = resolveStatic(pathname === '/' ? '/index.html' : pathname);
  if (!file) {
    res.writeHead(403, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, securityHeaders(res)));
    res.end('forbidden');
    return;
  }

  try {
    // 消解符号链接后再确认一次边界
    const real = await fsp.realpath(file);
    if (real !== APP_DIR && !real.startsWith(APP_DIR + path.sep)) {
      res.writeHead(403, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, securityHeaders(res)));
      res.end('forbidden');
      return;
    }
    const data = await fsp.readFile(real);
    const ext = path.extname(real).toLowerCase();
    res.writeHead(200, Object.assign({
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    }, securityHeaders(res)));
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (e) {
    const code = e && (e.code === 'ENOENT' || e.code === 'EISDIR') ? 404 : 500;
    res.writeHead(code, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, securityHeaders(res)));
    res.end(code === 404 ? '404' : 'error');
  }
}

async function handleApi(req, res, url, pathname, u) {
  if (pathname === '/api/quotes') {
    sendJson(res, 200, {
      ts: cache.ts, ok: cache.ok,
      stale: cache.ok && (Date.now() - cache.ts > INTERVAL * 4),
      source: 'sina',
      market: marketState(),
      quoteTime: (cache.quotes.USD || {}).time || null,
      error: cache.error ? '行情源暂不可用' : null,
      quotes: cache.quotes
    });
    return true;
  }

  if (pathname === '/api/calendar') {
    await pullCalendar();
    const day = url.searchParams.get('day') || '';
    let events = calCache.events || [];
    if (day) events = events.filter(function (e) { return e.date === day; });
    sendJson(res, 200, {
      ts: calCache.ts, ok: !!calCache.events,
      source: 'ForexFactory weekly calendar',
      error: calCache.error ? '日历源暂不可用' : null,
      events: events
    });
    return true;
  }

  if (pathname === '/api/status') {
    sendJson(res, 200, {
      llm: llmReady(),
      model: llmReady() ? LLM.model : null,
      market: cache.ok,
      db: db.isReady(),
      user: { role: u.role, org: u.orgId ? { id: u.orgId, role: u.orgRole } : null }
    });
    return true;
  }

  if (pathname === '/api/report' && req.method === 'POST') {
    const rl = auth.hit('rp:' + u.id, 40, 60 * 60 * 1000);
    if (!rl.ok) { sendJson(res, 429, { ok: false, error: '生成过于频繁，请稍后再试' }); return true; }

    let body;
    try {
      body = JSON.parse((await readBodyRaw(req, 1024 * 1024)) || '{}');
    } catch (e) {
      sendJson(res, e.code === 413 ? 413 : 400, { ok: false, error: '请求格式不对' });
      return true;
    }

    // 只信任结构，不信任内容：数字由前端算好后原样回传，服务端只管撰稿与校验
    if (!body || !body.exposure || !body.scenarios || !body.proposal) {
      sendJson(res, 400, { ok: false, error: 'BAD_PAYLOAD' });
      return true;
    }

    const llmAdapter = llmReady()
      ? { model: LLM.model, call: function (messages, opts) { return llm(messages, opts); } }
      : null;

    try {
      const out = await report.generate(body, llmAdapter);
      await db.audit({
        userId: u.id, orgId: u.orgId, action: 'report_generate',
        target: out.meta.source,
        detail: out.meta.source === 'llm' ? null : ('fallback:' + out.meta.fallbackReason)
      });
      sendJson(res, 200, {
        ok: true,
        report: out.report,
        meta: {
          source: out.meta.source,
          model: out.meta.model,
          generatedAt: out.meta.generatedAt,
          fallbackReason: out.meta.fallbackReason,
          checks: out.meta.checks,
          llmReady: llmReady()
        }
      });
    } catch (e) {
      console.error('[report] ' + (e && e.message));
      sendJson(res, 500, { ok: false, error: '报告生成失败' });
    }
    return true;
  }

  if (pathname === '/api/forecast') {
    const cur = (url.searchParams.get('cur') || 'USD').toUpperCase();
    const pref = url.searchParams.get('pref') || 'neutral';
    if (!llmReady()) {
      let mk = null;
      try { mk = marketSnapshot(cur); } catch (e) { mk = null; }
      sendJson(res, 503, { ok: false, error: 'LLM_NOT_CONFIGURED', market: mk });
      return true;
    }
    const rl = auth.hit('fc:' + u.id, 30, 60 * 60 * 1000);
    if (!rl.ok) { sendJson(res, 429, { ok: false, error: '推演调用过于频繁，请稍后再试' }); return true; }

    try {
      const out = await buildForecast(cur, pref);
      sendJson(res, 200, Object.assign({ ok: true }, out));
    } catch (e) {
      const code = e.code || 500;
      if (code === 422) {
        sendJson(res, 422, { ok: false, error: 'GUARD_REJECT', guard: e.guard });
      } else {
        if (code >= 500) console.error('[forecast] ' + e.message);
        let mk = null;
        try { mk = marketSnapshot(cur); } catch (e2) { mk = null; }
        sendJson(res, code, {
          ok: false,
          error: code === 400 ? 'UNKNOWN_CURRENCY' : (code === 503 ? 'LLM_NOT_CONFIGURED' : '服务暂时不可用'),
          market: mk
        });
      }
    }
    return true;
  }

  if (pathname === '/api/chat' && req.method === 'POST') {
    if (!llmReady()) { sendJson(res, 503, { ok: false, error: 'LLM_NOT_CONFIGURED' }); return true; }
    const rl = auth.hit('ch:' + u.id, 60, 60 * 60 * 1000);
    if (!rl.ok) { sendJson(res, 429, { ok: false, error: '提问过于频繁，请稍后再试' }); return true; }

    let body;
    try {
      body = JSON.parse((await readBodyRaw(req, 256 * 1024)) || '{}');
    } catch (e) {
      sendJson(res, e.code === 413 ? 413 : 400, { ok: false, error: '请求格式不对' });
      return true;
    }

    const question = String(body.question || '').slice(0, 2000);
    const cur = String(body.cur || 'USD').toUpperCase();
    const pref = body.pref || 'neutral';
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
    if (!question) { sendJson(res, 400, { ok: false, error: 'EMPTY_QUESTION' }); return true; }
    if (CURRENCIES.indexOf(cur) < 0) { sendJson(res, 400, { ok: false, error: 'UNKNOWN_CURRENCY' }); return true; }

    let s;
    try { s = marketSnapshot(cur); } catch (e) { sendJson(res, 400, { ok: false, error: 'UNKNOWN_CURRENCY' }); return true; }

    const messages = [{
      role: 'system',
      content: `你是 FxGuard 的企业汇率风险管理顾问，服务对象是中小外贸企业的财务负责人。

回答规则：
1. 先给结论（一句），再给依据
2. 涉及行情数字时，只能引用下面给出的数据，不得编造
3. 引用知识库内容时，标注条目号（如 KB1-005）
4. 不给买卖点位、不做交易建议、不承诺收益
5. 篇幅 150-250 字，不要客套话

${fmtSnapshot(s)}

【知识库摘要】
${loadKb()}`
    }];

    for (const h of history) {
      if (h && (h.role === 'user' || h.role === 'assistant')) {
        messages.push({ role: h.role, content: String(h.content || '').slice(0, 1000) });
      }
    }
    messages.push({ role: 'user', content: question });

    try {
      const answer = await llm(messages, { temperature: 0.4, maxTokens: 700 });

      // ★ 服务端闸门：模型输出必须过 R2/R3/R4/R8，不能只靠前端
      const g = guard.runGuard({ text: answer, kind: 'chat' });
      if (g.verdict === 'reject') {
        const v = g.violations[0];
        await db.audit({
          userId: u.id, orgId: u.orgId, action: 'chat_guard_block',
          target: v.rule, detail: String(question).slice(0, 500)
        });
        sendJson(res, 200, {
          ok: true,
          blocked: true,
          answer: '这个问题超出了本工具的范围。我只做企业汇率风险的敞口测算、情景推演与套保方案说明，不提供点位、交易建议或收益承诺。',
          guard: { verdict: 'reject', rule: v.rule, detail: v.detail },
          market: s
        });
        return true;
      }

      sendJson(res, 200, { ok: true, answer: answer, guard: { verdict: g.verdict, checks: g.checks }, market: s, model: LLM.model });
    } catch (e) {
      const code = e.code || 500;
      if (code >= 500) console.error('[chat] ' + e.message);
      sendJson(res, code === 503 ? 503 : 502, { ok: false, error: code === 503 ? 'LLM_NOT_CONFIGURED' : '服务暂时不可用' });
    }
    return true;
  }

  return false;
}

/* ---------------- 启动 / 退出 ---------------- */

const server = http.createServer(function (req, res) {
  // 任何同步异常都不许打死进程
  Promise.resolve()
    .then(function () { return route(req, res); })
    .catch(function (e) {
      console.error('[fatal-request] ' + (e && e.stack ? e.stack : e));
      if (!res.headersSent) {
        try { sendJson(res, 500, { ok: false, error: '服务异常' }); } catch (e2) { }
      }
    });
});

let tick = null;

async function start() {
  try {
    const r = await db.init();
    dbReady = true;
    console.log('[db] 就绪' + (r && r.migratedOrgs ? '（迁移 ' + r.migratedOrgs + ' 个企业租户）' : ''));
  } catch (e) {
    dbReady = false;
    console.error('[db] 初始化失败: ' + (e && e.message));
    if (process.env.REQUIRE_DB !== '0') {
      console.error('      数据库不可用时拒绝启动（如仅做前端预览，可设 REQUIRE_DB=0）');
      process.exit(1);
    }
    console.warn('[preview] 已进入免数据库预览模式（REQUIRE_DB=0）：页面与行情/分析/合规闸门可用，账号与落库接口返回 503');
  }

  server.listen(PORT, HOST, function () {
    const actual = server.address() ? server.address().port : PORT;
    console.log('FxGuard 服务已启动: http://' + (HOST || '0.0.0.0') + ':' + actual);
    console.log('行情源: 新浪财经（每 ' + INTERVAL / 1000 + ' 秒）');
    console.log('AI 推演: ' + (llmReady() ? ('已启用 (' + LLM.model + ')') : '未配置 LLM_API_KEY'));

    // 会话 Cookie 默认带 Secure。纯 HTTP 部署下浏览器会拒收，登录会"看起来没反应"。
    // 这里把这件事显式喊出来，而不是让人去猜。
    if (process.env.COOKIE_INSECURE !== '1') {
      console.warn('[注意] 会话 Cookie 带 Secure：请确保通过 HTTPS 访问。');
      console.warn('       若暂时只能用 HTTP（如内网联调），启动时设置 COOKIE_INSECURE=1。');
    }
    pull();
    tick = setInterval(pull, INTERVAL);
  });
}

let shuttingDown = false;

function shutdown(signal, code) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[' + signal + '] 正在退出…');
  if (tick) clearInterval(tick);
  const done = function () {
    db.pool.end().then(function () { process.exit(code || 0); })
      .catch(function () { process.exit(code || 0); });
  };
  server.close(done);
  setTimeout(function () { process.exit(code || 0); }, 8000).unref();
}

process.on('SIGTERM', function () { shutdown('SIGTERM', 0); });
process.on('SIGINT', function () { shutdown('SIGINT', 0); });

/* 兜底：不能让一个未处理的 Promise 把线上服务带走 */
process.on('unhandledRejection', function (e) {
  console.error('[unhandledRejection] ' + (e && e.stack ? e.stack : e));
});
process.on('uncaughtException', function (e) {
  console.error('[uncaughtException] ' + (e && e.stack ? e.stack : e));
  shutdown('uncaughtException', 1);
});

if (require.main === module) start();

module.exports = { server, start, marketSnapshot, parseSina, resolveStatic, safePathname, APP_DIR };

