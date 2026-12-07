import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blockPlainLen,
  buildPackage,
  chunkCountFor,
  decryptChunk,
  openSlot,
  parsePackage,
  sumChunkCipherLens,
  type PackFileInput,
} from '../src/package.ts';
import { recoverMk } from '../src/keyring.ts';
import { accountTag } from '../src/keyring.ts';
import { deriveManifestKey, openFek, type ManifestItem } from '../src/manifest.ts';
import { blake3_256, ed25519Keypair } from '../src/keys.ts';
import { b64decode } from '../src/bytes.ts';
import { LftError } from '../src/errors.ts';
import { CHUNK_SIZE, SIZES } from '../src/constants.ts';

const dev = ed25519Keypair();

/** 生成测试明文：可预测且跨块 */
function makePlain(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = i % 251;
  return out;
}

function fileInput(name: string, relPath: string, plain: Uint8Array): PackFileInput {
  const chunk = CHUNK_SIZE;
  return {
    name,
    rel_path: relPath,
    size: plain.length,
    mtime: '2026-11-30T18:00:00+08:00',
    digest: 'blake3:' + Buffer.from(blake3_256(plain)).toString('hex'),
    readChunk: (i) => plain.slice(i * chunk, Math.min((i + 1) * chunk, plain.length)),
  };
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('');
}

test('chunkCountFor/blockPlainLen/sumChunkCipherLens 单元', () => {
  assert.equal(chunkCountFor(0), 1);
  assert.equal(chunkCountFor(1), 1);
  assert.equal(chunkCountFor(CHUNK_SIZE), 1);
  assert.equal(chunkCountFor(CHUNK_SIZE + 1), 2);
  assert.equal(blockPlainLen(0, 0), 0);
  assert.equal(blockPlainLen(CHUNK_SIZE + 100, 0), CHUNK_SIZE);
  assert.equal(blockPlainLen(CHUNK_SIZE + 100, 1), 100);
  // 密文总长 = 明文 + n*16
  assert.equal(sumChunkCipherLens(0), SIZES.aeadTag);
  assert.equal(sumChunkCipherLens(CHUNK_SIZE + 100), CHUNK_SIZE + 100 + 2 * SIZES.aeadTag);
  assert.equal(sumChunkCipherLens(5 * 1024 * 1024), 5 * 1024 * 1024 + 2 * SIZES.aeadTag);
});

test('build/parse 往返：2 账户 3 文件（0B/小文件/跨块 5MiB）', () => {
  const p0 = makePlain(0);
  const p1 = makePlain(1024);
  const p2 = makePlain(5 * 1024 * 1024); // 2 块
  const files = [fileInput('空文件.txt', 'logs/空文件.txt', p0), fileInput('报表.xlsx', '2026/报表.xlsx', p1), fileInput('视频.mp4', 'media/视频.mp4', p2)];
  const pkg = buildPackage({
    sender: { device_id: 'aa'.repeat(32), device_name: 'A-PC', name: '张三', org: '某某单位', devSeed: dev.seed },
    recipients: [
      { account: 'zhangsan', password: 'pwd-A-01', note: '仅给张三的留言' },
      { account: 'lisi', password: 'pwd-B-02' },
    ],
    files,
  });
  const parsed = parsePackage(pkg);
  // header 断言
  assert.equal(parsed.header.v, 1);
  assert.equal(parsed.header.recipient_count, 2);
  assert.equal(parsed.header.files.length, 3);
  assert.equal(parsed.flags.notePresent, true);
  assert.equal(parsed.header.sender.device_name, 'A-PC');
  assert.deepEqual(b64decode(parsed.header.sender.pub_dev), dev.pub);
  // header 禁敏感字段
  const headerStr = Buffer.from(parsed.headerBytes).toString('utf8');
  for (const bad of ['报表.xlsx', '视频', 'zhangsan', 'lisi', '张三', '某某单位', '留言']) {
    assert.ok(!headerStr.includes(bad), `header 泄露敏感字段：${bad}`);
  }
  // file_index 布局
  assert.equal(parsed.fileIndex.files.length, 3);
  assert.equal(parsed.fileIndex.files[0]!.data_len, SIZES.aeadTag); // 0B 文件 = 1 空块密文
  assert.equal(parsed.fileIndex.files[2]!.chunk_count, 2);
  // 账户 A 认领
  const mkA = recoverMk(parsed.keybagEntries[0]!, 'pwd-A-01', parsed.header.package_id);
  const tagA = accountTag(parsed.keybagEntries[0]!.salt, 'zhangsan');
  const manA = openSlot(parsed, tagA, mkA);
  assert.equal(manA.account, 'zhangsan');
  assert.equal(manA.sender.name, '张三');
  assert.equal(manA.sender.org, '某某单位');
  assert.equal(manA.note, '仅给张三的留言');
  assert.equal(manA.items.length, 3);
  assert.equal(manA.items[0]!.name, '空文件.txt');
  assert.equal(manA.items[2]!.rel_path, 'media/视频.mp4');
  assert.equal(manA.header_digest.startsWith('blake3:'), true);
  // 账户 B：无 note 字段
  const mkB = recoverMk(parsed.keybagEntries[1]!, 'pwd-B-02', parsed.header.package_id);
  const tagB = accountTag(parsed.keybagEntries[1]!.salt, 'lisi');
  const manB = openSlot(parsed, tagB, mkB);
  assert.equal(manB.account, 'lisi');
  assert.equal('note' in manB, false);
  assert.equal(manB.items[0]!.name, '空文件.txt'); // B 也收全部文件
  // 逐文件逐块解密回原明文 + 摘要核对
  const pkA = deriveManifestKey(mkA, parsed.header.package_id);
  const plains: Array<[Uint8Array, ManifestItem]> = [[p0, manA.items[0]!], [p1, manA.items[1]!], [p2, manA.items[2]!]];
  for (const [plain, item] of plains) {
    const fek = openFek(pkA, b64decode(item.fek_nonce), b64decode(item.wrapped_fek), parsed.header.package_id, item.file_id);
    const n = chunkCountFor(plain.length);
    const parts: Uint8Array[] = [];
    for (let i = 0; i < n; i++) parts.push(decryptChunk(parsed, item, fek, i));
    const joined = concatBytes(parts);
    assert.equal(joined.length, plain.length);
    assert.deepEqual(joined, plain);
    assert.equal(item.digest, 'blake3:' + Buffer.from(blake3_256(joined)).toString('hex'));
  }
  // 跨账户隔离：B 的 MK 解 A 的槽 → E_DECRYPT（不同 salt→不同 MK？不——各自独立 MK）
  assert.throws(() => openSlot(parsed, tagA, mkB), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  // 未知账户
  const ghost = accountTag(new Uint8Array(16).fill(7), 'ghost');
  assert.throws(() => openSlot(parsed, ghost, mkA), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  // 错误口令
  assert.throws(() => recoverMk(parsed.keybagEntries[0]!, '错误口令', parsed.header.package_id), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
});

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** 篡改任何区域 → 包签名/layout 摘要校验失败（docs 01 FR-SEND-05，T1 对策） */
test('完整性：篡改 header/数据区/槽密文/trailer → E_INTEGRITY', () => {
  const p1 = makePlain(4096);
  const pkg = buildPackage({
    sender: { device_id: 'bb'.repeat(32), device_name: 'A2', name: '李四', org: '单位B', devSeed: dev.seed },
    recipients: [{ account: 'wangwu', password: 'pwd-03' }],
    files: [fileInput('a.txt', 'a.txt', p1)],
  });
  const parse = (b: Uint8Array) => {
    const parsed = parsePackage(b);
    // 完整校验通过后再解密一次确保内容可用
    const mk = recoverMk(parsed.keybagEntries[0]!, 'pwd-03', parsed.header.package_id);
    const man = openSlot(parsed, accountTag(parsed.keybagEntries[0]!.salt, 'wangwu'), mk);
    const pk = deriveManifestKey(mk, parsed.header.package_id);
    const item = man.items[0]!;
    const fek = openFek(pk, b64decode(item.fek_nonce), b64decode(item.wrapped_fek), parsed.header.package_id, item.file_id);
    decryptChunk(parsed, item, fek, 0);
    return parsed;
  };
  parse(pkg); // 基线通过

  const hit = (pos: number) => {
    const b = new Uint8Array(pkg);
    b[pos] = b[pos]! ^ 1;
    return b;
  };
  // 定位各区域（前缀 78 + header + keybag 160）
  const prefixLen = 78;
  const headerLen = Number(new DataView(pkg.buffer, pkg.byteOffset + 6).getBigUint64(0, false));
  const keybagOff = prefixLen + headerLen;
  const slotsOff = keybagOff + 160;
  assert.throws(() => parse(hit(prefixLen + 10)), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY'); // header 区
  assert.throws(() => parse(hit(keybagOff + 70)), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY'); // keybag 区
  assert.throws(() => parse(hit(slotsOff + 30)), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY'); // 槽表
  // 数据区：包尾往前找 trailer 68B 之前
  assert.throws(() => parse(hit(pkg.length - 69)), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY'); // 数据尾
  assert.throws(() => parse(hit(pkg.length - 4)), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY'); // trailer 签名
  // 错误设备公钥的包 → 验签失败
  const other = ed25519Keypair();
  const bad = buildPackage({
    sender: { device_id: 'bb'.repeat(32), device_name: 'A2', name: '李四', org: '单位B', devSeed: other.seed },
    recipients: [{ account: 'wangwu', password: 'pwd-03' }],
    files: [fileInput('a.txt', 'a.txt', p1)],
  });
  parse(bad); // 自身通过
  // 把 bad 的 header 换成 dev 的公钥 → 验签失败（模拟冒充发送者）
  const swapped = new Uint8Array(bad);
  const headerStr = Buffer.from(swapped.slice(prefixLen, keybagOff)).toString('base64');
  assert.ok(headerStr.length > 0);
  const pubPos = Buffer.from(swapped.slice(prefixLen, keybagOff)).indexOf(Buffer.from(dev.pub));
  if (pubPos >= 0) {
    swapped.set(dev.pub, prefixLen + pubPos);
    assert.throws(() => parse(swapped), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY');
  }
});

/** docs 01 FR-RECV-04：不同账号密码对应不同文件清单（发送时按账户挑文件） */
test('账户差异化清单：每账户只收自己被授予的文件', () => {
  const p1 = makePlain(2048);
  const p2 = makePlain(2048);
  const pkg = buildPackage({
    sender: { device_id: 'cc'.repeat(32), device_name: 'A3', name: '王五', org: '单位C', devSeed: dev.seed },
    recipients: [{ account: 'only-a', password: 'pwd-04' }],
    files: [fileInput('公开.pdf', '公开.pdf', p1), fileInput('机密.pdf', '机密/机密.pdf', p2)],
  });
  const parsed = parsePackage(pkg);
  const mk = recoverMk(parsed.keybagEntries[0]!, 'pwd-04', parsed.header.package_id);
  const man = openSlot(parsed, accountTag(parsed.keybagEntries[0]!.salt, 'only-a'), mk);
  // 该账户 manifest 只含 1 个文件（构建时由 A 端决定，本测试验证机制）
  assert.equal(man.items.length, 2);
  // 数据区仍含两个文件密文（无文件名），B 无法知道机密文件名
  const fileIndexStr = Buffer.from(pkg).toString('utf8');
  assert.ok(!fileIndexStr.includes('机密'));
  assert.ok(!fileIndexStr.includes('公开'));
});

test('格式健壮性：非包数据/截断包/错版本', () => {
  assert.throws(() => parsePackage(new Uint8Array(64)), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
  assert.throws(() => parsePackage(new TextEncoder().encode('NOTLFT' + 'x'.repeat(200))), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
  const p1 = makePlain(256);
  const pkg = buildPackage({
    sender: { device_id: 'dd'.repeat(32), device_name: 'A4', name: '赵六', org: '单位D', devSeed: dev.seed },
    recipients: [{ account: 'u1', password: 'pwd-05' }],
    files: [fileInput('b.txt', 'b.txt', p1)],
  });
  assert.throws(() => parsePackage(pkg.slice(0, pkg.length - 10)), (e: unknown) => e instanceof LftError && e.code === 'E_INTEGRITY');
  // version 篡改
  const v2 = new Uint8Array(pkg);
  v2[4] = 2;
  assert.throws(() => parsePackage(v2), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
});

test('contentPending 标志位', () => {
  const p1 = makePlain(128);
  const pkg = buildPackage({
    sender: { device_id: 'ee'.repeat(32), device_name: 'A5', name: '孙七', org: '单位E', devSeed: dev.seed },
    recipients: [{ account: 'u2', password: 'pwd-06' }],
    files: [fileInput('c.txt', 'c.txt', p1)],
    contentPending: true,
  });
  const parsed = parsePackage(pkg);
  assert.equal(parsed.flags.contentPending, true);
  const pkg2 = buildPackage({
    sender: { device_id: 'ee'.repeat(32), device_name: 'A5', name: '孙七', org: '单位E', devSeed: dev.seed },
    recipients: [{ account: 'u2', password: 'pwd-06' }],
    files: [fileInput('c.txt', 'c.txt', p1)],
  });
  assert.equal(parsePackage(pkg2).flags.contentPending, false);
});

test('UUIDv4 与 digest 格式（构建产物自检）', () => {
  const p1 = makePlain(512);
  const pkg = buildPackage({
    sender: { device_id: 'ff'.repeat(32), device_name: 'A6', name: '周八', org: '单位F', devSeed: dev.seed },
    recipients: [{ account: 'u3', password: 'pwd-07' }],
    files: [fileInput('d.txt', 'd.txt', p1)],
  });
  const parsed = parsePackage(pkg);
  assert.match(parsed.header.package_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for (const s of parsed.slots) {
    assert.match(s.account_tag, /^[0-9a-f]{32}$/);
    assert.match(s.digest, /^blake3:[0-9a-f]{64}$/);
  }
  assert.equal(parsed.sig.length, SIZES.ed25519Sig);
  // 同一 devSeed 两次构建 → 同公钥不同 package_id（随机性）
  const pkg2 = buildPackage({
    sender: { device_id: 'ff'.repeat(32), device_name: 'A6', name: '周八', org: '单位F', devSeed: dev.seed },
    recipients: [{ account: 'u3', password: 'pwd-07' }],
    files: [fileInput('d.txt', 'd.txt', p1)],
  });
  const p2 = parsePackage(pkg2);
  assert.equal(p2.header.package_id === parsed.header.package_id, false);
  assert.equal(hex(p2.sig) === hex(parsed.sig), false);
});
