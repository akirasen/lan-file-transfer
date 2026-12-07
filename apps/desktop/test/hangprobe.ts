/**
 * 挂起探针（M7 调试）：复现 net.test 用例 1 的最小流程，每步打点，
 * 90s 强制退出并 dump 活跃句柄。仅用于定位挂起点，不进常规测试矩阵。
 */
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { CHUNK_SIZE, blake3, buildPackage, bytesToHex, parsePackage, randomKey32, wipe } from '@lft/core';
import { aeadBox, ensureDefaultSettings, ensureDeviceIdentity, initAuditChain, openDatabase } from '../src/main/store/index.ts';
import { LftServer } from '../src/main/net/server.ts';
import { PushSession } from '../src/main/net/client.ts';
import { generateDeviceCert } from '../src/main/net/certs.ts';

const step = (n: string): void => console.error(`[probe] ${n} @${Date.now() % 100000}`);
setTimeout(() => {
  console.error('[probe] 90s 强制退出，活跃句柄：');
  for (const h of (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()) {
    const t = (h as { constructor?: { name?: string }; remoteAddress?: string; localPort?: number }).constructor?.name ?? '?';
    console.error(`  handle: ${t} ${JSON.stringify({ remoteAddress: (h as { remoteAddress?: string }).remoteAddress })}`);
  }
  process.exit(2);
}, 90_000).unref();

const tmpBase = path.join(process.cwd(), '.tmp');

async function main(): Promise<void> {
mkdirSync(tmpBase, { recursive: true });
const dirSrv = mkdtempSync(path.join(tmpBase, 'probe-srv'));
const dirSend = mkdtempSync(path.join(tmpBase, 'probe-send'));

step('设备A（服务器端）');
const dbS = openDatabase(dirSrv);
ensureDefaultSettings(dbS);
initAuditChain(dbS);
const boxS = aeadBox(randomKey32());
const idS = ensureDeviceIdentity(dbS, boxS, '探针-SRV');
const cert = await generateDeviceCert(idS.deviceName);
wipe(idS.seed);
step('设备B（发送端）');
const dbC = openDatabase(dirSend);
ensureDefaultSettings(dbC);
initAuditChain(dbC);
const boxC = aeadBox(randomKey32());
const idC = ensureDeviceIdentity(dbC, boxC, '探针-SEND');

step('构建包');
const plain = new Uint8Array(CHUNK_SIZE + 5);
for (let i = 0; i < plain.length; i++) plain[i] = i & 0xff;
const bytes = buildPackage({
  sender: { device_id: idC.deviceId, device_name: idC.deviceName, name: '探针发送者', org: '探针单位', devSeed: idC.seed },
  recipients: [{ account: 'alice', password: 'pw-alice-1' }],
  files: [
    {
      name: '大.bin',
      rel_path: 'data/大.bin',
      size: plain.length,
      mtime: '2026-12-01T10:00:00.000+08:00',
      digest: 'blake3:' + bytesToHex(blake3(plain)),
      readChunk: (i: number) => plain.subarray(i * CHUNK_SIZE, Math.min(plain.length, (i + 1) * CHUNK_SIZE)),
    },
  ],
});
const parsed = parsePackage(bytes);
const packPath = path.join(dirSend, parsed.header.package_id + '.lftpack');
writeFileSync(packPath, bytes);
step('构建完成 packSize=' + bytes.length);

const inboxDir = path.join(dirSrv, 'inbox');
mkdirSync(inboxDir, { recursive: true });
const server = new LftServer({ db: dbS, identity: { deviceId: idS.deviceId, deviceName: idS.deviceName }, cert, inboxDir });
const port = await server.listen(0);
step('服务器监听 port=' + port);

const session = new PushSession({
  db: dbC,
  deviceId: idC.deviceId,
  deviceName: idC.deviceName,
  packPath,
  parsed,
  host: '127.0.0.1',
  port,
  pinnedSpkiSha256: cert.spkiSha256,
});
try {
  const sid = await session.run();
  step('run() 完成 sid=' + sid);
} catch (err) {
  step('run() 失败: ' + (err instanceof Error ? err.message : String(err)));
}
step('inbox 状态: ' + (existsSync(path.join(inboxDir, parsed.header.package_id + '.lftpack')) ? '最终包存在' : '无最终包'));
const jobs = dbS.prepare('SELECT id, state, chunks_done, chunk_total, error_code, error_detail FROM transfer_jobs').all();
console.error('[probe] 收端作业: ' + JSON.stringify(jobs));
const jobsC = dbC.prepare('SELECT id, state, chunks_done, chunk_total, error_code, error_detail FROM transfer_jobs').all();
console.error('[probe] 发端作业: ' + JSON.stringify(jobsC));
await server.close();
step('服务器已关闭');
process.exit(0);
}

void main().catch((e) => {
  console.error('[probe] main 异常:', e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
