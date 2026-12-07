/**
 * e2e 在线推送挂起定位脚本（非 node:test，直接顺序执行 + 检查点输出）。
 * 定位后即删除。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomKey32 } from '@lft/core';
import {
  aeadBox,
  createAccount,
  ensureDefaultSettings,
  ensureDeviceIdentity,
  initAuditChain,
  openDatabase,
} from '../src/main/store/index.ts';
import { SendService, collectPaths } from '../src/main/services/send.ts';
import { LftServer } from '../src/main/net/server.ts';
import { generateDeviceCert } from '../src/main/net/certs.ts';

const ROOT = path.resolve(__dirname, '../../.tmp-dbg');
fs.rmSync(ROOT, { recursive: true, force: true });
const cp = (m: string): void => console.log(`[ckpt ${new Date().toISOString()}] ${m}`);

const mkSide = (name: string, deviceName: string) => {
  const dataDir = path.join(ROOT, name);
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(dataDir);
  ensureDefaultSettings(db);
  initAuditChain(db);
  const identity = ensureDeviceIdentity(db, aeadBox(randomKey32()), deviceName);
  return { name, dataDir, db, identity };
};

async function main(): Promise<void> {
  cp('A/B 环境');
  const a = mkSide('a', 'A机');
  const b = mkSide('b', 'B机');
  createAccount(a.db, { account: 'finance', displayName: '财务', org: '单位', password: 'Fj#2026safe' });
  cp('账户就绪');

  const srcDir = path.join(ROOT, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const f1 = path.join(srcDir, 'a.bin');
  fs.writeFileSync(f1, Buffer.alloc(3001, 0x61));
  const items = collectPaths([f1]);
  cp(`文件 ${items.length} 个`);

  cp('生成证书…');
  const cert = await generateDeviceCert(b.identity.deviceName);
  cp(`证书 OK fp=${cert.spkiSha256.slice(0, 12)}`);

  cp('启动服务器…');
  const server = new LftServer({
    db: b.db,
    identity: { deviceId: b.identity.deviceId, deviceName: b.identity.deviceName },
    cert,
    inboxDir: path.join(b.dataDir, 'inbox'),
  });
  const port = await server.listen(0);
  cp(`listening port=${port}`);

  cp('send.start（在线推送）…');
  const send = new SendService({ db: a.db, identity: a.identity, dataDir: a.dataDir });
  const result = await send.start({
    items,
    recipients: [{ account: 'finance', password: 'Fj#2026safe' }],
    senderName: '张三',
    senderOrg: '单位',
    mode: 'online',
    peer: { host: '127.0.0.1', port, spkiSha256: cert.spkiSha256 },
  });
  cp(`推送完成 session=${result.sessionId}`);

  const packPath = path.join(b.dataDir, 'inbox', result.packageId + '.lftpack');
  cp(`收件箱存在=${fs.existsSync(packPath)}`);

  await server.close();
  cp('服务器已关闭，结束');
  process.exit(0);
}

const hardStop = setTimeout(() => {
  console.error('[ckpt] 硬超时 90s —— 挂起点在最后一条检查点之后');
  process.exit(3);
}, 90_000);

main()
  .then(() => clearTimeout(hardStop))
  .catch((err) => {
    console.error('[ckpt] 失败：', err);
    process.exit(1);
  });
