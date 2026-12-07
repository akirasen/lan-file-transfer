import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveKek, validateArgon2Params, DEFAULT_ARGON2_PARAMS } from '../src/kdf.ts';
import { ARGON2, SIZES } from '../src/constants.ts';
import { LftError } from '../src/errors.ts';

/**
 * 注：RFC 9106 §5.3 的 Argon2id 向量使用 secret + associated data，
 * @noble/hashes 的 argon2 不支持这两个可选输入，无法直接复现；
 * 本包按 docs 03 §13 的自测清单做结构性与行为性验证，
 * 字节级正确性由 @noble/hashes 上游（含 RFC 向量）保证。
 */

test('Argon2id 默认档案：输出长度与确定性（docs 03 §13 argon2 profile）', () => {
  const salt = new Uint8Array(16).fill(0x02);
  const k1 = deriveKek('口令-测试 password', salt);
  const k2 = deriveKek('口令-测试 password', salt);
  assert.equal(k1.length, SIZES.key);
  assert.deepEqual(k1, k2); // 同参同盐同口令 → 同 KEK
});

test('Argon2id：不同盐/口令/参数产生不同 KEK', () => {
  const salt = new Uint8Array(16).fill(0x02);
  const k1 = deriveKek('pwd', salt);
  const k2 = deriveKek('pwd2', salt);
  const k3 = deriveKek('pwd', salt.map((v) => (v + 1) & 0xff));
  const k4 = deriveKek('pwd', salt, { mKiB: 8192, t: 1, p: 1 });
  assert.notDeepEqual(k1, k2);
  assert.notDeepEqual(k1, k3);
  assert.notDeepEqual(k1, k4);
});

test('Argon2id：盐长强制 16B（docs 03 §3）', () => {
  assert.throws(() => deriveKek('pwd', new Uint8Array(15)), /盐长/);
  assert.throws(() => deriveKek('pwd', new Uint8Array(32)), /盐长/);
});

test('Argon2id：参数上限读侧校验（docs 05 §4.3 防恶意参数 DoS）', () => {
  assert.throws(() => validateArgon2Params({ mKiB: ARGON2.maxMKiB + 1, t: 3, p: 1 }), LftError);
  assert.throws(() => validateArgon2Params({ mKiB: 65536, t: ARGON2.maxT + 1, p: 1 }), LftError);
  assert.throws(() => validateArgon2Params({ mKiB: 65536, t: 3, p: ARGON2.maxP + 1 }), LftError);
  assert.throws(() => validateArgon2Params({ mKiB: 24, t: 3, p: 4 }), LftError); // m < 8p（8*4=32）
  // 边界值允许
  validateArgon2Params({ mKiB: ARGON2.maxMKiB, t: ARGON2.maxT, p: ARGON2.maxP });
});

test('Argon2id：默认档案与 README §3 基线一致', () => {
  assert.equal(DEFAULT_ARGON2_PARAMS.mKiB, 65536);
  assert.equal(DEFAULT_ARGON2_PARAMS.t, 3);
  assert.equal(DEFAULT_ARGON2_PARAMS.p, 1);
  assert.equal(ARGON2.version, 0x13);
});
