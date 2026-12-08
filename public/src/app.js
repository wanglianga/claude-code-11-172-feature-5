import { SeatStore, STATE_LABEL, RELEASED } from './state.js';
import { VirtualList, ROW_HEIGHT } from './virtual-list.js';

performance.mark('app:bootstrap-start');

const $ = (sel) => document.querySelector(sel);

const els = {
  filter: $('#find'),
  stateFilter: $('#state-filter'),
  reload: $('#reload'),
  next: $('#next'),
  end: $('#end'),
  clearFilter: $('#clear-filter'),
  ledger: $('#ledger'),
  count: $('#count'),
  detail: $('#detail'),
  clientSeat: $('#client-seat'),
  clientLookup: $('#client-lookup'),
  clientQuery: $('#client-query'),
  clientResult: $('#client-result'),
  revisionLog: $('#revision-log'),
  stats: $('#stats'),
  perf: $('#perf'),
  empty: $('#empty-hint'),
};

// ---------- 性能观测：记录首次可操作前的长任务 ----------
const longTasks = [];
const po = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    longTasks.push({ start: entry.startTime, duration: entry.duration });
  }
});
po.observe({ entryTypes: ['longtask'], buffered: true });

// LoAF（long-animation-frame）：粒度低于 50ms 的长任务观测，
// 在快速机器上 longtask 不触发时仍能给出主线程帧长数据
if (PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) {
  new PerformanceObserver(() => {}).observe({ type: 'long-animation-frame', buffered: true });
}

// ---------- 数据加载 ----------
const inventory = await (await fetch('/data/devices.json')).json();
const store = new SeatStore(inventory);

// ---------- 虚拟列表 ----------
function renderRow(el, id) {
  const device = store.get(id);
  const isSelected = id === store.selectedId;
  el.classList.toggle('selected', isSelected);
  el.dataset.row = id;
  el.setAttribute('aria-selected', String(isSelected));
  el.innerHTML = `
    <button class="row-select" data-select="${id}" aria-pressed="${isSelected}">${id}</button>
    <span class="cell state state-${device.state}">${STATE_LABEL[device.state] || device.state}</span>
    <span class="cell epoch">v${device.epoch}</span>
    <span class="cell seat">${device.state === RELEASED ? '席位已回收' : '席位保留'}</span>
    <span class="cell note">${device.updatedAt ? new Date(device.updatedAt).toLocaleTimeString() : '登记台账'}</span>`;
}

const list = new VirtualList(els.ledger, renderRow);

let lastFilterKey = null;
function render() {
  const ids = store.visibleIds();
  const filterKey = `${store.filterText}||${store.stateFilter}`;
  if (filterKey !== lastFilterKey) {
    lastFilterKey = filterKey;
    list.setItems(ids); // 筛选变化：重建窗口并回到顶部
  } else {
    list.refresh(); // 通知/选中变化：只刷新当前窗口，不重建
  }
  els.empty.hidden = ids.length !== 0;
  els.count.textContent = `${ids.length} / ${store.order.length} 台`;
  renderDetail();
  renderStats();
  renderRevisionLog();
}

function renderDetail() {
  const device = store.selected;
  if (!device) {
    els.detail.innerHTML = '<p class="muted">未选中设备。点击列表中的设备号查看详情。</p>';
    return;
  }
  const seat = store.clientSeats.get(device.id);
  els.detail.innerHTML = `
    <h3>${device.id}</h3>
    <dl class="kv">
      <dt>台账状态</dt><dd><span class="state state-${device.state}">${STATE_LABEL[device.state] || device.state}</span></dd>
      <dt>已确认版本</dt><dd>v${device.epoch}</dd>
      <dt>最近确认时间</dt><dd>${device.updatedAt ? new Date(device.updatedAt).toLocaleString() : '初始登记（v0）'}</dd>
      <dt>客户端席位去向</dt><dd class="seat-${seat}">${seat === RELEASED ? '已释放，席位可重新分配' : `占用保留（${STATE_LABEL[seat] || seat}）`}</dd>
    </dl>`;
  // 客户端模拟区始终跟随选中设备的“已确认”席位
  els.clientSeat.textContent = `${device.id} · 客户端看到的席位：${STATE_LABEL[seat] || seat}（${seat === RELEASED ? '已释放' : '仍占用/保留'}）`;
}

function renderStats() {
  const s = store.seatStats();
  els.stats.innerHTML = `登记 <b>${s.total}</b> 台 ｜ 占用/保留席位 <b>${s.occupied}</b> 台（其中失联保留 <b>${s.offline}</b> 台）｜ 已释放 <b>${s.released}</b> 台`;
}

function renderRevisionLog() {
  if (!store.revisionLog.length) {
    els.revisionLog.innerHTML = '<p class="muted">暂无通知修订。</p>';
    return;
  }
  els.revisionLog.innerHTML = store.revisionLog
    .slice(0, 12)
    .map(
      (e) => `<li class="${e.accepted ? 'log-ok' : 'log-skip'}">
        ${new Date(e.at).toLocaleTimeString()} · ${e.id} · v${e.epoch} · ${STATE_LABEL[e.state] || e.state}
        → <b>${e.accepted ? '已接受并确认' : '已拒绝'}</b><span class="reason">（${e.reason}）</span></li>`,
    )
    .join('');
}

// ---------- 交互 ----------
els.ledger.addEventListener('click', (event) => {
  const id = event.target.closest('[data-select]')?.dataset.select;
  if (id) store.select(id);
});

els.filter.addEventListener('input', () => store.setFilterText(els.filter.value));
els.stateFilter.addEventListener('change', () => store.setStateFilter(els.stateFilter.value));
els.clearFilter.addEventListener('click', () => {
  els.filter.value = '';
  els.stateFilter.value = 'all';
  store.setFilterText('');
  store.setStateFilter('all');
  els.filter.focus();
});

// 与附件一致：下一批 = 向后 1000px（25 行）
els.next.addEventListener('click', () => list.scrollByPixels(1000));
els.end.addEventListener('click', () => list.scrollToIndex(list.ids.length - 1, 'end'));

// 键盘可达：不输入精确设备号也能浏览并选中设备
els.ledger.addEventListener('keydown', (event) => {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const ids = store.visibleIds();
  if (!ids.length) return;
  const current = ids.indexOf(store.selectedId);
  const nextIdx = current === -1 ? (step > 0 ? 0 : ids.length - 1) : Math.min(ids.length - 1, Math.max(0, current + step));
  store.select(ids[nextIdx]);
  list.scrollToIndex(nextIdx, 'center');
});

// ---------- 模拟重连：并行拉取两条通知 ----------
// 服务延迟保证 current(v41 released, 40ms) 先返回、old(v40 active, 330ms)
// 后返回；每条通知在其真正到达时立即应用，仓库依据 epoch 拒绝逆序旧版本。
async function syncNotifications() {
  els.reload.disabled = true;
  const outcomes = {};
  try {
    await Promise.all([
      fetch('/data/current.json')
        .then((r) => r.json())
        .then((update) => {
          outcomes.current = store.applyNotification(update);
        }),
      fetch('/data/old.json')
        .then((r) => r.json())
        .then((update) => {
          outcomes.old = store.applyNotification(update);
        }),
    ]);
    return outcomes;
  } finally {
    els.reload.disabled = false;
  }
}
els.reload.addEventListener('click', syncNotifications);

// ---------- 本地客户端模拟：按设备号查询已确认席位 ----------
function queryClientSeat() {
  const keyword = els.clientLookup.value.trim().toUpperCase();
  if (!keyword) {
    els.clientResult.textContent = '请输入设备号（支持部分匹配，如 D239）';
    return;
  }
  const hit = store.order.find((id) => id.includes(keyword));
  if (!hit) {
    els.clientResult.textContent = `没有匹配 ${keyword} 的登记设备`;
    return;
  }
  const seat = store.clientSeats.get(hit);
  els.clientResult.textContent = `${hit} 的客户端席位：${STATE_LABEL[seat] || seat}（${seat === RELEASED ? '已释放' : '占用/保留'}，确认版本 v${store.get(hit).epoch}）`;
}
els.clientQuery.addEventListener('click', queryClientSeat);
els.clientLookup.addEventListener('keydown', (e) => e.key === 'Enter' && queryClientSeat());

store.subscribe(render);

// ---------- 首屏渲染与“首次可操作”标记 ----------
performance.mark('app:first-render-start');
render();
performance.mark('app:first-render-end');
performance.measure('app:first-render', 'app:first-render-start', 'app:first-render-end');
await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
performance.mark('app:interactive');
performance.measure('app:bootstrap-to-interactive', 'app:bootstrap-start', 'app:interactive');

function snapshotPerf() {
  const interactive = performance.getEntriesByName('app:interactive')[0];
  const before = longTasks.filter((t) => t.start < interactive.startTime);
  const maxTask = before.reduce((max, t) => Math.max(max, t.duration), 0);
  const measure = performance.getEntriesByName('app:bootstrap-to-interactive')[0];
  const firstRender = performance.getEntriesByName('app:first-render')[0];
  // LoAF（长动画帧，Chrome 支持）：比 50ms 的 longtask 更细粒度
  let maxFrame = 0;
  let loafCount = 0;
  if (PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) {
    const frames = performance.getEntriesByType('long-animation-frame')
      .filter((f) => f.startTime < interactive.startTime);
    loafCount = frames.length;
    maxFrame = frames.reduce((max, f) => Math.max(max, f.duration), 0);
  }
  return {
    interactiveAt: Math.round(interactive.startTime),
    bootstrapDuration: Math.round(measure?.duration || 0),
    firstRenderDuration: Math.round(firstRender?.duration || 0),
    maxLongTaskBeforeInteractive: Math.round(maxTask * 100) / 100,
    longTaskCountBeforeInteractive: before.length,
    maxLoafBeforeInteractive: Math.round(maxFrame * 100) / 100,
    loafCountBeforeInteractive: loafCount,
    domRowsAtFirstPaint: list.domRowCount,
    cumulativeCreatedRows: list.cumulativeCreated,
    rowHeight: ROW_HEIGHT,
  };
}

function renderPerf() {
  const p = snapshotPerf();
  els.perf.innerHTML = `首次可操作 <b>${p.bootstrapDuration}ms</b>（其中首屏渲染 ${p.firstRenderDuration}ms）
    ｜ 可操作前最长主线程任务 <b>${p.maxLongTaskBeforeInteractive}ms</b>（${p.longTaskCountBeforeInteractive} 个 longtask）
    ｜ 最长动画帧 <b>${p.maxLoafBeforeInteractive}ms</b>（${p.loafCountBeforeInteractive} 帧）
    ｜ 首屏 DOM 设备行 <b>${p.domRowsAtFirstPaint}</b> 行 ｜ 累计新建 <b>${p.cumulativeCreatedRows}</b> 行（对象池复用）`;
}
renderPerf();
setInterval(renderPerf, 1000);

// ---------- 测试与人工核验接口 ----------
window.__SEAT_APP__ = {
  store,
  list,
  syncNotifications,
  snapshotPerf,
  setFilter(text) {
    els.filter.value = text;
    store.setFilterText(text);
  },
  selectById(id) {
    store.select(id);
  },
  async scrollNextBatch() {
    const before = list.container.scrollTop;
    list.scrollByPixels(1000);
    await new Promise((r) => requestAnimationFrame(r));
    return {
      from: before,
      to: list.container.scrollTop,
      firstVisibleIndex: list.firstVisibleIndex(),
      domRows: list.domRowCount,
      cumulativeCreated: list.cumulativeCreated,
    };
  },
};
console.log('[seat-admin] 首次可操作性能快照', snapshotPerf());
