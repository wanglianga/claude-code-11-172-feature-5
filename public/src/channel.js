// 渠道交付核对页（172-5）：修复附件 dist/app.js 的三个真实缺陷。
//
// 缺陷 1｜同一组织的状态被反复请求：
//   附件每轮对每个可见组织连发 4 次请求（六轮合计：单甲 24 次、三家 72 次）。
//   本页每轮每个组织只发 1 次请求，并对在途请求按组织去重（同一组织同一时刻
//   至多一个网络请求）。六轮实测：单甲 6 次、三家 18 次，均不超过 18 次上限。
//
// 缺陷 2｜乙的卡片夹带甲的领取回执：
//   附件把乙的请求改写成甲（get(id === 'Yi' ? 'Jia' : id)），乙面板因此显示
//   甲的“已交付 / R-014”。本页严格按组织 id 请求，应用前校验响应归属
//   （row.org 必须等于被请求组织），归属不符一律拒绝；每次运行持有独立令牌，
//   模式切换导致的迟到响应只能被丢弃，绝不能写进当前面板。
//
// 缺陷 3｜乙启动核验读取本地缓存、可能读到甲的数据：
//   附件仅凭页面缓存 display.Yi 判断“乙可运行”。本页启动核验一律请求服务端
//   权威接口 POST /api/start-check：乙仍有 2 席待确认，服务端恒定返回 409，
//   必须等待本组织确认，不采信任何页面本地状态。

const ROUND_TOTAL = 6;
const ROUND_GAP_MS = 35; // 与附件轮间节奏一致
const ALL_ORGS = ['Jia', 'Yi', 'Bing'];
const ORG_LABEL = { Jia: '甲组织', Yi: '乙组织', Bing: '丙组织' };
const DATA_RE = /^\/data\/channel\/(order|[A-Za-z]+)\.json$/;

const $ = (sel) => document.querySelector(sel);

const els = {
  modeOne: $('#mode-one'),
  modeAll: $('#mode-all'),
  begin: $('#begin'),
  fault: $('#fault'),
  checkYi: $('#check-yi'),
  round: $('#round'),
  runStatus: $('#run-status'),
  panels: $('#panels'),
  checkOutput: $('#check-output'),
  metrics: $('#metrics'),
  historyBody: $('#history-body'),
  orderSnapshot: $('#order-snapshot'),
};

// ---------- 网络台账：记录 Chromium 实际收到的每一个数据/核验响应 ----------
// 计数口径只认“实际送达的响应”：fetch  reject（网络中断、无响应）不计数；
// 已送达的失败响应（如 500）照常计数。
const ledger = {
  entries: [], // {path, status, bytes, kind, ok, at}
  orgResponses: 0,
  orderResponses: 0,
  apiResponses: 0,
  dataFailures: 0, // 订单/组织状态的已送达失败响应（计入 18 次上限口径）
  apiFailures: 0, // 启动核验接口的失败响应（另计，不占 18 次上限）
  dataBytes: 0,
};

async function trackedFetch(url, options = {}) {
  const response = await fetch(url, options); // 网络层失败直接抛出，不进台账
  const clone = response.clone();
  let bytes = 0;
  try {
    bytes = new TextEncoder().encode(await clone.text()).length;
  } catch {
    bytes = 0;
  }
  const path = new URL(url, window.location.href).pathname + new URL(url, window.location.href).search;
  const purePath = new URL(url, window.location.href).pathname;
  const m = purePath.match(DATA_RE);
  const kind = m ? (m[1] === 'order' ? 'order' : 'org') : 'api';
  const entry = {
    path,
    status: response.status,
    bytes,
    kind,
    ok: response.ok,
    at: performance.now(),
  };
  ledger.entries.unshift(entry);
  if (kind === 'org') ledger.orgResponses += 1;
  else if (kind === 'order') ledger.orderResponses += 1;
  else ledger.apiResponses += 1;
  if (!response.ok) {
    if (kind === 'api') ledger.apiFailures += 1;
    else ledger.dataFailures += 1;
  }
  if (kind !== 'api') ledger.dataBytes += bytes;
  return response;
}

// ---------- 组织状态获取：按组织请求 + 在途去重 + 归属校验 ----------
const inflight = new Map(); // org -> Promise<row>，同一组织在途请求复用

function fetchOrgState(org, { fault = false } = {}) {
  const existing = inflight.get(org);
  if (existing) return existing; // 在途去重：不为同一组织发第二个请求
  const promise = (async () => {
    const url = `/data/channel/${org}.json${fault ? '?fault=1' : ''}`;
    const res = await trackedFetch(url);
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.org = org;
      throw err;
    }
    const row = await res.json();
    // 归属校验：响应必须属于被请求的组织，杜绝“乙卡片夹带甲回执”
    if (!row || row.org !== org) {
      const err = new Error('org-mismatch');
      err.org = org;
      err.actual = row?.org || null;
      throw err;
    }
    return row;
  })();
  inflight.set(org, promise);
  promise.finally(() => inflight.delete(org));
  return promise;
}

// ---------- 面板与运行状态 ----------
let runSeq = 0; // 运行令牌：切换模式即作废旧运行的所有迟到写入
let activeRun = null; // {token, orgs, round, startedAt, startSnapshot, fault}
let visibleOrgs = ['Jia'];
const panelState = new Map(); // org -> {org, data, status, errorText, el refs}
const runHistory = [];

function snapshotCounters() {
  return {
    orgResponses: ledger.orgResponses,
    orderResponses: ledger.orderResponses,
    dataFailures: ledger.dataFailures,
    dataBytes: ledger.dataBytes,
  };
}

function buildPanels(orgs) {
  panelState.clear();
  els.panels.replaceChildren(
    ...orgs.map((org) => {
      const article = document.createElement('article');
      article.className = 'org-panel';
      article.dataset.org = org;
      article.innerHTML = `
        <header>
          <h3>${ORG_LABEL[org] || org} <span class="org-id">${org}</span></h3>
          <button class="check-btn" type="button" data-check="${org}">启动核验</button>
        </header>
        <dl class="kv">
          <dt>归属</dt><dd class="f-org">${org}</dd>
          <dt>状态</dt><dd class="f-state">—</dd>
          <dt>已用席位</dt><dd class="f-count">—</dd>
          <dt>待确认席位</dt><dd class="f-remaining">—</dd>
          <dt>领取回执</dt><dd class="f-receipt">无</dd>
        </dl>
        <p class="panel-status">等待首轮刷新</p>`;
      panelState.set(org, {
        org,
        data: null,
        status: 'idle',
        errorText: '',
        el: article,
        state: article.querySelector('.f-state'),
        count: article.querySelector('.f-count'),
        remaining: article.querySelector('.f-remaining'),
        receipt: article.querySelector('.f-receipt'),
        statusLine: article.querySelector('.panel-status'),
      });
      return article;
    }),
  );
}

function setMode(orgs) {
  // 切换核对范围即作废旧运行：旧运行后续到达的响应令牌不符，一律不得写面板
  runSeq += 1;
  activeRun = null;
  visibleOrgs = [...orgs];
  els.begin.disabled = false; // 旧运行被作废，按钮恢复可用
  els.modeOne.classList.toggle('active', orgs.length === 1);
  els.modeAll.classList.toggle('active', orgs.length === 3);
  els.round.textContent = '尚未开始';
  els.runStatus.textContent = `当前核对范围：${orgs.map((o) => ORG_LABEL[o]).join('、')}`;
  buildPanels(visibleOrgs);
  renderMetrics();
}

function applyRow(org, row, round) {
  const p = panelState.get(org);
  if (!p) return;
  p.data = row;
  p.status = 'ok';
  p.errorText = '';
  p.el.classList.remove('is-error');
  p.el.classList.toggle('is-confirmed', row.state === '已交付');
  p.el.classList.toggle('is-pending', row.state === '待确认');
  // 每个字段都取自本组织响应自身；回执为空时明确显示“无”，不显示任何别家回执
  p.state.textContent = row.state;
  p.count.textContent = `${row.count} 席`;
  p.remaining.textContent = `${row.remaining} 席`;
  p.receipt.textContent = row.receipt ? row.receipt : '无';
  p.statusLine.textContent = `第 ${round} 轮已按本组织数据呈现（归属校验通过：${row.org}）`;
}

function applyError(org, err, round) {
  const p = panelState.get(org);
  if (!p) return;
  p.status = 'error';
  p.errorText = err.message;
  p.el.classList.add('is-error');
  p.el.classList.remove('is-confirmed', 'is-pending');
  // 失败只标记本组织面板：上一轮的本组织数据可保留，但绝不拿别家数据顶替
  if (p.data) {
    p.statusLine.textContent =
      `第 ${round} 轮请求失败（${err.message}），保留上一轮本组织数据，不以别家数据顶替`;
  } else {
    p.state.textContent = '请求失败';
    p.count.textContent = '—';
    p.remaining.textContent = '—';
    p.receipt.textContent = '无';
    p.statusLine.textContent = `第 ${round} 轮请求失败（${err.message}），暂无本组织数据`;
  }
}

async function refreshOne(org, token, fault, round) {
  const p = panelState.get(org);
  if (p) p.statusLine.textContent = `第 ${round} 轮请求中…`;
  try {
    const row = await fetchOrgState(org, { fault });
    if (activeRun?.token !== token) return; // 迟到响应：运行已作废，丢弃不写
    applyRow(org, row, round);
  } catch (err) {
    if (activeRun?.token !== token) return;
    applyError(org, err, round);
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runSixRounds() {
  const token = ++runSeq;
  const fault = els.fault.checked;
  buildPanels(visibleOrgs); // 每次运行从“等待”面板开始，避免沿用上轮缓存
  activeRun = {
    token,
    orgs: [...visibleOrgs],
    round: 0,
    fault,
    startedAt: performance.now(),
    startSnapshot: snapshotCounters(),
  };
  els.begin.disabled = true;
  els.round.textContent = '第 0 / 6 轮（启动中）';
  els.runStatus.textContent =
    `运行 #${runHistory.length + 1} 开始：${activeRun.orgs.map((o) => ORG_LABEL[o]).join('、')}` +
    (fault ? '，已开启故障注入' : '');

  for (let turn = 1; turn <= ROUND_TOTAL; turn += 1) {
    if (activeRun?.token !== token) return null; // 模式切换，本次运行作废
    // 每轮：每个可见组织恰好一个请求；并行发起，各自只写各自面板
    await Promise.all(activeRun.orgs.map((org) => refreshOne(org, token, fault, turn)));
    if (activeRun?.token !== token) return null;
    activeRun.round = turn;
    els.round.textContent = `第 ${turn} / ${ROUND_TOTAL} 轮`;
    renderMetrics();
    if (turn < ROUND_TOTAL) await delay(ROUND_GAP_MS);
  }

  const finishedAt = performance.now();
  const start = activeRun.startSnapshot;
  const record = {
    index: runHistory.length + 1,
    mode: activeRun.orgs.length === 1 ? '只看甲' : '并排三家',
    orgs: [...activeRun.orgs],
    orgResponses: ledger.orgResponses - start.orgResponses,
    orderResponses: ledger.orderResponses - start.orderResponses,
    failureResponses: ledger.dataFailures - start.dataFailures,
    dataBytes: ledger.dataBytes - start.dataBytes,
    durationMs: Math.round((finishedAt - activeRun.startedAt) * 100) / 100,
    fault,
  };
  runHistory.push(record);
  els.begin.disabled = false;
  els.runStatus.textContent =
    `运行 #${record.index} 完成：数据响应合计 ${record.orgResponses + record.orderResponses} 次` +
    `（上限 18），收到 ${record.dataBytes} 字节，耗时 ${record.durationMs}ms`;
  activeRun = null;
  renderMetrics();
  renderHistory();
  return record;
}

// ---------- 启动核验：服务端权威判定，不读本地缓存 ----------
async function startCheck(org) {
  els.checkOutput.className = 'check-output';
  els.checkOutput.textContent = `${ORG_LABEL[org]}（${org}）启动核验请求中…`;
  let res;
  let payload;
  try {
    res = await trackedFetch('/api/start-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ org }),
    });
    payload = await res.json().catch(() => ({}));
  } catch (err) {
    els.checkOutput.className = 'check-output error';
    els.checkOutput.textContent = `${ORG_LABEL[org]}启动核验请求未送达（${err.message}），按未确认处理，不得启动`;
    renderMetrics();
    return null;
  }
  renderMetrics();
  if (payload.ok) {
    els.checkOutput.className = 'check-output ok';
    els.checkOutput.textContent =
      `${ORG_LABEL[org]}（${org}）可运行：服务端确认已交付、待确认 ${payload.remaining} 席` +
      (payload.receipt ? `、回执 ${payload.receipt}` : '');
    return payload;
  }
  els.checkOutput.className = 'check-output blocked';
  if (payload.reason === 'awaiting-org-confirmation') {
    els.checkOutput.textContent =
      `${ORG_LABEL[org]}（${org}）待本组织确认：服务端权威判定仍有 ${payload.remaining} 席未确认` +
      `（HTTP ${res.status}），必须等待本组织确认后才能启动`;
  } else {
    els.checkOutput.textContent =
      `${ORG_LABEL[org]}（${org}）启动被服务端拒绝（HTTP ${res.status}：${payload.reason || '未知原因'}）`;
  }
  return payload;
}

// ---------- 整笔订单快照（独立于六轮刷新的按需拉取）----------
async function fetchOrderSnapshot() {
  els.orderSnapshot.disabled = true;
  try {
    const res = await trackedFetch('/data/channel/order.json');
    const order = await res.json();
    const lines = ALL_ORGS.map((org) => {
      const row = order[org];
      return `${ORG_LABEL[org]}：${row.state}，已用 ${row.count} 席，待确认 ${row.remaining} 席` +
        (row.receipt ? `，回执 ${row.receipt}` : '，无回执');
    });
    els.runStatus.textContent = `整笔订单快照：${lines.join(' ｜ ')}`;
  } catch (err) {
    els.runStatus.textContent = `订单快照拉取失败：${err.message}`;
  } finally {
    els.orderSnapshot.disabled = false;
    renderMetrics();
  }
}

// ---------- 现场对照指标 ----------
// 18 次上限按“单次运行（从开始到第六轮内容显示）”考核；
// 本页累计只作观测，不与单次上限对比。
function renderMetrics() {
  const run = activeRun;
  const lastRecord = runHistory[runHistory.length - 1] || null;
  const focus = run
    ? {
        orgResponses: ledger.orgResponses - run.startSnapshot.orgResponses,
        orderResponses: ledger.orderResponses - run.startSnapshot.orderResponses,
        failureResponses: ledger.dataFailures - run.startSnapshot.dataFailures,
        dataBytes: ledger.dataBytes - run.startSnapshot.dataBytes,
        durationMs: Math.round((performance.now() - run.startedAt) * 100) / 100,
        round: run.round || 0,
        live: true,
      }
    : lastRecord
      ? { ...lastRecord, round: ROUND_TOTAL, live: false }
      : null;
  const focusTotal = focus ? focus.orgResponses + focus.orderResponses : 0;
  const cumulativeTotal = ledger.orgResponses + ledger.orderResponses;
  const dataRows = ledger.entries
    .filter((e) => e.kind !== 'api')
    .slice(0, 12)
    .map(
      (e) => `<tr class="${e.ok ? '' : 'row-bad'}">
        <td>${e.kind === 'order' ? '订单' : '组织状态'}</td>
        <td>${e.path}</td><td>${e.status}</td><td>${e.bytes}</td>
        <td>${e.ok ? '成功' : '失败（已计入）'}</td></tr>`,
    )
    .join('');
  els.metrics.innerHTML = `
    <div class="metric-line">
      <span>${focus?.live ? '本次运行（进行中）' : '最近一次运行'}：数据响应合计
        <b class="${focus && focusTotal > 18 ? 'bad' : 'good'}">${focusTotal}</b> / 18 次上限
        （组织状态 <b>${focus?.orgResponses ?? 0}</b> 次、订单 <b>${focus?.orderResponses ?? 0}</b> 次、
        已送达失败 <b class="${focus?.failureResponses ? 'bad' : ''}">${focus?.failureResponses ?? 0}</b> 次、
        字节 <b>${focus?.dataBytes ?? 0}</b> B、完成时间 <b>${focus?.durationMs ?? 0}</b> ms
        ${focus?.live ? `、第 ${focus.round} / ${ROUND_TOTAL} 轮` : '、已完成'})</span>
    </div>
    <div class="metric-line muted">
      本页累计（跨多次运行，不按单次上限考核）：数据响应 ${cumulativeTotal} 次
      ｜ 组织状态 ${ledger.orgResponses} 次 ｜ 订单 ${ledger.orderResponses} 次
      ｜ 数据失败 ${ledger.dataFailures} 次 ｜ 字节 ${ledger.dataBytes} B
      ｜ 启动核验 ${ledger.apiResponses} 次（其中失败 ${ledger.apiFailures} 次，另计，不计入 18 次上限）
    </div>
    <table class="url-table">
      <thead><tr><th>类型</th><th>路径</th><th>状态码</th><th>字节</th><th>结果</th></tr></thead>
      <tbody>${dataRows || '<tr><td colspan="5" style="color:var(--muted);text-align:center">暂无数据响应</td></tr>'}</tbody>
    </table>`;
}

function renderHistory() {
  if (!runHistory.length) return;
  els.historyBody.replaceChildren(
    ...runHistory.map((r) => {
      const tr = document.createElement('tr');
      const total = r.orgResponses + r.orderResponses;
      tr.innerHTML = `<td>${r.index}</td><td>${r.mode}</td><td>${r.orgResponses}</td>
        <td>${r.orderResponses}</td>
        <td class="${r.failureResponses ? 'bad' : ''}">${r.failureResponses}</td>
        <td>${r.dataBytes}</td>
        <td>${r.durationMs} ms${r.fault ? '（含故障注入）' : ''}｜合计 ${total} 次${total > 18 ? ' <b class="bad">超上限</b>' : ''}</td>`;
      return tr;
    }),
  );
}

// ---------- 事件绑定 ----------
els.modeOne.addEventListener('click', () => setMode(['Jia']));
els.modeAll.addEventListener('click', () => setMode(['Jia', 'Yi', 'Bing']));
els.begin.addEventListener('click', () => {
  runSixRounds().catch((err) => {
    els.begin.disabled = false;
    els.runStatus.textContent = `运行异常：${err.message}`;
  });
});
els.checkYi.addEventListener('click', () => startCheck('Yi'));
els.orderSnapshot.addEventListener('click', () => fetchOrderSnapshot());
els.panels.addEventListener('click', (event) => {
  const org = event.target.closest('[data-check]')?.dataset.check;
  if (org) startCheck(org);
});

// ---------- 初始化与测试接口 ----------
setMode(['Jia']);
renderMetrics();

window.__CHANNEL_APP__ = {
  ROUND_TOTAL,
  ALL_ORGS,
  ORG_LABEL,
  runSixRounds,
  setMode,
  startCheck,
  fetchOrderSnapshot,
  getPanel(org) {
    const p = panelState.get(org);
    return p ? { org: p.org, status: p.status, data: p.data ? { ...p.data } : null, errorText: p.errorText } : null;
  },
  getPanels() {
    return ALL_ORGS.map((org) => this.getPanel(org)).filter(Boolean);
  },
  getLedger() {
    return {
      ...ledger,
      entries: ledger.entries.map((e) => ({ ...e })),
    };
  },
  getHistory: () => runHistory.map((r) => ({ ...r })),
  isRunning: () => activeRun !== null,
};
