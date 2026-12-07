import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { be64, concatBytes, randomNonce24 } from './bytes.ts';
import { INFO, SIZES } from './constants.ts';
import { LftError, assertArg } from './errors.ts';

/**
 * XChaCha20-Poly1305 认证加密（docs 03 §3：key=32B, nonce=24B, tag=16B）。
 * 返回 密文‖tag（定长 = 明文长 + 16）。
 */
export function seal(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  checkKeyNonce(key, nonce);
  return xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/**
 * 解密。任何失败（tag 不符/参数不合法）统一抛 E_DECRYPT ——
 * docs 01 FR-RECV-03：口令错误统一提示，不泄露区分信息。
 */
export function open(
  key: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  checkKeyNonce(key, nonce);
  try {
    return xchacha20poly1305(key, nonce, aad).decrypt(sealed);
  } catch {
    throw new LftError('E_DECRYPT', '解密失败（密文或口令不正确，或数据被篡改）');
  }
}

function checkKeyNonce(key: Uint8Array, nonce: Uint8Array): void {
  assertArg(key.length === SIZES.key, `AEAD key 必须为 ${SIZES.key}B`, `got ${key.length}`);
  assertArg(nonce.length === SIZES.nonce, `AEAD nonce 必须为 ${SIZES.nonce}B`, `got ${nonce.length}`);
}

export { randomNonce24 };

/**
 * 分块 nonce（docs 03 §6.3）：nonce = nonce_prefix(16B) ‖ BE64(chunk_index)
 * 前缀每文件随机，块号大端 8B —— 同一文件内块号唯一，杜绝 nonce 重用。
 */
export function chunkNonce(prefix16: Uint8Array, chunkIndex: number | bigint): Uint8Array {
  assertArg(prefix16.length === SIZES.noncePrefix, `nonce 前缀必须 ${SIZES.noncePrefix}B`);
  return concatBytes(prefix16, be64(chunkIndex));
}

/**
 * 块 AAD（docs 03 §6.3）：
 * "LFT1/chunk" ‖ package_id ‖ file_id ‖ BE64(i) ‖ byte(final)
 * package_id / file_id 取其规范文本形式的 UTF-8（package_id 为小写 UUIDv4）。
 * AAD 绑定块号与 final 标志 → 防截断/重排（docs 03 §2.2 T6）。
 */
export function chunkAad(
  packageId: string,
  fileId: string,
  chunkIndex: number | bigint,
  final: boolean,
): Uint8Array {
  return concatBytes(
    utf8ToBytes(INFO.chunk),
    utf8ToBytes(packageId),
    utf8ToBytes(fileId),
    be64(chunkIndex),
    new Uint8Array([final ? 1 : 0]),
  );
}

/** 清单 AAD（docs 03 §6.5）："LFT1/manifest" ‖ package_id ‖ account_tag(16B) */
export function manifestAad(packageId: string, accountTag16: Uint8Array): Uint8Array {
  assertArg(accountTag16.length === SIZES.accountTag, 'account_tag 必须 16B');
  return concatBytes(
    utf8ToBytes(INFO.manifest),
    utf8ToBytes(packageId),
    accountTag16,
  );
}

/** 文件密钥封装 AAD（docs 03 §4.1）："LFT1/file-key-wrap" ‖ package_id ‖ file_id */
export function fileKeyWrapAad(packageId: string, fileId: string): Uint8Array {
  return concatBytes(
    utf8ToBytes(INFO.fileKeyWrap),
    utf8ToBytes(packageId),
    utf8ToBytes(fileId),
  );
}

/**
 * keybag 中 MK 封装 AAD（docs 03 §6.4，注意无前缀字符串）：
 * aad = package_id ‖ account_tag
 */
export function keybagWrapAad(packageId: string, accountTag16: Uint8Array): Uint8Array {
  assertArg(accountTag16.length === SIZES.accountTag, 'account_tag 必须 16B');
  return concatBytes(utf8ToBytes(packageId), accountTag16);
}

/**
 * 本机账户库 MK 封装 AAD（docs 03 §3 域分隔全集 LFT1/account-vault）：
 * aad = "LFT1/account-vault" ‖ account_tag
 */
export function accountVaultAad(accountTag16: Uint8Array): Uint8Array {
  assertArg(accountTag16.length === SIZES.accountTag, 'account_tag 必须 16B');
  return concatBytes(utf8ToBytes(INFO.accountVault), accountTag16);
}

/**
 * 设备私钥 AEAD 封装 AAD（docs 03 §3 域分隔全集 LFT1/device-vault；
 * Electron 下优先 safeStorage（DPAPI），此域用于主口令方案/测试）。
 */
export const DEVICE_VAULT_AAD: Uint8Array = utf8ToBytes(INFO.deviceVault);
