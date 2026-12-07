import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { ed25519Keypair, sha256_256 } from '@lft/core';
import { randomKey32 } from '@lft/core';

x509.cryptoProvider.set(globalThis.crypto);

async function main(): Promise<void> {
  const seed = randomKey32();
  const kp = ed25519Keypair(seed);
  const pkcs8 = new Uint8Array(48);
  pkcs8.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20], 0);
  pkcs8.set(kp.seed, 16);
  const jwk = { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(kp.pub).toString('base64url'), d: Buffer.from(kp.seed).toString('base64url') };
  try {
    const signKey = await globalThis.crypto.subtle.importKey('jwk', jwk as unknown as JsonWebKey, { name: 'Ed25519' }, true, ['sign']);
    console.log('[jwk-import] OK');
    const spki = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00, ...kp.pub]);
    const pubKey = await globalThis.crypto.subtle.importKey('spki', spki, { name: 'Ed25519' }, true, ['verify']);
    console.log('[spki-import] OK');
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: '01',
      subject: 'CN=probe, O=LFT',
      issuer: 'CN=probe, O=LFT',
      notBefore: new Date(Date.now() - 86400e3),
      notAfter: new Date(Date.now() + 10 * 365 * 24 * 3600e3),
      publicKey: pubKey,
      signingAlgorithm: { name: 'Ed25519' },
      signingKey: signKey,
    });
    console.log('[cert] OK');
    // SHA-256 签名自测（排除 SHA-256 本身不可用）
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array([1, 2, 3]));
    console.log('[sha256-digest] OK len=' + digest.byteLength);
  } catch (e) {
    console.log('[probe] FAIL:', (e as Error).message);
  }
  process.exit(0);
}

main();
