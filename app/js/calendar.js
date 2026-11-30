/* FxGuard 财经日历
 * 数据源：ForexFactory 周历（经本地服务 /api/calendar 代理，规避 CORS）
 * file:// 下使用内置示例快照，页面显式标注「离线示例」，不冒充实盘数据
 */
(function (global) {
  'use strict';

  var FALLBACK = {
    source: 'offline-sample',
    events: [
      { t: 0, date: '2026-10-30', time: '09:30', country: 'AUD', countryName: '澳大利亚', title: 'CPI 季率', impact: 3, forecast: '0.7%', previous: '0.6%', actual: '' },
      { t: 0, date: '2026-10-30', time: '20:00', country: 'EUR', countryName: '欧元区', title: 'GDP 季率初值', impact: 3, forecast: '0.2%', previous: '0.1%', actual: '' },
      { t: 0, date: '2026-10-30', time: '20:30', country: 'USD', countryName: '美国', title: '核心 PCE 物价指数月率', impact: 3, forecast: '0.2%', previous: '0.3%', actual: '' },
      { t: 0, date: '2026-10-31', time: '07:50', country: 'JPY', countryName: '日本', title: '央行利率决议', impact: 3, forecast: '0.50%', previous: '0.50%', actual: '' },
      { t: 0, date: '2026-10-31', time: '09:30', country: 'CNY', countryName: '中国', title: '官方制造业 PMI', impact: 2, forecast: '49.8', previous: '49.5', actual: '' },
      { t: 0, date: '2026-10-31', time: '14:00', country: 'GBP', countryName: '英国', title: 'Nationwide 房价指数月率', impact: 1, forecast: '0.2%', previous: '0.1%', actual: '' }
    ]
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function bjToday() {
    var d = new Date(Date.now() + 8 * 3600 * 1000);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
  }

  function weekday(dateStr) {
    var d = new Date(dateStr + 'T00:00:00Z');
    return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()] || '';
  }

  function stars(n) {
    var out = '';
    for (var i = 1; i <= 3; i++) out += '<i class="star' + (i <= n ? ' on' : '') + '"></i>';
    return out;
  }

  var state = { all: [], filter: 'today', live: false };

  function row(e, now) {
    var done = state.live && e.t > 0 && e.t <= now;
    var pending = state.live && e.t > now;
    return '<tr class="cal-row" data-impact="' + e.impact + '">' +
      '<td class="cal-time">' + esc(e.time) + '</td>' +
      '<td class="cal-imp" title="重要度 ' + e.impact + '/3">' + stars(e.impact) + '</td>' +
      '<td class="cal-evt"><span class="cal-flag" data-c="' + esc(e.country) + '">' + esc(e.country) + '</span>' +
      '<span class="cal-name">' + esc(e.title) + '</span></td>' +
      '<td class="cal-num">' + (esc(e.actual) || '—') + '</td>' +
      '<td class="cal-num">' + (esc(e.forecast) || '—') + '</td>' +
      '<td class="cal-num">' + (esc(e.previous) || '—') + '</td>' +
      '<td class="cal-state ' + (done ? 'done' : '') + '">' +
      (!state.live ? '示例' : done ? '已公布' : pending ? '待公布' : '已公布') + '</td>' +
      '</tr>';
  }

  function render() {
    var tbl = document.getElementById('calTable');
    if (!tbl) return;
    var today = bjToday();
    var now = Date.now();
    var filter = !state.live && state.filter === 'week' ? 'today' : state.filter;
    var todayOnly = state.live && filter === 'today';
    var tabs = document.getElementById('calFilter');
    Array.prototype.forEach.call(tabs.querySelectorAll('.tab'), function (tab) {
      var value = tab.getAttribute('data-f');
      tab.hidden = !state.live && value === 'week';
      if (value === 'today') tab.textContent = state.live ? '今日' : '示例';
      tab.classList.toggle('is-on', value === filter);
      tab.setAttribute('aria-pressed', String(value === filter));
    });
    var list = state.all.filter(function (e) {
      if (todayOnly) return e.date === today;
      if (filter === 'high') return e.impact >= 2;
      return true;
    }).sort(function (a, b) { return (a.t || 0) - (b.t || 0); });

    var head = '<thead><tr>' +
      '<th class="c-time">时间</th><th class="c-imp">重要度</th><th>事件</th>' +
      '<th class="c-num">公布值</th><th class="c-num">预测值</th><th class="c-num">前值</th><th class="c-state">状态</th>' +
      '</tr></thead>';

    if (!list.length) {
      tbl.innerHTML = head + '<tbody><tr><td colspan="7" class="cal-empty">' +
        (todayOnly ? '今天没有关注事件。' : '暂无数据') + '</td></tr></tbody>';
      return;
    }

    var body = '';
    var lastDate = '';
    list.forEach(function (e) {
      if (!todayOnly && e.date !== lastDate) {
        lastDate = e.date;
        body += '<tr class="cal-day"><td colspan="7">' + esc(e.date.slice(5)) + ' ' + weekday(e.date) + '</td></tr>';
      }
      body += row(e, now);
    });
    tbl.innerHTML = head + '<tbody>' + body + '</tbody>';
  }

  function load() {
    var note = document.getElementById('calNote');
    var src = document.getElementById('calSrc');
    if (global.location.protocol === 'file:') {
      state.all = FALLBACK.events;
      state.live = false;
      if (src) src.textContent = '离线示例，非实时';
      if (note) note.textContent = '当前为历史示例。连接服务后可查看本周事件。';
      render();
      return;
    }
    fetch('/api/calendar', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j || !j.events || !j.events.length) throw new Error('empty');
        state.all = j.events;
        state.live = true;
        if (src) src.textContent = 'ForexFactory，北京时间，本周 ' + j.events.length + ' 条';
        if (note) note.textContent = '每周更新，服务端缓存 30 分钟';
        render();
      })
      .catch(function () {
        state.all = FALLBACK.events;
        state.live = false;
        if (src) src.textContent = '离线示例，拉取失败';
        if (note) note.textContent = '接口不可用，已退回示例数据。';
        render();
      });
  }

  global.initCalendar = function () {
    var tabs = document.getElementById('calFilter');
    if (tabs) {
      tabs.addEventListener('click', function (ev) {
        var b = ev.target.closest('.tab');
        if (!b) return;
        state.filter = b.getAttribute('data-f') || 'today';
        render();
      });
    }
    var rf = document.getElementById('calRefresh');
    if (rf) rf.addEventListener('click', load);
    load();
  };
})(window);
