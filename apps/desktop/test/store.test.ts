/**
 * M3 store 层测试：settings / device / accounts / audit / lockout / packages / secretbox。
 * 运行方式见 run-tests.mjs（electron-as-node，ABI 一致）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, rmSync,
} from 'node:fs';
import path from 'node:path';
import {
  accountTag,
  accountTagHex,
  blake3,
  buildPackage,
  bytesToHex,
  CHUNK_SIZE,
  LftError,
  parsePackage,
  randomKey32,
} from '@lft/core';
import {
  aeadBox,
  accountTagHexOf,
  appendAudit,
  assertNotLockedOut,
  changeAccountPassword,
  clearAuthFailures,
  createAccount,
  DEFAULT_SETTINGS,
  ensureDefaultSettings,
  ensureDeviceIdentity,
  fillClaimedFileMeta,
  getJob,
  getLockoutState,
  getPackage,
  getSetting,
  getSettingWithDefault,
  initAuditChain,
  isLockedOut,
  listAccounts,
  listLedger,
  listPackageFiles,
  listPackages,
  loadDeviceIdentity,
  openDatabase,
  queryAudit,
  recordAuthFailure,
  recordPackageReceived,
  setPackageFilePath,
  recordPackageSent,
  recordRecipients,
  resetDeviceIdentity,
  safeStorageBox,
  saveChunkBitmap,
  setAccountStatus,
  setRecipientState,
  setSetting,
  unlockAccount,
  updatePackageSenderInfo,
  upsertJob,
  upsertPeerSeen,
  listKnownPeers,
  verifyAuditChain,
  type Db,
} from '../src/main/store/index.ts';

// 测试临时目录放工作区内（宿主环境对 %TEMP% 的写入可能被拒绝）
const tmpBase = path.join(process.cwd(), '.tmp');

function tempDb(): { db: Db; dir: string } {
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(path.join(tmpBase, 'lft-store-'));
  return { db: openDatabase(dir), dir };
}

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof LftError, `应抛 LftError，实际 ${String(e)}`);
    return e.code;
  }
  throw new Error('应抛错但成功了');
}

function makePlain(len: number, seed = 7): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = (i * seed + (i >> 8)) & 0xff;
  return out;
}

function fileInput(name: string, relPath: string, plain: Uint8Array) {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < plain.length; i += CHUNK_SIZE) chunks.push(plain.subarray(i, Math.min(i + CHUNK_SIZE, plain.length)));
  if (chunks.length === 0) chunks.push(new Uint8Array(0));
  return {
    name,
    rel_path: relPath,
    size: plain.length,
    mtime: '2026-12-01T10:00:00.000+08:00',
    digest: 'blake3:' + bytesToHex(blake3(plain)),
    readChunk: (index: number) => chunks[index]!,
  };
}

test('settings：默认值 + 读写', () => {
  const { db, dir } = tempDb();
  try {
    ensureDefaultSettings(db);
    assert.equal(getSettingWithDefault<number>(db, 'net.listen_port'), 45871);
    assert.equal(getSettingWithDefault<boolean>(db, 'net.enable_mdns'), true);
    setSetting(db, 'app.role', 'A');
    assert.equal(getSetting<string>(db, 'app.role'), 'A');
    assert.deepEqual(Object.keys(DEFAULT_SETTINGS).length >= 10, true);
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('peers：发现落库/信息合并/撤销信任/指纹取最长', () => {
  const { db, dir } = tempDb();
  try {
    initAuditChain(db);
    upsertPeerSeen(db, { deviceId: 'd1'.padEnd(64, '0'), name: '财务-B机', spkiSha256: 'a'.repeat(32), ip: '192.168.2.102', port: 45871 });
    upsertPeerSeen(db, { deviceId: 'd2'.padEnd(64, '0'), name: '档案-C机', spkiSha256: 'b'.repeat(64), ip: '192.168.2.103', port: 45871 });
    // 重复发现：指纹取更长（前缀→完整），地址更新
    upsertPeerSeen(db, { deviceId: 'd1'.padEnd(64, '0'), name: '财务-B机(改名)', spkiSha256: 'a'.repeat(64), ip: '192.168.2.200', port: 45900 });
    const list = listKnownPeers(db);
    assert.equal(list.length, 2);
    const d1 = list.find((p) => p.deviceId.startsWith('d1'))!;
    assert.equal(d1.name, '财务-B机(改名)');
    assert.equal(d1.spkiSha256, 'a'.repeat(64));
    assert.equal(d1.ip, '192.168.2.200');
    assert.equal(d1.port, 45900);
    assert.equal(d1.trust, 'paired');
    assert.ok(d1.lastSeenAt);
    // 撤销后不再出现在列表
    db.prepare("UPDATE peers SET trust='revoked' WHERE device_id LIKE 'd2%'").run();
    assert.equal(listKnownPeers(db).length, 1);
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('device：生成/恢复/重置 + aeadBox 封装', () => {
  const { db, dir } = tempDb();
  try {
    initAuditChain(db); // ensureDeviceIdentity 会写 device.created 审计
    const box = aeadBox(randomKey32());
    const id1 = ensureDeviceIdentity(db, box, '测试机A');
    assert.equal(id1.seed.length, 32);
    assert.match(id1.deviceId, /^[0-9a-f]{64}$/);
    // device_id = BLAKE3(PK_dev) hex64
    assert.equal(id1.deviceId, bytesToHex(blake3(Buffer.from(id1.pkDev, 'hex'), { dkLen: 32 })));
    const again = loadDeviceIdentity(db, box)!;
    assert.equal(again.deviceId, id1.deviceId);
    assert.deepEqual(Buffer.from(again.seed).toString('hex'), Buffer.from(id1.seed).toString('hex'));
    const id2 = resetDeviceIdentity(db, box, '测试机B');
    assert.notEqual(id2.deviceId, id1.deviceId);
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('secretbox：aeadBox 往返/错钥拒绝；safeStorageBox 桩往返', () => {
  const key = randomKey32();
  const box = aeadBox(key);
  const plain = makePlain(77, 11);
  const blob = box.seal(plain);
  assert.deepEqual(box.open(blob), plain);
  assert.throws(() => aeadBox(randomKey32()).open(blob));
  const stub = {
    isEncryptionAvailable: () => true,
    encryptString: (p: string | Buffer) => Buffer.from('SS1' + String(p)),
    decryptString: (b: Buffer) => b.toString('utf8').slice(3),
  };
  const sb = safeStorageBox(stub);
  const blob2 = sb.seal(plain);
  assert.deepEqual(sb.open(blob2), plain);
  assert.equal(Buffer.from(blob2).subarray(0, 8).toString(), 'LFT1SAF1');
});

test('accounts：建户/解锁/改口令/禁用/tag 稳定', () => {
  const { db, dir } = tempDb();
  try {
    initAuditChain(db); // createAccount/changeAccountPassword/setAccountStatus 写审计
    const a = createAccount(db, { account: 'Zhang.San', displayName: '张三', org: '单位A', password: 'password1' });
    assert.equal(a.account, 'zhang.san'); // 规范形
    const b = createAccount(db, { account: '李四', displayName: '李四', org: '单位B', password: 'password2' });
    void b;
    assert.equal(errCode(() => createAccount(db, { account: 'ZHANG.SAN', displayName: 'x', org: 'y', password: 'password3' })), 'E_STATE');
    assert.equal(errCode(() => createAccount(db, { account: 'c', displayName: 'x', org: 'y', password: 'short' })), 'E_BAD_ARGS');
    // 正确解锁（大小写不敏感）
    const u1 = unlockAccount(db, 'ZHANG.SAN', 'password1');
    assert.equal(u1.mk.length, 32);
    // 错误口令
    assert.equal(errCode(() => unlockAccount(db, 'zhang.san', 'wrong-password')), 'E_DECRYPT');
    // 改口令
    changeAccountPassword(db, a.id, 'password1', 'password2new');
    assert.equal(errCode(() => unlockAccount(db, 'zhang.san', 'password1')), 'E_DECRYPT');
    const u2 = unlockAccount(db, 'zhang.san', 'password2new');
    assert.equal(u2.mk.length, 32);
    // tag 稳定
    const tagHex = accountTagHexOf(db, a.id);
    assert.equal(tagHex, accountTagHex(accountTag(Buffer.from(u2.row.saltHex, 'hex'), 'zhang.san')));
    // 禁用
    setAccountStatus(db, a.id, 'disabled');
    assert.equal(errCode(() => unlockAccount(db, 'zhang.san', 'password2new')), 'E_STATE');
    setAccountStatus(db, a.id, 'active');
    assert.equal(listAccounts(db).length, 2);
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit：链式追加/查询/校验/篡改检测', () => {
  const { db, dir } = tempDb();
  try {
    initAuditChain(db);
    initAuditChain(db); // 幂等
    const e1 = appendAudit(db, { actor: 'local', event: 'device.created', object: 'dev1', detail: { k: 1 } });
    const e2 = appendAudit(db, { actor: 'A:dev1', event: 'account.created', object: 'acct1', detail: { name: 'zhang.san' } });
    const e3 = appendAudit(db, { actor: 'A:dev1', event: 'package.created', object: 'pkg1', detail: { files: 2 } });
    assert.deepEqual([e1.seq, e2.seq, e3.seq], [1, 2, 3]);
    assert.equal(e2.prev_hash, e1.entry_hash);
    const v = verifyAuditChain(db);
    assert.equal(v.ok, true);
    assert.equal(v.count, 3);
    assert.equal(queryAudit(db, { eventPrefix: 'account.' }).length, 1);
    // 篡改 detail → 链校验失败
    db.prepare('UPDATE audit_events SET detail = ? WHERE seq = 2').run('{"hacked":true}');
    assert.equal(errCode(() => verifyAuditChain(db)), 'E_INTEGRITY');
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lockout：5 次锁定 15 分钟/过期恢复/成功清零', () => {
  const { db, dir } = tempDb();
  try {
    const tag = 'ab'.repeat(16);
    const dev = 'local';
    for (let i = 0; i < 4; i++) recordAuthFailure(db, tag, dev);
    assert.equal(isLockedOut(db, tag, dev).locked, false);
    assert.equal(getLockoutState(db, tag, dev).failCount, 4);
    recordAuthFailure(db, tag, dev);
    const { locked, retryAfterMs } = isLockedOut(db, tag, dev);
    assert.equal(locked, true);
    assert.ok(retryAfterMs > 0 && retryAfterMs <= 900_000);
    assert.equal(errCode(() => assertNotLockedOut(db, tag, dev)), 'E_LOCKED_OUT');
    // 过期恢复
    db.prepare('UPDATE auth_failures SET locked_until = ?').run(new Date(Date.now() - 1000).toISOString());
    assert.equal(isLockedOut(db, tag, dev).locked, false);
    assert.equal(getLockoutState(db, tag, dev).failCount, 0);
    // 成功清零
    for (let i = 0; i < 3; i++) recordAuthFailure(db, tag, dev);
    clearAuthFailures(db, tag, dev);
    assert.equal(getLockoutState(db, tag, dev).failCount, 0);
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('packages：发送/接收登记、文件行、认领元数据、作业与位图', () => {
  // A/B 两台机器各自持有本地库（同一包 id 在两侧各有一条记录）
  const a = tempDb();
  const b = tempDb();
  try {
    const dbA = a.db;
    const db = b.db;
    const sender = { device_id: 'd'.repeat(64), device_name: '机A', name: '张三', org: '单位A', devSeed: randomKey32() };
    const p1 = makePlain(1024, 3);
    const p2 = makePlain(CHUNK_SIZE + 1024, 5);
    const bytes = buildPackage({
      sender,
      recipients: [
        { account: 'zhang.san', password: 'password1' },
        { account: 'lisi', password: 'password2', note: '请查收' },
      ],
      files: [fileInput('报告.docx', 'docs/报告.docx', p1), fileInput('数据.bin', 'data/数据.bin', p2)],
    });
    const parsed = parsePackage(bytes);
    const sent = recordPackageSent(dbA, {
      packageId: parsed.header.package_id,
      parsed,
      filePath: 'C:\\out\\a.lftpack',
      totalBytes: bytes.length,
      senderName: '李四',
      senderOrg: '甲公司',
    });
    assert.equal(sent.direction, 'sent');
    assert.equal(sent.fileCount, 2);
    assert.match(sent.headerDigest, /^blake3:[0-9a-f]{64}$/);
    assert.equal(listPackages(dbA, { direction: 'sent' }).length, 1);
    // A 端台账：姓名/单位 + 真实文件名/大小 + 接收账户留言（发送后即完整可见）
    fillClaimedFileMeta(dbA, sent.id, [
      { file_id: parsed.header.files[0]!.file_id, name: '报告.docx', rel_path: 'docs/报告.docx', size: p1.length, digest: 'blake3:' + bytesToHex(blake3(p1)), chunk_count: 1 },
      { file_id: parsed.header.files[1]!.file_id, name: '数据.bin', rel_path: 'data/数据.bin', size: p2.length, digest: 'blake3:' + bytesToHex(blake3(p2)), chunk_count: 2 },
    ]);
    recordRecipients(dbA, [
      { packageId: sent.id, account: 'zhang.san', displayName: '王五', org: '乙公司' },
      { packageId: sent.id, account: 'lisi', note: '请查收' },
    ]);
    const sentLedger = listLedger(dbA, { direction: 'sent' });
    assert.equal(sentLedger.length, 1);
    const sl = sentLedger[0]!;
    assert.equal(sl.senderName, '李四');
    assert.equal(sl.senderOrg, '甲公司');
    assert.deepEqual(sl.files.map((f) => [f.name, f.size]), [['报告.docx', p1.length], ['数据.bin', p2.length]]);
    assert.equal(sl.recipients.find((r) => r.account === 'lisi')!.note, '请查收');
    assert.equal(sl.recipients.find((r) => r.account === 'zhang.san')!.displayName, '王五');
    const recv = recordPackageReceived(db, { parsed, filePath: 'C:\\in\\a.lftpack', totalBytes: bytes.length });
    assert.equal(recv.id, parsed.header.package_id);
    assert.equal(listPackages(db, { direction: 'received' }).length, 1);
    assert.equal(listPackageFiles(db, recv.id).length, 2);
    // v1.0.7：接收完成后 file_path 从 .lftpart 更新为 .lftpack
    setPackageFilePath(db, recv.id, 'C:\\in\\a.lftpack');
    assert.equal(getPackage(db, recv.id)?.filePath, 'C:\\in\\a.lftpack');
    fillClaimedFileMeta(db, recv.id, [
      { file_id: parsed.header.files[0]!.file_id, name: '报告.docx', rel_path: 'docs/报告.docx', size: p1.length, digest: 'blake3:' + bytesToHex(blake3(p1)), chunk_count: 1 },
      { file_id: parsed.header.files[1]!.file_id, name: '数据.bin', rel_path: 'data/数据.bin', size: p2.length, digest: 'blake3:' + bytesToHex(blake3(p2)), chunk_count: 2 },
    ]);
    updatePackageSenderInfo(db, recv.id, '李四', '甲公司');
    const recvLedger = listLedger(db, { direction: 'received' });
    assert.equal(recvLedger.length, 1);
    assert.equal(recvLedger[0]!.senderName, '李四');
    assert.equal(recvLedger[0]!.senderOrg, '甲公司');
    assert.equal(recvLedger[0]!.files[0]!.name, '报告.docx');
    assert.equal(recvLedger[0]!.files[0]!.size, p1.length);
    const files = listPackageFiles(db, recv.id);
    assert.equal(files[0]!.name, '报告.docx');
    recordRecipients(db, [
      { packageId: recv.id, account: 'zhang.san', displayName: '张三', org: '单位A' },
      { packageId: recv.id, account: 'lisi', note: '请查收' },
    ]);
    setRecipientState(db, recv.id, 'lisi', 'claimed');
    // 作业
    const sessionId = 'e'.repeat(32);
    upsertJob(db, { sessionId, packageId: recv.id, direction: 'recv', peerDeviceId: sender.device_id, state: 'STREAMING', chunkSize: CHUNK_SIZE, chunkTotal: 3 });
    upsertJob(db, { sessionId, packageId: recv.id, direction: 'recv', peerDeviceId: sender.device_id, state: 'STREAMING', chunkSize: CHUNK_SIZE, chunkTotal: 3, chunksDone: 2, bytesDone: CHUNK_SIZE * 2 });
    const job = getJob(db, sessionId)!;
    assert.equal(job.chunksDone, 2);
    assert.equal(job.chunkBitmap.length, Math.ceil(3 / 8));
    saveChunkBitmap(db, sessionId, Buffer.from([0b101]), 2, CHUNK_SIZE * 2);
    assert.equal(getJob(db, sessionId)!.chunkBitmap[0], 0b101);
    upsertJob(db, { sessionId, packageId: recv.id, direction: 'recv', peerDeviceId: sender.device_id, state: 'DONE', chunkSize: CHUNK_SIZE, chunkTotal: 3, chunksDone: 3, bytesDone: CHUNK_SIZE * 2 + 1024 });
    assert.ok(getJob(db, sessionId)!.finishedAt);
    // 作业终态流入台账
    assert.equal(listLedger(db, { direction: 'received' })[0]!.jobState, 'DONE');
  } finally {
    try { a.db.close(); } catch { /* 已关闭 */ }
    try { b.db.close(); } catch { /* 已关闭 */ }
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
  }
});

test('openDatabase：重复打开与 schema 版本防护', () => {
  const { db, dir } = tempDb();
  try {
    db.close();
    const db2 = openDatabase(dir); // 幂等重开
    db2.prepare('UPDATE meta SET value = ? WHERE key = ?').run('999', 'schema_version');
    db2.close();
    assert.throws(() => openDatabase(dir), /schema 版本不识别/);
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
