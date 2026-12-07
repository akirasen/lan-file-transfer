/** 渲染进程类型与 IPC 访问层（密钥永不出主进程；渲染层只见结果形状） */
import type { LftApi, SendProgressEvent } from '../preload/index.ts';

declare global {
  interface Window {
    lft: LftApi;
  }
}

export const lft = window.lft;
export type { SendProgressEvent };

export interface AccountRow {
  id: string;
  account: string;
  displayName: string;
  org: string;
  status: 'active' | 'disabled';
  createdAt: string;
  updatedAt: string;
}

export interface PackageRecord {
  id: string;
  direction: 'sent' | 'received' | 'imported';
  headerDigest: string;
  senderDeviceId: string | null;
  senderDeviceName: string | null;
  recipientCount: number;
  fileCount: number;
  totalBytes: number;
  filePath: string;
  contentState: 'ready' | 'content_pending';
  createdAt: string;
}

export interface SendItem {
  absPath: string;
  relPath: string;
  name: string;
  size: number;
}

export interface PeerInfo {
  deviceId: string;
  name: string;
  ip: string;
  port: number;
  fp: string;
  ver: string;
  seenAt: number;
}

export interface UnlockResult {
  sessionId: string;
  packageId: string;
  sender: { deviceId: string; deviceName: string; name: string; org: string };
  note: string | null;
  fileCount: number;
  totalBytes: number;
  expiresAt: string;
}

export interface ManifestFile {
  file_id: string;
  name: string;
  rel_path: string;
  size: number;
  mtime: string;
  digest: string;
}

export interface ClaimedFile {
  fileId: string;
  name: string;
  relPath: string;
  size: number;
  digest: string;
  destPath: string | null;
  verified: boolean;
  error?: string;
}

export interface AuditEvent {
  seq: number;
  ts: string;
  actor: string;
  event: string;
  object: string;
  detail: Record<string, unknown>;
  entry_hash: string;
}

export interface LedgerFile {
  name: string;
  size: number;
}

export interface LedgerRecipient {
  account: string;
  displayName: string;
  org: string;
  note: string;
  state: string;
}

export interface LedgerEntry {
  packageId: string;
  direction: string;
  createdAt: string;
  senderName: string;
  senderOrg: string;
  senderDeviceName: string | null;
  totalBytes: number;
  filePath: string;
  jobState: string | null;
  files: LedgerFile[];
  recipients: LedgerRecipient[];
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function fmtTime(iso: string | number): string {
  const d = typeof iso === 'number' ? new Date(iso) : new Date(iso);
  return isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false });
}

/** 统一解包 IPC 结果；失败抛 Error（message 含错误码） */
export async function unwrap<T>(p: Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; detail?: string } }>): Promise<T> {
  const r = await p;
  if (r.ok) return r.data;
  const e = r.error;
  throw new Error(e.detail ? `${e.message}（${e.code}：${e.detail}）` : `${e.message}（${e.code}）`);
}
