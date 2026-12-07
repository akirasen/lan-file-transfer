import { utf8ToBytes } from '@noble/hashes/utils.js';
import { fileKeyWrapAad, manifestAad, open, randomNonce24, seal } from './aead.ts';
import { b64decode, b64encode } from './bytes.ts';
import { SIZES } from './constants.ts';
import { assertArg } from './errors.ts';
import { hkdfSha256, randomKey32, wipe } from './keys.ts';
import { jcs } from './jcs.ts';

/**
 * 每账户清单密钥 PK_acct（docs 03 §4.1）：
 * PK = HKDF-SHA256(ikm=MK, salt=package_id, info="LFT1/manifest-key", 32B)
 * salt 取 package_id 规范文本（小写 UUIDv4）的 UTF-8。
 */
export function deriveManifestKey(mk32: Uint8Array, packageId: string): Uint8Array {
  assertArg(mk32.length === SIZES.key, 'MK 必须 32B');
  return hkdfSha256(mk32, utf8ToBytes(packageId), utf8ToBytes('LFT1/manifest-key'), SIZES.key);
}

// ————————————————————————————————————————————————————————————
// 清单对象（docs 03 §6.5 manifest JSON；按账户一份，含文件名/路径等敏感信息）
// ————————————————————————————————————————————————————————————

/** 清单内单个文件条目 */
export interface ManifestItem {
  file_id: string;
  name: string;
  rel_path: string;
  size: number;
  mtime: string; // ISO8601 带时区
  digest: string; // "blake3:<hex>" 明文文件摘要（可校验、不泄露内容）
  chunk_count: number;
  nonce_prefix: string; // b64(16B)
  wrapped_fek: string; // b64(48B)
  fek_nonce: string; // b64(24B)
}

/** 每账户清单对象 */
export interface ManifestObj {
  v: number;
  package_id: string;
  header_digest: string; // "blake3:<hex>"
  account: string;
  sender: { name: string; org: string };
  note?: string;
  created_at: string;
  items: ManifestItem[];
}

/**
 * 封装清单（docs 03 §6.5）：
 * plain = JCS(manifest_obj)
 * ct    = AEAD_Seal(PK, manifest_nonce(24), plain, aad = "LFT1/manifest"‖package_id‖account_tag)
 * 返回 { nonce, sealed }；nonce 由调用方随槽表持久化。
 */
export function sealManifest(
  pk: Uint8Array,
  manifest: ManifestObj,
  packageId: string,
  accountTag16: Uint8Array,
  nonce?: Uint8Array,
): { nonce: Uint8Array; sealed: Uint8Array } {
  assertArg(pk.length === SIZES.key, '清单密钥必须 32B');
  const n = nonce ?? randomNonce24();
  assertArg(n.length === SIZES.nonce, 'manifest nonce 必须 24B');
  const plain = utf8ToBytes(jcs(manifest));
  const sealed = seal(pk, n, plain, manifestAad(packageId, accountTag16));
  return { nonce: n, sealed };
}

/** 解封清单。账户不匹配/被篡改统一 E_DECRYPT（认领隔离的密码学保证）。 */
export function openManifest(
  pk: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
  packageId: string,
  accountTag16: Uint8Array,
): ManifestObj {
  const plain = open(pk, nonce, sealed, manifestAad(packageId, accountTag16));
  const obj = JSON.parse(new TextDecoder().decode(plain)) as ManifestObj;
  assertArg(obj && typeof obj === 'object', 'manifest 结构非法');
  return obj;
}

// ————————————————————————————————————————————————————————————
// 文件密钥 FEK 封装（docs 03 §4.1）
// ————————————————————————————————————————————————————————————

export interface WrappedFek {
  fekNonce: Uint8Array; // 24B
  wrappedFek: Uint8Array; // 48B（32B ct + 16B tag）
}

/**
 * 生成新文件密钥并封装：
 * FEK = 32B 随机；wrapped_fek = AEAD(PK, fek_nonce, FEK, aad="LFT1/file-key-wrap"‖package_id‖file_id)
 */
export function wrapNewFek(pk: Uint8Array, packageId: string, fileId: string): { fek: Uint8Array; wrapped: WrappedFek } {
  const fek = randomKey32();
  const fekNonce = randomNonce24();
  const wrappedFek = seal(pk, fekNonce, fek, fileKeyWrapAad(packageId, fileId));
  assertArg(wrappedFek.length === 48, 'wrapped_fek 必须 48B');
  return { fek, wrapped: { fekNonce, wrappedFek } };
}

/** 解封 FEK。 */
export function openFek(
  pk: Uint8Array,
  fekNonce: Uint8Array,
  wrappedFek48: Uint8Array,
  packageId: string,
  fileId: string,
): Uint8Array {
  assertArg(fekNonce.length === SIZES.nonce, 'fek_nonce 必须 24B');
  assertArg(wrappedFek48.length === 48, 'wrapped_fek 必须 48B');
  return open(pk, fekNonce, wrappedFek48, fileKeyWrapAad(packageId, fileId));
}

/**
 * 用既有 FEK 为指定账户再封一份（docs 03 §4.3：FEK 每文件一份、数据区只加密一次；
 * 每账户清单内各持一份用该账户 PK 封装的 wrapped_fek）。
 */
export function wrapExistingFek(
  pk: Uint8Array,
  packageId: string,
  fileId: string,
  fek: Uint8Array,
): WrappedFek {
  assertArg(pk.length === SIZES.key, '清单密钥必须 32B');
  assertArg(fek.length === SIZES.key, 'FEK 必须 32B');
  const fekNonce = randomNonce24();
  const wrappedFek = seal(pk, fekNonce, fek, fileKeyWrapAad(packageId, fileId));
  assertArg(wrappedFek.length === 48, 'wrapped_fek 必须 48B');
  return { fekNonce, wrappedFek };
}

/** ManifestItem 与 base64 传输格式互转 */
export function wrappedFekToB64(w: WrappedFek): { fek_nonce: string; wrapped_fek: string } {
  return { fek_nonce: b64encode(w.fekNonce), wrapped_fek: b64encode(w.wrappedFek) };
}

export function wrappedFekFromB64(item: Pick<ManifestItem, 'fek_nonce' | 'wrapped_fek'>): WrappedFek {
  return { fekNonce: b64decode(item.fek_nonce), wrappedFek: b64decode(item.wrapped_fek) };
}
