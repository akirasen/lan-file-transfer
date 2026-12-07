import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  authProofMsg,
  deriveKAuth,
  ed25519Keypair,
  ed25519Sign,
  ed25519Verify,
  fingerprintDisplay,
  fingerprintHex,
  hmacSha256,
  hkdfSha256,
  sha256_256,
  x25519Keypair,
  x25519Shared,
} from '../src/keys.ts';
import { hexToBytes, utf8ToBytes } from '../src/bytes.ts';
import { SIZES } from '../src/constants.ts';

test('Ed25519：签名/验签往返 + 公私钥长度（docs 03 §3）', () => {
  const kp = ed25519Keypair();
  assert.equal(kp.seed.length, SIZES.ed25519Seed);
  assert.equal(kp.pub.length, SIZES.ed25519Pub);
  const msg = utf8ToBytes('LFT1/header-测试签名');
  const sig = ed25519Sign(kp.seed, msg);
  assert.equal(sig.length, SIZES.ed25519Sig);
  assert.equal(ed25519Verify(kp.pub, msg, sig), true);
  assert.equal(ed25519Verify(kp.pub, utf8ToBytes('篡改'), sig), false);
  assert.equal(ed25519Verify(kp.pub, msg, sig.slice().fill(0)), false);
});

test('Ed25519：确定性种子恢复同一公钥', () => {
  const seed = hexToBytes('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb');
  const kp = ed25519Keypair(seed);
  // RFC 8032 §7.2 TEST 1（SHA-abc 测试向量）公钥
  assert.equal(Buffer.from(kp.pub).toString('hex'), '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c');
});

test('X25519：双方 ECDH 得到相同共享秘密（RFC 7748 §6.1 向量）', () => {
  const aliceSk = hexToBytes('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const bobSk = hexToBytes('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
  const alice = x25519Keypair(aliceSk);
  const bob = x25519Keypair(bobSk);
  // RFC 7748 §6.1 公钥
  assert.equal(
    Buffer.from(alice.pk).toString('hex'),
    '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a',
  );
  assert.equal(
    Buffer.from(bob.pk).toString('hex'),
    'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f',
  );
  const s1 = x25519Shared(alice.sk, bob.pk);
  const s2 = x25519Shared(bob.sk, alice.pk);
  assert.deepEqual(s1, s2);
  assert.equal(
    Buffer.from(s1).toString('hex'),
    '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
  );
});

test('HKDF：RFC 5869 Test Case 1（SHA-256）', () => {
  const ikm = hexToBytes('0b'.repeat(22));
  const salt = hexToBytes('000102030405060708090a0b0c');
  const info = hexToBytes('f0f1f2f3f4f5f6f7f8f9');
  const okm = hkdfSha256(ikm, salt, info, 42);
  assert.equal(
    Buffer.from(okm).toString('hex'),
    '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
  );
});

/** docs 03 §13 hkdf_domain：同 IKM 不同 info 输出必须不同 */
test('hkdf_domain：不同 info 域分隔生效（docs 03 §13）', () => {
  const ikm = new Uint8Array(32).fill(7);
  const salt = hexToBytes('aabbccdd');
  const k1 = hkdfSha256(ikm, salt, utf8ToBytes('LFT1/manifest-key'), 32);
  const k2 = hkdfSha256(ikm, salt, utf8ToBytes('LFT1/auth'), 32);
  const k3 = hkdfSha256(ikm, hexToBytes('aabbccde'), utf8ToBytes('LFT1/manifest-key'), 32);
  assert.notDeepEqual(k1, k2);
  assert.notDeepEqual(k1, k3);
  assert.equal(k1.length, 32);
});

test('K_auth 派生与认证证明（docs 03 §8.1）', () => {
  const c = x25519Keypair();
  const s = x25519Keypair();
  const sessionId = hexToBytes('00112233445566778899aabbccddeeff');
  const helloJcs = '{"device_id":"a","eph_pub_c":"x","nonce_c":"y","session_id":"z","v":1}';
  const challengeJcs = '{"eph_pub_s":"p","nonce_s":"q","spki_sha256_s":"r"}';
  // 客户端视角：自己的 ECDH 半 + 服务端给的半
  const kAuthC = deriveKAuth(x25519Shared(c.sk, s.pk), x25519Shared(s.sk, c.pk), sessionId, helloJcs, challengeJcs);
  const kAuthS = deriveKAuth(x25519Shared(s.sk, c.pk), x25519Shared(c.sk, s.pk), sessionId, helloJcs, challengeJcs);
  assert.deepEqual(kAuthC, kAuthS); // 双方派生一致
  // AUTH_C：HMAC(K_auth, "LFT1/auth-proof"‖"C"‖session_id‖nonce_s‖nonce_c)
  const nonceC = new Uint8Array(32).fill(0x0c);
  const nonceS = new Uint8Array(32).fill(0x0d);
  const proofC = hmacSha256(kAuthC, authProofMsg('C', sessionId, nonceS, nonceC));
  const proofS = hmacSha256(kAuthS, authProofMsg('S', sessionId, nonceC, nonceS));
  assert.equal(proofC.length, 32);
  assert.equal(proofS.length, 32);
  assert.notDeepEqual(proofC, proofS); // 角色与 nonce 顺序不同 → 证明不同
});

test('设备指纹：SHA-256 展示格式稳定（docs 03 §7/§9）', () => {
  const kp = ed25519Keypair(hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'));
  const fp = fingerprintHex(kp.pub);
  assert.equal(fp.length, 64);
  const disp = fingerprintDisplay(kp.pub);
  assert.match(disp, /^LFT1-[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
  assert.equal(disp, fingerprintDisplay(kp.pub));
  assert.equal(sha256_256(utf8ToBytes('abc')).length, 32);
});
