/**
 * M5 认领层测试：unlock（成功/错口令/锁定/账号不匹配/篡改包）、
 * decrypt（全量/冲突策略/空文件/子目录/mtime/记录补录）、会话生命周期（lock/TTL/dispose）。
 * 运行方式见 run-tests.mjs（electron-as-node，ABI 一致）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  blake3,
  buildPackage,
  bytesToHex,
  CHUNK_SIZE,
  LftError,
  parsePackage,
  randomKey32,
  wipe,
} from '@lft/core';
import {
  aeadBox,
  ensureDeviceIdentity,
  getLockoutState,
  initAuditChain,
  listPackageFiles,
  openDatabase,
  queryAudit,
  recordPackageReceived,
  verifyAuditChain,
  type Db,
} from '../src/main/store/index.ts';
import { ClaimManager, claimFailureTag } from '../src/main/claim.ts';

console.error('[claim.test] imports done');

const tmpBase = path.join(process.cwd(), '.tmp');

function tempDir(prefix: string): string {
  mkdirSync(tmpBase, { recursive: true });
  return mkdtempSync(path.join(tmpBase, 'lft-claim-'));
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

function fileInput(name: string, relPath: string, plain: Uint8Array, mtime = '2026-12-01T10:00:00.000+08:00') {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < plain.length; i += CHUNK_SIZE) chunks.push(plain.subarray(i, Math.min(i + CHUNK_SIZE, plain.length)));
  if (chunks.length === 0) chunks.push(new Uint8Array(0));
  return {
    name,
    rel_path: relPath,
    size: plain.length,
    mtime,
    digest: 'blake3:' + bytesToHex(blake3(plain)),
    readChunk: (index: number) => chunks[index]!,
  };
}

interface Fixture {
  db: Db;
  dir: string;
  packPath: string;
  packageId: string;
  alicePw: string;
  bobPw: string;
  manager: ClaimManager;
  expected: { empty: Uint8Array; small: Uint8Array; big: Uint8Array };
}

function makeFixture(prefix: string): Fixture {
  const dir = tempDir(prefix);
  const db = openDatabase(dir);
  initAuditChain(db);
  ensureDeviceIdentity(db, aeadBox(randomKey32()), '接收机-' + prefix);

  const senderSeed = randomKey32();
  const empty = new Uint8Array(0);
  const small = makePlain(1024, 3);
  const big = makePlain(CHUNK_SIZE + 5, 9);
  const bytes = buildPackage({
    sender: { device_id: 'aa'.repeat(32), device_name: '财务-A01', name: '张三', org: '某某单位', devSeed: senderSeed },
    recipients: [
      { account: 'alice', password: 'alice-pass-123', note: '季度材料，请查收' },
      { account: 'bob', password: 'bob-pass-456' },
    ],
    files: [
      fileInput('empty.dat', 'empty.dat', empty),
      fileInput('报表.xlsx', 'sub/报表.xlsx', small),
      fileInput('big.bin', 'big.bin', big),
    ],
  });
  wipe(senderSeed);
  const packPath = path.join(dir, 'pack.lftpack');
  writeFileSync(packPath, bytes);
  const parsed = parsePackage(bytes);
  recordPackageReceived(db, { parsed, filePath: packPath, totalBytes: bytes.length });

  return {
    db,
    dir,
    packPath,
    packageId: parsed.header.package_id,
    alicePw: 'alice-pass-123',
    bobPw: 'bob-pass-456',
    manager: new ClaimManager(db),
    expected: { empty, small, big },
  };
}

function cleanup(f: Fixture): void {
  f.manager.dispose();
  try { f.db.close(); } catch { /* 已关闭 */ }
  rmSync(f.dir, { recursive: true, force: true });
}

test('claimFailureTag：稳定且随包/账号区分', () => {
  const a1 = claimFailureTag('pkg-1', 'alice');
  const a2 = claimFailureTag('pkg-1', 'alice');
  const b1 = claimFailureTag('pkg-2', 'alice');
  const c1 = claimFailureTag('pkg-1', 'bob');
  assert.equal(a1, a2);
  assert.notEqual(a1, b1);
  assert.notEqual(a1, c1);
  assert.match(a1, /^[0-9a-f]{32}$/);
});

test('unlock 成功：sender 卡/清单/note/会话元数据', () => {
  const f = makeFixture('ok');
  try {
    const r = f.manager.unlock(f.packPath, 'alice', f.alicePw);
    assert.equal(r.packageId, f.packageId);
    assert.equal(r.sender.name, '张三');
    assert.equal(r.sender.org, '某某单位');
    assert.equal(r.sender.deviceName, '财务-A01');
    assert.equal(r.note, '季度材料，请查收');
    assert.equal(r.fileCount, 3);
    assert.equal(r.totalBytes, f.expected.empty.length + f.expected.small.length + f.expected.big.length);
    assert.match(r.sessionId, /^[0-9a-f]{32}$/);
    const m = f.manager.manifestOf(r.sessionId);
    assert.equal(m.account, 'alice');
    assert.equal(m.items.length, 3);
    assert.equal(m.items[1]!.name, '报表.xlsx');
    // bob 无 note
    const rb = f.manager.unlock(f.packPath, 'bob', f.bobPw);
    assert.equal(rb.note, null);
  } finally {
    cleanup(f);
  }
});

test('错口令：E_DECRYPT + 失败计数；5 次后 E_LOCKED_OUT（持久化）', () => {
  const f = makeFixture('lock');
  try {
    const failKey = claimFailureTag(f.packageId, 'alice');
    for (let i = 1; i <= 5; i++) {
      const err = errCode(() => f.manager.unlock(f.packPath, 'alice', 'wrong-pass'));
      assert.equal(err, i < 5 ? 'E_DECRYPT' : 'E_LOCKED_OUT');
    }
    // 第 6 次：即使口令正确也拒绝
    assert.equal(errCode(() => f.manager.unlock(f.packPath, 'alice', f.alicePw)), 'E_LOCKED_OUT');
    const st = getLockoutState(f.db, failKey, 'local');
    assert.equal(st.failCount, 5);
    assert.ok(st.lockedUntil);
    // 审计含 login_fail
    const fails = queryAudit(f.db, { eventPrefix: 'claim.login_fail' });
    assert.ok(fails.length >= 5);
  } finally {
    cleanup(f);
  }
});

test('账号不匹配（alice 账号 + bob 口令）→ E_DECRYPT，不泄露槽存在性', () => {
  const f = makeFixture('mismatch');
  try {
    assert.equal(errCode(() => f.manager.unlock(f.packPath, 'alice', f.bobPw)), 'E_DECRYPT');
    // 反向同样
    assert.equal(errCode(() => f.manager.unlock(f.packPath, 'bob', f.alicePw)), 'E_DECRYPT');
  } finally {
    cleanup(f);
  }
});

test('成功登录清零失败计数', () => {
  const f = makeFixture('clear');
  try {
    const failKey = claimFailureTag(f.packageId, 'alice');
    for (let i = 0; i < 3; i++) errCode(() => f.manager.unlock(f.packPath, 'alice', 'nope'));
    assert.equal(getLockoutState(f.db, failKey, 'local').failCount, 3);
    f.manager.unlock(f.packPath, 'alice', f.alicePw);
    const st = getLockoutState(f.db, failKey, 'local');
    assert.equal(st.failCount, 0);
    assert.equal(st.lockedUntil, null);
  } finally {
    cleanup(f);
  }
});

test('decrypt 全量：内容/摘要/mtime/子目录/空文件/跨块大文件 + 记录补录', () => {
  const f = makeFixture('decrypt');
  try {
    const r = f.manager.unlock(f.packPath, 'alice', f.alicePw);
    const dest = path.join(f.dir, 'out');
    const res = f.manager.decrypt(r.sessionId, { fileIds: f.manager.manifestOf(r.sessionId).items.map((it) => it.file_id), destDir: dest });
    assert.equal(res.length, 3);
    for (const rf of res) {
      assert.equal(rf.verified, true, `${rf.relPath} 应校验通过: ${rf.error ?? ''}`);
      assert.ok(rf.destPath);
    }
    const byRel = new Map(res.map((x) => [x.relPath, x]));
    assert.deepEqual(readFileSync(byRel.get('empty.dat')!.destPath!), Buffer.from(f.expected.empty));
    assert.deepEqual(readFileSync(byRel.get('sub/报表.xlsx')!.destPath!), Buffer.from(f.expected.small));
    assert.deepEqual(readFileSync(byRel.get('big.bin')!.destPath!), Buffer.from(f.expected.big));
    // mtime 恢复（±2s）
    const st = statSync(byRel.get('sub/报表.xlsx')!.destPath!);
    const want = new Date('2026-12-01T10:00:00.000+08:00').getTime();
    assert.ok(Math.abs(st.mtimeMs - want) < 2000, `mtime 应恢复: ${st.mtime.toISOString()}`);
    // package_files 真名补录
    const rows = listPackageFiles(f.db, f.packageId);
    const names = rows.map((x) => x.name).sort();
    assert.deepEqual(names, ['big.bin', 'empty.dat', '报表.xlsx']);
    // 审计链完整
    assert.equal(verifyAuditChain(f.db).ok, true);
  } finally {
    cleanup(f);
  }
});

test('冲突策略：rename/overwrite/skip', () => {
  const f = makeFixture('conflict');
  try {
    const r = f.manager.unlock(f.packPath, 'alice', f.alicePw);
    const fileId = f.manager.manifestOf(r.sessionId).items[1]!.file_id;
    const dest = path.join(f.dir, 'out');
    const first = f.manager.decrypt(r.sessionId, { fileIds: [fileId], destDir: dest })[0]!;
    assert.ok(first.destPath);
    const original = readFileSync(first.destPath!);
    // 预置一个同名不同内容的文件
    const planted = path.join(dest, 'sub', '报表.xlsx');
    assert.ok(existsSync(planted)); // 第一次解密已生成
    writeFileSync(planted, Buffer.from([1, 2, 3]));

    // rename：生成 " (1)" 后缀，原文件不动
    const rn = f.manager.decrypt(r.sessionId, { fileIds: [fileId], destDir: dest, conflict: 'rename' })[0]!;
    assert.notEqual(rn.destPath, planted);
    assert.match(rn.destPath!, /报表 \(1\)\.xlsx$/);
    assert.deepEqual(readFileSync(planted), Buffer.from([1, 2, 3]));
    assert.deepEqual(readFileSync(rn.destPath!), original);

    // overwrite：覆盖
    const ov = f.manager.decrypt(r.sessionId, { fileIds: [fileId], destDir: dest, conflict: 'overwrite' })[0]!;
    assert.equal(ov.destPath, planted);
    assert.deepEqual(readFileSync(planted), original);

    // skip：跳过不改写
    writeFileSync(planted, Buffer.from([9]));
    const sk = f.manager.decrypt(r.sessionId, { fileIds: [fileId], destDir: dest, conflict: 'skip' })[0]!;
    assert.equal(sk.destPath, null);
    assert.deepEqual(readFileSync(planted), Buffer.from([9]));
  } finally {
    cleanup(f);
  }
});

test('lock() 后会话不可用；TTL 过期自动失效', async () => {
  const f = makeFixture('session');
  try {
    const r = f.manager.unlock(f.packPath, 'alice', f.alicePw);
    f.manager.lock(r.sessionId);
    assert.equal(errCode(() => f.manager.manifestOf(r.sessionId)), 'E_STATE');
    const fileId = 'x';
    assert.equal(errCode(() => f.manager.decrypt(r.sessionId, { fileIds: [fileId], destDir: f.dir })), 'E_STATE');

    // TTL 过期
    const db2 = f.db; // 复用库，另建短 TTL 管理器
    const m2 = new ClaimManager(db2, { sessionTtlMs: 50 });
    const r2 = m2.unlock(f.packPath, 'bob', f.bobPw);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(errCode(() => m2.manifestOf(r2.sessionId)), 'E_STATE');
    m2.dispose();
  } finally {
    cleanup(f);
  }
});

test('篡改包：unlock 直接 E_INTEGRITY（parsePackage 校验先于认证）', () => {
  const f = makeFixture('tamper');
  try {
    const bytes = readFileSync(f.packPath);
    bytes[bytes.length - 100] = bytes[bytes.length - 100]! ^ 0xff;
    const bad = path.join(f.dir, 'bad.lftpack');
    writeFileSync(bad, bytes);
    assert.equal(errCode(() => f.manager.unlock(bad, 'alice', f.alicePw)), 'E_INTEGRITY');
  } finally {
    cleanup(f);
  }
});

test('decrypt 单文件失败不影响其余；未知 fileId 独立报错', () => {
  const f = makeFixture('partial');
  try {
    const r = f.manager.unlock(f.packPath, 'alice', f.alicePw);
    const items = f.manager.manifestOf(r.sessionId).items;
    const res = f.manager.decrypt(r.sessionId, { fileIds: [items[0]!.file_id, 'ghost-file', items[1]!.file_id], destDir: path.join(f.dir, 'out') });
    assert.equal(res.length, 3);
    assert.equal(res[0]!.verified, true);
    assert.equal(res[1]!.verified, false);
    assert.match(res[1]!.error!, /清单中无此文件/);
    assert.equal(res[2]!.verified, true);
    // 审计 decrypt.file_failed 记录了幽灵文件
    const fails = queryAudit(f.db, { eventPrefix: 'decrypt.file_failed' });
    assert.equal(fails.length, 1);
  } finally {
    cleanup(f);
  }
});
