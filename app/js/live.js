/* FxGuard 实时行情
 * 两种模式：
 *   url 存在 → 从本地服务拉真实报价（新浪财经）
 *   url 为空 → 本地随机游走模拟（仅离线演示，页面会显式标注）
 */
(function (global) {
  'use strict';

  function LiveFeed(opts) {
    opts = opts || {};
    this.base = opts.base || 7;
    this.price = this.base;
    this.prevClose = opts.prevClose || opts.base || 7;
    this.vol = opts.vol || 0.025;
    this.interval = opts.interval || 8000;
    this.maxPoints = opts.maxPoints || 18;
    this.url = opts.url || null;
    this.cur = opts.cur || 'USD';
    this.source = this.url ? 'http' : 'sim';
    this.open = null;
    this.high = null;
    this.low = null;
    this.points = [];
    this.onTick = opts.onTick || function () {};
    this.timer = null;
    this.running = false;
    this.requestId = 0;
  }

  LiveFeed.prototype.start = function () {
    if (this.running) return;
    var self = this;
    this.running = true;
    if (this.url && !this.demo) {
      this.poll();
      this.timer = setInterval(function () { self.poll(); }, this.interval);
    } else {
      this.timer = setInterval(function () { self.tick(); }, this.interval);
    }
    this.onTick(this.snapshot());
  };

  LiveFeed.prototype.stop = function () {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    this.requestId++;
    this.onTick(this.snapshot());
  };

  LiveFeed.prototype.toggle = function () {
    if (this.running) this.stop(); else this.start();
  };

  LiveFeed.prototype.reset = function (base, prevClose, vol) {
    this.requestId++;
    if (this.url && !this.demo) this.source = 'http';
    this.base = base;
    this.price = base;
    this.prevClose = prevClose || base;
    this.vol = vol || this.vol;
    this.open = null;
    this.high = null;
    this.low = null;
    this.points = [];
    this.onTick(this.snapshot());
  };

  // 真实模式：从本地服务取新浪报价
  LiveFeed.prototype.poll = function () {
    var self = this;
    if (!global.fetch || !this.running || this.demo) return;
    var requestId = ++this.requestId;
    var currency = this.cur;
    function offline() {
      if (requestId !== self.requestId) return;
      self.source = 'offline';
      self.onTick(self.snapshot());
    }
    fetch(this.url + '?cur=' + encodeURIComponent(currency), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (requestId !== self.requestId) return;
        var q = j && j.quotes && j.quotes[currency];
        if (!q || !Number.isFinite(q.last) || q.last <= 0) { offline(); return; }
        self.price = q.last;
        self.prevClose = q.prevClose || q.last;
        self.open = q.open;
        self.high = q.high;
        self.low = q.low;
        self.source = 'sina';
        self.market = j.market || null;
        self.quoteTime = j.quoteTime || null;
        self.points.push({ t: new Date(), v: q.last });
        if (self.points.length > self.maxPoints) self.points.shift();
        self.onTick(self.snapshot());
      })
      .catch(offline);
  };

  // 休市演示：在真实数据基础上临时切换为模拟跳动（纯展示，可随时切回）
  LiveFeed.prototype.setDemo = function (on) {
    if (!this.url || !!this.demo === !!on) return;
    this.demo = !!on;
    this.requestId++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    var self = this;
    if (on) {
      this._realBase = this.base;
      this._realPrice = this.price;
      this.base = this.price; // 以最后一次真实价为回归中心
      this.source = 'demo';
      this.timer = setInterval(function () { self.tick(); }, this.interval);
    } else {
      this.base = this._realBase || this.base;
      this.price = this._realPrice || this.base;
      this.points = [];
      this.source = 'http';
      if (this.running) {
        this.poll();
        this.timer = setInterval(function () { self.poll(); }, this.interval);
      }
    }
    this.onTick(this.snapshot());
  };

  // 模拟模式：均值回归随机游走
  LiveFeed.prototype.tick = function () {
    var pull = (this.base - this.price) * 0.12;
    var noise = (Math.random() - 0.5) * 2 * this.base * this.vol * 0.012;
    this.price = this.price + pull + noise;
    this.points.push({ t: new Date(), v: this.price });
    if (this.points.length > this.maxPoints) this.points.shift();
    this.source = this.url ? 'demo' : 'sim';
    this.onTick(this.snapshot());
  };

  LiveFeed.prototype.snapshot = function () {
    return {
      price: this.price,
      base: this.base,
      prevClose: this.prevClose,
      open: this.open,
      high: this.high,
      low: this.low,
      chg: (this.price / this.prevClose - 1) * 100,
      points: this.points.slice(),
      running: this.running,
      interval: this.interval,
      source: this.source,
      demo: !!this.demo,
      market: this.market || null,
      quoteTime: this.quoteTime || null
    };
  };

  global.FXLive = LiveFeed;
})(window);
