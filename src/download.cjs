'use strict';
// 下载新版安装包：先取 SHA256SUMS.txt，再流式下载安装包、边下边算 SHA-256，对不上就删掉。
// 只跟随 GitHub 自己的下载域名重定向，不接受别的地方。
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { isAssetName, isReleaseUrl, parseChecksum, MAX_ASSET } = require('./update-core.cjs');

const UA = 'AShareQuadrant-Desktop';
const TRUSTED_HOSTS = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'];

async function readLimited(response, limit) {
  if (!response.ok) throw new Error('服务器返回 HTTP ' + response.status);
  if (Number(response.headers.get('content-length')) > limit) throw new Error('响应内容过大');
  const reader = response.body && response.body.getReader();
  if (!reader) return '';
  let count = 0;
  const parts = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.length;
      if (count > limit) throw new Error('响应内容过大');
      parts.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(parts).toString('utf8');
}

// signal：调用方自己管超时（下载安装包按「多久没收到数据」算，不按总时长——慢网 100 多 MB 要半小时以上）
async function trustedFetch(url, { fetcher = fetch, timeoutMs = 30000, signal = null } = {}) {
  let next = url;
  for (let i = 0; i < 6; i++) {
    const response = await fetcher(next, { redirect: 'manual', signal: signal || AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': UA, Accept: 'application/octet-stream' } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const target = new URL(response.headers.get('location'), next);
    if (target.protocol !== 'https:' || target.username || target.password || target.port || !TRUSTED_HOSTS.includes(target.hostname)) throw new Error('不可信的下载重定向');
    if (response.body) await response.body.cancel();
    next = target.href;
  }
  throw new Error('下载重定向过多');
}

async function downloadVerified(release, { repo, directory, fetcher = fetch, onProgress = () => {}, stallMs = 60000 }) {
  const asset = release && release.asset, checksum = release && release.checksum;
  if (!release || !release.downloadable || !asset || !checksum || !isAssetName(asset.name) || !isReleaseUrl(asset.url, repo) || !isReleaseUrl(checksum.url, repo)) {
    throw new Error('无效或不可信的安装包地址');
  }
  const sums = await readLimited(await trustedFetch(checksum.url, { fetcher }), 128 * 1024);
  const expected = parseChecksum(sums, asset.name);
  if (!expected) throw new Error('发行文件缺少安装包校验值');
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, asset.name), partial = target + '.partial';
  let handle;
  /* 断流看门狗：连接 / 每收到一块数据都重新计时，stallMs 内一个字节都没来才放弃（不限总时长） */
  const ctl = new AbortController();
  let watchdog = null;
  const kick = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ctl.abort(new Error('下载中断：' + Math.round(stallMs / 1000) + ' 秒没有收到数据')), stallMs); };
  try {
    kick();
    const response = await trustedFetch(asset.url, { fetcher, signal: ctl.signal });
    kick();
    if (!response.ok) throw new Error('下载失败 HTTP ' + response.status);
    if (Number(response.headers.get('content-length')) > MAX_ASSET) throw new Error('安装包过大');
    if (!response.body) throw new Error('安装包内容为空');
    handle = await fs.open(partial, 'w');
    const hash = crypto.createHash('sha256');
    const reader = response.body.getReader();
    let size = 0, last = -1;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length) kick();
        size += value.length;
        if (size > MAX_ASSET) throw new Error('安装包过大');
        hash.update(value);
        await handle.write(value);
        const pct = asset.size ? Math.min(99, Math.floor(size / asset.size * 100)) : 0;
        if (pct !== last) { last = pct; onProgress(pct); }
      }
    } finally { reader.releaseLock(); }
    clearTimeout(watchdog);
    await handle.close();
    handle = null;
    if (!size || hash.digest('hex') !== expected || (asset.size && asset.size !== size)) throw new Error('安装包校验失败，请重新下载');
    await fs.unlink(target).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    await fs.rename(partial, target);
    onProgress(100);
    return { path: target, sha256: expected };
  } catch (error) {
    clearTimeout(watchdog);
    if (handle) await handle.close();
    await fs.unlink(partial).catch(() => {});
    throw error;
  }
}

module.exports = { readLimited, trustedFetch, downloadVerified };
