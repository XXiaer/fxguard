global.window = global;
require('../js/live.js');
const assert = require('node:assert/strict');
const offlineFeed = new window.FXLive({
  url: 'http://x', onTick: function (s) { if (s.source === 'offline') offlineNotified = true; }
});
let offlineNotified = false;
global.fetch = () => Promise.resolve({ ok: false });
offlineFeed.start();
setImmediate(function () {
  const notifiedBeforeStop = offlineNotified;
  offlineFeed.stop();
  assert.equal(notifiedBeforeStop, true, 'A failed request publishes the offline state');
  runDemo();
});

function runDemo() {
global.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({
  market: 'weekend', quoteTime: '03:00:00',
  quotes: { USD: { last: 6.6558, prevClose: 6.6558, open: 6.65, high: 6.66, low: 6.65 } }
}) });
var seen = [];
var feed = new window.FXLive({ base: 6.6558, prevClose: 6.6558, vol: 0.0209,
  interval: 100, url: 'http://x', cur: 'USD',
  onTick: function (s) { seen.push(s.source + (s.demo ? '*' : '')); } });
feed.start();
setTimeout(function () { feed.setDemo(true);  console.log('after setDemo(true)  source=' + feed.source + ' demo=' + feed.demo); }, 300);
setTimeout(function () { feed.setDemo(false); console.log('after setDemo(false) source=' + feed.source + ' demo=' + feed.demo); }, 900);
setTimeout(function () {
  var uniq = [];
  seen.forEach(function (v) { if (uniq[uniq.length - 1] !== v) uniq.push(v); });
  console.log('SOURCE_SEQUENCE=' + uniq.join(' -> '));
  console.log('HAS_DEMO=' + seen.some(function (v) { return v === 'demo*'; }));
  console.log('BACK_TO_SINA=' + (feed.source === 'sina'));
  assert.ok(seen.some(function (s) { return s === 'demo*'; }));
  assert.equal(feed.source, 'sina');
  feed.stop();
}, 1400);
}

