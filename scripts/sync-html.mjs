// 把作者本机的「四板块」页面整理成开源版 app/index.html：
//   1. 清空内嵌的新闻快照（第三方原文，不随开源分发；软件打开后实时取）；
//   2. 去掉 AI 复盘默认提示词里的个人持仓描述（四板块版已经没有 AI 复盘入口，这段只是残留）；
//   3. 扫一遍有没有像密钥 / 内网地址的东西，有就停下不写。
// 用法：npm run sync-html [-- 源文件路径]；不给路径就用 AQ_HTML_SRC 或 ~/Desktop/股票投资/A-Stock-四板块.html
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = process.argv[2] || process.env.AQ_HTML_SRC || path.join(os.homedir(), 'Desktop', '股票投资', 'A-Stock-四板块.html');
const dest = path.join(root, 'app', 'index.html');

if (!fs.existsSync(src)) {
  console.error('找不到源文件：' + src);
  process.exit(1);
}
let html = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n');
const steps = [];

// 1. 新闻快照清空成 {}（页面对空快照有处理：没有 raw 就当没快照，进新闻台后实时取）
const newsRe = /<script type="application\/json" id="ds-news">[\s\S]*?<\/script>/;
if (!newsRe.test(html)) { console.error('没找到 ds-news 快照块'); process.exit(1); }
const before = html.length;
html = html.replace(newsRe, '<script type="application/json" id="ds-news">{}</script>');
steps.push('清空新闻快照 ' + (before - html.length) + ' 字符');

// 2. 个人持仓描述
const personal = [
  ['同时持有港股（MINIMAX 是重点），关注美股 AI 与半导体链', '同时关注港股，以及美股 AI 与半导体链'],
];
for (const [from, to] of personal) {
  const n = html.split(from).length - 1;
  if (n) { html = html.split(from).join(to); steps.push('替换个人描述 ' + n + ' 处'); }
}

// 3. 敏感内容扫描：命中就中止
const forbidden = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, 'GitHub 令牌'],
  [/\bsk-[A-Za-z0-9]{20,}/, 'API 密钥'],
  [/\b(?:192\.168|10\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/, '内网 IP'],
  [/MINIMAX 是重点/, '个人持仓描述'],
  [/id="trade-review-document"/, '交易复盘内嵌文档'],
];
for (const [re, label] of forbidden) {
  const m = re.exec(html);
  if (m) { console.error('发现 ' + label + '：' + m[0].slice(0, 24) + '…，没写文件'); process.exit(1); }
}
if (!html.endsWith('</script>\n</body>\n</html>\n')) { console.error('源文件结尾不对，没写文件'); process.exit(1); }

fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, html);
const sha = crypto.createHash('sha256').update(html).digest('hex').slice(0, 12);
console.log(steps.join('；'));
console.log('写好 ' + path.relative(root, dest) + '：' + (Buffer.byteLength(html) / 1048576).toFixed(2) + ' MB · sha256 ' + sha);
