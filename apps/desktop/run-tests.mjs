// 打包测试并用 Electron-as-Node 运行（同一 ABI 共享 better_sqlite3.node）。
// 注意：不用 esbuild JS API（其子进程走管道会被沙箱拒绝），直接 spawn 两个 exe，stdio inherit。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const esbuild = path.join(here, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe');
const electron = path.join(here, 'node_modules', 'electron', 'dist', 'electron.exe');
for (const tool of [esbuild, electron]) {
  if (!existsSync(tool)) {
    console.error('缺失工具: ' + tool);
    process.exit(1);
  }
}

const tests = readdirSync(path.join(here, 'test')).filter((f) => f.endsWith('.test.ts'));
// 清理上次输出（esbuild 以 entries 公共祖先为 outbase，test/*.ts → dist/test/test/）
rmSync(path.join(here, 'dist', 'test'), { recursive: true, force: true });
if (tests.length === 0) {
  console.error('test/ 下没有 *.test.ts');
  process.exit(1);
}

const bundle = spawnSync(
  esbuild,
  [
    '--bundle',
    ...tests.map((f) => 'test/' + f),
    '--outdir=dist/test',
    '--outbase=.',
    '--out-extension:.js=.cjs',
    '--format=cjs',
    '--platform=node',
    '--target=node20',
    '--external:better-sqlite3',
    // bonjour-service 拖入 tsyringe（需 reflect-metadata 装饰器反射），保持运行时 require 即可
    '--external:bonjour-service',
    '--alias:@lft/core=' + path.join(here, '..', '..', 'packages', 'core', 'src', 'index.ts'),
    '--log-level=warning',
  ],
  { cwd: here, stdio: 'inherit' },
);
if (bundle.status !== 0) process.exit(bundle.status ?? 1);

const outs = tests.map((f) => 'dist/test/test/' + f.replace(/\.ts$/, '.cjs'));
// Electron 32 内置 Node 20.18 没有 --test-isolation 选项，且默认文件级隔离会 spawn 子进程（沙箱 EPERM）。
// 因此不用 node --test 文件发现：编程式 run({ files }) 在同一进程内执行；
// TestsStream 'close'（全部测试结束）即 process.exit —— 个别测试文件会留下保活 handle
// （曾导致进程跑完不退出、TAP 全缓冲输出被强杀吞掉），显式退出绕过它。
const entry = 'dist/test/all.cjs';
writeFileSync(
  path.join(here, entry),
  `// 聚合同进程方案：node:test 的 run({files}) 文件模式会 spawn 子进程（stdio pipe），
// 在沙箱里被 EPERM 拒绝导致静默挂死；直接 require 各 bundle（同进程顺序执行），
// monkey-patch stdout 捕获 TAP，定时统计 not ok 并显式退出（个别测试留下保活
// handle 会让进程跑完不退出、缓冲的 TAP 被强杀吞掉，因此手动 flush + exit）。
const chunks = [];
const origWrite = process.stdout.write.bind(process.stdout);
let finished = false;
const finish = () => {
  if (finished) return;
  finished = true;
  const all = chunks.join('');
  const fail = (all.match(/^not ok /gm) || []).length;
  const pass = (all.match(/^ok /gm) || []).length;
  const plans = (all.match(/^# tests \\d+/gm) || []).length;
  const plan = (all.match(/^# (tests|pass|fail|cancelled|skipped) \\d+/gm) || []);
  process.stdout.write = origWrite;
  origWrite(all);
  origWrite('\\n# [run-tests] finish pass=' + pass + ' fail=' + fail + '\\n' + plan.join('\\n') + '\\n');
  process.exit(fail > 0 ? 1 : 0);
};
process.stdout.write = function (chunk, ...rest) {
  chunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
  return origWrite(chunk, ...rest);
};
require('./test/claim.test.cjs');
require('./test/e2e.test.cjs');
require('./test/net.test.cjs');
require('./test/store.test.cjs');
// 轮询完成判定：顶层直跑的 TAP 没有文件级 plan 行，改按用例行计数
// （ok/not ok 总数达到 EXPECTED_TESTS 即全部结束）。新增用例后需同步此数。
const EXPECTED_TESTS = 25;
const poll = setInterval(() => {
  const all = chunks.join('');
  if ((all.match(/^(?:ok|not ok) /gm) || []).length >= EXPECTED_TESTS) {
    clearInterval(poll);
    setTimeout(finish, 300);
  }
}, 250);
setTimeout(finish, 600000);
`,
);
const run = spawnSync(electron, [entry], {
  cwd: here,
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
process.exit(run.status ?? 1);
