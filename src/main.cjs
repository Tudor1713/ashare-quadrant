'use strict';
// 主进程：一个窗口装 app/index.html（单文件页面），外加 GitHub Release 更新提示。
// 页面跑在沙盒里（不开 Node、隔离上下文），只有 preload 能通过下面这几个 updates:* 通道找主进程。
const { app, BrowserWindow, Menu, ipcMain, shell, dialog, Notification, session } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { UpdateService } = require('./update-service.cjs');
const { readLimited, downloadVerified } = require('./download.cjs');
const { parseRepository, platformLabel } = require('./update-core.cjs');
const source = require('../release-source.json');

const APP_NAME = 'A-Share Quadrant';
const IS_MAC = process.platform === 'darwin';
const SMOKE = process.argv.includes('--smoke-test');
if (SMOKE && process.env.AQ_TEST_PROFILE) app.setPath('userData', path.resolve(process.env.AQ_TEST_PROFILE));
app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('io.github.tudor1713.asharequadrant');

const html = path.join(__dirname, '../app/index.html');
const fileUrl = pathToFileURL(html).href;
const icon = path.join(__dirname, '../assets/icon.png');
const repo = parseRepository(source.repository);
if (!repo) throw new Error('release-source.json 里的仓库地址无效');

let win = null, updater = null, timer = null, startTimer = null, downloadPromise = null, downloaded = null;

/* ---------------- 设置（只存更新相关的几个开关，放在用户数据目录） ---------------- */
const settingsFile = () => path.join(app.getPath('userData'), 'desktop-settings.json');
function readSettings() {
  try { const s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); return s && typeof s === 'object' ? s : {}; } catch { return {}; }
}
function saveSettings(value) {
  const target = settingsFile();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target + '.tmp', JSON.stringify(value, null, 2));
  fs.renameSync(target + '.tmp', target);
}

/* ---------------- GitHub 最新正式版 ---------------- */
async function getRelease(repository) {
  if (SMOKE && process.env.AQ_TEST_RELEASE) return JSON.parse(process.env.AQ_TEST_RELEASE);
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AShareQuadrant-Desktop/' + app.getVersion(), 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 404) return null;            // 还没发过正式版
  return JSON.parse(await readLimited(response, 2 * 1024 * 1024));
}

/* ---------------- 窗口 ---------------- */
function focusWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function showUpdates() {
  if (!win) return;
  focusWindow();
  win.webContents.send('updates:open');
}
function sendState() { if (win && !win.isDestroyed()) win.webContents.send('updates:state', updater.snapshot()); }
function openExternalSafe(url) {
  try {
    const u = new URL(url);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) shell.openExternal(u.href);
  } catch { /* 不是网址就不管 */ }
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 940, minWidth: 1040, minHeight: 660, backgroundColor: '#f2ece0', title: APP_NAME, icon, show: false,
    webPreferences: { backgroundThrottling: !SMOKE,
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
      allowRunningInsecureContent: false, webviewTag: false, spellcheck: false,
    },
  });
  // 页面里的外链（新闻原文、GitHub）一律交给系统浏览器，软件窗口只显示自己的页面
  win.webContents.setWindowOpenHandler(({ url }) => { openExternalSafe(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (event, url) => {
    if (url.split('#')[0] !== fileUrl) { event.preventDefault(); openExternalSafe(url); }
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  // 页面标题是「大势 · 行情总览 · 复盘」这种，窗口标题换成软件名结尾
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    const t = String(title || '').replace(/\s*·\s*复盘$/, '').trim();
    win.setTitle(t && t !== '复盘' ? t + ' — ' + APP_NAME : APP_NAME);
  });
  if (!SMOKE) win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
  if (SMOKE) session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, done) => done({ cancel: true }));
  await win.loadFile(html);
}

/* 页面直连的公开行情 / 资讯接口：浏览器里从本地文件打开时请求头 Origin 是 null，个别源不回跨域头就会被挡。
   只给本窗口自己发的 fetch / XHR 补一个 Access-Control-Allow-Origin，服务端自己回了的不动。 */
function relaxCorsForOwnPage() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders || {};
    const own = win && !win.isDestroyed() && details.webContentsId === win.webContents.id;
    if (own && details.resourceType === 'xhr' && /^https?:/i.test(details.url)
      && !Object.keys(headers).some((k) => k.toLowerCase() === 'access-control-allow-origin')) {
      headers['Access-Control-Allow-Origin'] = ['*'];
    }
    callback({ responseHeaders: headers });
  });
}

/* ---------------- 更新：页面那边的按钮通过这几个通道调过来 ---------------- */
function validSender(event) {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url.split('#')[0] !== fileUrl) {
    throw new Error('Unsupported sender');
  }
}
function setupIpc() {
  ipcMain.handle('updates:get', (e) => { validSender(e); return updater.snapshot(); });
  ipcMain.handle('updates:check', async (e) => { validSender(e); if (downloadPromise) return updater.snapshot(); return updater.check({ manual: true }); });
  ipcMain.handle('updates:auto', (e, enabled) => {
    validSender(e);
    if (typeof enabled !== 'boolean') throw new Error('Invalid preference');
    return updater.setAutoCheck(enabled);
  });
  ipcMain.handle('updates:release', async (e) => {
    validSender(e);
    const latest = updater.state.latest;
    await shell.openExternal(latest && latest.pageUrl ? latest.pageUrl : `https://github.com/${repo}/releases/latest`);
  });
  ipcMain.handle('updates:download', async (e) => {
    validSender(e);
    if (downloadPromise) return downloadPromise;
    const release = updater.snapshot().latest;
    if (!release || !release.downloadable) throw new Error('这个版本没有提供本机可用、可校验的安装包，请打开版本页面。');
    updater.update({ status: 'downloading', progress: 0, message: '正在下载新版安装包…' });
    downloadPromise = (async () => {
      try {
        downloaded = await downloadVerified(release, {
          repo, directory: path.join(app.getPath('userData'), 'updates'),
          onProgress: (progress) => updater.update({ progress }),
        });
        updater.update({ status: 'downloaded', progress: 100, message: '安装包已下载，并通过了 SHA-256 校验。' });
      } catch (error) {
        downloaded = null;
        updater.update({ status: 'download-error', message: /校验|不可信|过大|HTTP|中断/.test(error.message) ? error.message : '下载失败，请检查网络后重试。' });
      } finally {
        downloadPromise = null;
      }
      return updater.snapshot();
    })();
    return downloadPromise;
  });
  ipcMain.handle('updates:install', async (e) => {
    validSender(e);
    if (!downloaded || updater.state.status !== 'downloaded') throw new Error('还没有已校验的安装包');
    const version = updater.state.latest.version;
    const answer = await dialog.showMessageBox(win, {
      type: 'question', title: '安装更新', message: `安装 ${APP_NAME} ${version}？`,
      detail: IS_MAC
        ? '软件会退出并打开安装包（DMG）：把 A-Share Quadrant 拖进「应用程序」文件夹，选「替换」，再重新打开。自选和本机缓存都会保留。'
        : '软件会退出并打开安装程序，按提示装完即可。自选和本机缓存都会保留。',
      buttons: [IS_MAC ? '打开安装包并退出' : '安装并退出', '稍后'], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (answer.response !== 0) return false;
    const data = await fsp.readFile(downloaded.path);
    if (crypto.createHash('sha256').update(data).digest('hex') !== downloaded.sha256) throw new Error('安装包校验失败，请重新下载');
    const error = await shell.openPath(downloaded.path);
    if (error) throw new Error('打不开安装包，请到版本页面下载。');
    setTimeout(() => app.quit(), IS_MAC ? 1500 : 300);
    return true;
  });
}

/* ---------------- 菜单 ---------------- */
function aboutBox() {
  dialog.showMessageBox(win, {
    type: 'info', title: '关于 ' + APP_NAME, message: `${APP_NAME} ${app.getVersion()}`,
    detail: '大势 · 择时 · 选股 · 自选\n开源协议：MIT\n更新来源：github.com/' + repo
      + '\n软件开着时会定时检查 GitHub 上的新版本。\n页面内容只供复盘参考，不构成投资建议。',
  });
}
function setupMenu() {
  const check = { label: '检查更新…', accelerator: 'CmdOrCtrl+Shift+U', click: () => { showUpdates(); if (!downloadPromise) updater.check({ manual: true }); } };
  const repoItem = { label: '打开 GitHub 开源仓库', click: () => shell.openExternal(`https://github.com/${repo}`) };
  const issues = { label: '反馈问题', click: () => shell.openExternal(`https://github.com/${repo}/issues`) };
  const template = [];
  if (IS_MAC) {
    template.push({ label: APP_NAME, submenu: [
      { label: '关于 ' + APP_NAME, click: aboutBox }, check, { type: 'separator' },
      { role: 'hide', label: '隐藏 ' + APP_NAME }, { role: 'hideOthers', label: '隐藏其他' }, { role: 'unhide', label: '全部显示' },
      { type: 'separator' }, { role: 'quit', label: '退出 ' + APP_NAME },
    ] });
  } else {
    template.push({ label: '软件', submenu: [check, repoItem, { type: 'separator' }, { role: 'quit', label: '退出' }] });
  }
  template.push({ label: '编辑', submenu: [
    { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
    { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
  ] });
  template.push({ label: '视图', submenu: [
    { role: 'reload', label: '重新载入页面' }, { type: 'separator' },
    { role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' },
    { type: 'separator' }, { role: 'togglefullscreen', label: '全屏' },
    ...(app.isPackaged ? [] : [{ role: 'toggleDevTools', label: '开发者工具' }]),
  ] });
  if (IS_MAC) template.push({ role: 'windowMenu', label: '窗口' });
  template.push({ label: '帮助', submenu: IS_MAC ? [repoItem, issues] : [{ label: '关于 ' + APP_NAME, click: aboutBox }, issues] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------------- 冒烟测试：npm run smoke（打包前后都能跑）—— 等页面画完，记下页面和更新状态、截一张图就退出 ---------------- */
async function runSmoke() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = process.env.AQ_TEST_OUT;
  let result;
  try {
    await wait(Number(process.env.AQ_TEST_WAIT || 7000));
    if (process.env.AQ_TEST_OPEN) { win.webContents.send('updates:open'); await wait(800); }
    const page = await win.webContents.executeJavaScript(`({
      title: document.title,
      nav: Array.from(document.querySelectorAll('#topnav a')).map((a) => a.textContent),
      versionBtn: (document.getElementById('aq-version') || {}).textContent || null,
      banner: (document.querySelector('.aq-banner') || {}).textContent || null,
      modules: typeof Modules === 'undefined' ? -1 : Modules.length,
      cards: document.querySelectorAll('.card').length,
    })`);
    if (process.env.AQ_TEST_SHOT) {
      const image = await win.webContents.capturePage();
      await fsp.writeFile(process.env.AQ_TEST_SHOT, image.toPNG());
    }
    result = { ok: true, windowTitle: win.getTitle(), page, update: updater.snapshot() };
  } catch (error) {
    result = { ok: false, error: String((error && error.stack) || error) };
  }
  if (out) await fsp.writeFile(out, JSON.stringify(result, null, 2));
  else console.log(JSON.stringify(result, null, 2));
  app.quit();
}

/* ---------------- 启动 ---------------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);
  app.whenReady().then(async () => {
    const settings = readSettings();
    if (settings.autoCheck === undefined) settings.autoCheck = source.autoCheck !== false;
    const currentVersion = (SMOKE && process.env.AQ_TEST_VERSION) || app.getVersion();
    updater = new UpdateService({
      currentVersion, repo, settings, getRelease, persist: saveSettings, intervalHours: source.checkIntervalHours,
      platform: process.platform, arch: process.arch, platformLabel: platformLabel(process.platform, process.arch),
    });
    updater.on('state', sendState);
    updater.on('notify', (latest) => {
      if (SMOKE || !Notification.isSupported()) return;
      const n = new Notification({ title: `${APP_NAME} 有新版本`, body: `${latest.version} 已发布，点开查看更新说明。`, icon });
      n.on('click', showUpdates);
      n.show();
    });
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
    relaxCorsForOwnPage();
    setupIpc();
    setupMenu();
    await createWindow();
    startTimer = setTimeout(() => updater.check({ startup: true }), SMOKE ? 500 : 8000);
    timer = setInterval(() => updater.check(), Math.max(1, Number(source.checkIntervalHours) || 6) * 3600000);
    if (SMOKE) runSmoke();
  }).catch((error) => {
    dialog.showErrorBox(`${APP_NAME} 启动失败`, '请重新安装软件，或到 GitHub Issues 反馈。\n' + ((error && error.message) || error));
    app.quit();
  });
  app.on('window-all-closed', () => { if (!IS_MAC || SMOKE) app.quit(); });
  app.on('activate', () => { if (!win && app.isReady()) createWindow(); });
  app.on('before-quit', () => { clearInterval(timer); clearTimeout(startTimer); });
}
