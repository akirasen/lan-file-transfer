import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  randomBytes as nobleRandomBytes,
  utf8ToBytes,
} from '@noble/hashes/utils.js';
import { LftError } from './errors.ts';

export { bytesToHex, concatBytes, hexToBytes, utf8ToBytes };

/** CSPRNG 随机字节（源：crypto.getRandomValues） */
export function randomBytes(n: number): Uint8Array {
  return nobleRandomBytes(n);
}

/** 32B 随机密钥 */
export function randomKey32(): Uint8Array {
  return nobleRandomBytes(32);
}

/** 24B 随机 AEAD nonce（每次加密必须新生成，禁止复用） */
export function randomNonce24(): Uint8Array {
  return nobleRandomBytes(24);
}

/** 16B 随机盐 */
export function randomSalt16(): Uint8Array {
  return nobleRandomBytes(16);
}

/** 大端 64 位无符号整数编码（块号/序号等；docs 05 §4 所有整数大端） */
export function be64(n: bigint | number): Uint8Array {
  const v = typeof n === 'number' ? BigInt(n) : n;
  if (v < 0n || v >= 1n << 64n) throw new LftError('E_BAD_ARGS', `be64 越界: ${v}`);
  const out = new Uint8Array(8);
  let x = v;
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/** 大端 64 位无符号整数解码 */
export function be64Decode(b: Uint8Array, off = 0): bigint {
  if (b.length - off < 8) throw new LftError('E_BAD_ARGS', 'be64Decode: 长度不足');
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(b[off + i]!);
  return v;
}

/** 大端 32 位无符号整数编码 */
export function be32(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new LftError('E_BAD_ARGS', `be32 越界: ${n}`);
  }
  const out = new Uint8Array(4);
  out[0] = (n >>> 24) & 0xff;
  out[1] = (n >>> 16) & 0xff;
  out[2] = (n >>> 8) & 0xff;
  out[3] = n & 0xff;
  return out;
}

/** 大端 16 位无符号整数编码 */
export function be16(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new LftError('E_BAD_ARGS', `be16 越界: ${n}`);
  }
  const out = new Uint8Array(2);
  out[0] = (n >>> 8) & 0xff;
  out[1] = n & 0xff;
  return out;
}

/**
 * 定长比较（恒时）。长度不同直接 false（长度本身不构成秘密）。
 * 对应 docs 03 §7：指纹比对必须定长比较。
 */
export function timingSafeEqualU8(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** 定长比较（hex 字符串） */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqualU8(utf8ToBytes(a), utf8ToBytes(b));
}

/** 显式清零密钥材料（docs 03 §11 内存卫生） */
export function wipe(...arrays: (Uint8Array | undefined | null)[]): void {
  for (const a of arrays) {
    if (a) a.fill(0);
  }
}

/** b64 编码（无 padding 变体不使用，标准 padding） */
export function b64encode(b: Uint8Array): string {
  return Buffer.from(b).toString('base64');
}

/** b64 解码 */
export function b64decode(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, 'base64'));
}
