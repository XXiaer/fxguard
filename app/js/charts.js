/* FxGuard — K 线图（Canvas）
 * 蜡烛（像素对齐）+ MA + 单条最高概率推演路径（可开关）+ 缩放平移
 */
(function (global) {
  'use strict';

  var PAD = { top: 22, right: 64, bottom: 22, left: 8 };
  var MIN_BARS = 12;

  function snap(v) {
    var dpr = global.devicePixelRatio || 1;
    return Math.round(v * dpr) / dpr;
  }

  function candleWidth(bs) {
    if (bs >= 2.5 && bs <= 4) return 3;
    var coeff = 1 - (0.2 * Math.atan(Math.max(4, bs) - 4)) / (Math.PI * 0.5);
    var w = Math.floor(bs * coeff);
    return Math.max(1, Math.min(w, Math.floor(bs)));
  }

  function workdays(startDate, n) {
    var d = new Date(startDate + 'T00:00:00');
    var out = [];
    while (out.length < n) {
      d.setDate(d.getDate() + 1);
      var w = d.getDay();
      if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }

  function weekKey(iso) {
    var d = new Date(iso + 'T00:00:00');
    var t = new Date(d.valueOf());
    t.setDate(t.getDate() + 4 - (t.getDay() || 7));
    var y0 = new Date(t.getFullYear(), 0, 1);
    return t.getFullYear() + '-' + Math.ceil(((t - y0) / 86400000 + 1) / 7);
  }

  function aggregate(list, period) {
    if (period === 'D1') return list;
    var out = [], key = null, cur = null;
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      var k = period === 'W1' ? weekKey(b.t) : b.t.slice(0, 7);
      if (k !== key) {
        if (cur) out.push(cur);
        key = k;
        cur = { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c };
      } else {
        cur.h = Math.max(cur.h, b.h);
        cur.l = Math.min(cur.l, b.l);
        cur.c = b.c;
        cur.t = b.t;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  function makePath(last, labels, shift, sigma, target) {
    var end = (target != null && isFinite(target)) ? target : last * (1 + shift);
    return labels.map(function (dt, i) {
      var t = (i + 1) / labels.length;
      var wave = last * sigma * 0.3 * Math.sqrt(t) * (1 - t) * Math.sin(t * Math.PI * 3.2 + shift * 20);
      return { t: dt, v: last + (end - last) * t + wave };
    });
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function Chart(root) {
    this.root = root;
    this.canvas = root.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.tip = root.querySelector('.chart-tip');
    this.state = {
      cur: 'USD', period: 'D1',
      start: null, count: 120,
      forecast: null,          // { key, prob, label }
      showForecast: true,
      ma: true,
      hover: null, drag: null
    };
    this.ohlc = null;
    this.live = null;
    this._bind();
  }

  Chart.prototype.setData = function (d) { this.ohlc = d; this.state.start = null; this.draw(); };
  Chart.prototype.setCurrency = function (c) { this.state.cur = c; this.state.start = null; this.draw(); };
  Chart.prototype.setPeriod = function (p) { this.state.period = p; this.state.start = null; this.draw(); };
  Chart.prototype.setMA = function (on) { this.state.ma = !!on; this.draw(); };
  Chart.prototype.setLive = function (snap) { this.live = snap; this.draw(); };

  // 只接收一条推演路径（概率最高的那条）
  Chart.prototype.setForecast = function (f) { this.state.forecast = f || null; this.draw(); };
  Chart.prototype.setForecastVisible = function (on) { this.state.showForecast = !!on; this.draw(); };

  Chart.prototype.setRange = function (n) {
    var total = this._all().length;
    this.state.count = clamp(n, MIN_BARS, total);
    this.state.start = Math.max(0, total - this.state.count);
    this.draw();
  };

  Chart.prototype.zoom = function (factor) {
    var total = this._all().length;
    var cur = this.state.count;
    this.state.count = clamp(Math.round(cur * factor), MIN_BARS, total);
    var base = this.state.start === null ? total - this.state.count : this.state.start + (cur - this.state.count);
    this.state.start = clamp(base, 0, Math.max(0, total - this.state.count));
    this.draw();
  };

  Chart.prototype.resetView = function () {
    var total = this._all().length;
    this.state.count = Math.min(120, total);
    this.state.start = Math.max(0, total - this.state.count);
    this.draw();
  };

  Chart.prototype._palette = function () {
    var cs = global.getComputedStyle ? global.getComputedStyle(this.root) : null;
    function v(name, fb) {
      if (!cs) return fb;
      var x = cs.getPropertyValue(name);
      return (x && x.trim()) || fb;
    }
    return {
      up: v('--chart-up', '#12805c'),
      down: v('--chart-down', '#c0392b'),
      ma20: v('--chart-ma20', '#c08b3e'),
      ma60: v('--chart-ma60', '#4f9e7f'),
      grid: v('--chart-grid', 'rgba(16,24,40,.07)'),
      axis: v('--chart-axis', 'rgba(71,84,103,.8)'),
      line: v('--chart-line', '#1a56db'),
      band: v('--chart-band', 'rgba(26,86,219,.055)'),
      cross: v('--chart-cross', 'rgba(16,24,40,.3)'),
      tag: v('--chart-tag', '#101828'),
      tagInk: v('--chart-tag-ink', '#fff')
    };
  };

  Chart.prototype._bind = function () {
    var self = this;

    this.canvas.addEventListener('mousemove', function (e) {
      var r = self.canvas.getBoundingClientRect();
      var x = e.clientX - r.left, y = e.clientY - r.top;
      if (self.state.drag) {
        var dx = x - self.state.drag.x;
        var per = self._stepX || 6;
        var total = self._all().length;
        self.state.start = clamp(self.state.drag.start + Math.round(-dx / per), 0, Math.max(0, total - self.state.count));
        if (self.tip) self.tip.style.opacity = 0;
        self.draw();
        return;
      }
      self.state.hover = { x: x, y: y };
      self.draw();
    });

    this.canvas.addEventListener('mouseleave', function () {
      self.state.hover = null;
      if (self.tip) self.tip.style.opacity = 0;
      self.draw();
    });

    this.canvas.addEventListener('mousedown', function (e) {
      var r = self.canvas.getBoundingClientRect();
      var total = self._all().length;
      if (self.state.start === null) self.state.start = Math.max(0, total - self.state.count);
      self.state.drag = { x: e.clientX - r.left, start: self.state.start };
      self.canvas.style.cursor = 'grabbing';
      e.preventDefault();
    });

    global.addEventListener('mouseup', function () {
      if (self.state.drag) {
        self.state.drag = null;
        self.canvas.style.cursor = '';
      }
    });

    this.canvas.addEventListener('wheel', function (e) {
      if (!self.ohlc) return;
      e.preventDefault();
      var total = self._all().length;
      var r = self.canvas.getBoundingClientRect();
      var w = self.root.clientWidth || 900;
      var plotW = w - PAD.left - PAD.right;
      var ratio = clamp((e.clientX - r.left - PAD.left) / plotW, 0, 1);
      var start = self.state.start === null ? Math.max(0, total - self.state.count) : self.state.start;
      var anchor = start + ratio * self.state.count;

      var next = clamp(Math.round(self.state.count * (e.deltaY > 0 ? 1.15 : 0.87)), MIN_BARS, total);
      if (next === self.state.count) return;

      self.state.count = next;
      self.state.start = clamp(Math.round(anchor - ratio * next), 0, Math.max(0, total - next));
      self.draw();
    }, { passive: false });

    this.canvas.addEventListener('dblclick', function () { self.resetView(); });

    if (global.ResizeObserver) {
      new ResizeObserver(function () { self.draw(); }).observe(this.root);
    } else {
      global.addEventListener('resize', function () { self.draw(); });
    }
    if (global.requestAnimationFrame) global.requestAnimationFrame(function () { self.draw(); });
  };

  Chart.prototype._all = function () {
    var src = this.ohlc ? (this.ohlc.bars[this.state.cur] || []) : [];
    var list = src.map(function (a) { return { t: a[0], o: a[1], h: a[2], l: a[3], c: a[4] }; });
    return aggregate(list, this.state.period);
  };

  Chart.prototype.bars = function () {
    var all = this._all();
    var total = all.length;
    if (this.state.start === null) this.state.start = Math.max(0, total - this.state.count);
    this.state.start = clamp(this.state.start, 0, Math.max(0, total - this.state.count));
    var out = all.slice(this.state.start, this.state.start + this.state.count);
    if (this.live && this.live.price && out.length) {
      var lastBar = out[out.length - 1];
      var lo = this.live.open, hi = this.live.high, ll = this.live.low;
      out[out.length - 1] = {
        t: lastBar.t,
        o: lo != null ? lo : lastBar.o,
        h: Math.max(lastBar.h, hi != null ? hi : this.live.price),
        l: Math.min(lastBar.l, ll != null ? ll : this.live.price),
        c: this.live.price
      };
    }
    return out;
  };

  Chart.prototype.draw = function () {
    if (!this.ohlc || !this.ohlc.bars) return;
    var cv = this.canvas, ctx = this.ctx, P = this._palette();
    var dpr = global.devicePixelRatio || 1;
    var w = this.root.clientWidth || 900;
    var h = this.root.clientHeight || 380;

    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = w + 'px';
      cv.style.height = h + 'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var bars = this.bars();
    var n = bars.length;
    if (!n) return;
    var stats = this.ohlc.stats[this.state.cur];
    var last = bars[n - 1].c;
    var sigma = (stats.volAnnual / 100) * Math.sqrt(0.25) * 1.5;

    // 单条推演路径
    var fwd = workdays(this.ohlc.asOf, 63);
    var fc = this.state.forecast;
    var showF = this.state.showForecast && fc && fc.key;
    var shiftByKey = { depreciation: sigma, range: 0, appreciation: -sigma };
    var path = showF ? makePath(last, fwd, shiftByKey[fc.key], sigma, fc.end) : [];
    var bandUp = [], bandLow = [];
    if (showF) {
      for (var bi = 0; bi < path.length; bi++) {
        var bt = (bi + 1) / path.length;
        var sp = last * sigma * 0.7 * Math.sqrt(bt);
        bandUp.push(path[bi].v + sp);
        bandLow.push(path[bi].v - sp);
      }
    }

    var ma20 = [], ma60 = [];
    for (var i = 0; i < n; i++) {
      ma20.push(i >= 19 ? avg(bars, i - 19, i) : null);
      ma60.push(i >= 59 ? avg(bars, i - 59, i) : null);
    }
    function avg(src, a, b) {
      var s = 0;
      for (var k = a; k <= b; k++) s += src[k].c;
      return s / (b - a + 1);
    }

    var vmin = Infinity, vmax = -Infinity;
    for (var b1 = 0; b1 < n; b1++) {
      if (bars[b1].l < vmin) vmin = bars[b1].l;
      if (bars[b1].h > vmax) vmax = bars[b1].h;
    }
    if (this.state.ma) {
      ma20.forEach(function (v) { if (v != null) { vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); } });
      ma60.forEach(function (v) { if (v != null) { vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); } });
    }
    bandUp.forEach(function (v) { vmax = Math.max(vmax, v); });
    bandLow.forEach(function (v) { vmin = Math.min(vmin, v); });
    if (!isFinite(vmin) || !isFinite(vmax) || vmax === vmin) return;
    var padV = (vmax - vmin) * 0.06;
    vmin -= padV; vmax += padV;

    var plotW = w - PAD.left - PAD.right;
    var plotH = h - PAD.top - PAD.bottom;
    var totalN = n + (showF ? fwd.length : 0);
    var stepX = plotW / Math.max(1, totalN - 1);
    this._stepX = stepX;

    function X(i) { return PAD.left + (i + 0.5) * stepX; }
    function Y(v) { return PAD.top + plotH * (1 - (v - vmin) / (vmax - vmin)); }

    // 网格 + 价格轴
    ctx.strokeStyle = P.grid;
    ctx.lineWidth = 1;
    for (var g = 0; g <= 6; g++) {
      var gy = PAD.top + (plotH / 6) * g;
      ctx.beginPath(); ctx.moveTo(PAD.left, gy); ctx.lineTo(w - PAD.right, gy); ctx.stroke();
      ctx.fillStyle = P.axis;
      ctx.font = '10px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillText((vmax - ((vmax - vmin) / 6) * g).toFixed(4), w - PAD.right + 8, gy + 3);
    }

    // 波段高低
    var hiIdx = 0, loIdx = 0;
    for (var k2 = 1; k2 < n; k2++) {
      if (bars[k2].h > bars[hiIdx].h) hiIdx = k2;
      if (bars[k2].l < bars[loIdx].l) loIdx = k2;
    }
    ctx.font = '9.5px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = P.axis;
    ctx.fillText(bars[hiIdx].h.toFixed(4), snap(X(hiIdx)) + 5, snap(Y(bars[hiIdx].h)) - 5);
    ctx.fillText(bars[loIdx].l.toFixed(4), snap(X(loIdx)) + 5, snap(Y(bars[loIdx].l)) + 11);

    // 推演区间带
    if (showF) {
      ctx.beginPath();
      for (var u = 0; u < bandUp.length; u++) {
        var xi = X(n + u);
        if (u === 0) ctx.moveTo(xi, Y(bandUp[u])); else ctx.lineTo(xi, Y(bandUp[u]));
      }
      for (var lo = bandLow.length - 1; lo >= 0; lo--) ctx.lineTo(X(n + lo), Y(bandLow[lo]));
      ctx.closePath();
      ctx.fillStyle = P.band;
      ctx.fill();
    }

    // 蜡烛
    var bw = candleWidth(stepX);
    var wickW = 1 / (global.devicePixelRatio || 1);
    var prevRight = -1e9;
    for (var i2 = 0; i2 < n; i2++) {
      var bar = bars[i2];
      var col = bar.c >= bar.o ? P.up : P.down;
      var cx = snap(X(i2));
      ctx.fillStyle = col;
      ctx.strokeStyle = col;

      var yH = snap(Y(bar.h)), yL = snap(Y(bar.l));
      var yO = snap(Y(bar.o)), yC = snap(Y(bar.c));

      ctx.fillRect(snap(cx - wickW / 2), yH, wickW, Math.max(1, yL - yH));

      var top = Math.min(yO, yC);
      var ht = Math.max(1, Math.abs(yC - yO));
      var left = snap(cx - bw / 2);
      var right = left + bw - 1;
      if (left < prevRight + 1) left = prevRight + 1;
      if (right < left) right = left;
      prevRight = right;

      ctx.fillRect(left, top, right - left + 1, ht);
      if (bw >= 4) {
        ctx.save();
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = 1;
        ctx.strokeRect(left + 0.5, top + 0.5, right - left, Math.max(1, ht - 1));
        ctx.restore();
      }
    }

    if (this.state.ma) {
      this._line(ctx, ma20, X, Y, P.ma20, 1);
      this._line(ctx, ma60, X, Y, P.ma60, 1);
    }

    // 推演路径（单条）
    if (showF) {
      var pcol = fc.key === 'depreciation' ? P.down : (fc.key === 'appreciation' ? P.up : P.line);
      var pts = [{ v: last }].concat(path);
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = pcol;
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      for (var p = 0; p < pts.length; p++) {
        var px = X(n - 1 + p), py = Y(pts[p].v);
        if (p === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();

      // 终点标签：名称 + 概率
      var endV = path[path.length - 1].v;
      var ex2 = X(n - 1 + path.length);
      var ey = Y(endV);
      var tag = (fc.label || '') + ' ' + fc.prob + '%';
      ctx.font = '10px -apple-system, "PingFang SC", sans-serif';
      var tagW = ctx.measureText(tag).width + 12;
      var tagX = Math.min(ex2 + 6, w - PAD.right - tagW - 2);
      ctx.fillStyle = pcol;
      ctx.fillRect(tagX, ey - 8, tagW, 16);
      ctx.fillStyle = P.tagInk;
      ctx.textAlign = 'left';
      ctx.fillText(tag, tagX + 6, ey + 4);
    }

    // 现价
    var lastX = X(n - 1);
    ctx.save();
    ctx.strokeStyle = P.line;
    ctx.globalAlpha = .5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(lastX, Y(last)); ctx.lineTo(w - PAD.right, Y(last)); ctx.stroke();
    ctx.restore();

    ctx.fillStyle = P.tag;
    ctx.fillRect(w - PAD.right + 2, Y(last) - 7, 58, 14);
    ctx.fillStyle = P.tagInk;
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(last.toFixed(4), w - PAD.right + 6, Y(last) + 3);

    // 时间轴
    ctx.fillStyle = P.axis;
    ctx.font = '10px ui-monospace, Consolas, monospace';
    var ticks = Math.min(6, Math.max(3, Math.floor(plotW / 110)));
    for (var t2 = 0; t2 <= ticks; t2++) {
      var idx = Math.round((totalN - 1) / ticks * t2);
      var lb = idx < n ? bars[idx].t.slice(2).replace(/-/g, '/') : (fwd[idx - n] || '');
      if (!lb) continue;
      ctx.textAlign = t2 === 0 ? 'left' : (t2 === ticks ? 'right' : 'center');
      ctx.fillText(lb, X(idx), PAD.top + plotH + 14);
    }

    // 十字光标
    var hv = this.state.hover;
    if (hv && !this.state.drag && hv.x > PAD.left && hv.x < w - PAD.right) {
      var hi = clamp(Math.floor((hv.x - PAD.left) / stepX), 0, totalN - 1);
      ctx.save();
      ctx.strokeStyle = P.cross;
      ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(hv.x, PAD.top); ctx.lineTo(hv.x, PAD.top + plotH); ctx.stroke();
      if (hv.y > PAD.top && hv.y < PAD.top + plotH) {
        ctx.beginPath(); ctx.moveTo(PAD.left, hv.y); ctx.lineTo(w - PAD.right, hv.y); ctx.stroke();
        var pv = vmax - (hv.y - PAD.top) / plotH * (vmax - vmin);
        ctx.fillStyle = P.tag;
        ctx.fillRect(w - PAD.right + 2, hv.y - 7, 58, 14);
        ctx.fillStyle = P.tagInk;
        ctx.fillText(pv.toFixed(4), w - PAD.right + 6, hv.y + 3);
      }
      ctx.restore();

      var topLabel = hi < n ? bars[hi].t : (fwd[hi - n] || '');
      if (topLabel) {
        ctx.save();
        ctx.font = '10px ui-monospace, Consolas, monospace';
        var tw2 = ctx.measureText(topLabel).width + 12;
        var lx = clamp(hv.x - tw2 / 2, PAD.left, w - PAD.right - tw2);
        ctx.fillStyle = P.tag;
        ctx.fillRect(lx, 4, tw2, 14);
        ctx.fillStyle = P.tagInk;
        ctx.textAlign = 'center';
        ctx.fillText(topLabel, lx + tw2 / 2, 14);
        ctx.restore();
      }

      var html = '';
      if (hi < n) {
        var b2 = bars[hi];
        var chg = (b2.c / (hi > 0 ? bars[hi - 1].c : b2.o) - 1) * 100;
        html = '<b>' + b2.t + '</b><br>' +
          '开 ' + b2.o.toFixed(4) + '　高 ' + b2.h.toFixed(4) + '<br>' +
          '低 ' + b2.l.toFixed(4) + '　收 ' + b2.c.toFixed(4) + '<br>' +
          '<span class="' + (chg >= 0 ? 'up' : 'down') + '">' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</span>';
      } else if (showF && (hi - n) < fwd.length) {
        var fi = hi - n;
        html = '<b>' + fwd[fi] + '</b><br>推演 ' + path[fi].v.toFixed(4) + '<br>' +
          '<span>区间 ' + bandLow[fi].toFixed(4) + ' – ' + bandUp[fi].toFixed(4) + '</span>';
      }
      if (html && this.tip) {
        this.tip.innerHTML = html;
        var tw = this.tip.offsetWidth || 150;
        this.tip.style.left = Math.min(Math.max(6, hv.x - tw / 2), w - tw - 6) + 'px';
        this.tip.style.top = (PAD.top + 2) + 'px';
        this.tip.style.opacity = 1;
      }
    } else if (this.tip) {
      this.tip.style.opacity = 0;
    }
  };

  Chart.prototype._line = function (ctx, arr, X, Y, color, width) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    var started = false;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i] == null || !isFinite(arr[i])) continue;
      var y = Y(arr[i]);
      if (!isFinite(y)) continue;
      if (!started) { ctx.moveTo(X(i), y); started = true; } else ctx.lineTo(X(i), y);
    }
    ctx.stroke();
    ctx.restore();
  };

  global.FXChart = Chart;
})(window);