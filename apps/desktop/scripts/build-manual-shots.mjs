/**
 * 手册截图构建：拷贝 renderer 产物 → 注入 mock → Edge headless 截六页 → docs/manual/img/*.png
 * 用法：node build-manual-shots.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));           // apps/desktop/scripts
const desktop = path.dirname(here);                                   // apps/desktop
const repo = path.dirname(path.dirname(path.dirname(here)));          // monorepo 根（lan-file-transfer）
const rendererDist = path.join(desktop, 'dist', 'renderer');
const shots = path.join(repo, 'docs', 'manual', 'shots');
const imgDir = path.join(repo, 'docs', 'manual', 'img');

const PAGES = ['home', 'send', 'receive', 'accounts', 'logs', 'settings'];

fs.rmSync(shots, { recursive: true, force: true });
fs.rmSync(imgDir, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });
fs.mkdirSync(imgDir, { recursive: true });

// 1. 拷贝 renderer 产物
for (const f of fs.readdirSync(rendererDist)) {
  fs.copyFileSync(path.join(rendererDist, f), path.join(shots, f));
}
// 2. 拷贝 mock 并注入到 index.html（main.js 之前）
fs.copyFileSync(path.join(here, 'manual', 'mock-lft.js'), path.join(shots, 'mock-lft.js'));
const html = fs.readFileSync(path.join(shots, 'index.html'), 'utf8');
const injected = html.replace(
  '<script src="./main.js"></script>',
  '<script src="./mock-lft.js"></script>\n    <script src="./main.js"></script>',
);
if (injected === html) throw new Error('main.js 注入点未找到');
for (const p of PAGES) {
  fs.writeFileSync(path.join(shots, `${p}.html`), injected);
}

// 3. Edge headless 截图
const edge = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => fs.existsSync(p));
if (!edge) throw new Error('未找到 Edge/Chrome');
const profile = path.join(repo, 'docs', 'manual', '.edge-profile');
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });

let failed = 0;
for (const p of PAGES) {
  const url = 'file:///' + path.join(shots, `${p}.html`).replace(/\\/g, '/');
  // 输出名与手册章节对应：home→03-overview, send→04, receive→05, accounts→06, logs→07, settings→08
  const chapter = { home: '03', send: '04', receive: '05', accounts: '06', logs: '07', settings: '08' };
  const out = path.join(imgDir, `${chapter[p]}-${p === 'home' ? 'overview' : p}.png`);
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars',
    `--user-data-dir=${profile}`,
    '--window-size=1560,1040', '--force-device-scale-factor=1',
    '--virtual-time-budget=6000',
    `--screenshot=${out}`,
    url,
  ];
  const r = spawnSync(edge, args, { timeout: 90000, encoding: 'utf8' });
  const okPng = fs.existsSync(out) && fs.statSync(out).size > 20000;
  console.log(`${okPng ? 'OK ' : 'FAIL'} ${p}.html -> ${path.basename(out)}${okPng ? ` (${(fs.statSync(out).size / 1024).toFixed(0)}KB)` : ` code=${r.status} ${r.stderr?.slice(0, 200)}`}`);
  if (!okPng) failed++;
}
if (failed) { console.error(`${failed} 页截图失败`); process.exit(1); }
console.log('MANUAL-SHOTS-OK');
