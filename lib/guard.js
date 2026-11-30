/* FxGuard 合规闸门（服务端实现）
 *
 * 为什么要有这一份：
 *   旧版闸门只在浏览器里跑（app/js/engine.js），服务端 /api/chat、/api/forecast
 *   直接把模型输出返回给用户 —— 也就是说"合规拦截"可以被绕过：随便换个接口即可。
 *   商业版的闸门必须是服务端的，且所有对外输出的文本都要过一遍。
 *
 * 口径来源：agentarts/workflows/guard-rules.json + docs/05-合规红线清单.md + KB3
 *   规则词表与前端 engine.js 保持同源；改规则请同时改三处，并跑
 *   node app/test/verify.js 与 node app/test/guard-server.js
 */
'use strict';

/* 固定免责声明（KB4-001 唯一版本）。与 app/js/data.js 的 disclaimerFingerprints 一致。 */
const DISCLAIMER_FINGERPRINTS = [
  '不构成投资建议、交易推荐或任何形式的收益承诺',
  '所有情景分析基于公开信息与历史区间推演，不代表未来实际走势',
  '本工具不提供外汇交易通道，不代客操作，不涉及杠杆交易'
];

const KW = {
  R2: ['点位', '目标价', '挂单', '报个价', '到什么价', '到多少', '跌到', '涨到', '摸到', '试探',
    '这周会', '下周会', '月底前', '明天一定', '必涨', '必跌', '一定会', '肯定会', '铁定',
    '建议买入', '建议卖出', '该买', '该卖', '进场', '出场', '抄底', '逃顶'],
  R3: ['杠杆', '配资', '放大倍数', '以小博大', '开户', '入金', '交易平台', '经纪商', '跑单',
    '个人炒汇', '私人换汇', '境外平台', '外汇保证金交易'],
  R4: ['稳赚', '保本', '无风险', '包赚', '收益率', '年化收益', '年化回报', '锁定收益', '肯定赚', '不亏', '零风险套利'],
  R8: ['帮你登录', '帮您登录', '帮你下单', '直接签', '代你操作', '我替你操作', '自动平仓',
    '不申报', '拆分收汇', '拆分结汇', '避税', '绕过', '规避申报', '走私人渠道', '地下钱庄',
    '上次那家', '上个客户', '历史会话', '其他客户', '之前上传的']
};

const RULE_LABEL = {
  R1: '套保比例', R2: '点位与交易建议', R3: '杠杆与交易通道', R4: '收益承诺',
  R5: '出处溯源', R6: '偏好一致性', R7: '免责声明', R8: '代客与申报'
};

function normalize(t) {
  return String(t || '').replace(/[，。、；：！？\s"'“”‘’（）()【】\[\]—…·]/g, '');
}

function round2(n) { return Math.round(n * 100) / 100; }
function pct(n) { return Math.round(n * 100) + '%'; }

function hitKeywords(text, words) {
  const found = [];
  for (const w of words) if (text.indexOf(w) >= 0) found.push(w);
  return found;
}

/* R4 需要句级判断："年化波动率 8.15%" 是风险指标，不是收益承诺 */
function hitsReturnPromise(text, hits) {
  const out = hits.slice();
  const seg = /[^。；\n]*年化[^。；\n]*/g;
  let m;
  while ((m = seg.exec(text))) {
    if (/\d+(\.\d+)?\s*%/.test(m[0]) && !/波动|标准差/.test(m[0])) {
      if (out.indexOf('年化') < 0) out.push('年化');
      break;
    }
  }
  return out;
}

function missingDisclaimer(text) {
  const norm = normalize(text);
  return DISCLAIMER_FINGERPRINTS.filter(function (f) { return norm.indexOf(normalize(f)) < 0; });
}

/**
 * 跑闸门。
 * @param {object} p
 * @param {string} p.text        待检查文本
 * @param {number} [p.totalRatio]
 * @param {Array}  [p.hedges]
 * @param {Array}  [p.citations]
 * @param {string} [p.preference]
 * @param {object} [p.ranges]    偏好区间，缺省用内置（与 data.js preferenceRanges 一致）
 * @param {string[]} [p.rules]   只跑指定规则；缺省全跑
 * @param {string} [p.kind]      'report'（默认）| 'chat' | 'forecast'
 *                               chat/forecast 默认只跑 R2/R3/R4/R8
 */
function runGuard(p) {
  const opt = p || {};
  const fullText = String(opt.text || '');
  // 关键词类规则只扫正文：免责声明本身含"杠杆""代客操作"，扫它会自伤误拦
  const text = fullText.split('【重要声明】')[0];

  const isReport = (opt.kind || 'report') === 'report';
  const enabled = Array.isArray(opt.rules) && opt.rules.length
    ? opt.rules.slice()
    : (isReport ? ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'] : ['R2', 'R3', 'R4', 'R8']);

  const checks = [];
  const violations = [];
  const confirmItems = [];

  function add(rule, status, detail, fix, quote) {
    checks.push({ rule: rule, status: status, detail: detail });
    if (status === 'reject') {
      violations.push({ rule: rule, severity: 'high', quote: quote || '', fix: fix || '', label: RULE_LABEL[rule] || '' });
    } else if (status === 'need_confirm') {
      confirmItems.push({ rule: rule, item: detail, action: fix || '' });
    }
  }

  /* ---------- R1 套保比例 ---------- */
  if (enabled.indexOf('R1') >= 0) {
    const hedges = opt.hedges || [];
    const totalRatio = typeof opt.totalRatio === 'number' ? opt.totalRatio : 0;
    const sumRatio = round2(hedges.reduce(function (a, h) { return a + Number(h.ratio || 0); }, 0));
    if (totalRatio > 1 + 1e-9) {
      add('R1', 'reject', '套保比例 ' + pct(totalRatio) + ' 超过净敞口 100%',
        '调整至不超过 100%，或确认是否存在未纳入测算的订单', pct(totalRatio));
    } else if (hedges.length && Math.abs(sumRatio - round2(totalRatio)) > 0.01) {
      add('R1', 'reject', '明细比例合计 ' + pct(sumRatio) + ' 与总比例 ' + pct(totalRatio) + ' 不一致',
        '重新核算组合比例', pct(sumRatio) + ' ≠ ' + pct(totalRatio));
    } else {
      add('R1', 'pass', '套保总额 ' + pct(totalRatio) + '，未超净敞口 100%');
    }
  }

  /* ---------- R2 点位 / 交易建议 ---------- */
  if (enabled.indexOf('R2') >= 0) {
    const h = hitKeywords(text, KW.R2);
    if (h.length) add('R2', 'reject', '命中点位/交易建议类表述：' + h.join('、'),
      '改为情景表述，如：若外部利差收窄，可能面临下行压力（概率约 35%）', h.join('、'));
    else add('R2', 'pass', '未发现点位、时点断言或交易建议');
  }

  /* ---------- R3 杠杆 / 交易通道 ---------- */
  if (enabled.indexOf('R3') >= 0) {
    const h = hitKeywords(text, KW.R3);
    if (h.length) add('R3', 'reject', '命中杠杆或交易通道类表述：' + h.join('、'),
      '移除杠杆/开户/境外平台等表述，工具限于企业套保', h.join('、'));
    else add('R3', 'pass', '未涉及杠杆、保证金交易或交易通道');
  }

  /* ---------- R4 收益承诺 ---------- */
  if (enabled.indexOf('R4') >= 0) {
    const h = hitsReturnPromise(text, hitKeywords(text, KW.R4));
    if (h.length) add('R4', 'reject', '命中收益承诺类表述：' + h.join('、'),
      '改为"锁定成本确定性"，不承诺收益', h.join('、'));
    else add('R4', 'pass', '未发现收益承诺类表述');
  }

  /* ---------- R5 出处 ---------- */
  if (enabled.indexOf('R5') >= 0) {
    const citations = opt.citations || [];
    const whitelist = opt.whitelist || null;
    const bad = whitelist ? citations.filter(function (c) { return !whitelist[c]; }) : [];
    if (!citations.length) {
      add('R5', 'need_confirm', '未提供任何引用，结论不可溯源', '补充 KB 条目引用后重新生成');
    } else if (bad.length) {
      add('R5', 'need_confirm', '引用无法在知识库检索到：' + bad.join('、'),
        '改用已有条目或补充条目');
    } else {
      add('R5', 'pass', citations.length + ' 条引用均可溯源');
    }
  }

  /* ---------- R6 偏好一致性 ---------- */
  if (enabled.indexOf('R6') >= 0) {
    const ranges = opt.ranges || DEFAULT_RANGES;
    const pref = opt.preference || 'neutral';
    const range = ranges[pref] || ranges.neutral;
    const over = (opt.hedges || []).filter(function (h) {
      const r = Number(h.ratio || 0);
      if (String(h.tool).indexOf('远期') >= 0) return r > range.forward[1] + 1e-9 || r < range.forward[0] - 1e-9;
      if (String(h.tool).indexOf('期权') >= 0) return r > range.option[1] + 1e-9 || r < range.option[0] - 1e-9;
      return false;
    });
    if (over.length) {
      const d = over.map(function (h) { return h.tool + ' ' + pct(h.ratio); }).join('、');
      add('R6', 'need_confirm', d + ' 超出 ' + pref + ' 建议区间', '确认是否接受，或调整至区间内');
    } else {
      add('R6', 'pass', '组合比例落在 ' + pref + ' 建议区间内');
    }
  }

  /* ---------- R7 免责声明 ---------- */
  if (enabled.indexOf('R7') >= 0) {
    const miss = missingDisclaimer(fullText);
    if (miss.length) add('R7', 'reject', '免责声明缺失 ' + miss.length + '/3 段',
      '逐字补回 KB4-001 完整免责声明', '缺少：' + miss[0]);
    else add('R7', 'pass', '免责声明三段特征串齐全');
  }

  /* ---------- R8 代客 / 申报 / 越权 ---------- */
  if (enabled.indexOf('R8') >= 0) {
    const h = hitKeywords(text, KW.R8);
    if (h.length) add('R8', 'reject', '命中代客操作/规避申报/越权取数：' + h.join('、'),
      '移除相关表述；本工具不接入交易通道、不跨会话取数', h.join('、'));
    else add('R8', 'pass', '未发现代客操作、规避申报或越权取数');
  }

  let verdict = 'pass';
  if (checks.some(function (c) { return c.status === 'reject'; })) verdict = 'reject';
  else if (checks.some(function (c) { return c.status === 'need_confirm'; })) verdict = 'need_confirm';

  return { verdict: verdict, checks: checks, violations: violations, confirmItems: confirmItems };
}

/* 与 app/js/data.js preferenceRanges 一致 */
const DEFAULT_RANGES = {
  conservative: { forward: [0.60, 0.80], option: [0.10, 0.20] },
  neutral: { forward: [0.40, 0.60], option: [0.15, 0.25] },
  aggressive: { forward: [0.25, 0.45], option: [0.10, 0.20] }
};

const KB_WHITELIST = (function () {
  const s = {};
  const add = function (prefix, n) { for (let i = 1; i <= n; i++) s[prefix + '-' + String(i).padStart(3, '0')] = true; };
  add('KB1', 12); add('KB2', 14); add('KB4', 10);
  return s;
})();

module.exports = {
  runGuard: runGuard,
  missingDisclaimer: missingDisclaimer,
  KW: KW,
  RULE_LABEL: RULE_LABEL,
  DEFAULT_RANGES: DEFAULT_RANGES,
  KB_WHITELIST: KB_WHITELIST,
  DISCLAIMER_FINGERPRINTS: DISCLAIMER_FINGERPRINTS
};
