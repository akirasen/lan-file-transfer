import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accountTag,
  accountTagHex,
  createAccountSecret,
  normalizeAccount,
  packKeybag,
  parseKeybag,
  parseKeybagEntry,
  recoverMk,
  unwrapMk,
  wrapMk,
  KEYBAG_ENTRY_LEN,
} from '../src/keyring.ts';
import { deriveKek } from '../src/kdf.ts';
import { ARGON2, SIZES } from '../src/constants.ts';
import { LftError } from '../src/errors.ts';
import { randomSalt16 } from '../src/keys.ts';

const PKG = '0f0e1d2c-3b4a-5968-7786-95a4b3c2d1e0';

test('normalizeAccount：lower → NFKC（docs 03 §6.4 顺序）', () => {
  assert.equal(normalizeAccount('Zhang.San'), 'zhang.san');
  assert.equal(normalizeAccount('ＡＢＣ'), 'abc'); // 全角 → 半角（NFKC）
  assert.equal(normalizeAccount('  MIKE '), '  mike '); // 不做 trim（保持透明）
});

/** account_tag 稳定性与抗碰撞属性（docs 03 §13 account_tag 项） */
test('account_tag：确定性 + 不同账号/盐 → 不同标签', () => {
  const salt = new Uint8Array(16).fill(3);
  const t1 = accountTag(salt, 'zhang');
  const t2 = accountTag(salt, 'zhang');
  const t3 = accountTag(salt, 'Zhang'); // 大小写归一后同标签
  const t4 = accountTag(salt, 'zhang2');
  const t5 = accountTag(randomSalt16(), 'zhang');
  assert.equal(t1.length, 16);
  assert.deepEqual(t1, t2);
  assert.deepEqual(t1, t3); // 归一化生效
  assert.notDeepEqual(t1, t4);
  assert.notDeepEqual(t1, t5);
  assert.equal(accountTagHex(t1).length, 32);
});

test('MK 封装/解封往返（docs 03 §6.4）', () => {
  const salt = randomSalt16();
  const tag = accountTag(salt, 'li-si');
  const kek = deriveKek('口令 pwd-01', salt);
  const mk = new Uint8Array(32).fill(0x77);
  const { wrapNonce, wrappedMk } = wrapMk(kek, mk, PKG, tag);
  assert.equal(wrapNonce.length, 24);
  assert.equal(wrappedMk.length, 48);
  const rt = unwrapMk(kek, wrapNonce, wrappedMk, PKG, tag);
  assert.deepEqual(rt, mk);
  // 错误口令 → E_DECRYPT
  const badKek = deriveKek('错误口令', salt);
  assert.throws(() => unwrapMk(badKek, wrapNonce, wrappedMk, PKG, tag), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  // AAD 绑定：package_id 或 account_tag 不同 → E_DECRYPT（防跨包/跨账户移植）
  assert.throws(() => unwrapMk(kek, wrapNonce, wrappedMk, 'other-pkg', tag), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  assert.throws(() => unwrapMk(kek, wrapNonce, wrappedMk, PKG, new Uint8Array(16).fill(1)), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
});

test('keybag 条目编解码：160B 定长布局（docs 05 §4.3）', () => {
  const acct = createAccountSecret('wang-wu', '口令-xyz', PKG);
  const entry = {
    accountTag: acct.accountTag,
    salt: acct.salt,
    params: { mKiB: ARGON2.mKiB, t: ARGON2.t, p: ARGON2.p },
    kdfVer: ARGON2.version,
    wrapNonce: acct.wrapped.wrapNonce,
    wrappedMk: acct.wrapped.wrappedMk,
  };
  const packed = packKeybag([entry, entry]);
  assert.equal(packed.length, KEYBAG_ENTRY_LEN * 2);
  const parsed = parseKeybag(packed, 2);
  assert.deepEqual(parsed[0]!.accountTag, entry.accountTag);
  assert.deepEqual(parsed[0]!.salt, entry.salt);
  assert.deepEqual(parsed[0]!.params, entry.params);
  assert.deepEqual(parsed[0]!.wrapNonce, entry.wrapNonce);
  assert.deepEqual(parsed[0]!.wrappedMk, entry.wrappedMk);
  // 解封验证
  const mk = recoverMk(parsed[0]!, '口令-xyz', PKG);
  assert.deepEqual(mk, acct.mk);
});

test('keybag 读取校验：kdf_ver 与参数上限（docs 05 §4.3）', () => {
  const acct = createAccountSecret('a', 'p', PKG);
  const entry = {
    accountTag: acct.accountTag,
    salt: acct.salt,
    params: { mKiB: ARGON2.mKiB, t: ARGON2.t, p: ARGON2.p },
    kdfVer: ARGON2.version,
    wrapNonce: acct.wrapped.wrapNonce,
    wrappedMk: acct.wrapped.wrappedMk,
  };
  const packed = packKeybag([entry]);
  // kdf_ver 错误
  const badVer = new Uint8Array(packed);
  badVer[40] = 0x12;
  assert.throws(() => parseKeybagEntry(badVer), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
  // m 超上限
  const badM = new Uint8Array(packed);
  badM[32] = 0xff; badM[33] = 0xff; badM[34] = 0xff; badM[35] = 0xff; // 0xFFFFFFFF
  assert.throws(() => parseKeybagEntry(badM), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
  // t 超上限
  const badT = new Uint8Array(packed);
  badT[36] = 0x00; badT[37] = 0x0b; // t=11
  assert.throws(() => parseKeybagEntry(badT), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
  // p 超上限
  const badP = new Uint8Array(packed);
  badP[38] = 0x00; badP[39] = 0x05; // p=5
  assert.throws(() => parseKeybagEntry(badP), (e: unknown) => e instanceof LftError && e.code === 'E_UNSUPPORTED');
});

test('createAccountSecret + recoverMk 全流程（M3 账户管理主路径）', () => {
  const acct = createAccountSecret('zhao-liu 赵六', 'Strong-Pass-123', PKG);
  assert.equal(acct.mk.length, SIZES.key);
  assert.equal(acct.salt.length, SIZES.salt);
  assert.equal(acct.accountTag.length, SIZES.accountTag);
  const entry = {
    accountTag: acct.accountTag,
    salt: acct.salt,
    params: { mKiB: ARGON2.mKiB, t: ARGON2.t, p: ARGON2.p },
    kdfVer: ARGON2.version,
    wrapNonce: acct.wrapped.wrapNonce,
    wrappedMk: acct.wrapped.wrappedMk,
  };
  const ok = recoverMk(entry, 'Strong-Pass-123', PKG);
  assert.deepEqual(ok, acct.mk);
  assert.throws(() => recoverMk(entry, 'wrong', PKG), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
});
