/**
 * 收发记录（docs 05 §2.3 packages/package_files/package_recipients/transfer_jobs）。
 * A 端发送：recordPackageSent（建包即记，状态随传输更新）
 * B 端接收：recordPackageReceived（登记 .lftpack）+ 认领记录更新
 */
import { blake3, bytesToHex } from '@lft/core';
import type { ParsedPackage } from '@lft/core';
import { LftError } from '@lft/core';
import type { Db } from './db.ts';

/** header_digest（docs 05 §3）：blake3:<hex>，对包头区字节计算 */
function computeHeaderDigest(parsed: ParsedPackage): string {
  return 'blake3:' + bytesToHex(blake3(parsed.headerBytes));
}

export type ContentState = 'ready' | 'content_pending';
export type JobState =
  | 'DRAFT'
  | 'CONNECTING'
  | 'STREAMING'
  | 'PAUSED'
  | 'VERIFYING'
  | 'DONE'
  | 'FAILED'
  | 'CORRUPT'
  | 'CANCELLED';

export interface PackageRecord {
  id: string;
  direction: 'sent' | 'received' | 'imported';
  headerDigest: string;
  senderDeviceId: string | null;
  senderDeviceName: string | null;
  senderName: string;
  senderOrg: string;
  recipientCount: number;
  fileCount: number;
  totalBytes: number;
  filePath: string;
  contentState: ContentState;
  createdAt: string;
}

export interface RecordSentInput {
  packageId: string;
  parsed: ParsedPackage;
  filePath: string;
  totalBytes: number; // .lftpack 文件大小
  /** 发送者姓名/单位（审计台账用；A 端操作者输入） */
  senderName?: string;
  senderOrg?: string;
}

/** A 端：发送记录 + 每文件行 + 每接收账户行（文件名/相对路径明文存本机，日志层再掩码） */
export function recordPackageSent(db: Db, input: RecordSentInput): PackageRecord {
  const h = input.parsed.header;
  const now = new Date().toISOString();
  return db.transaction(() => {
    db.prepare(
      "INSERT INTO packages (id, direction, header_digest, sender_device_id, sender_device_name, sender_name, sender_org, recipient_count, file_count, total_bytes, file_path, content_state, created_at) " +
        "VALUES (?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)",
    ).run(
      input.packageId,
      computeHeaderDigest(input.parsed),
      h.sender.device_id,
      h.sender.device_name,
      input.senderName ?? '',
      input.senderOrg ?? '',
      h.recipient_count,
      h.files.length,
      input.totalBytes,
      input.filePath,
      now,
    );
    insertFileRows(db, input.packageId, input.parsed);
    return getPackage(db, input.packageId)!;
  })();
}

export interface RecordReceivedInput {
  parsed: ParsedPackage;
  filePath: string;
  totalBytes: number;
}

/** B 端：接收登记（认领成功前只有明文 header 信息） */
export function recordPackageReceived(db: Db, input: RecordReceivedInput): PackageRecord {
  const h = input.parsed.header;
  const now = new Date().toISOString();
  return db.transaction(() => {
    db.prepare(
      "INSERT OR IGNORE INTO packages (id, direction, header_digest, sender_device_id, sender_device_name, recipient_count, file_count, total_bytes, file_path, content_state, created_at) " +
        "VALUES (?, 'received', ?, ?, ?, ?, ?, ?, ?, 'ready', ?)",
    ).run(
      h.package_id,
      computeHeaderDigest(input.parsed),
      h.sender.device_id,
      h.sender.device_name,
      h.recipient_count,
      h.files.length,
      input.totalBytes,
      input.filePath,
      now,
    );
    const existing = db
      .prepare('SELECT id, direction FROM packages WHERE id = ?')
      .get(h.package_id) as { id: string; direction: string } | undefined;
    if (existing && existing.direction === 'imported') {
      db.prepare("UPDATE packages SET direction = 'received', file_path = ?, total_bytes = ? WHERE id = ?").run(
        input.filePath,
        input.totalBytes,
        h.package_id,
      );
    }
    insertFileRows(db, h.package_id, input.parsed);
    return getPackage(db, h.package_id)!;
  })();
}

function insertFileRows(db: Db, packageId: string, parsed: ParsedPackage): void {
  for (const file of parsed.header.files) {
    db.prepare(
      'INSERT OR IGNORE INTO package_files (package_id, file_id, name, rel_path, size, mtime, digest, chunk_count) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(packageId, file.file_id, file.file_id + '.bin', '', file.size, '', '', file.chunk_count);
  }
}

/**
 * 接收完成：把包文件路径从临时 .lftpart 更新为最终 .lftpack。
 * server 端 PUSH_END rename 之后必须调用——packages.file_path 是认领页读取包文件的依据，
 * 停留在 .lftpart 会导致“无法读取包文件”（v1.0.7 修复的真机缺陷）。
 */
export function setPackageFilePath(db: Db, packageId: string, filePath: string): void {
  db.prepare('UPDATE packages SET file_path = ? WHERE id = ?').run(filePath, packageId);
}

/** 认领成功后补记真实文件名/相对路径/摘要（来自已解密 manifest） */
export function fillClaimedFileMeta(
  db: Db,
  packageId: string,
  items: Array<{ file_id: string; name: string; rel_path: string; size: number; digest: string; chunk_count: number }>,
): void {
  db.transaction(() => {
    for (const it of items) {
      db.prepare(
        'UPDATE package_files SET name = ?, rel_path = ?, size = ?, digest = ?, chunk_count = ? ' +
          'WHERE package_id = ? AND file_id = ?',
      ).run(it.name, it.rel_path, it.size, it.digest, it.chunk_count, packageId, it.file_id);
    }
  })();
}

type Row = {
  id: string;
  direction: string;
  header_digest: string;
  sender_device_id: string | null;
  sender_device_name: string | null;
  sender_name: string | null;
  sender_org: string | null;
  recipient_count: number;
  file_count: number;
  total_bytes: number;
  file_path: string;
  content_state: string;
  created_at: string;
};

function rowToPackage(r: Row): PackageRecord {
  return {
    id: r.id,
    direction: r.direction as PackageRecord['direction'],
    headerDigest: r.header_digest,
    senderDeviceId: r.sender_device_id,
    senderDeviceName: r.sender_device_name,
    senderName: r.sender_name ?? '',
    senderOrg: r.sender_org ?? '',
    recipientCount: r.recipient_count,
    fileCount: r.file_count,
    totalBytes: r.total_bytes,
    filePath: r.file_path,
    contentState: r.content_state === 'content_pending' ? 'content_pending' : 'ready',
    createdAt: r.created_at,
  };
}

export function getPackage(db: Db, id: string): PackageRecord | undefined {
  const r = db.prepare('SELECT * FROM packages WHERE id = ?').get(id) as Row | undefined;
  return r ? rowToPackage(r) : undefined;
}

export function listPackages(db: Db, opts?: { direction?: 'sent' | 'received'; limit?: number }): PackageRecord[] {
  const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 10_000);
  const rows = opts?.direction
    ? (db
        .prepare('SELECT * FROM packages WHERE direction = ? ORDER BY created_at DESC LIMIT ?')
        .all(opts.direction, limit) as Row[])
    : (db.prepare('SELECT * FROM packages ORDER BY created_at DESC LIMIT ?').all(limit) as Row[]);
  return rows.map(rowToPackage);
}

export interface PackageFileRow {
  file_id: string;
  name: string;
  rel_path: string;
  size: number;
  digest: string;
  chunk_count: number;
}

export function listPackageFiles(db: Db, packageId: string): PackageFileRow[] {
  return db
    .prepare('SELECT file_id, name, rel_path, size, digest, chunk_count FROM package_files WHERE package_id = ? ORDER BY rowid')
    .all(packageId) as PackageFileRow[];
}

/** B 端：认领解出 manifest 后补记发送者姓名/单位（审计台账展示用） */
export function updatePackageSenderInfo(db: Db, packageId: string, senderName: string, senderOrg: string): void {
  db.prepare('UPDATE packages SET sender_name = ?, sender_org = ? WHERE id = ?').run(senderName, senderOrg, packageId);
}

// ————— 审计台账（用户需求：姓名/单位/时间/文件清单+大小/留言） —————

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

/**
 * 收发台账：每包一行，聚合文件清单（名+大小）与接收账户（含留言）。
 * A 端发送后立即有真实文件名（send 服务补录）；B 端认领后补记文件名与发送者姓名/单位。
 * filter.fileName：文件名包含（不区分大小写）；filter.person：姓名/单位/账户任一包含。
 */
export function listLedger(
  db: Db,
  opts?: { direction?: 'sent' | 'received' | 'imported'; limit?: number; fileName?: string; person?: string },
): LedgerEntry[] {
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 1000);
  const rows = (
    opts?.direction
      ? db.prepare('SELECT * FROM packages WHERE direction = ? ORDER BY created_at DESC LIMIT ?').all(opts.direction, limit)
      : db.prepare('SELECT * FROM packages ORDER BY created_at DESC LIMIT ?').all(limit)
  ) as Row[];
  const fileNeed = (opts?.fileName ?? '').trim().toLowerCase();
  const personNeed = (opts?.person ?? '').trim().toLowerCase();
  const out: LedgerEntry[] = [];
  for (const r of rows) {
    const files = (
      db.prepare('SELECT name, size FROM package_files WHERE package_id = ? ORDER BY rowid').all(r.id) as Array<{
        name: string;
        size: number;
      }>
    ).map((f) => ({ name: f.name, size: f.size }));
    const recipients = (
      db
        .prepare('SELECT account, display_name, org, note, state FROM package_recipients WHERE package_id = ? ORDER BY rowid')
        .all(r.id) as Array<{ account: string; display_name: string; org: string; note: string | null; state: string }>
    ).map((x) => ({ account: x.account, displayName: x.display_name, org: x.org, note: x.note ?? '', state: x.state }));
    // 筛选（内存过滤，limit 级别数据量足够）：命中文件名或命中任一人员字段
    if (fileNeed && !files.some((f) => f.name.toLowerCase().includes(fileNeed))) continue;
    if (personNeed) {
      const hit =
        (r.sender_name ?? '').toLowerCase().includes(personNeed) ||
        (r.sender_org ?? '').toLowerCase().includes(personNeed) ||
        recipients.some(
          (x) =>
            x.displayName.toLowerCase().includes(personNeed) ||
            x.org.toLowerCase().includes(personNeed) ||
            x.account.toLowerCase().includes(personNeed),
        );
      if (!hit) continue;
    }
    const job = db.prepare('SELECT state FROM transfer_jobs WHERE package_id = ? ORDER BY started_at DESC LIMIT 1').get(r.id) as
      | { state: string }
      | undefined;
    out.push({
      packageId: r.id,
      direction: r.direction,
      createdAt: r.created_at,
      senderName: r.sender_name ?? '',
      senderOrg: r.sender_org ?? '',
      senderDeviceName: r.sender_device_name,
      totalBytes: r.total_bytes,
      filePath: r.file_path,
      jobState: job?.state ?? null,
      files,
      recipients,
    });
  }
  return out;
}

export interface RecordRecipientInput {
  packageId: string;
  account: string;
  displayName?: string;
  org?: string;
  note?: string;
}

/** A 端：为每个接收账户建 package_recipients 行（初始 pending） */
export function recordRecipients(db: Db, items: RecordRecipientInput[]): void {
  db.transaction(() => {
    for (const it of items) {
      db.prepare(
        'INSERT OR IGNORE INTO package_recipients (package_id, account, display_name, org, note, state) ' +
          "VALUES (?, ?, ?, ?, ?, 'pending')",
      ).run(it.packageId, it.account, it.displayName ?? '', it.org ?? '', it.note ?? '');
    }
  })();
}

/** A 端：更新某接收账户的认领进度 */
export function setRecipientState(
  db: Db,
  packageId: string,
  account: string,
  state: 'pending' | 'claimed' | 'completed' | 'failed',
): void {
  const res = db
    .prepare('UPDATE package_recipients SET state = ?, updated_at = ? WHERE package_id = ? AND account = ?')
    .run(state, new Date().toISOString(), packageId, account);
  if (Number(res.changes) === 0) throw new LftError('E_BAD_ARGS', '接收账户记录不存在');
}

export interface RecordReceivedBeginInput {
  packageId: string;
  headerDigest: string;
  senderDeviceId: string | null;
  senderDeviceName: string | null;
  recipientCount: number;
  fileCount: number;
  totalBytes: number;
  filePath: string;
}

/**
 * B 端：PUSH_BEGIN 时的接收登记（此时 manifest 尚未到达，只有包级明文元数据）。
 * 完整 parsed 登记在 M5 认领成功后由 fillClaimedFileMeta 补全。
 */
export function recordPackageReceivedBegin(db: Db, input: RecordReceivedBeginInput): PackageRecord {
  db.prepare(
    "INSERT OR IGNORE INTO packages (id, direction, header_digest, sender_device_id, sender_device_name, recipient_count, file_count, total_bytes, file_path, content_state, created_at) " +
      "VALUES (?, 'received', ?, ?, ?, ?, ?, ?, ?, 'ready', ?)",
  ).run(
    input.packageId,
    input.headerDigest,
    input.senderDeviceId,
    input.senderDeviceName,
    input.recipientCount,
    input.fileCount,
    input.totalBytes,
    input.filePath,
    new Date().toISOString(),
  );
  return getPackage(db, input.packageId)!;
}

/** 断点续传查找：同 package_id + header_digest 的最近未完成接收作业（docs/04 §4.3 规则 1） */
export function findResumableJob(db: Db, packageId: string, headerDigest: string): JobRecord | undefined {
  const rows = db
    .prepare(
      `SELECT j.session_id FROM transfer_jobs j JOIN packages p ON p.id = j.package_id
       WHERE j.package_id = ? AND p.header_digest = ? AND j.direction = 'recv'
         AND j.state IN ('STREAMING', 'PAUSED')
       ORDER BY j.started_at DESC LIMIT 1`,
    )
    .all(packageId, headerDigest) as Array<{ session_id: string }>;
  const first = rows[0];
  return first ? getJob(db, first.session_id) : undefined;
}

export interface JobUpsertInput {
  sessionId: string;
  packageId: string;
  direction: 'send' | 'recv';
  peerDeviceId: string;
  state: JobState;
  chunkSize: number;
  chunkTotal: number;
  chunksDone?: number;
  chunkBitmap?: Buffer; // 缺省生成全 0 位图
  bytesDone?: number;
  errorCode?: string;
  errorDetail?: string;
}

const FINAL_STATES = new Set(['DONE', 'FAILED', 'CORRUPT', 'CANCELLED']);

/** 建立或更新传输作业（docs 05 §2.3 transfer_jobs）。 */
export function upsertJob(db: Db, input: JobUpsertInput): void {
  const finished = FINAL_STATES.has(input.state) ? new Date().toISOString() : null;
  const bitmap = input.chunkBitmap ?? Buffer.alloc(Math.ceil(input.chunkTotal / 8));
  db.prepare(
    'INSERT INTO transfer_jobs (id, session_id, package_id, direction, peer_device_id, state, chunk_size, chunk_total, chunks_done, chunk_bitmap, bytes_done, error_code, error_detail, started_at, finished_at, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      "ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, chunks_done = excluded.chunks_done, " +
      'chunk_bitmap = excluded.chunk_bitmap, bytes_done = excluded.bytes_done, error_code = excluded.error_code, ' +
      'error_detail = excluded.error_detail, finished_at = COALESCE(excluded.finished_at, transfer_jobs.finished_at)',
  ).run(
    input.sessionId, // id 与 session_id 同值（会话唯一）
    input.sessionId,
    input.packageId,
    input.direction,
    input.peerDeviceId,
    input.state,
    input.chunkSize,
    input.chunkTotal,
    input.chunksDone ?? 0,
    bitmap,
    input.bytesDone ?? 0,
    input.errorCode ?? null,
    input.errorDetail ?? null,
    new Date().toISOString(),
    finished,
    new Date().toISOString(),
  );
}

export interface JobRecord {
  sessionId: string;
  packageId: string;
  direction: 'send' | 'recv';
  peerDeviceId: string;
  state: JobState;
  chunkSize: number;
  chunkTotal: number;
  chunksDone: number;
  chunkBitmap: Buffer;
  bytesDone: number;
  errorCode: string | null;
  errorDetail: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export function getJob(db: Db, sessionId: string): JobRecord | undefined {
  const r = db
    .prepare('SELECT * FROM transfer_jobs WHERE session_id = ?')
    .get(sessionId) as
    | {
        session_id: string;
        package_id: string;
        direction: string;
        peer_device_id: string;
        state: string;
        chunk_size: number;
        chunk_total: number;
        chunks_done: number;
        chunk_bitmap: Buffer;
        bytes_done: number;
        error_code: string | null;
        error_detail: string | null;
        started_at: string | null;
        finished_at: string | null;
      }
    | undefined;
  return r
    ? {
        sessionId: r.session_id,
        packageId: r.package_id,
        direction: r.direction as JobRecord['direction'],
        peerDeviceId: r.peer_device_id,
        state: r.state as JobState,
        chunkSize: r.chunk_size,
        chunkTotal: r.chunk_total,
        chunksDone: r.chunks_done,
        chunkBitmap: r.chunk_bitmap,
        bytesDone: r.bytes_done,
        errorCode: r.error_code,
        errorDetail: r.error_detail,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }
    : undefined;
}

/** 断点续传：保存块位图（每块 1 bit，1=已完成）+ 已完成块数 */
export function saveChunkBitmap(db: Db, sessionId: string, bitmap: Buffer, chunksDone: number, bytesDone: number): void {
  db.prepare('UPDATE transfer_jobs SET chunk_bitmap = ?, chunks_done = ?, bytes_done = ? WHERE session_id = ?').run(
    bitmap,
    chunksDone,
    bytesDone,
    sessionId,
  );
}
