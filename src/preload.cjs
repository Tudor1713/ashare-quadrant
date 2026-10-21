'use strict';
// 在页面上画三样东西：顶栏的版本按钮、右下角「有新版本」提示条、点开后的更新面板。
// 运行在隔离世界里：不往页面的 window 上挂任何 Node / IPC 对象，页面脚本拿不到 ipcRenderer。
// 样式用页面自己的颜色变量（--sheet / --ink / --seal…），纸色和夜纸两套主题都跟着走。
const { ipcRenderer } = require('electron');

const CSS = `
/* 路由切页时会把焦点放到正文容器上（读屏用）；桌面窗口刚打开还没点过鼠标时，Chromium 把它当键盘焦点，整页描一圈红框 */
#view:focus, #view:focus-visible { outline: none; }
#aq-version { font-family: var(--mono); }
#aq-version.has-update { color: var(--seal); border-color: color-mix(in srgb, var(--seal) 45%, transparent); }
#aq-version.has-update::before { content: ""; display: inline-block; width: 7px; height: 7px; margin-right: 6px; border-radius: 50%; background: var(--seal); vertical-align: middle; }
.aq-overlay { position: fixed; inset: 0; z-index: 900; display: grid; place-items: center; padding: 24px; background: rgba(30, 24, 18, .38); backdrop-filter: blur(3px); }
.aq-panel { width: min(580px, 94vw); max-height: 88vh; overflow: auto; padding: 24px 26px; border: 1px solid var(--rule-2); border-radius: var(--r-l); background: var(--sheet); color: var(--ink); box-shadow: var(--shadow-2); font: var(--fs-4)/1.7 var(--sans); }
.aq-panel header { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.aq-panel h2 { margin: 0; font: 600 var(--fs-7)/1.3 var(--serif); }
.aq-panel p { margin: 8px 0; color: var(--ink-3); font-size: var(--fs-3); }
.aq-state { margin: 18px 0 8px; font-size: var(--fs-5); font-weight: 600; color: var(--ink); }
.aq-name { font-weight: 600; }
.aq-notes { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 260px; overflow: auto; margin: 10px 0; padding: 12px 14px; border: 1px solid var(--rule); border-radius: var(--r-m); background: var(--sheet-2); font-size: var(--fs-3); line-height: 1.85; }
.aq-row { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; margin-top: 16px; }
.aq-progress { width: 100%; height: 10px; margin-top: 8px; accent-color: var(--seal); }
.aq-auto { display: flex; align-items: center; gap: 8px; margin-top: 18px; font-size: var(--fs-2); color: var(--ink-2); }
.aq-auto input { width: 15px; height: 15px; accent-color: var(--seal); }
.aq-tip { font-size: var(--fs-1) !important; line-height: 1.75; }
.aq-banner { position: fixed; z-index: 880; right: 22px; bottom: 22px; width: 360px; max-width: calc(100vw - 32px); padding: 16px 18px; border: 1px solid var(--rule-2); border-left: 4px solid var(--seal); border-radius: var(--r-m); background: var(--sheet); color: var(--ink); box-shadow: var(--shadow-2); font: var(--fs-3)/1.7 var(--sans); }
.aq-banner b { font-size: var(--fs-5); }
.aq-banner p { margin: 4px 0 12px; color: var(--ink-3); }
.aq-banner .aq-row { margin-top: 0; }
`;

window.addEventListener('DOMContentLoaded', async () => {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  let state = await ipcRenderer.invoke('updates:get');
  let overlay = null, previous = null, appWasInert = false, dismissed = '';
  const isMac = state.platform === 'darwin';

  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; };
  const fail = () => { state = { ...state, status: 'error', message: '操作没完成，请稍后重试，或打开版本页面手动下载。' }; paint(); };
  function button(text, run, cls) {
    const b = el('button', text, 'btn' + (cls ? ' ' + cls : ''));
    b.type = 'button';
    b.dataset.action = text;
    b.addEventListener('click', (event) => { if (event.isTrusted) Promise.resolve(run()).catch(fail); });
    return b;
  }

  /* 顶栏版本按钮：放在主题按钮前面；有新版时变红点 + 版本号 */
  const trigger = button('v' + state.currentVersion, () => { open(); return ipcRenderer.invoke('updates:check'); }, 'btn-ghost');
  trigger.id = 'aq-version';
  const actions = document.querySelector('.top-actions');
  if (actions) actions.insertBefore(trigger, document.getElementById('theme-btn'));

  function close() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    const app = document.querySelector('.app');
    if (app) app.inert = appWasInert;
    if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    paint();
  }
  function open() {
    if (!overlay) {
      previous = document.activeElement;
      const app = document.querySelector('.app');
      appWasInert = app ? app.inert : false;
      if (app) app.inert = true;
      overlay = el('div', null, 'aq-overlay');
      overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
      document.body.appendChild(overlay);
    }
    paint();
    const first = overlay.querySelector('button');
    if (first) first.focus();
  }

  function banner() {
    const old = document.querySelector('.aq-banner');
    if (old) old.remove();
    if (!state.latest || !['available', 'downloaded', 'download-error'].includes(state.status) || dismissed === state.latest.version || overlay) return;
    const n = el('aside', null, 'aq-banner');
    n.setAttribute('aria-label', '软件更新提醒');
    n.append(el('b', 'A-Share Quadrant ' + state.latest.version + ' 已发布'),
      el('p', state.status === 'downloaded' ? '新版安装包已下载好，随时可以安装。' : '看看更新了什么，需要就下载安装。'));
    const row = el('div', null, 'aq-row');
    row.append(button('查看更新', open, 'btn-seal'), button('稍后', () => { dismissed = state.latest.version; n.remove(); }, 'btn-ghost'));
    n.append(row);
    document.body.appendChild(n);
  }

  function paint() {
    trigger.textContent = state.latest ? '新版本 ' + state.latest.version : 'v' + state.currentVersion;
    trigger.classList.toggle('has-update', !!state.latest);
    trigger.title = state.latest ? '有新版本，点开查看' : '当前版本 v' + state.currentVersion + '，点一下检查更新';
    if (!overlay) { banner(); return; }
    const oldBanner = document.querySelector('.aq-banner');
    if (oldBanner) oldBanner.remove();
    const focused = overlay.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.action : null;
    overlay.replaceChildren();

    const panel = el('section', null, 'aq-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'aq-update-title');
    const head = el('header');
    const title = el('h2', '软件更新');
    title.id = 'aq-update-title';
    const x = button('关闭', close, 'btn-ghost');
    x.setAttribute('aria-label', '关闭更新面板');
    head.append(title, x);
    panel.append(head, el('p', '当前版本 v' + state.currentVersion + ' · ' + (state.platformLabel || '')));

    const status = el('div', state.message || '检查有没有可用的新版本。', 'aq-state');
    status.setAttribute('role', 'status');
    panel.append(status);
    if (state.latest) {
      panel.append(el('div', state.latest.name, 'aq-name'), el('div', state.latest.notes, 'aq-notes'));
      if (!state.latest.downloadable) panel.append(el('p', '这个版本没有给本机系统的可校验安装包，请打开版本页面下载。'));
    }
    if (state.status === 'downloading') {
      const bar = el('progress', null, 'aq-progress');
      bar.max = 100;
      bar.value = state.progress;
      bar.setAttribute('aria-label', '安装包下载进度');
      panel.append(bar, el('p', state.progress + '%'));
    }

    const row = el('div', null, 'aq-row');
    const check = button('检查更新', () => ipcRenderer.invoke('updates:check'), 'btn-ghost');
    check.disabled = ['checking', 'downloading', 'downloaded'].includes(state.status);
    row.append(check);
    if (state.status === 'downloaded') {
      row.append(button(isMac ? '打开安装包并退出' : '安装并退出', () => ipcRenderer.invoke('updates:install'), 'btn-seal'));
    } else if (state.latest && state.latest.downloadable) {
      const dl = button(state.status === 'download-error' ? '重新下载' : '下载安装包', () => ipcRenderer.invoke('updates:download'), 'btn-seal');
      dl.disabled = state.status === 'downloading';
      row.append(dl);
    }
    if (state.latest) row.append(button('打开版本页面', () => ipcRenderer.invoke('updates:release'), 'btn-ghost'));
    panel.append(row);

    const auto = el('label', null, 'aq-auto');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = state.autoCheck;
    input.addEventListener('change', (event) => { if (event.isTrusted) ipcRenderer.invoke('updates:auto', input.checked).catch(() => {}); });
    auto.append(input, document.createTextNode('自动检查更新（启动时一次，之后每 6 小时）'));
    panel.append(auto, el('p', '只看 GitHub 上的正式版本（不含预发布）。下载的安装包会按发行页的 SHA-256 校验，对不上就不装。'
      + (isMac ? '安装包没有苹果开发者签名，第一次打开要在「系统设置 → 隐私与安全性」里点「仍要打开」。' : ''), 'aq-tip'));
    overlay.append(panel);
    if (focused) { const again = overlay.querySelector(`[data-action="${focused}"]`); if (again) again.focus(); }
  }

  ipcRenderer.on('updates:state', (_event, next) => { state = next; paint(); });
  ipcRenderer.on('updates:open', open);
  window.addEventListener('keydown', (event) => {
    if (!overlay) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); return; }
    if (event.key === 'Tab') {
      const nodes = Array.from(overlay.querySelectorAll('button:not(:disabled), input'));
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }, true);
  paint();
});
