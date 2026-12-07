import { argon2id } from '@noble/hashes/argon2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { ARGON2, SIZES } from './constants.ts';
import { LftError, assertArg } from './errors.ts';

/** Argon2id 参数（keybag 中随盐存储，读侧必须校验上限） */
export interface Argon2Params {
  /** 内存 KiB */
  mKiB: number;
  /** 迭代次数 */
  t: number;
  /** 并行度 */
  p: number;
}

/** 默认档案（docs 03 §3）：m=65536 KiB, t=3, p=1, out=32B, v=0x13 */
export const DEFAULT_ARGON2_PARAMS: Argon2Params = {
  mKiB: ARGON2.mKiB,
  t: ARGON2.t,
  p: ARGON2.p,
};

/**
 * 读侧参数校验（docs 05 §4.3 读取校验）：
 * m ≤ 262144 KiB, t ≤ 10, p ≤ 4, kdf_ver == 0x13；否则 E_UNSUPPORTED（防恶意参数 DoS）。
 */
export function validateArgon2Params(params: Argon2Params): void {
  const { mKiB, t, p } = params;
  const ok =
    Number.isInteger(mKiB) &&
    Number.isInteger(t) &&
    Number.isInteger(p) &&
    mKiB >= 8 * p && // RFC 9106: m ≥ 8p
    mKiB <= ARGON2.maxMKiB &&
    t >= 1 &&
    t <= ARGON2.maxT &&
    p >= 1 &&
    p <= ARGON2.maxP;
  if (!ok) {
    throw new LftError(
      'E_UNSUPPORTED',
      `Argon2 参数超上限或不合法: m=${mKiB}, t=${t}, p=${p}`,
      'docs 05 §4.3',
    );
  }
}

/**
 * 口令派生 KEK（docs 03 §5.2）。
 * KEK = Argon2id(password, salt(16B), m, t, p, out=32B, v=0x13)
 *
 * password 以 UTF-8 编码；salt 必须 16B。参数来自 keybag（不可信输入，读侧校验）。
 */
export function deriveKek(
  password: string | Uint8Array,
  salt: Uint8Array,
  params: Argon2Params = DEFAULT_ARGON2_PARAMS,
): Uint8Array {
  assertArg(salt.length === SIZES.salt, `盐长必须 ${SIZES.salt}B`, `got ${salt.length}`);
  validateArgon2Params(params);
  const pwd = typeof password === 'string' ? utf8ToBytes(password) : password;
  try {
    return argon2id(pwd, salt, {
      t: params.t,
      m: params.mKiB,
      p: params.p,
      dkLen: ARGON2.outLen,
    });
  } catch (e) {
    if (e instanceof LftError) throw e;
    throw new LftError('E_BAD_ARGS', 'Argon2id 派生失败', String(e));
  }
}
