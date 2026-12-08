// 中央状态仓库：设备台账、选中态、筛选词、客户端席位与通知修订。
// 关键合同：
// 1. 失联（inactive）不等于释放，台账与客户端席位都保留；只有服务确认
//    state=released 的修订才会真正释放席位。
// 2. 通知按 epoch（版本号）单调生效：低版本/过期版本一律拒绝，
//    不得用后到的旧状态覆盖已确认的新状态。
// 3. 筛选只改变“可见集合”，绝不修改台账与席位。

export const STATE_LABEL = {
  active: '占用中',
  known: '在线正常',
  inactive: '失联（席位保留）',
  released: '已释放',
};

export const RELEASED = 'released';

export class SeatStore {
  constructor(inventory) {
    // inventory: [id, state][]，与附件 devices.json 同构
    this.devices = new Map();
    // 客户端席位视图：只反映“已确认”的状态，初始即登记台账
    this.clientSeats = new Map();
    for (const [id, state] of inventory) {
      this.devices.set(id, { id, state, epoch: 0, updatedAt: 0, seq: 0 });
      this.clientSeats.set(id, state);
    }
    this.order = inventory.map(([id]) => id);
    this.selectedId = null;
    this.filterText = '';
    this.stateFilter = 'all';
    this.revisionLog = []; // {at, id, state, epoch, accepted, reason}
    this._seq = 0;
    this._listeners = new Set();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of this._listeners) fn();
  }

  select(id) {
    if (!this.devices.has(id)) return;
    this.selectedId = id;
    this._emit();
  }

  setFilterText(text) {
    this.filterText = text;
    this._emit();
  }

  setStateFilter(value) {
    this.stateFilter = value;
    this._emit();
  }

  // 仅计算可见集合，不触碰任何实际席位数据
  visibleIds() {
    const keyword = this.filterText.trim().toUpperCase();
    return this.order.filter((id) => {
      const device = this.devices.get(id);
      if (this.stateFilter !== 'all' && device.state !== this.stateFilter) return false;
      if (keyword && !id.includes(keyword)) return false;
      return true;
    });
  }

  get(id) {
    return this.devices.get(id);
  }

  get selected() {
    return this.selectedId ? this.devices.get(this.selectedId) : null;
  }

  // 版本化修订：返回 { accepted, reason }
  applyNotification(update, now = Date.now()) {
    const current = this.devices.get(update.id);
    const entry = {
      at: now,
      id: update.id,
      state: update.state,
      epoch: update.epoch,
      accepted: false,
      reason: '',
    };
    if (!current) {
      entry.reason = 'unknown-device';
      this.revisionLog.unshift(entry);
      this._emit();
      return entry;
    }
    if (update.epoch < current.epoch) {
      // 逆序到达的旧版本：拒绝，保持已确认状态
      entry.reason = `stale-epoch (${update.epoch} < ${current.epoch})`;
      this.revisionLog.unshift(entry);
      this._emit();
      return entry;
    }
    if (update.epoch === current.epoch) {
      // 同版本重复/冲突：不允许同版本改状态
      entry.reason =
        current.state === update.state ? 'duplicate-epoch' : 'conflict-same-epoch';
      this.revisionLog.unshift(entry);
      this._emit();
      return entry;
    }

    // 接受更高版本
    current.state = update.state;
    current.epoch = update.epoch;
    current.updatedAt = now;
    current.seq = ++this._seq;
    // 客户端席位只跟随“被接受的确认修订”
    this.clientSeats.set(update.id, update.state);
    entry.accepted = true;
    entry.reason = 'accepted';
    this.revisionLog.unshift(entry);
    this._emit();
    return entry;
  }

  // 席位统计：released 之外的状态都仍占用席位（含 inactive 失联）
  seatStats() {
    let occupied = 0;
    let released = 0;
    let offline = 0;
    for (const state of this.clientSeats.values()) {
      if (state === RELEASED) released += 1;
      else {
        occupied += 1;
        if (state === 'inactive') offline += 1;
      }
    }
    return { total: this.clientSeats.size, occupied, released, offline };
  }
}
