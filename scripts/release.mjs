// 发新版：改版本号 → 提交 → 打带说明的标签 → 推到 GitHub。推上去以后 GitHub Actions 自动出 Windows / macOS 安装包、
// 建 Release；装了旧版的用户启动软件（或运行中每 6 小时）会收到更新提示，提示里的说明就是这里写的 notes。
// 用法：
//   npm run release -- 1.0.1 "修复 xxx；新增 yyy"
//   npm run release -- 1.1.0 --notes-file 更新说明.md
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const die = (msg) => { console.error(msg); process.exit(1); };

const [version, ...rest] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version || '')) die('第一个参数写新版本号，比如 1.0.1');
let notes = '';
const fi = rest.indexOf('--notes-file');
if (fi >= 0) notes = fs.readFileSync(path.resolve(rest[fi + 1] || ''), 'utf8');
else notes = rest.join(' ');
notes = notes.trim();
if (!notes) die('请写更新说明（用户在更新提示里看到的就是它），比如：npm run release -- 1.0.1 "修复 xxx"');

const pkgFile = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
if (cmp(version, pkg.version) <= 0) die(`新版本 ${version} 要比现在的 ${pkg.version} 大`);
if (git('tag', '-l', 'v' + version)) die('标签 v' + version + ' 已经存在');
const dirty = git('status', '--porcelain').split('\n').filter(Boolean).filter((l) => !/ app\/index\.html$/.test(l));
if (dirty.length) die('还有没提交的改动（app/index.html 除外，会一起提交）：\n' + dirty.join('\n'));

pkg.version = version;
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
const lockFile = path.join(root, 'package-lock.json');
if (fs.existsSync(lockFile)) {
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  lock.version = version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = version;
  fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
}

git('add', 'package.json', 'package-lock.json', 'app/index.html');
git('commit', '-m', 'Release v' + version + '\n\n' + notes);
git('tag', '-a', 'v' + version, '-m', notes);
console.log('已提交并打标签 v' + version + '，推送中…');
git('push', 'origin', 'HEAD');
git('push', 'origin', 'v' + version);
const remote = git('remote', 'get-url', 'origin').replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/');
console.log('完成。安装包大约 10–15 分钟后出现在 ' + remote + '/releases ，进度看 ' + remote + '/actions');
