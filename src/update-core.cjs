'use strict';
// 纯函数：版本比较、解析 GitHub Release、挑本机该下的安装包、读 SHA256SUMS。不碰网络和文件，方便单测。

const APP_FILE = 'AShareQuadrant';
const MAX_ASSET = 600 * 1024 * 1024;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!m) return null;
  const parts = m.slice(1, 4).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate), b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

function parseRepository(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/.exec(text);
  return m && m[2] !== '.' && m[2] !== '..' ? text : null;
}

// 每个平台在 Release 里对应哪个安装包（文件名由 package.json 的 electron-builder 配置决定，两边要对得上）
function assetNameFor(version, platform, arch) {
  if (platform === 'win32') return `${APP_FILE}-Setup-${version}-x64.exe`; // Windows on ARM 跑 x64 模拟
  if (platform === 'darwin') return `${APP_FILE}-${version}-${arch === 'arm64' ? 'arm64' : 'x64'}.dmg`;
  return null;
}

function platformLabel(platform, arch) {
  if (platform === 'win32') return 'Windows x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'macOS（Apple 芯片）' : 'macOS（Intel）';
  return platform + ' ' + arch;
}

function isAssetName(name) {
  return typeof name === 'string' && /^AShareQuadrant-(?:Setup-)?\d+\.\d+\.\d+-(?:x64|arm64)\.(?:exe|dmg)$/.test(name);
}

// 只认这个仓库自己 Release 里的下载地址
function isReleaseUrl(value, repo) {
  if (typeof value !== 'string' || !parseRepository(repo)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname === 'github.com' && !u.username && !u.password && !u.search && !u.hash
      && u.pathname.startsWith('/' + repo + '/releases/download/') && u.pathname.split('/').length === 7 && !u.pathname.includes('..');
  } catch { return false; }
}

// GitHub /releases/latest 的返回 → 本机能用的新版本信息；不比当前新、草稿、预发布都返回 null
function parseRelease(raw, current, repo, platform = process.platform, arch = process.arch) {
  if (!parseRepository(repo) || !raw || raw.draft || raw.prerelease || !isNewer(raw.tag_name, current)) return null;
  const version = parseVersion(raw.tag_name).join('.');
  const filename = assetNameFor(version, platform, arch);
  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  const find = (name) => {
    const a = name && assets.find((x) => x && x.name === name && isReleaseUrl(x.browser_download_url, repo));
    return a && Number.isFinite(a.size) && a.size > 0 && a.size < MAX_ASSET ? { name: a.name, url: a.browser_download_url, size: a.size } : null;
  };
  const asset = find(filename), checksum = find('SHA256SUMS.txt');
  let pageUrl = `https://github.com/${repo}/releases/latest`;
  try {
    const u = new URL(raw.html_url);
    if (u.protocol === 'https:' && u.hostname === 'github.com' && u.pathname.startsWith('/' + repo + '/releases/tag/') && !u.username && !u.password) pageUrl = u.href;
  } catch { /* 用默认的 latest 页面 */ }
  return {
    version,
    name: String(raw.name || `A-Share Quadrant ${version}`).slice(0, 180),
    notes: String(raw.body || '此版本没有填写更新说明。').slice(0, 12000),
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
    pageUrl, asset, checksum,
    downloadable: !!(asset && checksum),
  };
}

function parseChecksum(text, filename) {
  if (typeof text !== 'string' || !isAssetName(filename)) return null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?([^\s]+)\s*$/.exec(line);
    if (m && m[2] === filename) return m[1].toLowerCase();
  }
  return null;
}

module.exports = { APP_FILE, MAX_ASSET, parseVersion, isNewer, parseRepository, assetNameFor, platformLabel, isAssetName, isReleaseUrl, parseRelease, parseChecksum };
