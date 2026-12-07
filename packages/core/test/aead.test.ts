import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chunkAad,
  chunkNonce,
  manifestAad,
  fileKeyWrapAad,
  keybagWrapAad,
  open,
  randomNonce24,
  seal,
} from '../src/aead.ts';
import { INFO, SIZES } from '../src/constants.ts';
import { hexToBytes, utf8ToBytes } from '../src/bytes.ts';
import { LftError } from '../src/errors.ts';

const key = new Uint8Array(32).fill(0x01);
const nonce = new Uint8Array(24).fill(0x02);
const aad = utf8ToBytes('LFT1/chunk-test-aad');

/** docs 03 §13 xchacha20_seal：定长输出 + 往返 */
test('XChaCha20-Poly1305 seal/open：输出定长并往返（docs 03 §13）', () => {
  const pt = utf8ToBytes('hello');
  const sealed = seal(key, nonce, pt, aad);
  assert.equal(sealed.length, pt.length + SIZES.aeadTag); // 5 + 16 = 21
  const rt = open(key, nonce, sealed, aad);
  assert.deepEqual(rt, pt);
});

/** docs 03 §13 chunk_aad_bind：改 AAD 必须解密失败 */
test('chunk_aad_bind：改变 AAD 任何字段 → 解密失败（T5/T6 对策）', () => {
  const pt = utf8ToBytes('报表内容-0123456789');
  const sealed = seal(key, nonce, pt, aad);
  const wrongAad = utf8ToBytes('LFT1/chunk-test-aaE');
  assert.throws(() => open(key, nonce, sealed, wrongAad), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  // 同明文同密钥，不同 AAD，密文不同
  assert.notDeepEqual(sealed, seal(key, nonce, pt, wrongAad));
});

test('tag/密文被篡改 → E_DECRYPT（AEAD 完整性）', () => {
  const pt = utf8ToBytes('x'.repeat(64));
  const sealed = seal(key, nonce, pt, aad);
  const bad1 = new Uint8Array(sealed);
  bad1[0] = bad1[0]! ^ 1; // 密文首字节
  assert.throws(() => open(key, nonce, bad1, aad), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  const bad2 = new Uint8Array(sealed);
  bad2[sealed.length - 1] = bad2[sealed.length - 1]! ^ 0x80; // tag 尾字节
  assert.throws(() => open(key, nonce, bad2, aad), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
});

test('chunkNonce：前缀 16B ‖ BE64 块号（docs 03 §6.3）', () => {
  const prefix = hexToBytes('000102030405060708090a0b0c0d0e0f');
  const n0 = chunkNonce(prefix, 0);
  const n7 = chunkNonce(prefix, 7);
  assert.equal(n0.length, 24);
  assert.deepEqual(n0.subarray(0, 16), prefix);
  assert.deepEqual(n7.subarray(0, 16), prefix);
  assert.deepEqual(n0.subarray(16), new Uint8Array(8)); // 块 0
  assert.deepEqual(n7.subarray(16), new Uint8Array([0, 0, 0, 0, 0, 0, 0, 7]));
});

test('chunkAad：域分隔 + package_id + file_id + BE64(i) + final（docs 03 §6.3）', () => {
  const a0 = chunkAad('pkg', 'f1', 0, false);
  const a0f = chunkAad('pkg', 'f1', 0, true);
  const a1 = chunkAad('pkg', 'f1', 1, false);
  const af = chunkAad('pkg', 'f2', 0, false);
  assert.ok(a0.length > a0f.length - 1);
  assert.notDeepEqual(a0, a0f); // final 标志参与
  assert.notDeepEqual(a0, a1); // 块号参与
  assert.notDeepEqual(a0, af); // file_id 参与
  // 结构：'LFT1/chunk' + 'pkg' + 'f1' + 8B + 1B
  const expectPrefix = utf8ToBytes(INFO.chunk);
  assert.deepEqual(a0.subarray(0, expectPrefix.length), expectPrefix);
  assert.equal(a0[a0.length - 1], 0);
  assert.equal(a0f[a0f.length - 1], 1);
});

test('AAD 构造与文档公式逐字节一致', () => {
  // manifest: 'LFT1/manifest' ‖ package_id ‖ account_tag(16B)
  const tag = new Uint8Array(16).fill(0xab);
  const m = manifestAad('PKG', tag);
  const expectM = new Uint8Array([...utf8ToBytes('LFT1/manifestPKG'), ...tag]);
  assert.deepEqual(m, expectM);
  // file-key-wrap: 'LFT1/file-key-wrap' ‖ package_id ‖ file_id
  const f = fileKeyWrapAad('PKG', 'FID');
  assert.deepEqual(f, utf8ToBytes('LFT1/file-key-wrapPKGFID'));
  // keybag wrap（docs 03 §6.4 无前缀）：package_id ‖ account_tag
  const k = keybagWrapAad('PKG', tag);
  assert.deepEqual(k, new Uint8Array([...utf8ToBytes('PKG'), ...tag]));
});

/** docs 03 §13 nonce_uniqueness：10 万次生成无重复 */
test('nonce_uniqueness：100k 次 randomNonce24 无重复（docs 03 §13）', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 100_000; i++) {
    const n = randomNonce24();
    assert.equal(n.length, 24);
    seen.add(Buffer.from(n).toString('hex'));
  }
  assert.equal(seen.size, 100_000);
});
