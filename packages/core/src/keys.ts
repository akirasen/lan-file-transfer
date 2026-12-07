import { blake3 } from '@noble/hashes/blake3.js';
import { hmac } from '@noble/hashes/hmac.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { bytesToHex, concatBytes, randomBytes, timingSafeEqualU8, wipe } from './bytes.ts';
import { SIZES } from './constants.ts';
import { assertArg } from './errors.ts';

export {
  randomBytes,
  wipe,
  bytesToHex,
  randomKey32,
  randomNonce24,
  randomSalt16,
} from './bytes.ts';

// ———— 摘要 ————

/** BLAKE3-256（包/文件摘要、account_tag、日志链） */
export function blake3_256(data: Uint8Array, dkLen = SIZES.digest): Uint8Array {
  return blake3(data, { dkLen });
}

/** SHA-256（K_auth info 内的消息摘要、SPKI 指纹） */
export function sha256_256(data: Uint8Array): Uint8Array {
  return sha256(data);
}

/**
 * HKDF-SHA256（docs 03 §3：每次派生使用不同 info）。
 * salt 允许为空（按 RFC 5869 置全零 32B）。
 */
export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array | undefined,
  info: Uint8Array,
  dkLen: number = SIZES.key,
): Uint8Array {
  assertArg(dkLen >= 1 && dkLen <= 8160, 'HKDF 输出长度不合法');
  // noble v2 签名：hkdf(hash, ikm, salt, info, length)
  return hkdf(sha256, ikm, salt, info, dkLen);
}

// ———— 设备身份（Ed25519）———

export interface Ed25519Keypair {
  /** 32B 私钥种子 */
  seed: Uint8Array;
  /** 32B 公钥 */
  pub: Uint8Array;
}

export function ed25519Keypair(seed?: Uint8Array): Ed25519Keypair {
  if (seed === undefined) {
    const kp = ed25519.keygen();
    // keygen() 返回的 secretKey 即 32B 种子（v2 API）
    return { seed: kp.secretKey, pub: kp.publicKey };
  }
  assertArg(seed.length === SIZES.ed25519Seed, 'Ed25519 种子必须 32B');
  return { seed, pub: ed25519.getPublicKey(seed) };
}

export function ed25519Sign(seed: Uint8Array, msg: Uint8Array): Uint8Array {
  assertArg(seed.length === SIZES.ed25519Seed, 'Ed25519 种子必须 32B');
  return ed25519.sign(msg, seed);
}

/** 验签失败返回 false（不抛错，便于计入 E_INTEGRITY 流程） */
export function ed25519Verify(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (pub.length !== SIZES.ed25519Pub || sig.length !== SIZES.ed25519Sig) return false;
  try {
    return ed25519.verify(sig, msg, pub);
  } catch {
    return false;
  }
}

/**
 * 设备公钥指纹 = SHA-256(pub)[32B] 的 hex。
 * UI 展示时另行分组（M4/M6），传输比对用定长比较。
 */
export function fingerprintHex(pub: Uint8Array): string {
  assertArg(pub.length === SIZES.ed25519Pub, 'Ed25519 公钥必须 32B');
  return bytesToHex(sha256(pub));
}

/** 指纹展示分组："LFT1-AB12-CD34-EF56-GH78"（每 4 字符一组，前 20 hex） */
export function fingerprintDisplay(pub: Uint8Array): string {
  const hex = fingerprintHex(pub).slice(0, 20).toUpperCase();
  const groups = hex.match(/.{4}/g) ?? [];
  return 'LFT1-' + groups.join('-');
}

// ———— 握手临时密钥（X25519）———

export interface X25519Keypair {
  sk: Uint8Array;
  pk: Uint8Array;
}

export function x25519Keypair(sk?: Uint8Array): X25519Keypair {
  if (sk === undefined) {
    const kp = x25519.keygen();
    return { sk: kp.secretKey, pk: kp.publicKey };
  }
  assertArg(sk.length === SIZES.key, 'X25519 私钥必须 32B');
  return { sk, pk: x25519.getPublicKey(sk) };
}

/** ECDH 共享秘密（32B） */
export function x25519Shared(sk: Uint8Array, peerPk: Uint8Array): Uint8Array {
  assertArg(sk.length === SIZES.key && peerPk.length === SIZES.key, 'X25519 密钥必须 32B');
  return x25519.getSharedSecret(sk, peerPk);
}

/**
 * K_auth 派生（docs 03 §8.1）：
 * ikm  = X25519(eph_sk_c, eph_pub_s) ‖ X25519(eph_sk_s, eph_pub_c)   —— 双方各算一半拼接
 * salt = session_id(16B)
 * info = "LFT1/auth" ‖ SHA256(JCS(HELLO) ‖ JCS(CHALLENGE))
 */
export function deriveKAuth(
  ecdhHalfOwn: Uint8Array,
  ecdhHalfPeer: Uint8Array,
  sessionId: Uint8Array,
  helloJcs: string,
  challengeJcs: string,
): Uint8Array {
  assertArg(ecdhHalfOwn.length === SIZES.key, 'ECDH 输出必须 32B');
  assertArg(ecdhHalfPeer.length === SIZES.key, 'ECDH 输出必须 32B');
  assertArg(sessionId.length === SIZES.session, 'session_id 必须 16B');
  const ikm = concatBytes(ecdhHalfOwn, ecdhHalfPeer);
  const salt = sessionId;
  const info = concatBytes(
    utf8ToBytes('LFT1/auth'),
    sha256(concatBytes(utf8ToBytes(helloJcs), utf8ToBytes(challengeJcs))),
  );
  return hkdfSha256(ikm, salt, info, SIZES.key);
}

/** 认证证明 HMAC 消息（docs 03 §8.1；role 为 "C" 或 "S"） */
export function authProofMsg(
  role: 'C' | 'S',
  sessionId: Uint8Array,
  noncePeer: Uint8Array,
  nonceOwn: Uint8Array,
): Uint8Array {
  return concatBytes(
    utf8ToBytes('LFT1/auth-proof'),
    utf8ToBytes(role),
    sessionId,
    noncePeer,
    nonceOwn,
  );
}

/** HMAC-SHA256（K_auth 证明用） */
export function hmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array {
  return hmac(sha256, key, msg);
}

/** 恒时比较两个 32B 密钥材料 */
export function keysEqual(a: Uint8Array, b: Uint8Array): boolean {
  return timingSafeEqualU8(a, b);
}
