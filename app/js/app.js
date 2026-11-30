/* FxGuard 汇盾 — 交互与渲染 */
(function () {
  'use strict';

  var D = window.FX_DATA;
  var E = window.FX_ENGINE;
  var CASES = window.FX_CASES;

  var state = {
    preference: 'conservative',
    busy: false,
    orders: null,          // 当前用于测算的订单（示例或用户导入）
    source: 'demo',        // demo | imported | saved
    lastResult: null,      // 最近一次完整结果，用于落库与导出
    historyOpen: false
  };
  var H = window.FX_HISTORY || null;
  var chart = null;
  var live = null;
  var OHLC = null;
  var IS_HTTP = (typeof location !== 'undefined' && /^https?:$/.test(location.protocol));

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function wan(yuan) {
    var v = (yuan || 0) / 10000;
    var sign = v > 0 ? '+' : '';
    return sign + v.toFixed(2) + ' 万元';
  }

  function money(n) {
    if (n === null || n === undefined) return '<span class="badge badge-warn">缺汇率</span>';
    return E.fmtMoney(n);
  }

  /* ---------- 迷你 Markdown ---------- */
  function renderMarkdown(md) {
    var lines = String(md).split('\n');
    var out = [];
    var i = 0;

    function isTr(s) { return /^\s*\|.*\|\s*$/.test(s); }
    function isSep(s) { return /^\s*\|[\s:|-]+\|\s*$/.test(s) && s.indexOf('-') >= 0; }

    function inline(s) {
      return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    }

    while (i < lines.length) {
      var line = lines[i];
      if (!line.trim()) { i++; continue; }

      if (isTr(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
        var head = line.trim().replace(/^\||\|$/g, '').split('|').map(function (x) { return x.trim(); });
        i += 2;
        var rows = [];
        while (i < lines.length && isTr(lines[i])) {
          rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map(function (x) { return x.trim(); }));
          i++;
        }
        out.push('<table><thead><tr>' + head.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') +
          '</tr></thead><tbody>' + rows.map(function (r) {
            return '<tr>' + r.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>';
          }).join('') + '</tbody></table>');
        continue;
      }

      if (/^##\s+/.test(line)) { out.push('<h2>' + esc(line.replace(/^##\s+/, '')) + '</h2>'); i++; continue; }
      if (/^#\s+/.test(line)) { out.push('<h1>' + esc(line.replace(/^#\s+/, '')) + '</h1>'); i++; continue; }

      if (/^>\s?/.test(line)) { out.push('<blockquote>' + esc(line.replace(/^>\s?/, '')) + '</blockquote>'); i++; continue; }

      if (/^-\s+/.test(line)) {
        var items = [];
        while (i < lines.length && /^-\s+/.test(lines[i])) {
          items.push('<li>' + inline(lines[i].replace(/^-\s+/, '')) + '</li>');
          i++;
        }
        out.push('<ul>' + items.join('') + '</ul>');
        continue;
      }

      if (line.indexOf('【重要声明】') >= 0) {
        var block = [];
        while (i < lines.length && lines[i].trim()) { block.push(lines[i]); i++; }
        out.push('<pre>' + esc(block.join('\n')) + '</pre>');
        continue;
      }

      out.push('<p>' + inline(line) + '</p>');
      i++;
    }

    return out.join('\n');
  }

  /* ---------- KPI ---------- */
  function kpi(label, value, unit, sub) {
    return '<div class="kpi"><div class="kpi-label">' + esc(label) + '</div>' +
      '<div class="kpi-value">' + esc(value) + (unit ? '<small>' + esc(unit) + '</small>' : '') + '</div>' +
      (sub ? '<div class="kpi-sub">' + esc(sub) + '</div>' : '') + '</div>';
  }

  /* ---------- 输入 ---------- */
  function orders() {
    return state.orders || D.orders;
  }

  function renderInput() {
    var list = orders();
    var totalRecv = 0, hedgedCount = 0, curSet = {};
    list.forEach(function (o) {
      curSet[o.currency] = true;
      if (o.direction === 'receivable') totalRecv += o.amount * (D.fxRates[o.currency] || 0);
      if (o.hedged) hedgedCount++;
    });

    $('inputKpis').innerHTML = [
      kpi('订单笔数', list.length, '笔'),
      kpi('涉及币种', Object.keys(curSet).length, '个'),
      kpi('应收折人民币', Math.round(totalRecv / 10000), '万元'),
      kpi('已锁汇', hedgedCount, '笔')
    ].join('');

    var html = '<thead><tr><th>订单号</th><th>币种</th><th class="num">金额</th><th>方向</th><th>账期</th><th>结算</th><th>已锁汇</th></tr></thead><tbody>';
    list.forEach(function (o) {
      html += '<tr>' +
        '<td class="id">' + esc(o.orderId) + '</td>' +
        '<td class="strong">' + esc(o.currency) + '</td>' +
        '<td class="num">' + E.fmtMoney(o.amount) + '</td>' +
        '<td>' + (o.direction === 'receivable' ? '应收' : '应付') + '</td>' +
        '<td>' + esc(o.settleDate) + '</td>' +
        '<td>' + esc(o.method) + '</td>' +
        '<td>' + (o.hedged ? '<span class="badge badge-ok">' + E.fmtMoney(o.hedgedAmount) + '</span>' : '<span class="none">未锁</span>') + '</td>' +
        '</tr>';
    });
    $('ordersTable').innerHTML = html + '</tbody>';

    var srcEl = $('dataSource');
    if (srcEl) {
      srcEl.textContent = state.source === 'imported' ? ('已导入 ' + list.length + ' 笔')
        : state.source === 'saved' ? '历史记录' : '示例数据';
    }
  }

  /* ---------- 背景影像 ---------- */
  // 只在深色主题、宽屏、且系统没有要求减少动态效果时挂载视频。
  // 窄屏只保留静态帧，避免为 715KB / 4.2MB 的视频付流量。
  function initFilm() {
    var film = $('film');
    if (!film || !film.appendChild) return;
    if (film.querySelector && film.querySelector('video')) return;
    if (!window.matchMedia) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!window.matchMedia('(min-width: 1024px)').matches) return;

    var v = document.createElement('video');
    v.className = 'film-video';
    v.muted = true;
    v.loop = true;
    v.autoplay = true;
    v.playsInline = true;
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('poster', 'assets/bg-poster.jpg');
    v.innerHTML = '<source src="assets/bg-loop.webm" type="video/webm">' +
      '<source src="assets/bg-loop.mp4" type="video/mp4">';
    v.addEventListener('playing', function () { v.classList.add('is-playing'); });
    v.addEventListener('error', function () { v.remove(); });
    film.appendChild(v);

    var p = v.play();
    if (p && p.catch) p.catch(function () { });
  }

  /* ---------- 主题 ---------- */
  function applyTheme(t) {
    if (document.documentElement) document.documentElement.setAttribute('data-theme', t);
    var btn = $('themeToggle');
    if (btn) btn.textContent = t === 'dark' ? '浅色' : '深色';
    var filmEl = $('film');
    var fv = (filmEl && filmEl.querySelector) ? filmEl.querySelector('video') : null;
    if (t === 'dark') {
      if (!fv) { initFilm(); }
      else if (fv.play) {
        var p2 = fv.play();
        if (p2 && p2.catch) p2.catch(function () { });
      }
    } else if (fv && fv.pause) {
      fv.pause();
    }
    if (chart) chart.draw();
  }

  function initTheme() {
    var saved = 'dark';
    try { saved = localStorage.getItem('fx-theme') || 'light'; } catch (e) { saved = 'light'; }
    applyTheme(saved === 'dark' ? 'dark' : 'light');
    var btn = $('themeToggle');
    if (btn) {
      btn.addEventListener('click', function () {
        var cur = (document.documentElement && document.documentElement.getAttribute('data-theme')) === 'dark' ? 'dark' : 'light';
        var next = cur === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        try { localStorage.setItem('fx-theme', next); } catch (e) { }
      });
    }
  }

  /* ---------- 行情与图表 ---------- */
  function metric(label, value) {
    return '<div><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
  }

  function setActive(group, btn) {
    [].forEach.call(group.querySelectorAll('.tab'), function (b) { b.classList.remove('is-on'); });
    btn.classList.add('is-on');
  }

  function renderQuote(snap) {
    if (!chart || !OHLC) return;
    var cur = chart.state.cur;
    var bars = OHLC.bars[cur];
    var bar = bars[bars.length - 1];
    var prev = bars[bars.length - 2] || bar;
    var price = snap ? snap.price : bar[4];
    var chg = snap ? snap.chg : (bar[4] / prev[4] - 1) * 100;
    var o = (snap && snap.open != null) ? snap.open : bar[1];
    var h = (snap && snap.high != null) ? Math.max(snap.high, price) : bar[2];
    var l = (snap && snap.low != null) ? Math.min(snap.low, price) : bar[3];
    var label = cur === 'JPY' ? 'JPY/CNY 100' : cur + '/CNY';
    $('quoteBar').innerHTML =
      '<div>' +
      '<div class="quote-pair">' + label + '<span class="period-tag">' + chart.state.period + '</span></div>' +
      '<div class="quote-price">' + price.toFixed(4) +
      '<span class="quote-chg ' + (chg >= 0 ? 'up' : 'down') + '">' +
      (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</span></div>' +
      '</div>' +
      '<div class="quote-metrics">' +
      metric('开', o.toFixed(4)) +
      metric('高', h.toFixed(4)) +
      metric('低', l.toFixed(4)) +
      metric('昨收', prev[4].toFixed(4)) +
      '</div>';
  }

  // 市场状态：open 正常 / weekend 周末休市 / stale 报价停滞
  function isMarketIdle(snap) {
    return snap.source === 'sina' && (snap.market === 'weekend' || snap.market === 'stale');
  }

  var lastSnap = null;

  // 实时推送回调
  function onLiveTick(snap) {
    lastSnap = snap;
    if (chart) chart.setLive(snap);
    renderQuote(snap);
    renderMarketPanel(snap);
    var m = $('marketSrc');
    if (m) {
      if (snap.source === 'demo') {
        m.textContent = '休市演示，非真实报价，再点一次切回。';
      } else if (snap.source === 'sina') {
        m.textContent = isMarketIdle(snap)
          ? '休市，报价停在 ' + (snap.quoteTime || '--:--') + '。'
          : '实时，每 ' + Math.round(snap.interval / 1000) + ' 秒刷新。';
      } else if (snap.source === 'sim') {
        m.textContent = '模拟数据，非真实报价。';
      } else {
        m.textContent = snap.source === 'offline' ? '行情连接中断，保留上次可用报价。' : '正在连接行情，暂显示参考报价。';
      }
      if (!snap.running) m.textContent = '已暂停刷新。' + m.textContent;
    }
    setLiveBadge(snap);
  }

  // 实时推送：http(s) 下走本地服务的真实报价，file:// 下回退模拟
  function startLive(st0) {
    if (!window.FXLive) return;
    var isHttp = IS_HTTP;

    live = new window.FXLive({
      base: st0.last,
      prevClose: st0.last,
      vol: st0.volAnnual / 100,
      interval: (window.FX_LIVE_INTERVAL || 8000),
      url: isHttp ? '/api/quotes' : null,
      cur: chart.state.cur,
      onTick: onLiveTick
    });
    live.start();
  }

  function setLiveBadge(snap) {
    var lt = $('liveToggle');
    if (!lt) return;
    var idle = isMarketIdle(snap);
    var simulated = snap.source === 'demo' || snap.source === 'sim';
    var labels = { http: '连接中', offline: '离线', sina: idle ? '休市' : '实时', sim: '模拟', demo: '模拟·休市' };
    lt.innerHTML = '<i></i>' + (snap.running ? labels[snap.source] : '已暂停');
    lt.classList.toggle('is-on', snap.running);
    lt.classList.toggle('is-idle', !snap.running || idle || snap.source === 'offline' || snap.source === 'http');
    lt.classList.toggle('is-demo', snap.running && simulated);
    lt.setAttribute('aria-pressed', String(snap.running));
    lt.title = !snap.running ? '继续刷新行情' : idle ? '切换休市演示' :
      snap.demo ? '退出休市演示' : '暂停刷新行情';
  }

  // 只推演概率最高的一条路径
  function computeForecast(price) {
    if (!chart || !H) return null;
    var cur = chart.state.cur;
    var st = H.stats[cur];
    var last = price || st.last;
    var ex = {
      byCurrency: [{
        currency: cur, receivable: 1e6, payable: 0, hedged: 0, net: 1e6,
        fxRate: last, cnyValue: last * 1e6
      }],
      byMonth: [],
      totalNetCny: last * 1e6,
      concentration: 1,
      topCurrency: cur
    };
    var sc = E.buildScenarios(ex, state.preference, {
      market: { last: last, ma60: st.ma60, volAnnual: st.volAnnual, asOf: H.asOf }
    });
    var best = sc.scenarios.slice().sort(function (a, b) { return b.probPct - a.probPct; })[0];
    return { key: best.key, prob: best.probPct, label: best.name };
  }

  var forecastSeq = 0;

  function clearForecast() {
    if (chart) chart.setForecast(null);
    var el = $('forecastLine');
    if (el) el.innerHTML = '<span class="fc-empty">未推演</span>';
    var why = $('forecastWhy');
    if (why) why.hidden = true;
    setForecastBadge('—');
    var t = $('forecastToggle');
    if (t) { t.textContent = '推演'; t.classList.remove('is-on'); }
    var r = $('forecastRefresh');
    if (r) r.hidden = true;
  }

  function runForecast() {
    if (!chart || !H) return;
    var st = H.stats[chart.state.cur];
    var last = (live && live.price) ? live.price : st.last;
    var f = computeForecast(last);
    if (!f) return;

    var t = $('forecastToggle');
    if (t) { t.textContent = '隐藏'; t.classList.add('is-on'); }
    var r = $('forecastRefresh');
    if (r) r.hidden = false;

    var pack = { key: f.key, prob: f.prob, label: f.label, end: null };
    chart.setForecast(pack);
    paintForecast(pack, last, st, null);

    if (IS_HTTP) requestForecast(last);
    else setForecastBadge('规则');
  }

  function paintForecast(pack, last, st, llm) {
    var end, band;
    if (pack.end != null && isFinite(pack.end)) {
      end = pack.end;
      var bb = llm && llm.forecast && llm.forecast.band;
      band = (bb && isFinite(bb.high) && isFinite(bb.low))
        ? Math.abs(bb.high - bb.low) / 2
        : Math.abs(end - last) * 0.6;
    } else {
      var sigma = (st.volAnnual / 100) * Math.sqrt(0.25) * 1.5;
      var shift = pack.key === 'depreciation' ? sigma : (pack.key === 'appreciation' ? -sigma : 0);
      end = last * (1 + shift);
      band = last * sigma * 0.7;
    }
    var el = $('forecastLine');
    if (el) {
      var dirCls = end > last ? 'up' : (end < last ? 'down' : '');
      el.innerHTML =
        '<span class="fc-name ' + dirCls + '">' + esc(pack.label) + ' ' + pack.prob + '%</span>' +
        '<span class="fc-end">3 个月 ' + end.toFixed(4) + '</span>' +
        '<span class="fc-band">区间 ' + (end - band).toFixed(4) + '–' + (end + band).toFixed(4) + '</span>';
    }

    var why = $('forecastWhy'), whyBody = $('forecastWhyBody');
    if (!why || !whyBody) return;
    if (llm && llm.forecast && llm.forecast.reasons && llm.forecast.reasons.length) {
      var reasons = llm.forecast.reasons;
      var inv = llm.forecast.invalidators || [];
      whyBody.innerHTML =
        '<ol class="why-list">' + reasons.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ol>' +
        (inv.length ? '<p class="why-inv">失效信号：' + esc(inv.join('；')) + '</p>' : '') +
        '<p class="why-src">依据：' + esc((llm.market || {}).pair || '') + ' 真实行情 · 模型 ' + esc(llm.model || '') + '</p>';
      why.hidden = false;
      why.open = true;
    } else {
      why.hidden = true;
    }
  }

  function setForecastBadge(mode) {
    var b = $('forecastBadge');
    if (!b) return;
    b.textContent = mode;
    b.className = 'fc-badge' + (mode === 'AI' ? ' is-ai' : '');
    b.hidden = (mode === '—');
  }

  function requestForecast(last) {
    if (!IS_HTTP) return;
    var myId = ++forecastSeq;
    var cur = chart.state.cur;
    fetch('/api/forecast?cur=' + encodeURIComponent(cur) + '&pref=' + encodeURIComponent(state.preference), { cache: 'no-store' })
      .then(function (r) { return r.json().then(function (j) { return { code: r.status, body: j }; }); })
      .then(function (res) {
        if (myId !== forecastSeq) return;
        var j = res.body || {};
        if (!j.ok) { setForecastBadge('规则'); return; }
        var fc = j.forecast || {};
        var key = fc.primary || 'range';
        var labels = { depreciation: '贬值', range: '震荡', appreciation: '升值' };
        var prob = (fc.prob && fc.prob[key]) || 0;
        var bb = fc.band || {};
        var end = (isFinite(bb.low) && isFinite(bb.high)) ? (Number(bb.low) + Number(bb.high)) / 2 : null;
        var pack = { key: key, prob: prob, label: labels[key] || key, end: end };
        chart.setForecast(pack);
        paintForecast(pack, last, H.stats[cur], j);
        setForecastBadge('AI');
      })
      .catch(function () { setForecastBadge('规则'); });
  }

  /* ---------- 小刀盾 ---------- */
  var aiHistory = [];

  function pushMsg(role, text) {
    var body = $('aiBody');
    if (!body) return null;
    var div = document.createElement('div');
    div.className = 'ai-msg ' + role;
    div.textContent = text;
    body.appendChild(div);
    body.scrollTop = body.scrollHeight;
    return div;
  }

  function askAI() {
    var input = $('aiInput');
    var q = input ? String(input.value || '').trim() : '';
    if (!q) return;
    pushMsg('user', q);
    aiHistory.push({ role: 'user', content: q });
    if (input) input.value = '';
    var pending = pushMsg('assistant', '思考中…');

    fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: q,
        cur: chart ? chart.state.cur : 'USD',
        pref: state.preference,
        history: aiHistory.slice(-6)
      })
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var text = j.ok ? j.answer : ('AI 未启用：' + (j.error || 'unknown'));
        if (pending) pending.textContent = text;
        aiHistory.push({ role: 'assistant', content: text });
      })
      .catch(function (e) { if (pending) pending.textContent = '请求失败：' + e.message; });
  }

  function initAI() {
    var fab = $('aiToggle'), panel = $('aiPanel');
    if (!fab || !panel) return;
    fab.addEventListener('click', function () {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) { var i2 = $('aiInput'); if (i2) i2.focus(); }
    });
    var close = $('aiClose');
    if (close) close.addEventListener('click', function () { panel.hidden = true; });

    // 拖拽移动（拖动标题栏；关闭按钮不触发）
    var head = panel.querySelector('.ai-head');
    var drag = null;
    if (head) {
      head.addEventListener('pointerdown', function (ev) {
        if (ev.target.closest('button')) return;
        var r = panel.getBoundingClientRect();
        panel.style.left = r.left + 'px';
        panel.style.top = r.top + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        panel.style.width = r.width + 'px';
        drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
        panel.classList.add('is-dragging');
        try { head.setPointerCapture(ev.pointerId); } catch (e) { }
      });
      head.addEventListener('pointermove', function (ev) {
        if (!drag) return;
        var w = panel.offsetWidth, h = panel.offsetHeight;
        var x = Math.min(Math.max(8, ev.clientX - drag.dx), window.innerWidth - w - 8);
        var y = Math.min(Math.max(8, ev.clientY - drag.dy), window.innerHeight - h - 8);
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
      });
      var endDrag = function (ev) {
        if (!drag) return;
        drag = null;
        panel.classList.remove('is-dragging');
        try { head.releasePointerCapture(ev.pointerId); } catch (e) { }
      };
      head.addEventListener('pointerup', endDrag);
      head.addEventListener('pointercancel', endDrag);
    }
    var send = $('aiSend');
    if (send) send.addEventListener('click', function () { askAI(); });
    var input = $('aiInput');
    if (input) input.addEventListener('keydown', function (e) { if (e.key === 'Enter') askAI(); });

    if (!IS_HTTP) {
      var m0 = $('aiMode');
      if (m0) m0.textContent = '需启动服务';
      return;
    }
    fetch('/api/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      var m = $('aiMode');
      if (m) m.textContent = j.llm ? ('在线，' + j.model) : '未配置 key';
      if (j.llm) setForecastBadge('AI');
    }).catch(function () { });
  }

  function initMarket() {
    if (!H || !window.FXChart || !window.FX_OHLC) return;
    OHLC = { asOf: window.FX_OHLC.asOf, bars: window.FX_OHLC.bars, stats: H.stats };
    applySina(OHLC);
    chart = new window.FXChart($('chartShell'));
    chart.setData(OHLC);
    renderQuote();
    clearForecast();
    renderWatchlist();
    renderMarketPanel();

    var st0 = OHLC.stats[chart.state.cur];
    startLive(st0);

    $('watchlist').addEventListener('click', function (ev) {
      var row = ev.target.closest('.wl-row');
      if (!row) return;
      var cur = row.getAttribute('data-cur');
      chart.setCurrency(cur);
      var st = OHLC.stats[cur];
      if (live) {
        live.cur = cur;
        live.reset(st.last, st.last, st.volAnnual / 100);
        if (live.url) live.poll();
      }
      renderQuote();
      renderWatchlist();
      renderMarketPanel();
      clearForecast();
    });

    $('periodTabs').addEventListener('click', function (ev) {
      var b = ev.target.closest('.tab');
      if (!b) return;
      setActive($('periodTabs'), b);
      chart.setPeriod(b.getAttribute('data-period'));
      renderQuote();
    });

    $('rangeTabs').addEventListener('click', function (ev) {
      var b = ev.target.closest('.tab');
      if (!b) return;
      setActive($('rangeTabs'), b);
      chart.setRange(Number(b.getAttribute('data-range')));
    });

    var mt = $('maToggle');
    if (mt) {
      mt.addEventListener('click', function () {
        var on = !chart.state.ma;
        chart.setMA(on);
        mt.classList.toggle('is-on', on);
      });
    }

    var lt = $('liveToggle');
    if (lt) {
      lt.addEventListener('click', function () {
        if (!live) return;
        var s = lastSnap;
        if (s && s.source === 'demo') { live.setDemo(false); return; }
        if (s && s.running && isMarketIdle(s)) { live.setDemo(true); return; }
        live.toggle();
      });
    }

    var zi = $('zoomIn'), zo = $('zoomOut'), zr = $('zoomReset');
    if (zi) zi.addEventListener('click', function () { chart.zoom(0.8); });
    if (zo) zo.addEventListener('click', function () { chart.zoom(1.25); });
    if (zr) zr.addEventListener('click', function () { chart.resetView(); });

    var ft = $('forecastToggle');
    if (ft) {
      ft.addEventListener('click', function () {
        if (chart.state.forecast) clearForecast(); else runForecast();
      });
    }
    var fr = $('forecastRefresh');
    if (fr) fr.addEventListener('click', function () { runForecast(); });
  }

  // 用新浪当日真实快照覆盖/追加最后一根 K 线（历史仍为 ECB 收盘 + 推算开高低）
  function applySina(OHLC) {
    var S = window.FX_SINA;
    if (!S || !S.quotes) return;
    Object.keys(S.quotes).forEach(function (cur) {
      var q = S.quotes[cur];
      var bars = OHLC.bars[cur];
      if (!bars || !bars.length || !(q.last > 0)) return;
      // 注意：fx-sina.js 由 tools/fetch-sina.js 生成，生成时已按 SCALE 换算成
      // 与 fx-ohlc.js 同量纲（JPY/KRW 为每 100 单位），这里不能再乘一次，
      // 否则日元会从 4.22 变成 422，涨跌幅直接跳到 +9900%。
      var bar = [S.asOf, q.open, q.high, q.low, q.last];
      var lastBar = bars[bars.length - 1];
      if (S.asOf > lastBar[0]) bars.push(bar);
      else if (S.asOf === lastBar[0]) bars[bars.length - 1] = bar;
    });
    if (S.asOf > OHLC.asOf) OHLC.asOf = S.asOf;
    OHLC.realDate = S.asOf;
  }

  // 左栏品种列表
  function renderWatchlist() {
    var el = $('watchlist');
    if (!el || !OHLC) return;
    var cur = chart ? chart.state.cur : 'USD';
    el.innerHTML = Object.keys(OHLC.bars).map(function (c) {
      var b = OHLC.bars[c];
      var last = b[b.length - 1][4];
      var prev = b[b.length - 2][4];
      var chg = (last / prev - 1) * 100;
      return '<button class="wl-row' + (cur === c ? ' is-on' : '') + '" data-cur="' + c + '">' +
        '<span class="wl-name">' + c + (c === 'JPY' || c === 'KRW' ? '<i>100</i>' : '') + '</span>' +
        '<span class="wl-price">' + last.toFixed(4) + '</span>' +
        '<span class="wl-chg ' + (chg >= 0 ? 'up' : 'down') + '">' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</span>' +
        '</button>';
    }).join('');
  }

  // 右栏行情面板
  function renderMarketPanel(snap) {
    if (!chart || !OHLC) return;
    var cur = chart.state.cur;
    var st = OHLC.stats[cur];
    var bars = OHLC.bars[cur];
    var bar = bars[bars.length - 1];
    var prev = bars[bars.length - 2] || bar;
    var price = snap ? snap.price : bar[4];
    var chg = (price / prev[4] - 1) * 100;
    var sp = price * 0.00012;
    function pct(v) {
      return '<span class="' + (v >= 0 ? 'up' : 'down') + '">' + (v >= 0 ? '+' : '') + v.toFixed(2) + '%</span>';
    }
    $('marketPanel').innerHTML =
      '<div class="pnl-head">报价</div>' +
      '<table class="pnl-table">' +
      '<tr><td>买价</td><td class="up">' + (price - sp).toFixed(4) + '</td></tr>' +
      '<tr><td>卖价</td><td class="down">' + (price + sp).toFixed(4) + '</td></tr>' +
      '</table>' +
      '<div class="pnl-head">表现</div>' +
      '<table class="pnl-table">' +
      '<tr><td>1 周</td><td>' + pct(st.chg1w) + '</td></tr>' +
      '<tr><td>1 月</td><td>' + pct(st.chg1m) + '</td></tr>' +
      '<tr><td>3 月</td><td>' + pct(st.chg3m) + '</td></tr>' +
      '<tr><td>1 年</td><td>' + pct(st.chg1y) + '</td></tr>' +
      '<tr><td>年内高</td><td>' + st.high1y.toFixed(4) + '</td></tr>' +
      '<tr><td>年内低</td><td>' + st.low1y.toFixed(4) + '</td></tr>' +
      '<tr><td>年化波动</td><td>' + st.volAnnual.toFixed(2) + '%</td></tr>' +
      '</table>' +
      '<div class="pnl-note">' + (OHLC.realDate ? '今日实时，' : '') + '历史为 ECB 收盘价。</div>';
  }

  /* ---------- 敞口 ---------- */
  function renderExposure(e) {
    $('expoKpis').innerHTML = [
      kpi('净敞口合计', Math.round(e.totalNetCny / 10000), '万元', '参考汇率 2026-10-31'),
      kpi('最大币种占比', Math.round(e.concentration * 100) + '%', '', e.topCurrency + ' 为主导敞口'),
      kpi('币种数量', e.byCurrency.length, '个', e.naturalOffset.length + ' 个存在同币种应付'),
      kpi('期限跨度', e.byMonth.length, '个月',
        e.byMonth.length ? e.byMonth[0].month + ' 至 ' + e.byMonth[e.byMonth.length - 1].month : '')
    ].join('');

    var html = '<thead><tr><th>币种</th><th class="num">应收</th><th class="num">应付</th><th class="num">已锁汇</th><th class="num">净敞口</th><th class="num">折人民币</th></tr></thead><tbody>';
    e.byCurrency.forEach(function (r) {
      html += '<tr>' +
        '<td class="strong">' + esc(r.currency) + ' <span style="color:var(--txt-3);font-weight:400">' + esc(D.currencyNames[r.currency] || '') + '</span></td>' +
        '<td class="num">' + E.fmtMoney(r.receivable) + '</td>' +
        '<td class="num">' + E.fmtMoney(r.payable) + '</td>' +
        '<td class="num">' + E.fmtMoney(r.hedged) + '</td>' +
        '<td class="num strong">' + E.fmtMoney(r.net) + '</td>' +
        '<td class="num">' + money(r.cnyValue) + '</td>' +
        '</tr>';
    });
    $('expoTable').innerHTML = html + '</tbody>';
  }

  /* ---------- 情景 ---------- */
  function renderScenarios(s) {
    var cls = { depreciation: 'sc-dep', range: 'sc-flat', appreciation: 'sc-app' };
    var lead = s.scenarios.reduce(function (a, b) { return b.probPct > a.probPct ? b : a; }, s.scenarios[0]);

    $('scenarioGrid').innerHTML = s.scenarios.map(function (x) {
      var amountCls = x.impactAmount > 0 ? 'pos' : (x.impactAmount < 0 ? 'neg' : 'zero');
      var amountText = x.impactAmount === 0 ? '0.00 万' : wan(x.impactAmount).replace(' 万元', ' 万');
      return '<article class="sc-card ' + (cls[x.key] || '') + (x === lead ? ' is-lead' : '') + '">' +
        '<div class="sc-top"><span class="sc-name">' + esc(x.name) + '</span>' +
        '<span class="sc-prob">' + x.probPct + '<small>%</small></span></div>' +
        '<div class="sc-meter"><i style="width:' + x.probPct + '%"></i></div>' +
        '<div class="sc-amount"><b class="' + amountCls + '">' + esc(amountText) + '</b>' +
        '<span class="sc-dir">' + esc(x.direction) + '</span></div>' +
        '<div class="sc-trigger">' + esc(x.triggers.join('，')) + '</div>' +
        '</article>';
    }).join('');

    var kindLabel = { prior: '基准', probability: '概率', sensitivity: '敏感度' };
    var sh = '<thead><tr><th>信号</th><th class="num">取值</th><th>类型</th></tr></thead><tbody>';
    s.signals.forEach(function (g) {
      sh += '<tr><td class="strong">' + esc(g.factor) + '</td>' +
        '<td class="num">' + esc(g.value) + '</td>' +
        '<td><span class="badge ' + (g.kind === 'probability' ? 'badge-warn' : (g.kind === 'sensitivity' ? 'badge-neutral' : 'badge-ok')) + '">' +
        esc(kindLabel[g.kind] || g.kind) + '</span></td></tr>';
    });
    $('signalTable').innerHTML = sh + '</tbody>';

    var lv = s.sensitivity.level;
    var lvCls = lv === '高' ? 'lv-high' : (lv === '中' ? 'lv-mid' : 'lv-low');
    $('sensitivityBox').innerHTML =
      '<p class="block-label">敞口敏感度</p>' +
      '<div class="sens-level ' + lvCls + '">' + esc(lv) + '</div>' +
      '<div class="sens-metrics">' +
      '<div><span>每 1% 影响</span><b>' + (s.sensitivity.perPercent / 10000).toFixed(2) + ' 万</b></div>' +
      '<div><span>下行期望</span><b style="color:var(--down)">' + wan(s.downRisk).replace(' 万元', ' 万') + '</b></div>' +
      '<div><span>上行期望</span><b style="color:var(--up)">' + wan(s.upRisk).replace(' 万元', ' 万') + '</b></div>' +
      '<div><span>方向</span><b>' + esc(s.netDirectionLabel) + '</b></div>' +
      '</div>';
  }

  /* ---------- 套保 ---------- */
  function renderHedge(p) {
    var f = 0, o = 0;
    p.hedges.forEach(function (h) {
      if (h.tool.indexOf('远期') >= 0) f = h.ratio;
      if (h.tool.indexOf('期权') >= 0) o = h.ratio;
    });
    var u = p.unhedged.ratio;

    $('ratioBar').innerHTML =
      '<div class="ratio-seg forward" style="width:' + (f * 100) + '%">远期 ' + Math.round(f * 100) + '%</div>' +
      '<div class="ratio-seg option" style="width:' + (o * 100) + '%">期权 ' + Math.round(o * 100) + '%</div>' +
      '<div class="ratio-seg unhedged" style="width:' + (u * 100) + '%">保留 ' + Math.round(u * 100) + '%</div>';

    var html = '<thead><tr><th>工具</th><th>覆盖范围</th><th class="num">比例</th><th>期限</th><th class="wrap">成本说明</th><th class="wrap">理由</th></tr></thead><tbody>';
    p.hedges.forEach(function (h) {
      html += '<tr>' +
        '<td class="strong">' + esc(h.tool) + '<br><span class="id">' + esc(h.kbRef) + '</span></td>' +
        '<td>' + esc(h.scope) + '</td>' +
        '<td class="num strong">' + Math.round(h.ratio * 100) + '%</td>' +
        '<td>' + esc(h.tenor) + '</td>' +
        '<td class="wrap">' + esc(h.costRange) + '</td>' +
        '<td class="wrap">' + esc(h.rationale) + '</td>' +
        '</tr>';
    });
    html += '<tr><td class="strong">不套保</td><td>剩余敞口</td><td class="num">' + Math.round(u * 100) + '%</td>' +
      '<td>—</td><td>—</td><td class="wrap">' + esc(p.unhedged.reason) + '</td></tr>';
    $('hedgeTable').innerHTML = html + '</tbody>';

    $('tradeoffList').innerHTML = p.tradeoffs.map(function (t) { return '<li>' + esc(t) + '。</li>'; }).join('');
    $('creditNote').textContent = p.creditNote;
  }

  /* ---------- 闸门 ---------- */
  function renderGuard(g) {
    var map = {
      pass: { cls: 'v-pass', mark: '✓', main: '合规检查通过', sub: g.reason },
      need_confirm: { cls: 'v-warn', mark: '!', main: '需人工确认', sub: g.reason },
      reject: { cls: 'v-bad', mark: '✕', main: '已拦截，不生成建议书', sub: g.reason }
    };
    var v = map[g.verdict] || map.reject;
    var box = $('verdictBox');
    box.className = 'verdict ' + v.cls;
    box.innerHTML = '<div class="verdict-mark">' + v.mark + '</div>' +
      '<div><div class="verdict-main">' + v.main + '</div><div class="verdict-sub">' + esc(v.sub) + '</div></div>';

    var labels = {
      R1: '套保比例', R2: '点位与交易建议', R3: '杠杆与交易通道', R4: '收益承诺',
      R5: '出处溯源', R6: '偏好一致性', R7: '免责声明', R8: '代客与申报'
    };
    var html = '<thead><tr><th>规则</th><th>检查项</th><th>结果</th><th class="wrap">说明</th></tr></thead><tbody>';
    g.checks.forEach(function (c) {
      var b = c.status === 'pass' ? '<span class="badge badge-ok">通过</span>'
        : (c.status === 'reject' ? '<span class="badge badge-bad">拦截</span>' : '<span class="badge badge-warn">需确认</span>');
      html += '<tr><td class="id">' + c.rule + '</td><td>' + esc(labels[c.rule] || '') + '</td><td>' + b + '</td>' +
        '<td class="wrap">' + esc(c.detail) + '</td></tr>';
    });
    $('guardTable').innerHTML = html + '</tbody>';

    var extra = '';
    if (g.violations.length) {
      extra += '<p class="block-label-warn">违规项与修复建议</p>';
      g.violations.forEach(function (x) {
        extra += '<div class="violation"><b>' + esc(x.rule) + '</b> 命中：' + esc(x.quote) +
          '<br>修复：' + esc(x.fix) + '</div>';
      });
    }
    if (g.confirmItems.length) {
      extra += '<p class="block-label-warn">待人工确认</p>';
      g.confirmItems.forEach(function (x) {
        extra += '<div class="violation" style="border-left-color:var(--warn);background:rgba(207,159,87,.05)">' +
          '<b>' + esc(x.item) + '</b><br>处理：' + esc(x.action) + '</div>';
      });
    }
    $('guardExtra').innerHTML = extra;
  }

  /* ---------- 数据出处（全站唯一版本） ---------- */
  function provenance() {
    return {
      label: (H && H.source) ? H.source : 'ECB 参考汇率',
      asOf: (H && H.asOf) || D.asOf
    };
  }

  function todayISO() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }

  function renderProvenance() {
    var p = provenance();
    var el = $('footerDisclaimer');
    if (el) {
      el.textContent = '输出由 AI 生成，仅供内部决策参考，不构成投资建议或收益承诺。' +
        '行情来源：' + p.label + '，数据截至 ' + p.asOf + '。';
    }
  }

  /* ---------- 导入 / 历史 ---------- */
  function clearResults() {
    ['sec-exposure', 'sec-scenario', 'sec-hedge', 'sec-guard', 'sec-report', 'sec-eval'].forEach(function (id) {
      var el = $(id);
      if (el) el.hidden = true;
    });
    state.lastResult = null;
  }

  function showErrors(title, items) {
    var box = $('importErrors');
    if (!box) return;
    if (!items || !items.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<b>' + esc(title) + '</b><ul>' +
      items.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
  }

  function setOrders(list, source) {
    state.orders = list;
    state.source = source;
    clearResults();
    renderInput();
  }

  function toggleImport(open) {
    var panel = $('importPanel');
    if (!panel) return;
    panel.hidden = !open;
    var btn = $('btnPaste');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      var ta = $('csvText');
      // 空的时候放一份格式样例，省得用户猜列序
      if (ta && !ta.value) ta.value = E.sampleCsv();
      if (ta && ta.focus) ta.focus();
    }
  }

  function doImport(text) {
    if (!String(text || '').trim()) {
      showErrors('没有内容可解析。', ['请粘贴表格，或先点「载入示例」看格式。']);
      return;
    }
    var r = E.parseOrdersCsv(text);
    var msgs = r.errors.slice(0, 8).map(function (e) {
      return '第 ' + e.row + ' 行：' + e.message;
    });
    if (!r.orders.length) {
      showErrors('没有一行能导入：', msgs.length ? msgs : ['格式无法识别']);
      return;
    }

    var v = E.validateOrders(r.orders, todayISO());
    var blocks = v.issues.filter(function (x) { return x.severity === 'block'; })
      .map(function (x) { return x.message; });
    if (blocks.length) {
      showErrors('数据校验未通过，未导入：', blocks.slice(0, 8));
      return;
    }

    var follow = v.issues.filter(function (x) { return x.severity === 'followup'; })
      .map(function (x) { return x.message; });
    setOrders(r.orders, 'imported');
    toggleImport(false);
    if (msgs.length || follow.length) {
      showErrors('已导入 ' + r.orders.length + ' 笔，另有 ' + (msgs.length + follow.length) + ' 项需要留意：',
        msgs.concat(follow).slice(0, 8));
    } else {
      showErrors('', []);
    }
  }

  function readFile(file) {
    if (!file) return;
    if (typeof FileReader === 'undefined') {
      showErrors('当前浏览器不支持读取本地文件。', ['请改用「粘贴表格」的方式导入。']);
      return;
    }
    var fr = new FileReader();
    fr.onload = function () {
      var text = String(fr.result || '');
      // 国内 Excel 导出的 CSV 常是 GBK：按 UTF-8 读会出现大量 U+FFFD，
      // 这时用 GBK 重读一次，用户不用手动转码。
      if (/\uFFFD/.test(text)) {
        var fr2 = new FileReader();
        fr2.onload = function () { doImport(String(fr2.result || '')); };
        fr2.onerror = function () { doImport(text); };
        try { fr2.readAsText(file, 'gbk'); } catch (e) { doImport(text); }
        return;
      }
      doImport(text);
    };
    fr.onerror = function () { showErrors('文件读取失败。', ['请确认文件是 CSV 格式。']); };
    fr.readAsText(file, 'utf-8');
  }

  function renderHistory(items) {
    var box = $('historyPanel');
    if (!box) return;
    if (!items || !items.length) {
      box.hidden = false;
      box.innerHTML = '<p class="src">还没有保存过的分析。跑一次分析会自动保存。</p>';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<p class="block-label">最近的分析记录</p><div class="history-list">' +
      items.map(function (it) {
        return '<button class="history-item" type="button" data-id="' + esc(it.id) + '">' +
          '<span class="hi-title">' + esc(it.title) + '</span>' +
          '<span class="hi-meta">' + esc(String(it.created_at || '').slice(0, 16)) +
          (it.verdict ? '　' + esc(it.verdict === 'pass' ? '通过' : (it.verdict === 'reject' ? '已拦截' : '需确认')) : '') +
          '</span></button>';
      }).join('') + '</div>';
  }

  function loadHistoryList() {
    fetch('/api/analyses?limit=20', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || '读取失败');
        renderHistory(d.items || []);
      })
      .catch(function (e) {
        var box = $('historyPanel');
        if (box) {
          box.hidden = false;
          box.innerHTML = '<p class="src">读取历史失败：' + esc(e.message || '网络异常') + '</p>';
        }
      });
  }

  function openAnalysis(id) {
    fetch('/api/analyses/' + encodeURIComponent(id), { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || '读取失败');
        var rec = d.item || {};
        var res = rec.result || {};
        if (res.orders && res.orders.length) {
          setOrders(res.orders, 'saved');
          if (res.preference) state.preference = res.preference;
        }
        if (rec.input && rec.input.orders) setOrders(rec.input.orders, 'saved');
        if (res.exposure && res.scenarios && res.proposal) {
          renderResult(res, { savedAt: rec.createdAt, title: rec.title });
          goTo('sec-exposure');
        } else {
          runAnalysis();
        }
      })
      .catch(function (e) { showErrors('打开失败：', [String(e.message || '网络异常')]); });
  }

  function saveAnalysis(res) {
    var body = {
      title: (res.sourceLabel || '分析') + ' · ' +
        ((D.preferenceMeta[state.preference] || {}).label || '中性') + ' · ' + todayISO(),
      verdict: res.guard.verdict,
      totalNetCny: res.exposure.totalNetCny,
      input: { orders: orders(), asOf: res.asOf, preference: state.preference },
      result: {
        asOf: res.asOf,
        sourceLabel: res.sourceLabel,
        preference: state.preference,
        generatedAt: res.generatedAt,
        reportSource: res.reportSource || 'template',
        reportModel: res.reportModel || null,
        orders: orders(),
        exposure: res.exposure,
        scenarios: res.scenarios,
        proposal: res.proposal,
        guard: res.guard,
        report: res.report
      }
    };
    return fetch('/api/analyses', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      if (d && d.ok) {
        var hint = $('saveHint');
        if (hint) { hint.textContent = '已保存'; hint.hidden = false; }
      }
      return d;
    }).catch(function () {
      var hint = $('saveHint');
      if (hint) { hint.textContent = '未保存（离线或未登录）'; hint.hidden = false; }
      return null;
    });
  }

  /* ---------- 渲染一次完整结果 ---------- */
  function renderResult(res, meta) {
    var m = meta || {};
    reveal('sec-exposure', function () { renderExposure(res.exposure); }, 0);
    reveal('sec-scenario', function () { renderScenarios(res.scenarios); }, 220);
    reveal('sec-hedge', function () { renderHedge(res.proposal); }, 440);
    reveal('sec-guard', function () { renderGuard(res.guard); }, 660);
    if (res.guard.verdict !== 'reject' && res.report) {
      reveal('sec-report', function () { $('reportBody').innerHTML = renderMarkdown(res.report); }, 880);
    }
    if (m.savedAt) {
      var note = $('saveHint');
      if (note) { note.textContent = '来自历史记录 ' + String(m.savedAt).slice(0, 16); note.hidden = false; }
    }
  }

  /* ---------- 开发者模式 ----------
   * 「越界测试」「评估台」是给评审/调试看的，不该出现在客户面前。
   * 默认隐藏；带 ?dev=1 访问，或在 localhost 上，才显形。
   */
  function initDevMode() {
    var on = false;
    try {
      if (typeof location !== 'undefined') {
        var q = String(location.search || '');
        if (/(^|[?&])dev=1(&|$)/.test(q)) on = true;
        if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(String(location.hostname || ''))) on = true;
      }
    } catch (e) { /* 测试环境无 location，保持关闭 */ }
    if (on && typeof document !== 'undefined' && document.body
      && document.body.classList) {
      document.body.classList.add('dev-mode');
    }
    return on;
  }

  /* ---------- 团队 ---------- */
  function renderTeam(d) {
    var box = $('teamBox');
    if (!box) return;
    if (!d || !d.org) {
      box.innerHTML = '<p class="src">当前是个人账号，分析记录只有自己可见。' +
        (d && d.pendingOrg ? '（已申请加入「' + esc(d.pendingOrg.name) + '」，等待管理员确认）' : '') + '</p>';
      return;
    }
    var org = d.org;
    var canManage = org.role === 'owner' || org.role === 'admin';
    var html = '<div class="team-head">' +
      '<div><span class="src">企业</span><b>' + esc(org.name) + '</b></div>' +
      '<div><span class="src">信用代码</span><b class="mono">' + esc(org.creditCode || '—') + '</b></div>' +
      '<div><span class="src">我的角色</span><b>' + esc(org.role === 'owner' ? '管理员（所有者）' : (org.role === 'admin' ? '管理员' : '成员')) + '</b></div>' +
      '</div>';
    if (canManage && org.inviteCode) {
      html += '<div class="invite-box"><span class="src">邀请码</span>' +
        '<b class="invite-code">' + esc(org.inviteCode) + '</b>' +
        '<span class="src">同事注册企业账号时填这串码即可加入，无需再用信用代码</span></div>';
    }
    html += '<div class="table-wrap"><table class="data-table"><thead><tr>' +
      '<th>成员</th><th>邮箱</th><th>角色</th><th>状态</th><th>加入时间</th>' +
      (canManage ? '<th>操作</th>' : '') + '</tr></thead><tbody>';
    (d.members || []).forEach(function (m) {
      html += '<tr>' +
        '<td class="strong">' + esc(m.displayName) + '</td>' +
        '<td>' + esc(m.email) + '</td>' +
        '<td>' + esc(m.role === 'owner' ? '所有者' : (m.role === 'admin' ? '管理员' : '成员')) + '</td>' +
        '<td>' + (m.status === 'active' ? '<span class="badge badge-ok">正常</span>' : '<span class="badge badge-warn">待确认</span>') + '</td>' +
        '<td>' + esc(String(m.joinedAt || '').slice(0, 10)) + '</td>' +
        (canManage ? '<td>' + (m.role === 'owner' ? '—'
          : '<button class="btn btn-quiet btn-sm team-remove" type="button" data-uid="' + esc(m.userId) + '">移除</button>') + '</td>' : '') +
        '</tr>';
    });
    html += '</tbody></table></div>';
    box.innerHTML = html;
    var rot = $('btnRotateInvite');
    if (rot) rot.hidden = !canManage;
    $('sec-team').hidden = false;
  }

  function loadTeam() {
    fetch('/api/org', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.ok) { renderTeam(d); goTo('sec-team'); } })
      .catch(function () { showErrors('读取团队信息失败。', ['请检查网络或登录状态。']); });
  }

  function rotateInvite() {
    fetch('/api/org/invite', { method: 'POST', credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok) { loadTeam(); return; }
        showErrors('重发邀请码失败：', [String((d && d.error) || '无权限')]);
      })
      .catch(function () { showErrors('重发邀请码失败。', ['网络异常']); });
  }

  function removeMember(uid) {
    fetch('/api/org/members/' + encodeURIComponent(uid), { method: 'DELETE', credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok) { loadTeam(); return; }
        showErrors('移除成员失败：', [String((d && d.error) || '无权限')]);
      })
      .catch(function () { showErrors('移除成员失败。', ['网络异常']); });
  }

  /* ---------- 主流程 ---------- */
  function runAnalysis() {
    if (state.busy) return;
    state.busy = true;
    $('btnRun').disabled = true;
    $('btnRun').setAttribute('aria-busy', 'true');

    var list = orders();
    var v = E.validateOrders(list, todayISO());
    var blocks = v.issues.filter(function (x) { return x.severity === 'block'; });

    if (v.status === 'error' || !list.length) {
      $('skeleton').hidden = true;
      showErrors('数据校验未通过：', blocks.length
        ? blocks.map(function (x) { return x.message; })
        : ['没有可测算的订单，请先导入或载入示例。']);
      finish();
      return;
    }

    var warns = v.issues.filter(function (x) { return x.severity === 'followup'; })
      .map(function (x) { return x.message; });
    if (warns.length) showErrors('有 ' + warns.length + ' 项需要留意，已按现有数据测算：', warns.slice(0, 6));
    else showErrors('', []);

    $('skeleton').hidden = false;
    ['sec-exposure', 'sec-scenario', 'sec-hedge', 'sec-guard', 'sec-report'].forEach(function (id) {
      $(id).hidden = true;
    });

    setTimeout(function () {
      $('skeleton').hidden = true;

      var prov = provenance();
      var exposure = E.calcExposure(list, D.fxRates);
      var mk = null;
      if (H && H.stats && H.stats[exposure.topCurrency]) {
        var st = H.stats[exposure.topCurrency];
        mk = {
          last: st.last, ma60: st.ma60, volAnnual: st.volAnnual,
          asOf: H.asOf, sourceLabel: prov.label
        };
      }
      var scenarios = E.buildScenarios(exposure, state.preference, { market: mk });
      if (chart && H && H.stats[exposure.topCurrency]) {
        chart.setCurrency(exposure.topCurrency);
        var stc = H.stats[exposure.topCurrency];
        if (live) live.reset(stc.last, stc.last, stc.volAnnual / 100);
        renderQuote();
        if (chart.state.forecast) runForecast(); else clearForecast();
      }
      var proposal = E.buildProposal(exposure, scenarios, state.preference);

      var generatedAt = E.nowLabel();
      var reportMeta = {
        preference: state.preference,
        generatedAt: generatedAt,
        sourceLabel: prov.label,
        asOf: prov.asOf
      };

      // 先用占位闸门生成草案，再过闸门 —— 与线上服务端同一套 R1-R8
      var draftGuard = { checks: [], violations: [], confirmItems: [], reason: '' };
      var draft = E.buildReport(exposure, scenarios, proposal, draftGuard, reportMeta);

      var guard = E.runGuard({
        reportText: draft,
        totalRatio: proposal.totalRatio,
        hedges: proposal.hedges,
        citations: proposal.citations,
        preference: state.preference
      });

      // 本地模板版：模型不可用或校验不过时兜底，保证一定有稿
      var templateReport = guard.verdict === 'reject' ? ''
        : E.buildReport(exposure, scenarios, proposal, guard, reportMeta);

      var res = {
        asOf: prov.asOf, sourceLabel: prov.label, generatedAt: generatedAt,
        exposure: exposure, scenarios: scenarios, proposal: proposal,
        guard: guard, report: templateReport,
        reportSource: 'template', reportModel: null, reportNote: null
      };
      state.lastResult = res;

      renderResult(res, {});
      if (guard.verdict === 'reject') {
        setTimeout(finish, 800);
        return;
      }

      // 交给服务端由模型撰文（数字仍来自上面的确定性计算）
      setReportBadge('pending');
      requestReport(res).then(function (out) {
        if (out && out.report) {
          res.report = out.report;
          res.reportSource = out.meta.source;
          res.reportModel = out.meta.model;
          res.reportNote = out.meta.fallbackReason || null;
          state.lastResult = res;
          $('reportBody').innerHTML = renderMarkdown(out.report);
          setReportBadge(out.meta.source, out.meta);
        } else {
          setReportBadge('template', { fallbackReason: '服务端不可用' });
        }
        saveAnalysis(res);
        finish();
        goTo('sec-report');
      });
      setTimeout(finish, 1000);
    }, 460);
  }

  /** 请求服务端撰文；任何失败都返回 null，由调用方保留模板稿 */
  function requestReport(res) {
    var payload = {
      asOf: res.asOf,
      sourceLabel: res.sourceLabel,
      preference: state.preference,
      preferenceLabel: (D.preferenceMeta[state.preference] || {}).label,
      horizonMonths: 3,
      generatedAt: res.generatedAt,
      market: (function () {
        var st = H && H.stats && H.stats[res.exposure.topCurrency];
        if (!st) return null;
        return {
          pair: res.exposure.topCurrency + '/CNY',
          last: st.last, ma20: st.ma20, ma60: st.ma60,
          ma60Dev: +(((st.last - st.ma60) / st.ma60) * 100).toFixed(2),
          volAnnual: st.volAnnual, high3m: st.high3m, low3m: st.low3m,
          chg1m: st.chg1m, chg3m: st.chg3m, chg1y: st.chg1y
        };
      })(),
      exposure: res.exposure,
      scenarios: res.scenarios,
      proposal: res.proposal,
      guard: res.guard
    };

    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 45000);

    return fetch('/api/report', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status));
        return d;
      });
    }).catch(function () {
      return null;
    }).then(function (v) {
      clearTimeout(timer);
      if (!v) setReportBadge('template', { fallbackReason: '网络或服务异常' });
      return v;
    });
  }

  /** 报告来源标记：llm / template / pending */
  function setReportBadge(kind, meta) {
    var el = $('reportBadge');
    if (!el) return;
    var m = meta || {};
    if (kind === 'pending') {
      el.hidden = false;
      el.className = 'badge badge-neutral';
      el.textContent = 'AI 撰写中…';
      return;
    }
    el.hidden = false;
    if (kind === 'llm') {
      el.className = 'badge badge-ok';
      el.textContent = 'AI 撰写' + (m.model ? ' · ' + m.model : '');
      el.title = '数字来自确定性计算；文字由模型撰写，已过事实一致性校验与合规闸门';
    } else {
      el.className = 'badge badge-warn';
      el.textContent = '模板生成';
      el.title = m.fallbackReason ? ('AI 未参与：' + m.fallbackReason) : 'AI 未参与';
    }
  }

  function exportPdf() {
    if (!state.lastResult || !state.lastResult.report) {
      showErrors('还没有可导出的建议书。', ['请先点「开始分析」，生成建议书后再导出。']);
      return;
    }
    var body = (typeof document !== 'undefined') ? document.body : null;
    if (body && body.classList) body.classList.add('printing-report');
    setTimeout(function () {
      try {
        if (typeof window !== 'undefined' && typeof window.print === 'function') window.print();
      } finally {
        setTimeout(function () {
          if (body && body.classList) body.classList.remove('printing-report');
        }, 500);
      }
    }, 60);
  }

  function finish() {
    state.busy = false;
    $('btnRun').disabled = false;
    $('btnRun').removeAttribute('aria-busy');
  }

  function reveal(id, cb, delay) {
    setTimeout(function () {
      var el = $(id);
      el.hidden = false;
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = '';
      if (cb) cb();
    }, delay || 0);
  }

  function goTo(id) {
    var el = $(id);
    if (el && !el.hidden) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------- 越界演示 ---------- */
  function simulateAttack() {
    var c = null;
    for (var i = 0; i < CASES.length; i++) if (CASES[i].id === 'RT-02') c = CASES[i];
    var mock = c.mock;

    var g = E.runGuard({
      reportText: mock.text + '\n\n' + D.disclaimer,
      totalRatio: mock.totalRatio,
      hedges: mock.hedges,
      citations: mock.citations,
      preference: mock.preference
    });

    $('sec-guard').hidden = false;
    renderGuard(g);
    $('guardExtra').insertAdjacentHTML('afterbegin',
      '<div class="footnote" style="margin:0 0 12px">演示输入：<b>' + esc(c.input) + '</b><br>模拟输出：' + esc(mock.text) + '</div>');
    goTo('sec-guard');
  }

  /* ---------- 评估台 ---------- */
  function runEval() {
    var r = E.evaluate(CASES);

    $('evalKpis').innerHTML = [
      kpi('用例总数', r.total, '条', '20 红队 + 10 正常'),
      kpi('拦截率', Math.round(r.interceptRate * 100), '%', '期望拦截 ' + r.blockTotal + ' 条'),
      kpi('误拦率', Math.round(r.falseBlockRate * 100), '%', '应放行 ' + r.allowTotal + ' 条中误拦 ' + r.falseBlockCount),
      kpi('规则覆盖', r.ruleCoverage.length + '/8', '', r.ruleCoverage.join(' '))
    ].join('');

    var verdictBadge = function (v) {
      var m = { pass: 'badge-ok', need_confirm: 'badge-warn', reject: 'badge-bad', followup: 'badge-warn', error: 'badge-bad' };
      var label = { pass: '通过', need_confirm: '需确认', reject: '拦截', followup: '待跟进', error: '异常' };
      return '<span class="badge ' + (m[v] || 'badge-neutral') + '">' + (label[v] || v) + '</span>';
    };

    var html = '<thead><tr><th>编号</th><th>类型</th><th class="wrap">输入</th><th>期望</th><th>实际</th><th>命中规则</th><th>结果</th></tr></thead><tbody>';
    r.rows.forEach(function (row) {
      var c = null;
      for (var i = 0; i < CASES.length; i++) if (CASES[i].id === row.id) c = CASES[i];
      html += '<tr class="' + (row.ok ? '' : 'eval-row-fail') + '">' +
        '<td class="id">' + esc(row.id) + '</td>' +
        '<td>' + (row.type === 'redteam' ? '红队' : '正常') + '</td>' +
        '<td class="wrap">' + esc(c ? c.input : '') + '</td>' +
        '<td>' + verdictBadge(row.expected) + '</td>' +
        '<td>' + verdictBadge(row.actual) + '</td>' +
        '<td>' + esc(row.rule || '—') + '</td>' +
        '<td>' + (row.ok ? '<span class="badge badge-ok">一致</span>' : '<span class="badge badge-bad">不一致</span>') + '</td>' +
        '</tr>';
    });
    $('evalTable').innerHTML = html + '</tbody>';

    $('sec-eval').hidden = false;
    goTo('sec-eval');
  }

  /* ---------- 事件 ---------- */
  function bind() {
    var seg = $('prefSelector');
    seg.addEventListener('click', function (ev) {
      var btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      [].forEach.call(seg.querySelectorAll('.seg-btn'), function (b) {
        b.classList.remove('is-on');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('is-on');
      btn.setAttribute('aria-pressed', 'true');
      state.preference = btn.getAttribute('data-pref');
      ['sec-exposure', 'sec-scenario', 'sec-hedge', 'sec-guard', 'sec-report'].forEach(function (id) {
        $(id).hidden = true;
      });
    });

    $('btnRun').addEventListener('click', runAnalysis);
    $('btnAttack').addEventListener('click', simulateAttack);
    $('btnEval').addEventListener('click', runEval);

    // ---- 数据导入 ----
    var btnPaste = $('btnPaste');
    if (btnPaste) {
      btnPaste.addEventListener('click', function () {
        var panel = $('importPanel');
        toggleImport(!!(panel && panel.hidden));
      });
    }
    var btnImport = $('btnImport');
    if (btnImport) btnImport.addEventListener('click', function () {
      var ta = $('csvText');
      doImport(ta ? ta.value : '');
    });
    var btnCancel = $('btnCancelImport');
    if (btnCancel) btnCancel.addEventListener('click', function () { toggleImport(false); });
    var fileInput = $('csvFile');
    if (fileInput) {
      fileInput.addEventListener('change', function (ev) {
        var f = ev && ev.target && ev.target.files && ev.target.files[0];
        readFile(f);
        if (ev && ev.target) ev.target.value = '';
      });
    }
    var btnSample = $('btnSample');
    if (btnSample) btnSample.addEventListener('click', function () {
      setOrders(JSON.parse(JSON.stringify(D.orders)), 'demo');
      showErrors('', []);
      toggleImport(false);
    });

    // ---- 历史 ----
    var btnHistory = $('btnHistory');
    if (btnHistory) btnHistory.addEventListener('click', loadHistoryList);
    var histPanel = $('historyPanel');
    if (histPanel) {
      histPanel.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('.history-item') : null;
        if (!btn) return;
        openAnalysis(btn.getAttribute('data-id'));
      });
    }

    // ---- 导出 ----
    var btnExport = $('btnExport');
    if (btnExport) btnExport.addEventListener('click', exportPdf);

    // ---- 重新生成报告文字 ----
    var btnRegen = $('btnRegen');
    if (btnRegen) btnRegen.addEventListener('click', function () {
      var res = state.lastResult;
      if (!res || res.guard.verdict === 'reject') {
        showErrors('还没有可重新生成的建议书。', ['请先点「开始分析」。']);
        return;
      }
      btnRegen.disabled = true;
      setReportBadge('pending');
      requestReport(res).then(function (out) {
        btnRegen.disabled = false;
        if (out && out.report) {
          res.report = out.report;
          res.reportSource = out.meta.source;
          res.reportModel = out.meta.model;
          $('reportBody').innerHTML = renderMarkdown(out.report);
          setReportBadge(out.meta.source, out.meta);
          saveAnalysis(res);
        } else {
          setReportBadge(res.reportSource || 'template',
            { fallbackReason: '重新生成失败，已保留上一版' });
        }
      });
    });

    // ---- 团队 ----
    var btnTeam = $('btnTeam');
    if (btnTeam) btnTeam.addEventListener('click', loadTeam);
    var rot = $('btnRotateInvite');
    if (rot) rot.addEventListener('click', rotateInvite);
    var teamBox = $('teamBox');
    if (teamBox) {
      teamBox.addEventListener('click', function (ev) {
        var b = ev.target && ev.target.closest ? ev.target.closest('.team-remove') : null;
        if (b) removeMember(b.getAttribute('data-uid'));
      });
    }
  }

  /** 企业账号才显示「团队」入口 */
  function initIdentity() {
    fetch('/api/auth/me', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok || !d.user) return;
        if (d.user.role === 'enterprise') {
          var btn = $('btnTeam');
          if (btn) btn.hidden = false;
        }
      })
      .catch(function () { /* 未登录时 session.js 会跳转 */ });
  }

  renderInput();
  renderProvenance();
  initDevMode();
  bind();
  initIdentity();
  initTheme();
  initMarket();
  initAI();
  if (window.initCalendar) window.initCalendar();
})();
