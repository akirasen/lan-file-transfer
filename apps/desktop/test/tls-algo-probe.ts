/**
 * Electron TLS 证书算法排查：分别用 Ed25519（peculiar）与 ECDSA P-256（node:crypto）
 * 建本地 TLS 1.3 服务器，观察 BoringSSL 客户端握手结果。
 */
import tls from 'node:tls';
import { generateKeyPairSync } from 'node:crypto';
import { generateDeviceCert } from '../src/main/net/certs.ts';

async function tryEd25519(): Promise<string> {
  const cert = await generateDeviceCert('TLS-ED');
  const server = tls.createServer({ key: cert.keyPem, cert: cert.certPem, minVersion: 'TLSv1.3' });
  server.on('tlsClientError', (e) => console.log('[ed] srv tlsClientError:', (e as Error).message));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  let msg: string;
  try {
    const sock = tls.connect({ host: '127.0.0.1', port, minVersion: 'TLSv1.3', rejectUnauthorized: false });
    await new Promise<void>((res, rej) => {
      sock.once('secureConnect', () => res());
      sock.once('error', (e) => rej(e));
      setTimeout(() => rej(new Error('timeout')), 5000);
    });
    msg = 'OK alpn=' + sock.alpnProtocol;
    sock.destroy();
  } catch (e) {
    msg = 'FAIL ' + (e as Error).message;
  }
  server.close();
  return msg;
}

async function tryEcdsa(): Promise<string> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPem = privateKey.export({ type: 'sec1', format: 'pem' }) as string;
  const certPem = await (async () => {
    // 用 peculiar 以 ECDSA P-256 自签（通过 importKey 导入 sec1 转的 pkcs8 太绕，直接用 X509CertificateGenerator）
    const x509 = await import('@peculiar/x509');
    x509.cryptoProvider.set(globalThis.crypto);
    const pkcs8 = new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer);
    const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }) as Buffer);
    const signKey = await globalThis.crypto.subtle.importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: '01',
      subject: 'CN=TLS-EC, O=LFT',
      issuer: 'CN=TLS-EC, O=LFT',
      notBefore: new Date(Date.now() - 86400e3),
      notAfter: new Date(Date.now() + 10 * 365 * 24 * 3600e3),
      publicKey: await globalThis.crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']),
      signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
      signingKey: signKey,
    });
    return cert.toString('pem');
  })();
  const server = tls.createServer({ key: keyPem, cert: certPem, minVersion: 'TLSv1.3' });
  server.on('tlsClientError', (e) => console.log('[ec] srv tlsClientError:', (e as Error).message));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  let msg: string;
  try {
    const sock = tls.connect({ host: '127.0.0.1', port, minVersion: 'TLSv1.3', rejectUnauthorized: false });
    await new Promise<void>((res, rej) => {
      sock.once('secureConnect', () => res());
      sock.once('error', (e) => rej(e));
      setTimeout(() => rej(new Error('timeout')), 5000);
    });
    msg = 'OK alpn=' + sock.alpnProtocol;
    sock.destroy();
  } catch (e) {
    msg = 'FAIL ' + (e as Error).message;
  }
  server.close();
  return msg;
}

async function main(): Promise<void> {
  const ed = await tryEd25519();
  console.log('[ed25519] ', ed);
  const ec = await tryEcdsa();
  console.log('[ecdsa256]', ec);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
