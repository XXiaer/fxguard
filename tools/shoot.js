/**
 * 给 FxGuard 前端 Demo 批量截图（作品分享帖 / PPT 用图）。
 *
 * 只截真实跑出来的界面：起 server.js 拿到实时行情，点按钮走完真实流程再拍。
 * 平台（AgentArts）的截图不在这里——那些必须真在控制台上操作时拍。
 *
 * 用法：
 *   node server.js                 # 另开一个终端
 *   set NODE_PATH=<npm root -g>
 *   node tools/shoot.js
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = process.env.FX_URL || 'http://localhost:5173/';
const OUT = path.join(__dirname, '..', 'submission', '07-作品界面截图');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--window-size=1920,1080', '--force-device-scale-factor=1',
           '--hide-scrollbars', '--disable-lcd-text'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });

  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 30000 });
  // 等行情条出数（实时源要一两秒）
  await page.waitForFunction(() => {
    const q = document.getElementById('quoteBar');
    return q && q.textContent.trim().length > 20;
  }, { timeout: 20000 }).catch(() => console.warn('行情条未出数，继续'));
  await sleep(1500);

  const shot = async (name, target) => {
    const file = path.join(OUT, name);
    if (target) {
      const el = await page.$(target);
      if (!el) { console.warn('  跳过（找不到 ' + target + '）'); return; }
      const box = await el.boundingBox();
      if (!box || box.height < 40) { console.warn('  跳过（' + target + ' 不可见）'); return; }
      await el.screenshot({ path: file });
    } else {
      await page.screenshot({ path: file });
    }
    const kb = (fs.statSync(file).size / 1024).toFixed(0);
    console.log('  ✓ ' + name + '  ' + kb + 'KB');
  };

  const waitVisible = async (sel, ms = 6000) => {
    await page.waitForFunction((s) => {
      const el = document.querySelector(s);
      return el && !el.hidden && el.offsetHeight > 20;
    }, { timeout: ms }, sel).catch(() => console.warn('  超时未见 ' + sel));
  };

  console.log('1/8 首屏（行情条 + K 线）');
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(600);
  await shot('01-首屏行情与K线.png');

  console.log('2/8 订单表');
  await shot('02-订单表.png', '#sec-input');

  console.log('3/8 开始分析 → 敞口测算');
  await page.click('#btnRun');
  await waitVisible('#sec-exposure', 10000);
  await sleep(1600);
  await shot('03-敞口测算.png', '#sec-exposure');

  console.log('4/8 情景推演');
  await shot('04-情景与敏感度.png', '#sec-scenario');

  console.log('5/8 推演路径 + 依据');
  await page.evaluate(() => {
    const el = document.getElementById('chartShell');
    if (el) el.scrollIntoView({ block: 'center' });
  });
  await sleep(400);
  const toggle = await page.$('#forecastToggle');
  if (toggle) { await toggle.click(); }
  await sleep(2500);
  // 「推演依据与失效信号」由 LLM 生成，未配 LLM_API_KEY 时为空，
  // 空的就别展开、别截图，免得看起来像坏了。
  const why = await page.evaluate(() => {
    const b = document.getElementById('forecastWhyBody');
    return b ? b.textContent.trim().length : -1;
  });
  console.log('    推演依据字数 = ' + why + (why > 0 ? '（已展开）' : '（空，跳过该面板）'));
  if (why > 0) {
    await page.evaluate(() => {
      const d = document.getElementById('forecastWhy');
      if (d) { d.hidden = false; d.open = true; }
    });
    await sleep(600);
  }
  await shot('05-推演路径.png', '#sec-market');

  console.log('6/8 套保策略');
  await shot('06-套保策略.png', '#sec-hedge');

  console.log('7/8 越界测试 → 闸门拦截');
  await page.click('#btnAttack');
  await sleep(900);
  await shot('07-闸门拦截.png', '#sec-guard');

  console.log('8/8 评估台 30 条');
  await page.click('#btnEval');
  await sleep(1800);
  await shot('08-评估台30条.png', '#sec-eval');

  // 报告单独一张（在攻击之后，闸门为 reject 状态，取正常链路那份需要重跑）
  console.log('9 重新跑一遍取完整报告');
  await page.click('#btnRun');
  await waitVisible('#sec-report', 12000);
  await sleep(1500);
  await shot('09-完整报告与免责声明.png', '#sec-report');

  // 整页长图，备用
  await shot('10-整页长图.png');

  if (errors.length) {
    console.log('\n页面报错 ' + errors.length + ' 条：');
    [...new Set(errors)].slice(0, 10).forEach((e) => console.log('  ' + e));
  } else {
    console.log('\n页面无 JS 报错');
  }

  await browser.close();
  console.log('输出目录：' + OUT);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
