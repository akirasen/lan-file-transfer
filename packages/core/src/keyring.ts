import { blake3 } from '@noble/hashes/blake3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { be16, be32, concatBytes } from './bytes.ts';
import { ARGON2, INFO, SIZES } from './constants.ts';
import { LftError, assertArg } from './errors.ts';
import { deriveKek, validateArgon2Params, type Argon2Params } from './kdf.ts';
import { accountVaultAad, keybagWrapAad, open, seal } from './aead.ts';
import { blake3_256, randomKey32, randomNonce24, randomSalt16, wipe } from './keys.ts';

/**
 * 账户名规范化（docs 03 §6.4）：UTF8(NFKC(lower(account)))。
 * 顺序固定：先 lower 再 NFKC。
 */
export function normalizeAccount(account: string): string {
  assertArg(typeof account === 'string', 'account 必须为字符串');
  return account.toLowerCase().normalize('NFKC');
}

/**
 * 账户标签（docs 03 §6.4 / docs 05 §4.3）：
 * account_tag = BLAKE3("LFT1/account-tag" ‖ salt ‖ UTF8(NFKC(lower(account))))[0..16]
 *
 * 标签是 keybag 中账户的唯一索引，且不泄露账号名（单向派生）。
 */
export function accountTag(salt16: Uint8Array, account: string): Uint8Array {
  assertArg(salt16.length === SIZES.salt, '盐必须 16B');
  return blake3(
    concatBytes(utf8ToBytes(INFO.accountTag), salt16, utf8ToBytes(normalizeAccount(account))),
    { dkLen: SIZES.accountTag },
  );
}

/** MK 封装结果（docs 05 §4.3：wrapped_mk = 48B AEAD 输出 = 32B 密文 + 16B tag） */
export interface WrappedMk {
  wrapNonce: Uint8Array; // 24B
  wrappedMk: Uint8Array; // 48B
}

/**
 * 封装账户主密钥（docs 03 §6.4）：
 * wrapped_MK = AEAD_Seal(KEK, randomNonce(24), MK, aad = package_id ‖ account_tag)
 */
export function wrapMk(
  kek32: Uint8Array,
  mk32: Uint8Array,
  packageId: string,
  accountTag16: Uint8Array,
): WrappedMk {
  assertArg(kek32.length === SIZES.key && mk32.length === SIZES.key, 'kek/mk 必须 32B');
  const wrapNonce = randomNonce24();
  const wrappedMk = seal(kek32, wrapNonce, mk32, keybagWrapAad(packageId, accountTag16));
  assertArg(wrappedMk.length === 48, 'wrapped_mk 必须 48B');
  return { wrapNonce, wrappedMk };
}

/** 解封账户主密钥。口令错误/被篡改统一 E_DECRYPT。 */
export function unwrapMk(
  kek32: Uint8Array,
  wrapNonce: Uint8Array,
  wrappedMk48: Uint8Array,
  packageId: string,
  accountTag16: Uint8Array,
): Uint8Array {
  assertArg(kek32.length === SIZES.key, 'kek 必须 32B');
  assertArg(wrapNonce.length === SIZES.nonce, 'wrap_nonce 必须 24B');
  assertArg(wrappedMk48.length === 48, 'wrapped_mk 必须 48B');
  return open(kek32, wrapNonce, wrappedMk48, keybagWrapAad(packageId, accountTag16));
}

// ————————————————————————————————————————————————————————————
// 本机账户库（account-vault）封装 —— docs 03 §3 LFT1/account-vault
// 与包 keybag 的区别：AAD 用域前缀而非 package_id；salt 为每账户固定 salt_acct。
// ————————————————————————————————————————————————————————————

/** 本机账户库 MK 封装：AAD = "LFT1/account-vault" ‖ account_tag */
export function wrapMkLocal(kek32: Uint8Array, mk32: Uint8Array, accountTag16: Uint8Array): WrappedMk {
  assertArg(kek32.length === SIZES.key && mk32.length === SIZES.key, 'kek/mk 必须 32B');
  const wrapNonce = randomNonce24();
  const wrappedMk = seal(kek32, wrapNonce, mk32, accountVaultAad(accountTag16));
  assertArg(wrappedMk.length === 48, 'wrapped_mk 必须 48B');
  return { wrapNonce, wrappedMk };
}

/** 本机账户库 MK 解封。口令错误/被篡改统一 E_DECRYPT。 */
export function unwrapMkLocal(
  kek32: Uint8Array,
  wrapNonce: Uint8Array,
  wrappedMk48: Uint8Array,
  accountTag16: Uint8Array,
): Uint8Array {
  assertArg(kek32.length === SIZES.key, 'kek 必须 32B');
  assertArg(wrapNonce.length === SIZES.nonce, 'wrap_nonce 必须 24B');
  assertArg(wrappedMk48.length === 48, 'wrapped_mk 必须 48B');
  return open(kek32, wrapNonce, wrappedMk48, accountVaultAad(accountTag16));
}

// ————————————————————————————————————————————————————————————
// keybag 条目编解码（docs 05 §4.3，二进制定长 160B/条）
//
// 偏移  长度  字段
// 0     16   account_tag
// 16    16   salt
// 32    4    m  (KiB, u32 BE)
// 36    2    t  (u16 BE)
// 38    2    p  (u16 BE)
// 40    1    kdf_ver (=0x13)
// 41    1    reserved (=0)
// 42    24   wrap_nonce
// 66    80   wrapped_mk（48B AEAD 输出 + 32B 保留全 0）
// 146   4    reserved (=0)
// 150   10   reserved (=0)
// ————————————————————————————————————————————————————————————

export const KEYBAG_ENTRY_LEN = SIZES.keybagEntry; // 160

const OFF = {
  accountTag: 0,
  salt: 16,
  m: 32,
  t: 36,
  p: 38,
  kdfVer: 40,
  reserved1: 41,
  wrapNonce: 42,
  wrappedMk: 66,
  reserved2: 146,
  reserved3: 150,
} as const;

/** keybag 条目（解码后的逻辑视图） */
export interface KeybagEntry {
  accountTag: Uint8Array; // 16B
  salt: Uint8Array; // 16B
  params: Argon2Params;
  kdfVer: number;
  wrapNonce: Uint8Array; // 24B
  wrappedMk: Uint8Array; // 48B（AEAD 输出）
}

/** 编码单条 keybag 条目（160B，保留字段强制置 0） */
export function packKeybagEntry(e: KeybagEntry): Uint8Array {
  validateArgon2Params(e.params);
  assertArg(e.accountTag.length === SIZES.accountTag, 'account_tag 必须 16B');
  assertArg(e.salt.length === SIZES.salt, 'salt 必须 16B');
  assertArg(e.wrapNonce.length === SIZES.nonce, 'wrap_nonce 必须 24B');
  assertArg(e.wrappedMk.length === 48, 'wrapped_mk 必须 48B');
  assertArg(e.kdfVer === ARGON2.version, `kdf_ver 必须为 0x13`, `got ${e.kdfVer}`);
  const out = new Uint8Array(KEYBAG_ENTRY_LEN);
  out.set(e.accountTag, OFF.accountTag);
  out.set(e.salt, OFF.salt);
  out.set(be32(e.params.mKiB), OFF.m);
  out.set(be16(e.params.t), OFF.t);
  out.set(be16(e.params.p), OFF.p);
  out[OFF.kdfVer] = ARGON2.version;
  out[OFF.reserved1] = 0;
  out.set(e.wrapNonce, OFF.wrapNonce);
  out.set(e.wrappedMk, OFF.wrappedMk);
  // reserved2/reserved3 保持全 0（new Uint8Array 已清零）
  return out;
}

/**
 * 解码单条 keybag 条目。执行 docs 05 §4.3 读取校验：
 * kdf_ver == 0x13 且参数在上限内，否则 E_UNSUPPORTED。
 * 保留字段非 0 时忽略（前向兼容）。
 */
export function parseKeybagEntry(buf: Uint8Array, offset = 0): KeybagEntry {
  assertArg(buf.length - offset >= KEYBAG_ENTRY_LEN, 'keybag 条目长度不足 160B');
  const view = buf.subarray(offset, offset + KEYBAG_ENTRY_LEN);
  const kdfVer = view[OFF.kdfVer]!;
  if (kdfVer !== ARGON2.version) {
    throw new LftError('E_UNSUPPORTED', `不支持的 KDF 版本: 0x${kdfVer.toString(16)}`);
  }
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const mKiB = dv.getUint32(OFF.m, false); // 大端
  const t = dv.getUint16(OFF.t, false);
  const p = dv.getUint16(OFF.p, false);
  validateArgon2Params({ mKiB, t, p });
  return {
    accountTag: view.slice(OFF.accountTag, OFF.salt),
    salt: view.slice(OFF.salt, OFF.m),
    params: { mKiB, t, p },
    kdfVer,
    wrapNonce: view.slice(OFF.wrapNonce, OFF.wrappedMk),
    wrappedMk: view.slice(OFF.wrappedMk, OFF.wrappedMk + 48),
  };
}

/** 编码整个 keybag（多条顺序拼接） */
export function packKeybag(entries: KeybagEntry[]): Uint8Array {
  return concatBytes(...entries.map(packKeybagEntry));
}

/** 解码整个 keybag（条数 = len/160，必须整除） */
export function parseKeybag(buf: Uint8Array, entryCount: number): KeybagEntry[] {
  assertArg(Number.isInteger(entryCount) && entryCount >= 0, '条数不合法');
  assertArg(buf.length === entryCount * KEYBAG_ENTRY_LEN, 'keybag 长度与条数不一致');
  const out: KeybagEntry[] = [];
  for (let i = 0; i < entryCount; i++) out.push(parseKeybagEntry(buf, i * KEYBAG_ENTRY_LEN));
  return out;
}

// ————————————————————————————————————————————————————————————
// 新建账户的全流程原语（M3 账户管理将直接调用）
// ————————————————————————————————————————————————————————————

/** 新建账户材料：随机 MK + 随机盐 + KEK 封装（docs 03 §4.1/§6.4） */
export interface NewAccountSecret {
  mk: Uint8Array; // 32B —— 仅内存/封装，永不落明文
  salt: Uint8Array; // 16B
  accountTag: Uint8Array; // 16B
  wrapped: WrappedMk;
}

/**
 * 创建账户密钥材料并按口令封装。
 * 注意：调用方负责 wipe 返回的 mk（用毕清零）。
 */
export function createAccountSecret(
  account: string,
  password: string,
  packageId: string,
  params: Argon2Params = { mKiB: ARGON2.mKiB, t: ARGON2.t, p: ARGON2.p },
): NewAccountSecret {
  validateArgon2Params(params);
  const mk = randomKey32();
  const salt = randomSalt16();
  const tag = accountTag(salt, account);
  const kek = deriveKek(password, salt, params);
  const wrapped = wrapMk(kek, mk, packageId, tag);
  wipe(kek);
  return { mk, salt, accountTag: tag, wrapped };
}

/** 用口令从封装材料恢复 MK（认领/登录路径）。失败统一 E_DECRYPT。 */
export function recoverMk(
  entry: Pick<KeybagEntry, 'salt' | 'params' | 'wrapNonce' | 'wrappedMk' | 'accountTag'>,
  password: string,
  packageId: string,
): Uint8Array {
  const kek = deriveKek(password, entry.salt, entry.params);
  try {
    return unwrapMk(kek, entry.wrapNonce, entry.wrappedMk, packageId, entry.accountTag);
  } finally {
    wipe(kek);
  }
}

/** 账户标签 hex（32 字符，用于 manifest 槽表/日志） */
export function accountTagHex(tag: Uint8Array): string {
  assertArg(tag.length === SIZES.accountTag, 'account_tag 必须 16B');
  return Buffer.from(tag).toString('hex');
}

export { blake3_256 };
