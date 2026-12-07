import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  be16,
  be32,
  be64,
  be64Decode,
  b64decode,
  b64encode,
  hexToBytes,
  randomBytes,
  timingSafeEqualHex,
  timingSafeEqualU8,
  utf8ToBytes,
  wipe,
} from '../src/bytes.ts';

test('be64 往返与大端序', () => {
  assert.deepEqual(be64(0), new Uint8Array(8));
  assert.deepEqual(be64(1), new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]));
  assert.deepEqual(be64(0x0102030405060708n), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const max = be64(0xffffffffffffffffn);
  assert.equal(be64Decode(max), 0xffffffffffffffffn);
  assert.equal(be64Decode(be64(4194304)), 4194304n);
  assert.throws(() => be64(-1), /越界/);
});

test('be32/be16 大端编码', () => {
  assert.deepEqual(be32(65536), new Uint8Array([0, 1, 0, 0]));
  assert.deepEqual(be32(0xdeadbeef), hexToBytes('deadbeef'));
  assert.deepEqual(be16(4194304 >> 8), new Uint8Array([0x40, 0x00]));
  assert.throws(() => be32(0x100000000), /越界/);
});

test('timingSafeEqual 恒时比较语义', () => {
  const a = randomBytes(32);
  const b = new Uint8Array(a);
  assert.equal(timingSafeEqualU8(a, b), true);
  b[0] = (b[0]! + 1) & 0xff;
  assert.equal(timingSafeEqualU8(a, b), false);
  assert.equal(timingSafeEqualU8(a, a.subarray(0, 31)), false);
  assert.equal(timingSafeEqualHex('aabb', 'aabb'), true);
  assert.equal(timingSafeEqualHex('aabb', 'aabc'), false);
});

test('b64 编解码往返', () => {
  for (const n of [0, 1, 16, 24, 48, 160]) {
    const b = randomBytes(n);
    assert.deepEqual(b64decode(b64encode(b)), b);
  }
  assert.equal(b64encode(utf8ToBytes('hello')), 'aGVsbG8=');
});

test('wipe 清零', () => {
  const k = randomBytes(32);
  wipe(k);
  assert.ok(k.every((v) => v === 0));
  // wipe undefined/null 不抛错
  wipe(undefined, null);
});
