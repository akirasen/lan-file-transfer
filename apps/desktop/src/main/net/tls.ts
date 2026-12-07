/**
 * TLS 1.3 连接建立 + SPKI 指纹钉扎（docs/03 §7.2、docs/04 §5.1）。
 * 服务端用设备自签证书；客户端按指纹钉扎服务端，不依赖 CA。
 */
import tls, { TLSSocket } from 'node:tls';
import { LftError } from '@lft/core';
import { spkiSha256FromCertDer } from './certs.ts';

export const ALPN_PROTO = 'lft/1';

export interface ConnectOptions {
  host: string;
  port: number;
  /**
   * 期望的服务端 SPKI-SHA256：
   *  - hex64：完整钉扎（配对表/历史会话），全长常时比较；
   *  - hex32：发现广播缩略指纹（docs/04 §4 fp=16B），首次信任——用户在 UI
   *    显式选择该设备即信任背书，按前缀匹配（伪造需碰撞 SPKI 前 128bit，
   *    不可行）。匹配成功后以完整指纹继续会话校验。
   */
  pinnedSpkiSha256: string;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
}

export interface PinnedSocket {
  socket: TLSSocket;
  /** 实际校验通过的对端 SPKI-SHA256 */
  verifiedSpkiSha256: string;
}

/** 连接并钉扎：证书 SPKI 指纹不符 → E_UNTRUSTED 拒绝（docs 04 §5.1 客户端此刻已校验） */
export function connectPinned(opts: ConnectOptions): Promise<PinnedSocket> {
  return new Promise((resolve, reject) => {
    const fail = (err: Error): void => {
      socket.destroy();
      reject(err);
    };
    const socket = tls.connect({
      host: opts.host,
      port: opts.port,
      ALPNProtocols: [ALPN_PROTO],
      minVersion: 'TLSv1.3',
      rejectUnauthorized: false, // 自签：不用 CA，改用指纹钉扎
    });
    socket.setTimeout(opts.connectTimeoutMs ?? 10_000, () =>
      fail(new LftError('E_TIMEOUT', `连接超时: ${opts.host}:${opts.port} 无响应（可能被对方防火墙拦截，或对方未在运行）`)),
    );
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      socket.setTimeout(0);
      if (socket.alpnProtocol !== ALPN_PROTO) {
        return fail(new LftError('E_UNSUPPORTED', `ALPN 不符: '${socket.alpnProtocol}'`));
      }
      const der = socket.getPeerCertificate(true).raw;
      if (!der) return fail(new LftError('E_UNTRUSTED', '对端无证书'));
      const actual = spkiSha256FromCertDer(der);
      const pin = opts.pinnedSpkiSha256.toLowerCase();
      const actualL = actual.toLowerCase();
      // 完整指纹全长比较；缩略指纹（hex32，发现广播）按前缀匹配（首次信任，见 ConnectOptions 注释）
      const pinned = pin.length === 64 ? actualL === pin : pin.length === 32 && actualL.startsWith(pin);
      if (!pinned) {
        return fail(new LftError('E_UNTRUSTED', `指纹不符: 期望 ${opts.pinnedSpkiSha256}, 实际 ${actual}`));
      }
      socket.removeListener('error', fail);
      resolve({ socket, verifiedSpkiSha256: actual });
    });
  });
}
