'use strict';
// 更新检查的状态机：idle → checking → available / current / error → downloading → downloaded / download-error。
// 自动检查按间隔节流；同一个新版本只弹一次系统通知（notifiedVersion 记在设置里），页面里的提示条每次启动都会出现。
const { EventEmitter } = require('node:events');
const { parseRelease, parseRepository } = require('./update-core.cjs');

class UpdateService extends EventEmitter {
  constructor({ currentVersion, repo, settings = {}, getRelease, persist = () => {}, clock = () => Date.now(), intervalHours = 6, platform = process.platform, arch = process.arch, platformLabel = '' }) {
    super();
    if (!parseRepository(repo)) throw new Error('无效的更新仓库');
    this.settings = settings;
    this.getRelease = getRelease;
    this.persist = persist;
    this.clock = clock;
    this.platform = platform;
    this.arch = arch;
    this.pending = null;
    this.intervalMs = Math.max(1, Math.min(24, intervalHours)) * 3600000;
    this.state = {
      status: 'idle', currentVersion, repo, platform, platformLabel, latest: null, progress: 0,
      lastChecked: settings.lastChecked || null, autoCheck: settings.autoCheck !== false, message: '',
    };
  }

  snapshot() { return structuredClone(this.state); }
  update(patch) { Object.assign(this.state, patch); this.emit('state', this.snapshot()); return this.snapshot(); }
  save() { this.persist({ ...this.settings }); }
  setAutoCheck(value) { this.settings.autoCheck = !!value; this.save(); return this.update({ autoCheck: !!value }); }

  // manual：用户点「检查更新」，不管开关和间隔；startup：每次启动查一次（只看开关，不看间隔——
  // 不然上次在 6 小时内查到过新版、关掉重开就不提示了）；其余是运行期间的定时检查，按间隔节流
  check({ manual = false, startup = false } = {}) {
    if (this.pending) return this.pending;
    /* 正在下载 / 已下载好待安装：别让一次检查把状态冲回「有新版」 */
    if (['downloading', 'downloaded'].includes(this.state.status)) return Promise.resolve(this.snapshot());
    if (!manual && !this.state.autoCheck) return Promise.resolve(this.snapshot());
    if (!manual && !startup && this.state.lastChecked && this.clock() - this.state.lastChecked < this.intervalMs) {
      return Promise.resolve(this.snapshot());
    }
    this.update({ status: 'checking', message: '正在检查 GitHub 最新版本…', manual });
    this.pending = (async () => {
      try {
        const raw = await this.getRelease(this.state.repo);
        const latest = parseRelease(raw, this.state.currentVersion, this.state.repo, this.platform, this.arch);
        this.settings.lastChecked = this.clock();
        this.save();
        this.update({ status: latest ? 'available' : 'current', latest, lastChecked: this.settings.lastChecked,
          message: latest ? `发现新版本 ${latest.version}` : '当前已是最新正式版本。' });
        if (latest && this.settings.notifiedVersion !== latest.version) {
          this.settings.notifiedVersion = latest.version;
          this.save();
          this.emit('notify', latest);
        }
      } catch {
        this.update({ status: 'error', message: '暂时无法检查更新，请确认网络连接后重试。' });
      } finally {
        this.pending = null;
      }
      return this.snapshot();
    })();
    return this.pending;
  }
}

module.exports = { UpdateService };
