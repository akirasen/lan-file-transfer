/**
 * 发送服务（A 电脑）：收集文件 → buildPackage → 落盘 .lftpack →
 * 在线推送（PushSession）或导出离线包。文件名等敏感信息只进入各账户加密清单。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  blake3,
  buildPackage,
  bytesToHex,
  CHUNK_SIZE,
  parsePackage,
  type PackFileInput,
} from '@lft/core';
import { appendAudit } from '../store/auditlog.ts';
import { fillClaimedFileMeta, recordPackageSent, recordRecipients } from '../store/packages.ts';
import { PushSession } from '../net/client.ts';
import type { DeviceIdentity } from '../store/device.ts';
import type { Db } from '../store/db.ts';

export interface SendItem {
  /** 绝对路径 */
  absPath: string;
  /** 包内相对路径（'/'分隔；文件为文件名，文件夹展开保留子结构） */
  relPath: string;
  name: string;
  size: number;
}

/** 收集待发文件：文件直接加入；文件夹递归展开（保持相对结构） */
export function collectPaths(inputs: string[]): SendItem[] {
  const out: SendItem[] = [];
  const walk = (abs: string, rel: string): void => {
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
        walk(path.join(abs, ent.name), rel === '' ? ent.name : rel + '/' + ent.name);
      }
      return;
    }
    // rel 为空仅发生在"直接以文件为入口"时——relPath 必须落回文件名，否则清单 rel_path 为空
    out.push({ absPath: abs, relPath: rel === '' ? path.basename(abs) : rel, name: path.basename(abs), size: st.size });
  };
  for (const p of inputs) {
    const abs = path.resolve(p);
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    if (!fs.existsSync(abs)) continue;
    walk(abs, '');
  }
  return out;
}

/** SendItem → PackFileInput（readChunk 每次开/关文件按块读；M6 仍内存组包，超大文件以 M7 流式构建优化） */
function toPackInput(item: SendItem): PackFileInput {
  const digest = fileDigest(item.absPath, item.size);
  const mtime = fs.statSync(item.absPath).mtime.toISOString();
  return {
    name: item.name,
    rel_path: item.relPath,
    size: item.size,
    mtime,
    digest,
    readChunk: (index: number) => {
      const plainLen = Math.min(CHUNK_SIZE, item.size - index * CHUNK_SIZE);
      const buf = Buffer.alloc(Math.max(0, plainLen));
      const fh = fs.openSync(item.absPath, 'r');
      try {
        const got = fs.readSync(fh, buf, 0, buf.length, index * CHUNK_SIZE);
        return new Uint8Array(buf.subarray(0, got));
      } finally {
        fs.closeSync(fh);
      }
    },
  };
}

/** 流式整文件 BLAKE3 摘要 */
export function fileDigest(absPath: string, size: number): string {
  void size;
  const hasher = blake3.create({ dkLen: 32 });
  const fh = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    for (;;) {
      const got = fs.readSync(fh, buf, 0, buf.length, null);
      if (got === 0) break;
      hasher.update(new Uint8Array(buf.subarray(0, got)));
    }
  } finally {
    fs.closeSync(fh);
  }
  return 'blake3:' + bytesToHex(hasher.digest());
}

export interface StartSendInput {
  /** SendItem[]（已收集） */
  items: SendItem[];
  /** 接收账户（A 端已注册账户；口令由 A 端账户库提供） */
  recipients: Array<{ account: string; password: string; note?: string }>;
  /** 发送者姓名/单位（A 端操作者信息；本机单用户时取主账户） */
  senderName: string;
  senderOrg: string;
  mode: 'online' | 'offline';
  /** online：目标设备 */
  peer?: { host: string; port: number; spkiSha256: string };
  /** 离线导出目录（缺省 dataDir/outbox） */
  outDir?: string;
}

export interface StartSendResult {
  packageId: string;
  packPath: string;
  totalBytes: number;
  /** online 模式推送会话 id */
  sessionId?: string;
}

/** 发送进度事件（渲染层据此显示阶段与百分比） */
export interface SendProgress {
  stage: 'collect' | 'encrypt' | 'write' | 'push' | 'done';
  /** push 阶段：已确认块数 / 总块数 / 已确认字节 / 包总字节 */
  chunksDone?: number;
  chunkTotal?: number;
  bytesDone?: number;
  totalBytes?: number;
  /** push 阶段目标地址 */
  host?: string;
  port?: number;
}

export interface SendServiceOptions {
  db: Db;
  identity: DeviceIdentity;
  dataDir: string;
  log?: (m: string) => void;
  /** 进度回调（主进程转发给渲染层） */
  onProgress?: (p: SendProgress) => void;
}

export class SendService {
  private readonly running = new Map<string, PushSession>();
  private readonly opts: SendServiceOptions;

  constructor(opts: SendServiceOptions) {
    this.opts = opts;
  }

  cancel(sessionId: string): void {
    this.running.get(sessionId)?.cancel('用户取消');
  }

  get activeCount(): number {
    return this.running.size;
  }

  async start(input: StartSendInput): Promise<StartSendResult> {
    if (input.items.length === 0) throw new Error('未选择文件');
    const t0 = Date.now();
    const emit = (p: SendProgress): void => {
      try { this.opts.onProgress?.(p); } catch { /* 进度回调不允许影响发送 */ }
    };
    emit({ stage: 'collect', totalBytes: input.items.reduce((s, i) => s + i.size, 0) });
    const files = input.items.map(toPackInput);
    const senderSeed = this.opts.identity.seed;
    emit({ stage: 'encrypt', totalBytes: input.items.reduce((s, i) => s + i.size, 0) });
    const bytes = buildPackage({
      sender: {
        device_id: this.opts.identity.deviceId,
        device_name: this.opts.identity.deviceName,
        name: input.senderName,
        org: input.senderOrg,
        devSeed: senderSeed,
      },
      recipients: input.recipients,
      files,
    });
    // senderSeed 属于常驻身份（退出时统一 wipe），此处不复制

    const packageId = parsePackage(bytes).header.package_id;
    const outDir = input.outDir ?? path.join(this.opts.dataDir, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    const packPath = path.join(outDir, `${packageId}.lftpack`);
    emit({ stage: 'write', totalBytes: bytes.length });
    fs.writeFileSync(packPath, bytes);
    const parsed = parsePackage(bytes);
    recordPackageSent(this.opts.db, {
      packageId,
      parsed,
      filePath: packPath,
      totalBytes: bytes.length,
      senderName: input.senderName,
      senderOrg: input.senderOrg,
    });
    // A 端台账立即补录真实文件名/大小/摘要（header 不落文件名，本机记录来自发送输入）
    if (parsed.header.files.length === files.length) {
      fillClaimedFileMeta(
        this.opts.db,
        packageId,
        parsed.header.files.map((hf, i) => {
          const src = files[i]!;
          return { file_id: hf.file_id, name: src.name, rel_path: src.rel_path, size: hf.size, digest: src.digest, chunk_count: hf.chunk_count };
        }),
      );
    }
    // 每接收账户行（台账展示留言/姓名/单位；姓名/单位取本机账户库）
    for (const r of input.recipients) {
      const accRow = this.opts.db
        .prepare('SELECT display_name, org FROM accounts WHERE account = ?')
        .get(r.account) as { display_name: string; org: string } | undefined;
      recordRecipients(this.opts.db, [
        { packageId, account: r.account, displayName: accRow?.display_name ?? '', org: accRow?.org ?? '', note: r.note ?? '' },
      ]);
    }
    appendAudit(this.opts.db, {
      actor: `device:${this.opts.identity.deviceId.slice(0, 12)}`,
      event: 'package.created',
      object: packageId,
      detail: { files: files.length, recipients: input.recipients.length, total_bytes: bytes.length, ms: Date.now() - t0 },
    });

    if (input.mode === 'offline') {
      appendAudit(this.opts.db, {
        actor: `device:${this.opts.identity.deviceId.slice(0, 12)}`,
        event: 'package.exported',
        object: packageId,
        detail: { path: packPath, whole_digest: 'blake3:' + bytesToHex(blake3(bytes)) },
      });
      return { packageId, packPath, totalBytes: bytes.length };
    }

    // —— 在线推送 ——
    if (!input.peer) throw new Error('在线模式需要目标设备');
    emit({ stage: 'push', totalBytes: bytes.length, host: input.peer.host, port: input.peer.port });
    const session = new PushSession({
      db: this.opts.db,
      deviceId: this.opts.identity.deviceId,
      deviceName: this.opts.identity.deviceName,
      packPath,
      parsed,
      host: input.peer.host,
      port: input.peer.port,
      pinnedSpkiSha256: input.peer.spkiSha256,
      ...(this.opts.log ? { log: this.opts.log } : {}),
      ...(this.opts.onProgress
        ? {
            onProgress: (p: { chunksDone: number; chunkTotal: number; bytesDone: number }) =>
              emit({ stage: 'push', ...p, totalBytes: bytes.length, host: input.peer!.host, port: input.peer!.port }),
          }
        : {}),
    });
    const runPromise = session.run().finally(() => {
      this.running.delete(runKey(input.peer!));
      emit({ stage: 'done', totalBytes: bytes.length, host: input.peer!.host, port: input.peer!.port });
    });
    this.running.set(runKey(input.peer!), session);
    const sessionId = await runPromise;
    return { packageId, packPath, totalBytes: bytes.length, sessionId };
  }
}

function runKey(peer: { host: string; port: number }): string {
  return `${peer.host}:${peer.port}`;
}

// 内存组包的已知限制：chunk 回调按需读盘，但整包字节驻留内存（M7 换流式构建）
