/**
 * SecretBox —— 设备私钥等机密材料的本地封装抽象（docs 03 §2.2 T7 / §4.1）。
 * - Electron 生产环境：safeStorageBox（DPAPI/Keychain，docs 03 §4.1 "SK_dev ──包装──► safeStorage"）
 * - 主口令方案/测试：aeadBox（AEAD 域 "LFT1/device-vault"，docs 03 §3）
 * 封装结果统一 b64 存 settings 'device.seed_enc'。
 */
import { LftError, open, seal, DEVICE_VAULT_AAD, randomNonce24, utf8ToBytes } from '@lft/core';

export interface SecretBox {
  /** 封装：返回不透明 blob（含版本标记） */
  seal(plain: Uint8Array): Uint8Array;
  /** 解封：失败抛 E_DECRYPT */
  open(blob: Uint8Array): Uint8Array;
}

/** Electron safeStorage 的结构类型（decryptString 返回 UTF-8 字符串） */
export interface SafeStorageLike {
  encryptString(plain: string | Buffer): Buffer;
  decryptString(encrypted: Buffer): string;
}

const AEAD_BLOB_MAGIC = utf8ToBytes('LFT1ENC1'); // 8B：aead 封装 blob 版本标记

/** AEAD 封装盒（key=32B）。blob = "LFT1ENC1" ‖ nonce(24) ‖ ct‖tag */
export function aeadBox(key32: Uint8Array): SecretBox {
  return {
    seal(plain) {
      const nonce = randomNonce24();
      const ct = seal(key32, nonce, plain, DEVICE_VAULT_AAD);
      const out = new Uint8Array(AEAD_BLOB_MAGIC.length + nonce.length + ct.length);
      out.set(AEAD_BLOB_MAGIC, 0);
      out.set(nonce, AEAD_BLOB_MAGIC.length);
      out.set(ct, AEAD_BLOB_MAGIC.length + nonce.length);
      return out;
    },
    open(blob) {
      if (blob.length <= AEAD_BLOB_MAGIC.length + 24 + 16 || !blobStartsWith(blob, AEAD_BLOB_MAGIC)) {
        throw new LftError('E_INTEGRITY', '机密 blob 格式不合法');
      }
      const nonce = blob.subarray(AEAD_BLOB_MAGIC.length, AEAD_BLOB_MAGIC.length + 24);
      const ct = blob.subarray(AEAD_BLOB_MAGIC.length + 24);
      return open(key32, nonce, ct, DEVICE_VAULT_AAD);
    },
  };
}

/**
 * safeStorage 封装盒（Electron main）。blob = "LFT1SAF1" ‖ safeStorage 输出。
 * decryptString 返回 UTF-8 字符串会破坏任意二进制 → 先 base64 再加密（docs 03 §4.1）。
 */
export function safeStorageBox(safeStorage: SafeStorageLike): SecretBox {
  const MAGIC = utf8ToBytes('LFT1SAF1');
  return {
    seal(plain) {
      const enc = safeStorage.encryptString(Buffer.from(plain).toString('base64'));
      const out = new Uint8Array(MAGIC.length + enc.length);
      out.set(MAGIC, 0);
      out.set(enc, MAGIC.length);
      return out;
    },
    open(blob) {
      if (!blobStartsWith(blob, MAGIC)) {
        throw new LftError('E_INTEGRITY', '机密 blob 格式不合法');
      }
      return new Uint8Array(Buffer.from(safeStorage.decryptString(Buffer.from(blob.subarray(MAGIC.length))), 'base64'));
    },
  };
}

function blobStartsWith(blob: Uint8Array, magic: Uint8Array): boolean {
  if (blob.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (blob[i] !== magic[i]) return false;
  return true;
}
