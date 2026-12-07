/**
 * 服务发现（docs/04 §2）：UDP 广播信标 + mDNS（best-effort）+ 子网单播扫描（AP 隔离兜底）。
 * 信标 JSON 单行：{"v":1,"proto":"lft-disc","id","name","port","ver","fp","pk"}，周期 3s ± 500ms，TTL 30s。
 *
 * 设计要点：
 * - 广播/组播在开启 AP 隔离（client isolation）的 WiFi（手机热点、公司访客网）会被丢弃，
 *   因此默认对 /24 子网做 UDP 单播扫描——单播通常不受隔离影响，是对端互相可见的最可靠通道。
 * - 收到对端信标且该地址是"新对端"时，立即回一发单播信标（握手式发现，手动添加立即生效）。
 * - allowSend=false（设置"允许被发现"=关）时只收不发：不下发任何 beacon（广播/组播/单播/扫描）。
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { randomInt } from 'node:crypto';

export interface PeerInfo {
  deviceId: string;
  name: string;
  ip: string;
  port: number;
  /** SPKI-SHA256 前 16 字节 hex（TXT fp） */
  fp: string;
  ver: string;
  seenAt: number;
  /** 设备 Ed25519 公钥 hex64（beacon pk；可能为空——旧版本信标） */
  pk: string;
}

export interface DiscoveryOptions {
  ownDeviceId: string;
  ownName: string;
  ownPort: number;
  ownFp: string;
  /** 本机设备公钥 hex64（beacon pk 字段，供对端直接登记完整指纹钉扎材料） */
  ownPk?: string;
  version: string;
  udpPort?: number;
  broadcastIntervalMs?: number;
  peerTtlMs?: number;
  enableMdns?: boolean;
  /** "允许被发现"=false 时不发送任何信标（只被动接收） */
  allowSend?: boolean;
  /** 子网单播扫描（默认 true；AP 隔离网络的主要发现手段） */
  scanSubnets?: boolean;
}

const DISC_PORT_DEFAULT = 45872;

/** 取本机所有非内部 IPv4 地址 */
export function localIpv4Addrs(): string[] {
  const out: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const it of list ?? []) {
      if (it.family === 'IPv4' && !it.internal) out.push(it.address);
    }
  }
  return out;
}

/** IPv4 → /24 内除自身外的全部地址（254 个）；非法输入返回空 */
export function subnetPeersOf(ip: string): string[] {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return [];
  const o = [m[1], m[2], m[3], m[4]].map((s) => Number(s));
  if (o.some((n) => n > 255) || o[3] === 0) return [];
  const out: string[] = [];
  for (let last = 1; last <= 254; last++) {
    if (last === o[3]) continue;
    out.push(`${o[0]}.${o[1]}.${o[2]}.${last}`);
  }
  return out;
}

export class DiscoveryService {
  private readonly udpPort: number;
  private readonly intervalMs: number;
  private readonly ttlMs: number;
  private readonly enableMdns: boolean;
  private readonly allowSend: boolean;
  private readonly scanSubnets: boolean;
  private socket: dgram.Socket | null = null;
  private beaconTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private scanCursor = 0;
  private scanList: string[] = [];
  private readonly peers = new Map<string, PeerInfo>();
  private mdnsStop: (() => void) | null = null;
  private listeners: Array<(p: PeerInfo) => void> = [];
  private readonly ownId: string;

  private readonly opts: DiscoveryOptions;

  constructor(opts: DiscoveryOptions) {
    this.opts = opts;
    this.udpPort = opts.udpPort ?? DISC_PORT_DEFAULT;
    this.intervalMs = opts.broadcastIntervalMs ?? 3000;
    this.ttlMs = opts.peerTtlMs ?? 30_000;
    this.enableMdns = opts.enableMdns ?? true;
    this.allowSend = opts.allowSend ?? true;
    this.scanSubnets = opts.scanSubnets ?? true;
    this.ownId = opts.ownDeviceId;
  }

  onPeer(cb: (p: PeerInfo) => void): void {
    this.listeners.push(cb);
  }

  start(): void {
    this.startUdp();
    if (this.enableMdns && this.allowSend) this.startMdns();
    this.sweepTimer = setInterval(() => this.sweep(), Math.min(5_000, this.ttlMs));
    if (this.allowSend && this.scanSubnets) this.startSubnetScan();
  }

  stop(): void {
    if (this.beaconTimer) clearTimeout(this.beaconTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.mdnsStop?.();
    this.socket?.close();
    this.socket = null;
    this.beaconTimer = null;
    this.sweepTimer = null;
    this.scanTimer = null;
    this.mdnsStop = null;
  }

  /** 当前已知对端（已按 TTL 清扫） */
  listPeers(): PeerInfo[] {
    this.sweep();
    return [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 单播信标到指定地址（手动添加 / 跨网段兜底） */
  sendBeaconTo(ip: string, port: number): void {
    if (!this.allowSend) return;
    const sock = this.socket ?? this.createSocket(null);
    if (!sock) return;
    sock.send(this.beaconPayload(), port, ip);
  }

  /** 手动添加：发探测信标；对方回单播后 upsert（见 onMessage 应答逻辑） */
  probe(ip: string, port = DISC_PORT_DEFAULT): void {
    this.sendBeaconTo(ip, port);
  }

  private beaconPayload(): Buffer {
    return Buffer.from(
      JSON.stringify({
        v: 1,
        proto: 'lft-disc',
        id: this.opts.ownDeviceId,
        name: this.opts.ownName,
        port: this.opts.ownPort,
        ver: this.opts.version,
        fp: this.opts.ownFp,
        pk: this.opts.ownPk ?? '',
      }),
    );
  }

  private createSocket(onMessage: ((msg: Buffer, rinfo: dgram.RemoteInfo) => void) | null): dgram.Socket | null {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => {
        /* 广播不可用不致命（如无默认路由），信标降级为单播 */
      });
      if (onMessage) sock.on('message', onMessage);
      sock.bind(this.udpPort, () => {
        try {
          sock.setBroadcast(true);
        } catch {
          /* ignore */
        }
      });
      return sock;
    } catch {
      return null;
    }
  }

  private startUdp(): void {
    this.socket = this.createSocket((msg, rinfo) => {
      try {
        const obj = JSON.parse(msg.toString('utf8')) as Record<string, unknown>;
        if (obj['proto'] !== 'lft-disc' || obj['v'] !== 1) return;
        const id = String(obj['id'] ?? '');
        if (!id || id === this.ownId) return;
        this.upsert({
          deviceId: id,
          name: String(obj['name'] ?? ''),
          ip: rinfo.address,
          port: Number(obj['port'] ?? 45871),
          fp: String(obj['fp'] ?? ''),
          ver: String(obj['ver'] ?? ''),
          pk: String(obj['pk'] ?? ''),
          seenAt: Date.now(),
        });
        // 握手式发现：新对端（或地址变化）时回一发单播，让"手动添加/子网扫描"立即双向可见
        if (this.allowSend) {
          const prev = this.peers.get(id);
          const isNew = !prev || prev.ip !== rinfo.address;
          if (isNew) this.socket?.send(this.beaconPayload(), rinfo.port, rinfo.address);
        }
      } catch {
        /* 非 JSON/坏包 → 忽略 */
      }
    });
    const schedule = (): void => {
      // 周期 3s ± 500ms 随机抖动
      const delay = this.intervalMs + randomInt(-500, 501);
      this.beaconTimer = setTimeout(() => {
        if (this.allowSend) {
          this.socket?.send(this.beaconPayload(), this.udpPort, '255.255.255.255');
          // 对已见对端保持单播心跳（穿透 AP 隔离）
          for (const p of this.peers.values()) {
            if (p.ip) this.socket?.send(this.beaconPayload(), this.udpPort, p.ip);
          }
        }
        schedule();
      }, Math.max(500, delay));
    };
    schedule();
  }

  /** 子网单播扫描：对每个 /24 网段轮流探测（每轮 ≤64 包，限速避免突发） */
  private startSubnetScan(): void {
    const ips = localIpv4Addrs();
    this.scanList = [];
    for (const ip of ips) {
      for (const peer of subnetPeersOf(ip)) this.scanList.push(peer);
    }
    if (this.scanList.length === 0) return;
    this.scanTimer = setInterval(() => {
      if (!this.allowSend || !this.socket) return;
      const BATCH = 64;
      for (let i = 0; i < BATCH && this.scanList.length > 0; i++) {
        const target = this.scanList[this.scanCursor % this.scanList.length];
        this.scanCursor++;
        this.socket.send(this.beaconPayload(), this.udpPort, target);
      }
    }, 4_000);
  }

  /** mDNS（docs/04 §2.1）：bonjour-service，发布 _lft._tcp 并浏览；失败静默降级 */
  private startMdns(): void {
    void (async (): Promise<void> => {
      try {
        const { Bonjour } = await import('bonjour-service');
        const bonjour = new Bonjour();
        const shortId = this.opts.ownDeviceId.slice(0, 8);
        const service = bonjour.publish({
          name: `${this.opts.ownName}.${shortId}`,
          type: 'lft',
          port: this.opts.ownPort,
          txt: {
            v: '1',
            id: this.opts.ownDeviceId,
            name: this.opts.ownName,
            ver: this.opts.version,
            proto: 'lft/1',
            fp: this.opts.ownFp.slice(0, 32),
            pk: this.opts.ownPk ?? '',
          },
        });
        service.on('error', () => {
          /* 多播不可用 → 依赖 UDP 兜底 */
        });
        const browser = bonjour.find({ type: 'lft' }, (svc: { name: string; port?: number; addresses?: string[]; txt?: Record<string, string> }) => {
          const txt = (svc.txt ?? {}) as Record<string, string>;
          if (txt['proto'] !== 'lft/1' || !txt['id'] || txt['id'] === this.ownId) return;
          this.upsert({
            deviceId: txt['id'],
            name: txt['name'] ?? svc.name,
            ip: svc.addresses?.[0] ?? '',
            port: svc.port ?? 0,
            fp: txt['fp'] ?? '',
            ver: txt['ver'] ?? '',
            pk: txt['pk'] ?? '',
            seenAt: Date.now(),
          });
        });
        this.mdnsStop = () => {
          try {
            browser.stop();
            service.stop();
            bonjour.destroy();
          } catch {
            /* ignore */
          }
        };
      } catch {
        this.mdnsStop = null;
      }
    })();
  }

  private upsert(p: PeerInfo): void {
    const prev = this.peers.get(p.deviceId);
    const merged: PeerInfo = {
      ...p,
      ip: p.ip || prev?.ip || '',
      fp: p.fp || prev?.fp || '',
      pk: p.pk || prev?.pk || '',
      seenAt: Date.now(),
    };
    this.peers.set(p.deviceId, merged);
    for (const cb of this.listeners) cb(merged);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, p] of this.peers) {
      if (now - p.seenAt > this.ttlMs) this.peers.delete(id);
    }
  }
}
