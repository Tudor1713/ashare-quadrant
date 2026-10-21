'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('../src/update-core.cjs');
const { UpdateService } = require('../src/update-service.cjs');
const { downloadVerified } = require('../src/download.cjs');
const pkg = require('../package.json');
const source = require('../release-source.json');

const REPO = 'Tudor1713/ashare-quadrant';
const dl = (name) => `https://github.com/${REPO}/releases/download/v1.2.0/${name}`;
const release = (over = {}) => Object.assign({
  tag_name: 'v1.2.0', name: 'A-Share Quadrant v1.2.0', body: '新增 xxx', draft: false, prerelease: false,
  html_url: `https://github.com/${REPO}/releases/tag/v1.2.0`,
  assets: ['AShareQuadrant-Setup-1.2.0-x64.exe', 'AShareQuadrant-1.2.0-arm64.dmg', 'AShareQuadrant-1.2.0-x64.dmg', 'SHA256SUMS.txt']
    .map((name) => ({ name, size: 1000, browser_download_url: dl(name) })),
}, over);

test('版本比较', () => {
  assert.equal(core.isNewer('v1.2.0', '1.1.9'), true);
  assert.equal(core.isNewer('1.10.0', '1.9.9'), true);
  assert.equal(core.isNewer('v1.2.0', '1.2.0'), false);
  assert.equal(core.isNewer('v1.1.0', '1.2.0'), false);
  assert.equal(core.isNewer('latest', '1.0.0'), false);
});

test('每个平台挑对安装包', () => {
  assert.equal(core.parseRelease(release(), '1.0.0', REPO, 'win32', 'x64').asset.name, 'AShareQuadrant-Setup-1.2.0-x64.exe');
  assert.equal(core.parseRelease(release(), '1.0.0', REPO, 'win32', 'arm64').asset.name, 'AShareQuadrant-Setup-1.2.0-x64.exe');
  assert.equal(core.parseRelease(release(), '1.0.0', REPO, 'darwin', 'arm64').asset.name, 'AShareQuadrant-1.2.0-arm64.dmg');
  assert.equal(core.parseRelease(release(), '1.0.0', REPO, 'darwin', 'x64').asset.name, 'AShareQuadrant-1.2.0-x64.dmg');
  assert.equal(core.parseRelease(release(), '1.0.0', REPO, 'darwin', 'x64').downloadable, true);
});

test('草稿、预发布、不更新、别的仓库的地址都不算', () => {
  assert.equal(core.parseRelease(release({ draft: true }), '1.0.0', REPO, 'win32', 'x64'), null);
  assert.equal(core.parseRelease(release({ prerelease: true }), '1.0.0', REPO, 'win32', 'x64'), null);
  assert.equal(core.parseRelease(release(), '1.2.0', REPO, 'win32', 'x64'), null);
  const evil = release({ assets: [{ name: 'AShareQuadrant-Setup-1.2.0-x64.exe', size: 10, browser_download_url: 'https://github.com/evil/x/releases/download/v1.2.0/AShareQuadrant-Setup-1.2.0-x64.exe' }] });
  const r = core.parseRelease(evil, '1.0.0', REPO, 'win32', 'x64');
  assert.equal(r.asset, null);
  assert.equal(r.downloadable, false);
});

test('读 SHA256SUMS', () => {
  const h = 'a'.repeat(64);
  assert.equal(core.parseChecksum(`${h}  AShareQuadrant-1.2.0-arm64.dmg\n`, 'AShareQuadrant-1.2.0-arm64.dmg'), h);
  assert.equal(core.parseChecksum(`${h} *AShareQuadrant-Setup-1.2.0-x64.exe`, 'AShareQuadrant-Setup-1.2.0-x64.exe'), h);
  assert.equal(core.parseChecksum(`${h}  other.exe`, 'AShareQuadrant-Setup-1.2.0-x64.exe'), null);
  assert.equal(core.parseChecksum(`${h}  ../../evil.exe`, '../../evil.exe'), null);
});

test('安装包文件名和打包配置对得上', () => {
  const v = '9.8.7';
  assert.equal(pkg.build.win.artifactName.replace('${version}', v).replace('${ext}', 'exe'), core.assetNameFor(v, 'win32', 'x64'));
  for (const arch of ['arm64', 'x64']) {
    assert.equal(pkg.build.mac.artifactName.replace('${version}', v).replace('${arch}', arch).replace('${ext}', 'dmg'), core.assetNameFor(v, 'darwin', arch));
  }
  assert.equal(core.parseRepository(source.repository), REPO);
  assert.equal(pkg.repository.url, `https://github.com/${REPO}.git`);
});

test('更新服务：启动必查、定时按间隔、同一版本只通知一次、下载中不被冲掉', async () => {
  let calls = 0, now = 1e12;
  const saved = [];
  const svc = new UpdateService({ currentVersion: '1.0.0', repo: REPO, settings: {}, getRelease: async () => { calls += 1; return release(); },
    persist: (s) => saved.push(s), clock: () => now, intervalHours: 6, platform: 'darwin', arch: 'arm64' });
  const notes = [];
  svc.on('notify', (x) => notes.push(x.version));
  let s = await svc.check({ startup: true });
  assert.equal(s.status, 'available');
  assert.equal(s.latest.asset.name, 'AShareQuadrant-1.2.0-arm64.dmg');
  await svc.check();                                   // 间隔内的定时检查不打接口
  assert.equal(calls, 1);
  now += 7 * 3600e3;
  await svc.check();
  assert.equal(calls, 2);
  assert.deepEqual(notes, ['1.2.0']);                  // 第二次查到同一版本不再弹通知
  await svc.check({ startup: true });                  // 重启：上次刚查过也要查
  assert.equal(calls, 3);
  svc.update({ status: 'downloaded' });
  s = await svc.check({ manual: true });
  assert.equal(s.status, 'downloaded');
  assert.equal(calls, 3);
  svc.setAutoCheck(false);
  svc.update({ status: 'available' });
  await svc.check({ startup: true });
  assert.equal(calls, 3);                              // 关了自动检查，启动也不查
  assert.equal(saved[saved.length - 1].autoCheck, false);
});

test('下载：慢但不断流的不超时，断流的才放弃（10-21 实测 55KB/s 下 15 分钟总超时会卡死在 40%）', async () => {
  const name = 'AShareQuadrant-Setup-1.2.0-x64.exe';
  const parts = Array.from({ length: 12 }, (_, i) => Buffer.from('part' + i + ';'));
  const body = Buffer.concat(parts);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const r = core.parseRelease(release({ assets: [
    { name, size: body.length, browser_download_url: dl(name) },
    { name: 'SHA256SUMS.txt', size: 100, browser_download_url: dl('SHA256SUMS.txt') },
  ] }), '1.0.0', REPO, 'win32', 'x64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-slow-'));
  const make = (stallAfter) => async (url, opts) => {
    if (url.endsWith('SHA256SUMS.txt')) return new Response(`${sha}  ${name}\n`, { status: 200 });
    let i = 0, timer = null;
    const stream = new ReadableStream({
      start(c) { opts.signal.addEventListener('abort', () => { clearTimeout(timer); c.error(opts.signal.reason); }); },
      pull(c) {
        return new Promise((res) => {
          if (stallAfter !== undefined && i >= stallAfter) return;          // 断流：再也不给数据
          timer = setTimeout(() => { if (i < parts.length) c.enqueue(parts[i++]); else c.close(); res(); }, 40);
        });
      },
    });
    return new Response(stream, { status: 200 });
  };
  // 12 块 × 40ms ≈ 0.5 秒，比 stallMs（150ms）长得多，但一直有数据进来 → 成功
  const ok = await downloadVerified(r, { repo: REPO, directory: dir, fetcher: make(), stallMs: 150 });
  assert.equal(fs.readFileSync(ok.path).toString(), body.toString());
  // 给 3 块以后不动了 → 150ms 后放弃，报「中断」，不留半截文件
  await assert.rejects(downloadVerified(r, { repo: REPO, directory: dir, fetcher: make(3), stallMs: 150 }), /中断/);
  assert.equal(fs.existsSync(path.join(dir, name + '.partial')), false);
});

test('下载：校验和对上才落盘，对不上删掉', async () => {
  const body = Buffer.from('fake installer bytes');
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const name = 'AShareQuadrant-1.2.0-arm64.dmg';
  const r = core.parseRelease(release({ assets: [
    { name, size: body.length, browser_download_url: dl(name) },
    { name: 'SHA256SUMS.txt', size: 100, browser_download_url: dl('SHA256SUMS.txt') },
  ] }), '1.0.0', REPO, 'darwin', 'arm64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-test-'));
  const make = (sum) => async (url) => {
    if (url.endsWith('SHA256SUMS.txt')) return new Response(`${sum}  ${name}\n`, { status: 200 });
    return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  };
  const ok = await downloadVerified(r, { repo: REPO, directory: dir, fetcher: make(sha) });
  assert.equal(fs.readFileSync(ok.path).toString(), body.toString());
  await assert.rejects(downloadVerified(r, { repo: REPO, directory: dir, fetcher: make('b'.repeat(64)) }), /校验失败/);
  assert.equal(fs.existsSync(path.join(dir, name + '.partial')), false);
  const redirectEvil = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x.dmg' } });
  await assert.rejects(downloadVerified(r, { repo: REPO, directory: dir, fetcher: redirectEvil }), /不可信/);
});
