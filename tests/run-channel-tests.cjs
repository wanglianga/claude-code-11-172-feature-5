/*
 * 172-5 渠道交付核对页：真实 Chromium 复验（Playwright + 预装 Chromium）。
 * 运行：NODE_PATH=/opt/node-22/lib/node_modules node tests/run-channel-tests.cjs
 *
 * 复验题面全部要点：
 *  J. 附件原始实现基线：单甲六轮 24 次请求、三家六轮 72 次；乙面板夹带甲的
 *     R-014 回执；#try 在三家模式下误判“乙可运行”。
 *  K. 修复版（本仓 server.js + /channel.html）：
 *   1. 只看甲六轮：Chromium 实际收到组织状态响应 6 次、订单 0 次，合计 ≤18
 *   2. 同一页面并排三家六轮：组织状态 18 次（每家各 6），合计恰为 18
 *   3. 每轮面板归属/已用/待确认/回执均对应本组织；乙、丙绝不出现 R-014
 *   4. 乙启动核验走服务端权威接口，恒定 409“待本组织确认”；甲 200 可运行
 *   5. 故障注入：6 个已送达的 500 失败响应照常计入，失败只标记本组织
 *   6. 运行中切换模式：旧运行令牌作废，迟到响应不得写进新面板
 *   7. 页面内网络台账与 Playwright 独立计数一致；字节/响应数/完成时间可对照
 *   8. 订单快照为独立按需请求，不计入六轮刷新的 18 次
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(ROOT, 'fixture', 'channel');
const SHOT_DIR = path.join(__dirname, 'screenshots-channel');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const NODE = '/opt/node-22/bin/node';
const PYTHON = '/opt/python-3.12/bin/python3';
const LAUNCH_ARGS = ['--no-sandbox', '--disable-dev-shm-usage'];
const PORT = 8124;

const EXPECTED = {
  Jia: { org: 'Jia', remaining: 0, state: '已交付', count: 2, receipt: 'R-014' },
  Yi: { org: 'Yi', remaining: 2, state: '待确认', count: 0, receipt: null },
  Bing: { org: 'Bing', remaining: 2, state: '待确认', count: 0, receipt: null },
};

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail ?? '' });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function childKill(child) {
  try {
    child.kill('SIGTERM');
  } catch {
    /* noop */
  }
}

function startFixedServer() {
  const child = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return { child, base: `http://127.0.0.1:${PORT}` };
}

function startBaselineServer() {
  const child = spawn(PYTHON, [path.join(FIXTURE, 'lab.py'), path.join(FIXTURE, 'dist')], {
    cwd: FIXTURE,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('baseline server timeout')), 8000);
    child.stdout.on('data', (chunk) => {
      const m = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, base: m[0] });
      }
    });
  });
}

// 独立网络采集器：只统计订单与组织状态数据响应（含失败），与页面内台账互不依赖。
// 响应事件触发时同步入列（避免异步 body() 导致 tally 时漏计），字节按需解析。
function attachCollector(page, pattern) {
  const collected = [];
  const apis = [];
  page.on('response', (response) => {
    const u = new URL(response.url());
    if (pattern.test(u.pathname)) {
      collected.push({
        path: u.pathname,
        status: response.status(),
        ok: response.ok(),
        bytes: null,
        method: response.request().method(),
        ref: response,
      });
    }
    if (u.pathname === '/api/start-check') {
      apis.push({ status: response.status(), method: response.request().method() });
    }
  });
  return {
    collected,
    apis,
    reset() {
      collected.length = 0;
      apis.length = 0;
    },
    async tally() {
      for (const e of collected) {
        if (e.bytes === null) {
          try {
            e.bytes = (await e.ref.body()).length;
          } catch {
            e.bytes = 0;
          }
          delete e.ref;
        }
      }
      const byOrg = {};
      let order = 0;
      let failures = 0;
      let bytes = 0;
      for (const e of collected) {
        bytes += e.bytes;
        if (!e.ok) failures += 1;
        if (/\/order\.json$/.test(e.path)) order += 1;
        else {
          const org = e.path.match(/\/([A-Za-z]+)\.json$/)[1];
          byOrg[org] = (byOrg[org] || 0) + 1;
        }
      }
      return { total: collected.length, order, byOrg, failures, bytes };
    },
  };
}

async function waitCollectorCount(collector, n, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (collector.collected.length >= n) return;
    await sleep(20);
  }
  throw new Error(`等待 ${n} 个响应超时，实际 ${collector.collected.length} 个`);
}

async function waitRoundDone(page, historyLen) {
  await page.waitForFunction(
    (n) => window.__CHANNEL_APP__.getHistory().length === n && !window.__CHANNEL_APP__.isRunning(),
    historyLen,
    { timeout: 10000 },
  );
}

// ---------- J. 附件原始实现基线 ----------
async function runBaseline(browser) {
  console.log('\n=== J. 附件原始实现基线（lab.py 原样产物）===');
  if (!fs.existsSync(path.join(FIXTURE, 'dist', 'app.js'))) {
    console.log('      未检测到 fixture/channel/dist，跳过基线对照（其余检查照常执行）');
    return { skipped: true };
  }
  const server = await startBaselineServer();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const collector = attachCollector(page, /^\/(Jia|Yi|Bing|order)\.json$/);

  await page.goto(server.base, { waitUntil: 'load' });
  await page.waitForSelector('#begin');

  // J1. 只看甲：六轮 × 每轮 4 次 = 24 个 Jia.json
  await page.click('#one');
  await page.click('#begin');
  await waitCollectorCount(collector, 24);
  await page.waitForFunction(() => document.querySelector('#round').textContent.includes('6'));
  const oneTally = await collector.tally();
  check('J1 基线-只看甲六轮实际请求 24 次（缺陷复现）', oneTally.total === 24 && oneTally.byOrg.Jia === 24,
    JSON.stringify(oneTally.byOrg));
  const baselineOneBytes = oneTally.bytes;

  // J2. 并排三家：72 次，且 Yi.json 一次都没请求（乙被改写成甲）。
  // 必须按响应数等待：#round 文本可能残留上一轮的“第 6 轮”，文本等待会立即误返回。
  collector.reset();
  await page.click('#all');
  await page.click('#begin');
  await waitCollectorCount(collector, 72);
  const allTally = await collector.tally();
  check(
    'J2 基线-三家六轮实际请求 72 次（缺陷复现，18 次上限的 4 倍）',
    allTally.total === 72 && (allTally.byOrg.Yi || 0) === 0,
    JSON.stringify(allTally.byOrg),
  );

  // J3. 乙面板夹带甲的回执 R-014
  const yiText = await page.locator('[data-org="Yi"]').innerText();
  check('J3 基线-乙面板错误夹带甲的回执 R-014（缺陷复现）',
    yiText.includes('R-014') && yiText.includes('已交付'), yiText.replace(/\s+/g, ' '));

  // J4. 乙启动核验仅凭本地缓存误判“乙可运行”
  await page.click('#try');
  const tryText = await page.locator('output').innerText();
  check('J4 基线-乙启动核验被误判为“乙可运行”（缺陷复现）', tryText === '乙可运行', tryText);

  await page.screenshot({ path: path.join(SHOT_DIR, 'baseline-buggy.png') });
  await context.close();
  childKill(server.child);
  return { skipped: false, baselineOneBytes, baselineAllBytes: allTally.bytes, oneTally, allTally, yiText, tryText };
}

// ---------- K. 修复版复验 ----------
async function runFixed(browser, baseline) {
  console.log('\n=== K. 修复版渠道核对页真实浏览器复验 ===');
  const server = startFixedServer();
  await sleep(700);
  const report = { runs: [] };

  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await context.route('**/*', (route) => {
    const headers = { ...route.request().headers(), 'Cache-Control': 'no-cache' };
    route.continue({ headers });
  });
  const page = await context.newPage();
  const collector = attachCollector(page, /^\/data\/channel\/(order|Jia|Yi|Bing)\.json$/);

  await page.goto(`${server.base}/channel.html`, { waitUntil: 'load' });
  await page.waitForSelector('#panels .org-panel');

  // K1. 只看甲，六轮刷新
  collector.reset();
  await page.click('#mode-one');
  await page.click('#begin');
  await waitRoundDone(page, 1);
  const t1 = await collector.tally();
  check('K1.1 只看甲六轮：Playwright 实测组织状态响应 6 次、订单 0 次、合计 ≤18',
    t1.total === 6 && t1.order === 0 && t1.byOrg.Jia === 6,
    `合计=${t1.total}，分组织=${JSON.stringify(t1.byOrg)}`);
  check('K1.2 六轮请求路径全部是 Jia.json，无任何串组织请求',
    collector.collected.every((e) => e.path === '/data/channel/Jia.json'),
    `${new Set(collector.collected.map((e) => e.path)).size} 种路径`);
  check('K1.3 六个响应全部成功送达（200）',
    collector.collected.every((e) => e.status === 200), `状态码=${[...new Set(collector.collected.map((e) => e.status))].join(',')}`);

  const jiaPanel = await page.evaluate(() => window.__CHANNEL_APP__.getPanel('Jia'));
  check('K1.4 甲面板归属/已用/待确认/回执与甲数据完全一致',
    JSON.stringify(jiaPanel.data) === JSON.stringify(EXPECTED.Jia) && jiaPanel.status === 'ok',
    JSON.stringify(jiaPanel.data));
  const jiaDom = await page.locator('[data-org="Jia"]').innerText();
  check('K1.5 甲面板呈现“已交付 / 已用 2 席 / 待确认 0 席 / R-014”',
    jiaDom.includes('已交付') && jiaDom.includes('R-014'), jiaDom.replace(/\s+/g, ' '));
  check('K1.6 只看甲模式下 DOM 中不存在乙、丙面板',
    (await page.locator('.org-panel').count()) === 1,
    `面板数=${await page.locator('.org-panel').count()}`);
  const pageLedger1 = await page.evaluate(() => window.__CHANNEL_APP__.getLedger());
  check('K1.7 页面内台账与 Playwright 独立计数一致（6 次、0 失败、字节相同）',
    pageLedger1.orgResponses === 6 && pageLedger1.dataFailures === 0 && pageLedger1.dataBytes === t1.bytes,
    `页面=${pageLedger1.orgResponses} 次/${pageLedger1.dataBytes}B，外部=${t1.total} 次/${t1.bytes}B`);
  report.runs.push({ mode: '只看甲', external: t1, page: { org: pageLedger1.orgResponses, bytes: pageLedger1.dataBytes } });
  await page.screenshot({ path: path.join(SHOT_DIR, '01-jia-only.png') });

  // K2. 同一页面切换并排三家，再跑六轮（不刷新页面）
  collector.reset();
  await page.click('#mode-all');
  await page.waitForFunction(() => document.querySelectorAll('.org-panel').length === 3);
  await page.click('#begin');
  await waitRoundDone(page, 2);
  const t2 = await collector.tally();
  check('K2.1 并排三家六轮：Playwright 实测组织状态响应 18 次，恰好等于上限',
    t2.total === 18 && t2.order === 0, `合计=${t2.total}`);
  check('K2.2 三家各自恰好 6 次请求，乙请求的是 Yi.json 而非 Jia.json',
    t2.byOrg.Jia === 6 && t2.byOrg.Yi === 6 && t2.byOrg.Bing === 6, JSON.stringify(t2.byOrg));
  check('K2.3 18 个响应全部 200 成功、无失败', t2.failures === 0, `失败=${t2.failures}`);

  const panels = await page.evaluate(() => window.__CHANNEL_APP__.getPanels());
  const panelMap = Object.fromEntries(panels.map((p) => [p.org, p]));
  for (const org of ['Jia', 'Yi', 'Bing']) {
    check(`K2.4 ${org} 面板数据与本组织台账完全一致`,
      JSON.stringify(panelMap[org].data) === JSON.stringify(EXPECTED[org]),
      JSON.stringify(panelMap[org].data));
  }
  const yiDom = await page.locator('[data-org="Yi"]').innerText();
  const bingDom = await page.locator('[data-org="Bing"]').innerText();
  check('K2.5 乙面板不夹带甲回执：无 R-014，呈现待确认/已用0/待确认2/无回执',
    !yiDom.includes('R-014') && yiDom.includes('待确认') && yiDom.includes('无'),
    yiDom.replace(/\s+/g, ' '));
  check('K2.6 丙面板同样对应本组织：待确认、无 R-014',
    !bingDom.includes('R-014') && bingDom.includes('待确认'), bingDom.replace(/\s+/g, ' '));
  const jiaDom2 = await page.locator('[data-org="Jia"]').innerText();
  check('K2.7 甲面板在并排模式下仍持回执 R-014', jiaDom2.includes('R-014'), jiaDom2.replace(/\s+/g, ' '));

  const history = await page.evaluate(() => window.__CHANNEL_APP__.getHistory());
  check('K2.8 同一页面历次运行对照：#1 只看甲 6 次、#2 并排三家 18 次',
    history.length === 2 && history[0].orgResponses === 6 && history[1].orgResponses === 18 &&
    history[1].durationMs > 0,
    history.map((h) => `${h.mode}:${h.orgResponses}次/${h.durationMs}ms`).join('，'));
  check('K2.9 只看甲收到的字节少于三家并排（6 份 vs 18 份响应）',
    history[0].dataBytes < history[1].dataBytes && history[0].dataBytes === t1.bytes,
    `单甲=${history[0].dataBytes}B，三家=${history[1].dataBytes}B`);
  const pageLedger2 = await page.evaluate(() => window.__CHANNEL_APP__.getLedger());
  check('K2.10 页面台账累计 24 次组织响应与外部采集一致',
    pageLedger2.orgResponses === 24 && pageLedger2.dataFailures === 0 &&
    pageLedger2.dataBytes === t1.bytes + t2.bytes,
    `页面=${pageLedger2.orgResponses} 次，外部=${t1.total + t2.total} 次`);
  report.runs.push({ mode: '并排三家', external: t2 });
  await page.screenshot({ path: path.join(SHOT_DIR, '02-three-orgs.png') });

  // K3. 启动核验：服务端权威判定（核验请求不计入数据响应，先清空数据采集）
  collector.reset();
  await page.click('#check-yi');
  await page.waitForFunction(() => document.querySelector('#check-output').textContent.includes('待本组织确认'));
  const yiCheck = await page.locator('#check-output').innerText();
  check('K3.1 乙发起真实启动核验：服务端 409，要求等待本组织确认',
    yiCheck.includes('待本组织确认') && yiCheck.includes('409') && collector.apis.some((a) => a.status === 409 && a.method === 'POST'),
    yiCheck);
  await page.locator('[data-check="Yi"]').click();
  await page.waitForFunction(() => document.querySelector('#check-output').textContent.includes('待本组织确认'));
  check('K3.2 乙面板内再次核验结果一致（仍 409）',
    collector.apis.filter((a) => a.status === 409).length === 2,
    `409 次数=${collector.apis.filter((a) => a.status === 409).length}`);
  await page.locator('[data-check="Jia"]').click();
  await page.waitForFunction(() => document.querySelector('#check-output').textContent.includes('可运行'));
  const jiaCheck = await page.locator('#check-output').innerText();
  check('K3.3 甲启动核验通过：服务端 200 并回执 R-014',
    jiaCheck.includes('可运行') && jiaCheck.includes('R-014') && collector.apis.some((a) => a.status === 200),
    jiaCheck);
  await page.locator('[data-check="Bing"]').click();
  await page.waitForFunction(() => document.querySelector('#check-output').textContent.includes('待本组织确认'));
  check('K3.4 丙同样待本组织确认（409）', collector.apis.filter((a) => a.status === 409).length === 3,
    `409 次数=${collector.apis.filter((a) => a.status === 409).length}`);
  const yiAfterCheck = await page.evaluate(() => window.__CHANNEL_APP__.getPanel('Yi'));
  check('K3.5 核验动作不改变乙面板台账：仍是待确认、无回执',
    JSON.stringify(yiAfterCheck.data) === JSON.stringify(EXPECTED.Yi), JSON.stringify(yiAfterCheck.data));
  check('K3.6 启动核验请求不计入 18 次数据响应上限',
    t2.total === 18 && collector.collected.length === 0,
    `核验期间数据响应新增=${collector.collected.length}`);

  // K4. 故障注入：已送达的失败响应计入，且失败只标记本组织
  collector.reset();
  await page.click('#mode-one');
  await page.check('#fault');
  await page.click('#begin');
  await waitRoundDone(page, 3);
  const t3 = await collector.tally();
  check('K4.1 故障注入下六轮 6 个响应全部 500，且失败响应计入总数（合计 6 ≤ 18）',
    t3.total === 6 && t3.failures === 6 &&
    collector.collected.every((e) => e.status === 500 && e.path === '/data/channel/Jia.json'),
    `总数=${t3.total}，失败=${t3.failures}`);
  const jiaError = await page.evaluate(() => window.__CHANNEL_APP__.getPanel('Jia'));
  check('K4.2 甲面板标记为本组织请求失败，不拿乙/丙数据顶替',
    jiaError.status === 'error' && jiaError.data === null,
    `status=${jiaError.status}，data=${JSON.stringify(jiaError.data)}`);
  const errDom = await page.locator('[data-org="Jia"]').innerText();
  check('K4.3 失败面板展示失败原因且不出现任何别家回执',
    errDom.includes('请求失败') && !errDom.includes('R-014'), errDom.replace(/\s+/g, ' '));
  const ledger3 = await page.evaluate(() => window.__CHANNEL_APP__.getLedger());
  const faultRecord = await page.evaluate(() => window.__CHANNEL_APP__.getHistory().find((h) => h.fault));
  check('K4.4 页面台账失败计数与外部一致（6 次），本次故障运行字节照常累计且与外部相同',
    ledger3.dataFailures >= 6 && faultRecord.failureResponses === 6 &&
    faultRecord.orgResponses === 6 && faultRecord.dataBytes === t3.bytes,
    `页面本次运行失败=${faultRecord.failureResponses}、字节=${faultRecord.dataBytes}B；外部失败=${t3.failures}、字节=${t3.bytes}B`);
  await page.screenshot({ path: path.join(SHOT_DIR, '03-fault-injection.png') });

  // K4.5 关闭故障后恢复正常
  await page.uncheck('#fault');
  collector.reset();
  await page.click('#mode-all');
  await page.waitForFunction(() => document.querySelectorAll('.org-panel').length === 3);
  await page.click('#begin');
  await waitRoundDone(page, 4);
  const t4 = await collector.tally();
  const recovered = await page.evaluate(() => window.__CHANNEL_APP__.getPanels());
  const recoveredMap = Object.fromEntries(recovered.map((p) => [p.org, p]));
  check('K4.5 故障关闭后三家六轮恢复为 18 个成功响应，面板数据全部正确',
    t4.total === 18 && t4.failures === 0 &&
    ['Jia', 'Yi', 'Bing'].every((o) => JSON.stringify(recoveredMap[o].data) === JSON.stringify(EXPECTED[o])),
    `总数=${t4.total}，失败=${t4.failures}`);

  // K5. 运行中切换模式：旧运行令牌作废，迟到响应不得写面板
  await page.click('#mode-one');
  await page.evaluate(async () => {
    document.querySelector('#begin').click();
    await new Promise((r) => setTimeout(r, 5));
    document.querySelector('#mode-all').click();
  });
  await sleep(500);
  const switched = await page.evaluate(() => ({
    running: window.__CHANNEL_APP__.isRunning(),
    panelCount: document.querySelectorAll('.org-panel').length,
    yi: window.__CHANNEL_APP__.getPanel('Yi'),
    round: document.querySelector('#round').textContent,
    statusLines: [...document.querySelectorAll('.panel-status')].map((e) => e.textContent),
  }));
  check('K5.1 运行中切换模式后旧运行立即作废（isRunning=false）', switched.running === false,
    `running=${switched.running}`);
  check('K5.2 新范围面板全部回到“等待首轮刷新”，旧运行迟到数据未写入',
    switched.panelCount === 3 && switched.yi.data === null &&
    switched.statusLines.every((t) => t.includes('等待首轮刷新')),
    JSON.stringify(switched.statusLines));
  check('K5.3 乙面板在作废过程中未被任何甲数据污染（无 R-014）',
    !switched.statusLines.join('').includes('R-014') && (switched.yi.data === null),
    'Yi.data=' + JSON.stringify(switched.yi.data));

  // 作废后重新完整跑三家，确认仍严格 18 次
  collector.reset();
  await page.click('#begin');
  await waitRoundDone(page, 5);
  const t5 = await collector.tally();
  check('K5.4 作废后重跑三家六轮仍为 18 个响应、面板正确',
    t5.total === 18 && t5.byOrg.Yi === 6 && t5.failures === 0, JSON.stringify(t5.byOrg));
  await page.screenshot({ path: path.join(SHOT_DIR, '04-mode-switch.png') });

  // K6. 整笔订单快照：独立按需请求，不混入六轮计数
  collector.reset();
  await page.click('#order-snapshot');
  await page.waitForFunction(() => document.querySelector('#run-status').textContent.includes('整笔订单快照'));
  const t6 = await collector.tally();
  check('K6.1 订单快照恰好 1 个 order.json 响应、无组织状态请求',
    t6.total === 1 && t6.order === 1, JSON.stringify(t6.byOrg));
  const panelsAfterSnapshot = await page.evaluate(() => window.__CHANNEL_APP__.getPanels());
  check('K6.2 订单快照不改变各组织面板数据',
    panelsAfterSnapshot.every((p) => JSON.stringify(p.data) === JSON.stringify(EXPECTED[p.org])),
    '面板数=' + panelsAfterSnapshot.length);

  // K7. 跨运行汇总对照（字节 / 响应数 / 完成时间）
  const finalHistory = await page.evaluate(() => window.__CHANNEL_APP__.getHistory());
  report.history = finalHistory;
  report.measurements = {
    jiaOnly: finalHistory.find((h) => h.mode === '只看甲' && !h.fault),
    threeOrg: finalHistory.find((h) => h.mode === '并排三家'),
    faultRun: finalHistory.find((h) => h.fault),
  };
  console.log('\n      现场对照（页面历史台账）：');
  for (const h of finalHistory) {
    console.log(`      #${h.index} ${h.mode}：响应 ${h.orgResponses + h.orderResponses} 次` +
      `（失败 ${h.failureResponses}），字节 ${h.dataBytes}B，完成时间 ${h.durationMs}ms${h.fault ? '（故障注入）' : ''}`);
  }
  if (!baseline.skipped) {
    const fixedJiaBytes = report.measurements.jiaOnly.dataBytes;
    check('K7.1 同口径字节对照：修复版只看甲六轮字节显著低于附件基线（24 份→6 份响应）',
      fixedJiaBytes < baseline.baselineOneBytes,
      `修复版 ${fixedJiaBytes}B vs 基线 ${baseline.baselineOneBytes}B`);
  }
  check('K7.2 所有正常运行的单次数据响应数均 ≤ 18',
    finalHistory.filter((h) => !h.fault).every((h) => h.orgResponses + h.orderResponses <= 18),
    finalHistory.map((h) => h.orgResponses + h.orderResponses).join(','));
  check('K7.3 故障运行的失败响应同样满足 ≤ 18 且被如实记录',
    report.measurements.faultRun.orgResponses === 6 && report.measurements.faultRun.failureResponses === 6,
    JSON.stringify(report.measurements.faultRun));

  await context.close();
  childKill(server.child);
  return report;
}

(async () => {
  const browser = await chromium.launch({ args: LAUNCH_ARGS });
  try {
    const baseline = await runBaseline(browser);
    const report = await runFixed(browser, baseline);
    const failed = results.filter((r) => !r.ok);
    const summary = {
      generatedAt: new Date().toISOString(),
      passed: results.length - failed.length,
      failed: failed.length,
      checks: results,
      baseline,
      measurements: report.measurements,
      history: report.history,
    };
    fs.writeFileSync(path.join(__dirname, 'channel-report.json'), JSON.stringify(summary, null, 2));
    console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
    console.log('报告已写入 tests/channel-report.json，截图位于 tests/screenshots-channel/');
    process.exitCode = failed.length ? 1 : 0;
  } catch (err) {
    console.error('测试执行异常：', err);
    process.exitCode = 2;
  } finally {
    await browser.close();
  }
})();
