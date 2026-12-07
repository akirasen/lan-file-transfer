/**
 * 设备证书（docs/03 §7 的实现偏离，见 docs/10-勘误）：TLS 层使用 RSA-2048 自签 X.509。
 *
 * 偏离原因（M7 实测）：Electron 32 的 BoringSSL TLS 客户端不支持 Ed25519 证书签名算法
 * （握手即报 NO_COMMON_SIGNATURE_ALGORITHMS / alert 40），而 RSA-2048/SHA-256 全平台兼容。
 * 设备身份（docs/03 §4）与包签名仍是 Ed25519，本证书仅用于 TLS 会话。
 *
 * 偏离点二：证书不再由设备种子确定性派生（RSA 密钥无法从种子推导），改为生成一次后
 * 与私钥一同持久化（cert_pem 明文 + 私钥经 SecretBox 封装），效果等同"同一设备同一证书"。
 *
 * SPKI-SHA256 仍即设备指纹（钉扎键，docs/04 §2.1 TXT fp / CHALLENGE.spki_sha256）。
 */
// reflect-metadata 必须最先引入：@peculiar/x509 依赖 tsyringe，
// tsyringe 在模块加载时检查 Reflect.getMetadata（Node/Electron 默认无此能力）。
import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { X509Certificate } from 'node:crypto';
import { sha256_256 } from '@lft/core';

// Electron 主进程（Node 20+）的 globalThis.crypto 即 WebCrypto；
// DOM lib 下与 @peculiar/x509 的 Crypto 类型一致。
x509.cryptoProvider.set(globalThis.crypto);

function derPem(der: Uint8Array, label: string): string {
  const b64 = Buffer.from(der).toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export interface DeviceCert {
  certPem: string;
  keyPem: string;
  /** SPKI DER（用于指纹计算与 CHALLENGE 比对） */
  spkiDer: Uint8Array;
  /** SPKI-SHA256 hex64（设备指纹） */
  spkiSha256: string;
}

/**
 * 生成 RSA-2048 自签设备证书（每次调用生成新密钥对，约 50–300ms）。
 * 长期设备请使用 ensureDeviceCert 持久化复用（见 store 层）。
 */
export async function generateDeviceCert(commonName: string): Promise<DeviceCert> {
  const subtle = globalThis.crypto.subtle;
  const keys = await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: 'SHA-256',
    },
    true, // extractable：@peculiar/x509 生成证书时要导出公钥 SPKI；私钥亦需导出持久化
    ['sign', 'verify'],
  );
  const serial = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: Buffer.from(serial).toString('hex'),
    name: `CN=${commonName}, O=LFT`,
    notBefore: new Date(now - 24 * 3600 * 1000),
    notAfter: new Date(now + 10 * 365 * 24 * 3600 * 1000),
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1'], true), // serverAuth
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment,
        true,
      ),
    ],
  });
  const spkiDer = new Uint8Array(await subtle.exportKey('spki', keys.publicKey));
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', keys.privateKey));
  return {
    certPem: cert.toString('pem'),
    keyPem: derPem(pkcs8, 'PRIVATE KEY'),
    spkiDer,
    spkiSha256: Buffer.from(sha256_256(spkiDer)).toString('hex'),
  };
}

/** 从对端证书 DER 提取 SPKI-SHA256（客户端钉扎校验，docs/04 §5.1） */
export function spkiSha256FromCertDer(der: Uint8Array): string {
  const cert = new X509Certificate(Buffer.from(der));
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return Buffer.from(sha256_256(new Uint8Array(spki))).toString('hex');
}
