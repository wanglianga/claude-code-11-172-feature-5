// 定高虚拟滚动列表（带节点对象池）。
// 修复点（对照附件 ledger.js 的全量 DOM 渲染）：
// - 任意时刻 DOM 中只保留视口附近的行（视口 400px / 行高 40px ≈ 10 行，
//   加上缓冲也远小于 100 行上限）；视口外的设备不是“藏在 DOM 里”，
//   而是根本不在文档中，仅由一个占位 div 撑起总滚动高度。
// - 滚动时按窗口回收/复用行：离开窗口的行从 DOM 摘下放入对象池，
//   新进入窗口的行优先取池中的节点重新定位与填充，因此即使滚完全部
//   2400 台，累计新建节点数也只在预热后保持在一个窗口规模。
// - 对外暴露当前 DOM 行数与累计创建行数，供真实浏览器观测。

export const ROW_HEIGHT = 40;
const BUFFER = 8; // 视口上下各预渲染 8 行，总量仍 ≤ 视口行数 + 16

export class VirtualList {
  constructor(container, renderRow) {
    this.container = container;
    this.renderRow = renderRow;
    this.rowHeight = ROW_HEIGHT;
    this.ids = [];
    this.rows = new Map(); // index -> HTMLElement
    this.pool = []; // 已回收、可复用的行节点
    this.totalCreated = 0;
    this._raf = 0;

    this.spacer = document.createElement('div');
    this.spacer.className = 'vl-spacer';
    this.spacer.style.position = 'relative';
    this.spacer.style.width = '100%';
    this.container.replaceChildren(this.spacer);

    this.container.addEventListener('scroll', () => this._scheduleRender(), { passive: true });
    window.addEventListener('resize', () => this._scheduleRender());
  }

  setItems(ids, { preserveScroll = false } = {}) {
    const maxTop = Math.max(0, this.ids.length * this.rowHeight - this.container.clientHeight);
    const prevTop = this.container.scrollTop;
    this.ids = ids;
    this.spacer.style.height = `${ids.length * this.rowHeight}px`;
    // 现有行全部归还对象池，再按新集合复用重建当前窗口
    for (const el of this.rows.values()) this._release(el);
    this.rows.clear();
    this.container.scrollTop = preserveScroll ? Math.min(prevTop, maxTop) : 0;
    this._renderWindow();
  }

  get domRowCount() {
    return this.rows.size;
  }

  get cumulativeCreated() {
    return this.totalCreated;
  }

  get poolSize() {
    return this.pool.length;
  }

  firstVisibleIndex() {
    return Math.floor(this.container.scrollTop / this.rowHeight);
  }

  scrollToIndex(index, block = 'start') {
    const clamped = Math.max(0, Math.min(index, this.ids.length - 1));
    let top = clamped * this.rowHeight;
    if (block === 'end') {
      top = (clamped + 1) * this.rowHeight - this.container.clientHeight;
    } else if (block === 'center') {
      top = clamped * this.rowHeight - (this.container.clientHeight - this.rowHeight) / 2;
    }
    this.container.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
    this._renderWindow();
  }

  scrollByPixels(px) {
    this.container.scrollBy({ top: px, behavior: 'auto' });
    this._renderWindow();
  }

  // 刷新当前窗口内行的内容（状态/选中态变化时调用，不重建整表）
  refresh() {
    for (const [index, el] of this.rows) {
      this.renderRow(el, this.ids[index], index);
    }
  }

  _release(el) {
    el.remove();
    // 池上限约两个窗口，超出的游离节点交由 GC，避免长期占内存
    if (this.pool.length < 60) this.pool.push(el);
  }

  _acquire(index) {
    const el = this.pool.pop() || (() => {
      const node = document.createElement('div');
      node.className = 'device';
      node.style.position = 'absolute';
      node.style.width = '100%';
      this.totalCreated += 1;
      return node;
    })();
    el.style.top = `${index * this.rowHeight}px`;
    el.style.height = `${this.rowHeight}px`;
    this.spacer.append(el);
    return el;
  }

  _scheduleRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._renderWindow();
    });
  }

  _renderWindow() {
    if (!this.ids.length) {
      for (const el of this.rows.values()) this._release(el);
      this.rows.clear();
      this.onRender?.();
      return;
    }
    const { scrollTop, clientHeight } = this.container;
    const first = Math.max(0, Math.floor(scrollTop / this.rowHeight) - BUFFER);
    const last = Math.min(
      this.ids.length,
      Math.ceil((scrollTop + clientHeight) / this.rowHeight) + BUFFER,
    );

    // 回收窗口外的行到对象池
    for (const [index, el] of this.rows) {
      if (index < first || index >= last) {
        this._release(el);
        this.rows.delete(index);
      }
    }
    // 取池节点或新建窗口内缺失的行
    for (let index = first; index < last; index += 1) {
      let el = this.rows.get(index);
      if (!el) {
        el = this._acquire(index);
        this.rows.set(index, el);
      }
      this.renderRow(el, this.ids[index], index);
    }
    this.onRender?.();
  }
}
