/**
 * 应用层握手与控制帧加密（docs/03 §8.1、docs/04 §3.3）。
 *
 * K_auth：见 core deriveKAuth（ikm = 两段 X25519 拼接，salt = session_id(16B)，
 *         info = "LFT1/auth" ‖ SHA256(JCS(HELLO)‖JCS(CHALLENGE))）。
 * AUTH 证明 = HMAC-SHA256(K_auth, authProofMsg(role, session_id, 对端 nonce, 本端 nonce))。
 * K_ctrl = HKDF-SHA256(K_auth, salt = 空, info = "LFT1/ctrl", 32B)
 *   （docs/04 §3.3 "HKDF(K_auth, info=\"LFT1/ctrl\")"；salt 文档未定 → 空 salt，域分隔由 info 承担）
 * 控制帧 nonce = 8B 随机前缀 ‖ 8B BE64 单调计数（每连接每方向独立，不回绕）。
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  authProofMsg,
  b64encode,
  b64decode,
  bytesToHex,
  concatBytes,
  deriveKAuth,
  hexToBytes,
  hkdfSha256,
  hmacSha256,
  jcs,
  keysEqual,
  randomBytes,
  utf8ToBytes,
  x25519Keypair,
  x25519Shared,
} from '@lft/core';

const INFO_CTRL = utf8ToBytes('LFT1/ctrl');
const EMPTY_SALT = new Uint8Array(0);

export function newSessionId(): string {
  return bytesToHex(randomBytes(16));
}

export function newNonce32(): Uint8Array {
  return randomBytes(32);
}

export function newEphemeral(seed?: Uint8Array): { seed: Uint8Array; pub: Uint8Array } {
  const kp = x25519Keypair(seed);
  return { seed: kp.sk, pub: kp.pk };
}

export interface HelloMsg {
  v: number;
  proto: string;
  session_id: string;
  device_id: string;
  device_name: string;
  eph_pub: string;
  nonce_c: string;
  role: 'sender';
}
export interface ChallengeMsg {
  v: number;
  proto: string;
  eph_pub: string;
  nonce_s: string;
  spki_sha256: string;
}
export interface AuthMsg {
  v: number;
  proto: string;
  proof: string;
}

export function buildHello(sessionId: string, deviceId: string, deviceName: string, ephPub: Uint8Array, nonceC: Uint8Array): HelloMsg {
  return {
    v: 1,
    proto: 'lft/1',
    session_id: sessionId,
    device_id: deviceId,
    device_name: deviceName.slice(0, 64),
    eph_pub: b64encode(ephPub),
    nonce_c: b64encode(nonceC),
    role: 'sender',
  };
}

export function buildChallenge(ephPub: Uint8Array, nonceS: Uint8Array, spkiSha256Hex: string): ChallengeMsg {
  return {
    v: 1,
    proto: 'lft/1',
    eph_pub: b64encode(ephPub),
    nonce_s: b64encode(nonceS),
    spki_sha256: spkiSha256Hex,
  };
}

export function buildAuth(proof: Uint8Array): AuthMsg {
  return { v: 1, proto: 'lft/1', proof: b64encode(proof) };
}

/** 消息 JCS 文本（发送前调用，双方重算一致） */
export function jcsOf(msg: HelloMsg | ChallengeMsg | AuthMsg): string {
  return jcs(msg);
}

export interface SessionKeys {
  sessionId: string;
  kAuth: Uint8Array;
  kCtrl: Uint8Array;
}

/** 双方各持：己方 eph 种子 + 对端 eph pub + 双方 nonce + 两段 JCS 消息文本 */
export function deriveSessionKeys(opts: {
  sessionId: string;
  ephSeed: Uint8Array;
  peerEphPub: Uint8Array;
  helloJcs: string;
  challengeJcs: string;
}): SessionKeys {
  const half = x25519Shared(opts.ephSeed, opts.peerEphPub);
  const kAuth = deriveKAuth(half, half, hexToBytes(opts.sessionId), opts.helloJcs, opts.challengeJcs);
  const kCtrl = hkdfSha256(kAuth, EMPTY_SALT, INFO_CTRL, 32);
  return { sessionId: opts.sessionId, kAuth, kCtrl };
}

/** HMAC 认证证明（32B）。C: ‖session‖nonce_s‖nonce_c；S: ‖session‖nonce_c‖nonce_s（对端 nonce 在前） */
export function authProof(kAuth: Uint8Array, role: 'C' | 'S', sessionId: string, nonceSelf: Uint8Array, noncePeer: Uint8Array): Uint8Array {
  return hmacSha256(kAuth, authProofMsg(role, hexToBytes(sessionId), noncePeer, nonceSelf));
}

/** 常时比较 32B 证明 */
export function proofsEqual(a: Uint8Array, b: Uint8Array): boolean {
  return keysEqual(a, b);
}

/**
 * 控制帧 AEAD（docs/04 §3.3）：XChaCha20-Poly1305，
 * nonce = 8B 随机前缀 + 8B BE64 计数（每方向独立，不回绕）。
 */
export class CtrlCipher {
  private counter = 0n;
  private readonly key: Uint8Array;

  constructor(key: Uint8Array) {
    this.key = key;
    if (key.length !== 32) throw new Error('K_ctrl 必须为 32B');
  }

  private nextNonce(): Uint8Array {
    if (this.counter >= 1n << 63n) throw new Error('控制帧计数器耗尽');
    const nonce = new Uint8Array(24);
    nonce.set(randomBytes(8), 0);
    const c = this.counter;
    for (let i = 0; i < 8; i++) nonce[16 + i] = Number((c >> BigInt((7 - i) * 8)) & 0xffn);
    this.counter += 1n;
    return nonce;
  }

  encrypt(plain: Uint8Array): Uint8Array {
    const nonce = this.nextNonce();
    return concatBytes(nonce, xchacha20poly1305(this.key, nonce).encrypt(plain));
  }

  decrypt(blob: Uint8Array): Uint8Array {
    if (blob.length < 24 + 16) throw new Error('控制帧密文过短');
    const nonce = blob.subarray(0, 24);
    const ct = blob.subarray(24);
    return xchacha20poly1305(this.key, nonce).decrypt(ct);
  }
}
