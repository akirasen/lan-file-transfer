// 打包主进程与 preload。注意：不能用 esbuild JS API（其子进程走管道会被沙箱拒绝），直接 spawn esbuild.exe。
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const esbuild = path.join(here, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe');
if (!existsSync(esbuild)) {
  console.error('缺失 esbuild.exe，请先 pnpm install');
  process.exit(1);
}
const coreSrc = path.join(here, '..', '..', 'packages', 'core', 'src', 'index.ts');

const common = ['--bundle', '--platform=node', '--target=node20', '--log-level=warning', `--alias:@lft/core=${coreSrc}`];

// 主进程与 preload 都用 CJS：Electron 32 内置 Node 20.18 的 ESM→CJS 互操作有已知崩溃
// （import('electron') → cjsPreparseModuleExports TypeError），CJS 加载完全避开该类问题。
const main = spawnSync(
  esbuild,
  [...common, '--format=cjs', '--external:electron', '--external:better-sqlite3', '--external:node:*', 'src/main/index.ts', `--outfile=${path.join(here, 'dist', 'main', 'index.cjs')}`],
  { cwd: here, stdio: 'inherit' },
);
if (main.status !== 0) process.exit(main.status ?? 1);

// preload：CJS 单文件（Electron 32 的 preload 不支持 ESM），contextIsolation 下用 contextBridge
const preload = spawnSync(
  esbuild,
  [...common, '--format=cjs', '--external:electron', 'src/preload/index.ts', `--outfile=${path.join(here, 'dist', 'preload', 'index.cjs')}`],
  { cwd: here, stdio: 'inherit' },
);
if (preload.status !== 0) process.exit(preload.status ?? 1);

// renderer：浏览器目标（React 18 JSX automatic），静态资源手工复制
const renderer = spawnSync(
  esbuild,
  [
    '--bundle', '--format=iife', '--platform=browser', '--target=chrome128',
    '--jsx=automatic', '--log-level=warning', `--alias:@lft/core=${coreSrc}`,
    'src/renderer/main.tsx', `--outfile=${path.join(here, 'dist', 'renderer', 'main.js')}`,
  ],
  { cwd: here, stdio: 'inherit' },
);
if (renderer.status !== 0) process.exit(renderer.status ?? 1);
mkdirSync(path.join(here, 'dist', 'renderer'), { recursive: true });
copyFileSync(path.join(here, 'src', 'renderer', 'index.html'), path.join(here, 'dist', 'renderer', 'index.html'));
copyFileSync(path.join(here, 'src', 'renderer', 'styles.css'), path.join(here, 'dist', 'renderer', 'styles.css'));
copyFileSync(path.join(here, 'src', 'renderer', 'icon.png'), path.join(here, 'dist', 'renderer', 'icon.png'));
console.log('bundle ok');
