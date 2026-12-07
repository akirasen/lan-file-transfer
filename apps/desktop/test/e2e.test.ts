/**
 * 端到端验收测试（M7）：同一台机器上模拟 A（发送方）与 B（接收方）两套完整运行时。
 * 覆盖：双端真实数据库/身份/审计链 → SendService 在线推送（TLS 钉扎）→
 * LftServer 接收（磁盘预检、位图、whole_digest 复算）→ ClaimManager 解锁
 * → 解密落盘（冲突策略）→ 收发记录 → 双端审计链完整性验证。
 * 这是 docs/07 验收方案中 T1/T3/T5 的自动化等价物；双机物理测试仍需人工执行。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LftError, randomKey32 } from '@lft/core';
import {
  aeadBox,
  createAccount,
  ensureDefaultSettings,
  ensureDeviceIdentity,
  initAuditChain,
  openDatabase,
  queryAudit,
  verifyAuditChain,
  getJob,
  listPackages,
  type Db,
  type DeviceIdentity,
} from '../src/main/store/index.ts';
import { SendService, collectPaths, type StartSendInput } from '../src/main/services/send.ts';
import { LftServer } from '../src/main/net/server.ts';
import { ClaimManager } from '../src/main/claim.ts';
import { generateDeviceCert } from '../src/main/net/certs.ts';

const TEST_ROOT = path.resolve(__dirname, '../../.tmp-e2e');

interface Side {
  name: string;
  dataDir: string;
  db: Db;
  identity: DeviceIdentity;
}

function setupSide(name: string, deviceName: string): Side {
  const dataDir = path.join(TEST_ROOT, name);
  // 每次全新环境：残留目录里的 device.seed_enc 是上一轮随机盒密钥封装的，新盒必然打不开
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(dataDir);
  ensureDefaultSettings(db);
  initAuditChain(db);
  const box = aeadBox(randomKey32());
  const identity = ensureDeviceIdentity(db, box, deviceName);
  return { name, dataDir, db, identity };
}

/** 每个用例独立环境；t.after 保证服务器/句柄在断言失败时也会被关闭（否则进程挂起） */
async function withSides(t: TestContext, fn: (a: Side, b: Side) => Promise<void>): Promise<void> {
  const a = setupSide('a', 'A-办公室电脑');
  const b = setupSide('b', 'B-收发室电脑');
  const claimsList: ClaimManager[] = [];
  const servers: LftServer[] = [];
  t.after(async () => {
    for (const c of claimsList) c.dispose();
    for (const s of servers) await s.close();
  });
  await fn(a, b);
}

test('端到端：A 在线推送多账户包 → B 解锁认领解密落盘，双端审计链完整', { timeout: 120_000 }, async (t) => {
  await withSides(t, async (a, b) => {
    // —— A 端注册两个接收账户（不同账号密码 → 不同文件清单）——
    createAccount(a.db, { account: 'finance', displayName: '财务部', org: '某某科技有限公司', password: 'Fj#2026safe' });
    createAccount(a.db, { account: 'hr', displayName: '人事部', org: '某某科技有限公司', password: 'Hr$2026safe' });

    // —— A 端准备发送内容 ——
    const srcDir = path.join(TEST_ROOT, 'a-src');
    fs.mkdirSync(srcDir, { recursive: true });
    const payroll = path.join(srcDir, 'payroll-2026.xlsx');
    const roster = path.join(srcDir, 'roster.pdf');
    fs.writeFileSync(payroll, Buffer.from([0x50, 0x4b, 0x03, 0x04, ...new Array<number>(3000).fill(0x61)]));
    fs.writeFileSync(roster, Buffer.from([0x25, 0x50, 0x44, 0x46, ...new Array<number>(1500).fill(0x62)]));
    const items = collectPaths([payroll, roster]);
    assert.equal(items.length, 2);

    // —— B 端启动服务器（B 设备证书 SPKI 指纹用于钉扎）——
    const bCert = await generateDeviceCert(b.identity.deviceName);
    const server = new LftServer({
      db: b.db,
      identity: { deviceId: b.identity.deviceId, deviceName: b.identity.deviceName },
      cert: bCert,
      inboxDir: path.join(b.dataDir, 'inbox'),
    });
    const port = await server.listen(0);
    assert.ok(port > 0);

    // —— A 端发起在线推送 ——
    const send = new SendService({ db: a.db, identity: a.identity, dataDir: a.dataDir });
    const input: StartSendInput = {
      items,
      recipients: [
        { account: 'finance', password: 'Fj#2026safe', note: '含工资明细，请勿转发' },
        { account: 'hr', password: 'Hr$2026safe' },
      ],
      senderName: '张三',
      senderOrg: '某某科技有限公司',
      mode: 'online',
      peer: { host: '127.0.0.1', port, spkiSha256: bCert.spkiSha256 },
    };
    const result = await send.start(input);
    assert.match(result.packageId, /^[0-9a-f-]{36}$/);
    assert.ok(fs.existsSync(result.packPath), '发件方应保留 .lftpack');
    assert.match(result.sessionId ?? '', /^[0-9a-f]{32}$/);

    // —— B 端：收件箱完整包；packages 记录 received；transfer_jobs DONE ——
    const packPath = path.join(b.dataDir, 'inbox', result.packageId + '.lftpack');
    assert.ok(fs.existsSync(packPath), 'B 端收件箱应有完整包');
    assert.deepEqual(fs.readFileSync(packPath), fs.readFileSync(result.packPath), '传输字节应完全一致');
    const received = listPackages(b.db, { direction: 'received' });
    assert.equal(received.length, 1);
    assert.equal(received[0]!.id, result.packageId);
    assert.equal(received[0]!.contentState, 'ready');
    // v1.0.7 回归锁：接收完成后 packages.file_path 必须指向 .lftpack（而非临时 .lftpart），
    // 且与收件箱实际文件一致——认领页按该字段读取包文件
    assert.equal(received[0]!.filePath, packPath, 'file_path 应更新为 .lftpack 最终路径');
    const job = getJob(b.db, result.sessionId!);
    assert.equal(job?.state, 'DONE');
    assert.equal(job?.chunksDone, job?.chunkTotal);

    // —— B 端：finance 解锁 → 文件清单（含 note）→ 解密落盘（路径取自 packages 表，与 UI 同源） ——
    const claims = new ClaimManager(b.db);
    const sessionF = claims.unlock(received[0]!.filePath, 'finance', 'Fj#2026safe');
    assert.equal(sessionF.sender.name, '张三');
    assert.equal(sessionF.sender.org, '某某科技有限公司');
    assert.equal(sessionF.note, '含工资明细，请勿转发');
    assert.equal(sessionF.fileCount, 2);
    const destF = path.join(b.dataDir, 'claim-finance');
    const fileIdsF = claims.manifestOf(sessionF.sessionId).items.map((it) => it.file_id);
    const outF = claims.decrypt(sessionF.sessionId, { fileIds: fileIdsF, destDir: destF, conflict: 'rename' });
    assert.equal(outF.length, 2);
    for (const f of outF) {
      assert.equal(f.verified, true, `${f.name} 摘要应校验通过: ${f.error ?? ''}`);
      assert.ok(f.destPath !== null && fs.existsSync(f.destPath));
    }
    // 解密内容与 A 端原件逐字节一致
    const gotPayroll = fs.readFileSync(path.join(destF, 'payroll-2026.xlsx'));
    assert.deepEqual([...gotPayroll], [...fs.readFileSync(payroll)]);
    claims.lock(sessionF.sessionId);

    // —— B 端：hr 解锁（无 note）——
    const sessionH = claims.unlock(packPath, 'hr', 'Hr$2026safe');
    assert.equal(sessionH.note, null);
    assert.equal(sessionH.fileCount, 2);
    claims.lock(sessionH.sessionId);

    // —— B 端：错口令 → 失败累积；第 5 次 E_LOCKED_OUT；锁定期正确口令也拒绝 ——
    for (let i = 0; i < 4; i++) {
      assert.throws(
        () => claims.unlock(packPath, 'hr', 'wrong-password'),
        (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT',
        `第 ${i + 1} 次错口令应报 E_DECRYPT`,
      );
    }
    assert.throws(
      () => claims.unlock(packPath, 'hr', 'wrong-password'),
      (e: unknown) => e instanceof LftError && e.code === 'E_LOCKED_OUT',
    );
    assert.throws(
      () => claims.unlock(packPath, 'hr', 'Hr$2026safe'),
      (e: unknown) => e instanceof LftError && e.code === 'E_LOCKED_OUT',
    );

    // —— 双端审计链完整性 ——
    for (const side of [a, b]) {
      const chain = verifyAuditChain(side.db);
      assert.equal(chain.ok, true, `${side.name} 端审计链应完整`);
    }
    const aEvents = queryAudit(a.db, { limit: 1000 }).map((e) => e.event);
    for (const [idx, ev] of ['device.created', 'account.created', 'package.created', 'transfer.started', 'transfer.completed'].entries()) {
      assert.ok(aEvents.includes(ev), `A 端缺审计事件 #${idx}: ${ev}（现有: ${aEvents.join(',')}）`);
    }
    const bEvents = queryAudit(b.db, { limit: 1000 }).map((e) => e.event);
    for (const [idx, ev] of ['claim.login_ok', 'claim.login_fail', 'decrypt.started', 'decrypt.completed', 'claim.locked_out'].entries()) {
      assert.ok(bEvents.includes(ev), `B 端缺审计事件 #${idx}: ${ev}（现有: ${bEvents.join(',')}）`);
    }
    assert.ok(bEvents.includes('claim.locked_out'), '连续失败应产生锁定审计事件');
  });
});

test('端到端：离线导出 → B 端直接解锁认领（无网络路径）', { timeout: 60_000 }, async (t) => {
  const a = setupSide('a2', 'A-离线机');
  const b = setupSide('b2', 'B-离线机');
  const claimsList: ClaimManager[] = [];
  t.after(() => {
    for (const c of claimsList) c.dispose();
  });
  createAccount(a.db, { account: 'ops', displayName: '运维组', org: '某某单位', password: 'Op#2026safe' });
  const srcDir = path.join(TEST_ROOT, 'a2-src');
  fs.mkdirSync(srcDir, { recursive: true });
  const doc = path.join(srcDir, 'runbook.md');
  fs.writeFileSync(doc, Buffer.from('# 运维手册\n' + '内容。'.repeat(200)));
  const items = collectPaths([doc]);
  const send = new SendService({ db: a.db, identity: a.identity, dataDir: a.dataDir });
  const outDir = path.join(a.dataDir, 'export');
  const result = await send.start({
    items,
    recipients: [{ account: 'ops', password: 'Op#2026safe' }],
    senderName: '李四',
    senderOrg: '某某单位',
    mode: 'offline',
    outDir,
  });
  assert.ok(fs.existsSync(result.packPath));

  // B 端拿到离线包（U 盘拷贝等价物）→ 直接解锁认领
  const claims = new ClaimManager(b.db);
  claimsList.push(claims);
  const session = claims.unlock(result.packPath, 'ops', 'Op#2026safe');
  assert.equal(session.sender.name, '李四');
  assert.equal(session.fileCount, 1);
  const dest = path.join(b.dataDir, 'claim-ops');
  const fileIds = claims.manifestOf(session.sessionId).items.map((it) => it.file_id);
  const out = claims.decrypt(session.sessionId, { fileIds, destDir: dest, conflict: 'overwrite' });
  assert.equal(out[0]!.verified, true);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'runbook.md')), fs.readFileSync(doc));
  const chain = verifyAuditChain(b.db);
  assert.equal(chain.ok, true);
});
