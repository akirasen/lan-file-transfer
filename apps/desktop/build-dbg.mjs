// 调试脚本打包器：与 run-tests.mjs 相同的 esbuild JS API，但目标单个文件。
import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const coreIndex = path.resolve(here, '../../packages/core/src/index.ts');

const entry = process.argv[2] ?? 'test/debug-e2e.ts';
const out = process.argv[3] ?? 'dist/dbg/debug-e2e.cjs';

await esbuild.build({
  entryPoints: [path.resolve(here, entry)],
  outfile: path.resolve(here, out),
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['better-sqlite3', 'electron'],
  alias: { '@lft/core': coreIndex },
  logLevel: 'info',
});
console.log('OK', out);
