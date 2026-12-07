/**
 * 对端设备缓存（docs 05 §2 peers 表）：
 * 自动发现（UDP/mDNS/子网扫描）与手动添加的对端都落库，跨重启保留，
 * 列表合并"在线（实时发现）+ 最近可见（历史缓存）"，解决 AP 隔离/广播被拦时找不到设备的问题。
 */
import type { Db } from './db.ts';

export interface KnownPeer {
  deviceId: string;
  name: string;
  /** hex64；自动发现阶段可能是 SPKI 前 32 hex 前缀，完整指纹在 TLS 握手成功后回填 */
  spkiSha256: string;
  trust: 'paired' | 'manual' | 'revoked';
  lastSeenAt: string | null;
  /** 发现来源记录的传输地址（最近一次 beacon） */
  ip: string;
  port: number;
}

function rowToPeer(row: Record<string, unknown>): KnownPeer {
  return {
    deviceId: String(row['device_id'] ?? ''),
    name: String(row['device_name'] ?? ''),
    spkiSha256: String(row['spki_sha256'] ?? ''),
    trust: (String(row['trust'] ?? 'paired') as KnownPeer['trust']),
    lastSeenAt: row['last_seen_at'] == null ? null : String(row['last_seen_at']),
    ip: String(row['ip'] ?? ''),
    port: Number(row['port'] ?? 0),
  };
}

export function upsertPeerSeen(
  db: Db,
  p: { deviceId: string; name: string; spkiSha256: string; ip?: string; port?: number; trust?: KnownPeer['trust'] },
): void {
  if (!p.deviceId) return;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO peers (id, device_id, device_name, pk_dev, spki_sha256, trust, last_seen_at, ip, port, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       device_name = excluded.device_name,
       spki_sha256 = CASE WHEN length(excluded.spki_sha256) > length(peers.spki_sha256)
                          THEN excluded.spki_sha256 ELSE peers.spki_sha256 END,
       trust = CASE WHEN peers.trust = 'revoked' THEN 'revoked' ELSE excluded.trust END,
       last_seen_at = excluded.last_seen_at,
       ip = CASE WHEN excluded.ip != '' THEN excluded.ip ELSE peers.ip END,
       port = CASE WHEN excluded.port != 0 THEN excluded.port ELSE peers.port END`,
  ).run(
    p.deviceId,
    p.deviceId,
    p.name,
    p.deviceId, // pk_dev：beacon 场景以 device_id 兼任占位（非 NOT NULL 违例）；完整公钥随包头交换
    p.spkiSha256,
    p.trust ?? 'paired',
    now,
    p.ip ?? '',
    p.port ?? 0,
    now,
  );
}

/** 历史对端（按最近可见倒序） */
export function listKnownPeers(db: Db): KnownPeer[] {
  const rows = db
    .prepare('SELECT * FROM peers WHERE trust != ? ORDER BY last_seen_at DESC')
    .all('revoked') as Array<Record<string, unknown>>;
  return rows.map(rowToPeer);
}

/** 清空"最近可见"历史对端（撤销 trust='revoked' 的记录保留——那是显式安全操作） */
export function clearKnownPeers(db: Db): number {
  const res = db.prepare("DELETE FROM peers WHERE trust != 'revoked'").run();
  return Number(res.changes);
}
