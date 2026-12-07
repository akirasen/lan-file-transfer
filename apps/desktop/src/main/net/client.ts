/**
 * 发送端（A 电脑）推送会话（docs/04 §5.1、§6）。
 *
 * 流程：TLS1.3(SPKI 钉扎) → HELLO → CHALLENGE(校验指纹) → AUTH_C/AUTH_S 双向证明 →
 * （可选 RESUME_QUERY）→ PUSH_BEGIN → READY/REJECT → DATA(窗口 8，累积 ACK) →
 * PUSH_END → PUSH_RESULT。控制帧 K_ctrl 加密；ABORT(normal) 优雅关闭。
 */
import fs from 'node:fs';
import {
  CHUNK_SIZE,
  LftError,
  blake3,
  wipe,
  type LftErrorCode,
  type ParsedPackage,
} from '@lft/core';
import { appendAudit } from '../store/auditlog.ts';
import { saveChunkBitmap, upsertJob } from '../store/packages.ts';
import type { Db } from '../store/db.ts';
import { FrameReader, FrameType, FrameFlags, encodeFrame, encodeJson, decodeJson, CTRL_MAX_PAYLOAD, type Frame, type FrameTypeValue } from './frames.ts';
import {
  CtrlCipher,
  authProof,
  buildAuth,
  buildHello,
  deriveSessionKeys,
  jcsOf,
  newEphemeral,
  newNonce32,
  newSessionId,
  proofsEqual,
} from './handshake.ts';
import { connectPinned, ALPN_PROTO } from './tls.ts';
import { protoHeader, requireProto } from './messages.ts';
import type { AbortMsg, PushBeginMsg, PushEndMsg, PushResultMsg, ReadyMsg, RejectMsg, ResumeInfoMsg } from './messages.ts';

const WINDOW = 8;
const CHUNK_TIMEOUT_MS = 15_000;
const CHUNK_TIMEOUT_MAX = 3;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const PUSH_END_TIMEOUT_MS = 30_000 + 60_000; // 整包复算余量

export interface PushOptions {
  db: Db;
  deviceId: string;
  deviceName: string;
  /** .lftpack 源文件路径 */
  packPath: string;
  /** 已解析的包（可来自内存 build 或 parsePackage） */
  parsed: ParsedPackage;
  host: string;
  port: number;
  pinnedSpkiSha256: string;
  /** 尝试断点续传（本地作业存在且 PAUSED/STREAMING 时） */
  tryResume?: boolean;
  log?: (msg: string) => void;
  /** 推送进度（每次累积 ACK 更新一次；chunksDone/chunkTotal 为块计数，bytesDone 为已确认字节） */
  onProgress?: (p: { chunksDone: number; chunkTotal: number; bytesDone: number }) => void;
}

export class PushSession {
  private socket: import('node:tls').TLSSocket | null = null;
  private reader: FrameReader;
  private ctrl: CtrlCipher | null = null;
  private waiters: Array<{ kinds: number[]; resolve: (f: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
  private ackedGlobal = 0;
  private sentTotal = 0;
  private resendQueue: number[] = [];
  private watchdog: NodeJS.Timeout | null = null;
  private oldestUnackedAt = 0;
  private timeoutCount = 0;
  private closed = false;
  /** PUSH_RESULT(ok) 已确认、jobDone 已落库：此后任何断连都不再把 DONE 降级 PAUSED */
  private done = false;
  private sessionId = '';
  /** 用户主动取消（cancel() 置位 → 作业记 CANCELLED 而非 PAUSED） */
  private cancelled = false;
  private failed: { code: LftErrorCode; message: string } | null = null;
  /** ACK 到达即更新本地作业位图 */
  private localBitmap: Buffer = Buffer.alloc(0);
  private resumeBase = 0;
  private chunkTotal = 0;
  private fileSize = 0;
  private pushBegun = false;
  private readonly opts: PushOptions;

  constructor(opts: PushOptions) {
    this.opts = opts;
    this.reader = new FrameReader((f) => this.onFrame(f));
  }

  private get log(): (m: string) => void {
    return this.opts.log ?? (() => undefined);
  }

  /** 执行推送；成功 resolve(sessionId)（PUSH_RESULT.ok=true），失败抛 LftError */
  async run(): Promise<string> {
    this.fileSize = fs.statSync(this.opts.packPath).size;
    this.chunkTotal = Math.max(1, Math.ceil(this.fileSize / CHUNK_SIZE));
    this.sessionId = newSessionId();
    this.ensureBitmap();
    await this.handshake();
    // —— 控制通道已建立 ——
    let resumeWanted = false;
    let serverResume = 0;
    if (this.opts.tryResume !== false) {
      const info = await this.waitFrame([FrameType.RESUME_INFO], CHUNK_TIMEOUT_MS, async () => {
        this.ctrlSend(FrameType.RESUME_QUERY, { ...protoHeader(), package_id: this.opts.parsed.header.package_id, header_digest: this.headerDigest() });
      }) as ResumeInfoMsg;
      if (info.found === true) {
        serverResume = Number(info.chunks_have ?? 0);
        const bitmap = Buffer.from(String(info.bitmap_b64 ?? ''), 'base64');
        if (bitmap.length === this.localBitmap.length) this.localBitmap = bitmap;
        resumeWanted = serverResume > 0;
      }
    }
    this.resumeBase = resumeWanted ? serverResume : 0;
    this.ackedGlobal = this.resumeBase;
    const begin: PushBeginMsg = {
      ...protoHeader(),
      package_id: this.opts.parsed.header.package_id,
      header_len: this.opts.parsed.headerBytes.length,
      header_digest: this.headerDigest(),
      manifest_slots: this.opts.parsed.slots.map((s) => ({ account_tag: s.account_tag, offset: s.offset, len: s.len })),
      total_bytes: this.fileSize,
      file_count: this.opts.parsed.header.files.length,
      note_present: this.opts.parsed.header.note_present === true,
      resume: resumeWanted,
    };
    // READY 与 REJECT 共用帧型 0x06：带 code 字段即拒绝（docs/04 §4.2）
    const readyOrReject = await this.waitFrame([FrameType.READY], CHUNK_TIMEOUT_MS, () => {
      this.ctrlSend(FrameType.PUSH_BEGIN, begin as unknown as Record<string, unknown>);
      this.jobStart();
    }) as ReadyMsg | RejectMsg;
    if ((readyOrReject as RejectMsg).code !== undefined && (readyOrReject as RejectMsg).code !== null) {
      const rej = readyOrReject as RejectMsg;
      throw new LftError(rej.code as LftErrorCode, `接收端拒绝：${rej.detail ?? ''}`);
    }
    // —— DATA 窗口发送 ——
    const fh = fs.openSync(this.opts.packPath, 'r');
    try {
      let nextToSend = this.resumeBase;
      for (;;) {
        // 重发优先（NACK）
        if (this.resendQueue.length > 0) {
          const idx = this.resendQueue.shift()!;
          this.sendChunk(fh, idx);
          continue;
        }
        // 窗口控制（未确认数 < 8）
        while (nextToSend - this.ackedGlobal >= WINDOW) {
          await this.waitForWindowDrain(nextToSend - WINDOW + 1);
        }
        if (nextToSend >= this.chunkTotal) break;
        this.sendChunk(fh, nextToSend);
        nextToSend += 1;
      }
      // 等全部 ACK
      while (this.ackedGlobal < this.chunkTotal) {
        await this.waitForWindowDrain(this.chunkTotal);
      }
    } finally {
      fs.closeSync(fh);
    }
    // —— PUSH_END ——
    const whole = 'blake3:' + Buffer.from(await blake3File(this.opts.packPath)).toString('hex');
    const end: PushEndMsg = {
      ...protoHeader(),
      package_id: this.opts.parsed.header.package_id,
      whole_digest: whole,
      chunk_total: this.chunkTotal,
    };
    const result = await this.waitFrame([FrameType.PUSH_RESULT], PUSH_END_TIMEOUT_MS, () => {
      this.ctrlSend(FrameType.PUSH_END, end as unknown as Record<string, unknown>);
    }) as PushResultMsg;
    if (result.ok !== true) {
      throw new LftError((result.code ?? 'E_INTEGRITY') as LftErrorCode, '接收端校验失败');
    }
    this.jobDone();
    this.done = true;
    appendAudit(this.opts.db, {
      actor: `device:${this.opts.deviceId.slice(0, 12)}`,
      event: 'transfer.completed',
      object: this.opts.parsed.header.package_id,
      detail: { session_id: this.sessionId, peer: `${this.opts.host}:${this.opts.port}`, whole_digest: whole },
    });
    await this.gracefulClose();
    return this.sessionId;
  }

  // ————— 握手 —————

  /** 用户取消：中止传输（作业标记 CANCELLED，连接关闭，run() 以 E_STATE 拒绝） */
  cancel(reason = '用户取消'): void {
    this.cancelled = true;
    this.fail(new LftError('E_STATE', reason));
    if (this.socket) {
      try {
        this.ctrlSend(FrameType.ABORT, { ...protoHeader(), code: 'E_STATE', detail: reason } as unknown as Record<string, unknown>);
      } catch {
        /* 通道已坏 */
      }
      this.socket.destroy();
    }
  }

  private async handshake(): Promise<void> {
    const { socket, verifiedSpkiSha256 } = await connectPinned({
      host: this.opts.host,
      port: this.opts.port,
      pinnedSpkiSha256: this.opts.pinnedSpkiSha256,
    });
    if (socket.alpnProtocol !== ALPN_PROTO) {
      socket.destroy();
      throw new LftError('E_UNTRUSTED', 'ALPN 协商失败');
    }
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      try {
        this.reader.push(chunk);
      } catch (err) {
        this.fail(err instanceof LftError ? err : new LftError('E_INTEGRITY', String(err)));
      }
    });
    socket.on('error', (err: Error) => {
      if (this.closed || this.done) return;
      this.fail(new LftError('E_NET', err.message));
    });
    socket.on('close', () => {
      // 正常收尾（PUSH_RESULT 后的 gracefulClose/destroy）不算连接中断
      if (!this.closed && !this.done) this.fail(new LftError('E_NET', '连接中断'));
    });
    const eph = newEphemeral();
    const nonceC = newNonce32();
    const hello = buildHello(this.sessionId, this.opts.deviceId, this.opts.deviceName, eph.pub, nonceC);
    const helloJcs = jcsOf(hello);
    const helloBytes = Buffer.from(helloJcs, 'utf8');
    this.rawSend(FrameType.HELLO, 0, new Uint8Array(helloBytes));
    const challenge = await this.waitFrame([FrameType.CHALLENGE], HANDSHAKE_TIMEOUT_MS) as Record<string, unknown>;
    requireProto(challenge);
    const peerEphPub = new Uint8Array(Buffer.from(String(challenge['eph_pub'] ?? ''), 'base64'));
    const nonceS = new Uint8Array(Buffer.from(String(challenge['nonce_s'] ?? ''), 'base64'));
    if (peerEphPub.length !== 32 || nonceS.length !== 32) throw new LftError('E_BAD_ARGS', 'CHALLENGE 字段非法');
    if (challenge['spki_sha256'] !== verifiedSpkiSha256) {
      throw new LftError('E_UNTRUSTED', 'CHALLENGE 指纹与 TLS 层不一致');
    }
    // K_auth 信息串统一用 TLS 层验证过的完整指纹（pinned 可能是发现广播的 hex32 缩略，
    // 双端必须以同一完整值参与 HKDF，否则 AUTH 证明必然失配）
    const challengeJcs = jcsOf({ v: 1, proto: 'lft/1', eph_pub: Buffer.from(peerEphPub).toString('base64'), nonce_s: Buffer.from(nonceS).toString('base64'), spki_sha256: verifiedSpkiSha256 });
    const keys = deriveSessionKeys({
      sessionId: this.sessionId,
      ephSeed: eph.seed,
      peerEphPub,
      helloJcs,
      challengeJcs,
    });
    const proofC = authProof(keys.kAuth, 'C', this.sessionId, nonceC, nonceS);
    this.rawSend(FrameType.AUTH_C, 0, Buffer.from(jcsOf(buildAuth(proofC)), 'utf8'));
    const authS = await this.waitFrame([FrameType.AUTH_S], HANDSHAKE_TIMEOUT_MS) as Record<string, unknown>;
    requireProto(authS);
    const proofS = new Uint8Array(Buffer.from(String(authS['proof'] ?? ''), 'base64'));
    const expectedS = authProof(keys.kAuth, 'S', this.sessionId, nonceS, nonceC);
    if (proofS.length !== 32 || !proofsEqual(proofS, expectedS)) {
      throw new LftError('E_UNTRUSTED', 'AUTH_S 证明不符');
    }
    this.ctrl = new CtrlCipher(keys.kCtrl);
    wipe(eph.seed);
    this.startWatchdog();
    this.log(`[client] ESTABLISHED session=${this.sessionId}`);
  }

  // ————— DATA —————

  private sendChunk(fh: number, chunkIdx: number): void {
    if (!this.socket) throw new LftError('E_STATE', '连接未建立');
    const isLast = chunkIdx === this.chunkTotal - 1;
    const expected = isLast ? this.fileSize - chunkIdx * CHUNK_SIZE : CHUNK_SIZE;
    const buf = Buffer.alloc(expected);
    const n = fs.readSync(fh, buf, 0, expected, chunkIdx * CHUNK_SIZE);
    if (n !== expected) throw new LftError('E_IO', '源文件读取不足');
    this.rawSend(FrameType.DATA, 0, new Uint8Array(buf));
    this.sentTotal += 1;
    if (this.oldestUnackedAt === 0) this.oldestUnackedAt = Date.now();
  }

  /** 轮询等待 ackedGlobal >= target（窗口腾出/全部确认）；会话已失败则抛出。
   *  语义统一为"确认数达到 target"：窗口控制传 nextToSend-WINDOW+1，
   *  收尾传 chunkTotal。旧实现按 `target-acked<WINDOW` 判定，在未确认数
   *  小于窗口但大于 0 时立即 return，导致调用方 while 空转卡死事件循环。 */
  private async waitForWindowDrain(target: number): Promise<void> {
    for (;;) {
      if (this.failed) throw new LftError(this.failed.code, this.failed.message);
      if (this.ackedGlobal >= target) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  // ————— 帧发送 —————

  /** 明文帧（仅握手阶段与 DATA） */
  private rawSend(type: FrameTypeValue, flags: number, payload: Uint8Array): void {
    if (!this.socket) throw new LftError('E_STATE', '连接未建立');
    this.socket.write(Buffer.from(encodeFrame(type, flags, payload)));
  }

  /** 加密控制帧（K_ctrl，flags bit1；握手完成后一切控制帧走此通道） */
  private ctrlSend(type: FrameTypeValue, obj: Record<string, unknown>): void {
    if (!this.ctrl) throw new LftError('E_STATE', '控制通道未建立');
    const blob = this.ctrl.encrypt(encodeJson(obj));
    this.rawSend(type, FrameFlags.ENCRYPTED, blob);
  }

  // ————— 帧泵 —————

  private onFrame(f: Frame): void {
    if (f.flags & FrameFlags.ENCRYPTED) {
      if (!this.ctrl) return this.fail(new LftError('E_STATE', '加密帧先于握手完成'));
      if (f.payload.length > CTRL_MAX_PAYLOAD) return this.fail(new LftError('E_INTEGRITY', '控制帧超限'));
      let plain: Uint8Array;
      try {
        plain = this.ctrl.decrypt(f.payload);
      } catch {
        return this.fail(new LftError('E_INTEGRITY', '控制帧解密失败'));
      }
      this.dispatch({ ...f, payload: plain });
      return;
    }
    this.dispatch(f);
  }

  private dispatch(f: Frame): void {
    const obj = (() => {
      try {
        return decodeJson<Record<string, unknown>>(f.payload);
      } catch {
        return {} as Record<string, unknown>;
      }
    })();
    switch (f.type) {
      case FrameType.ACK: {
        const next = Number(obj['next_index'] ?? -1);
        if (next >= 0 && next <= this.chunkTotal && next > this.ackedGlobal) {
          this.ackedGlobal = next;
          if (this.sentTotal - this.ackedGlobal <= 0) this.oldestUnackedAt = 0;
          this.markAcked(next);
          this.timeoutCount = 0;
          try {
            this.opts.onProgress?.({
              chunksDone: this.ackedGlobal,
              chunkTotal: this.chunkTotal,
              bytesDone: this.ackedGlobal >= this.chunkTotal ? this.fileSize : this.ackedGlobal * CHUNK_SIZE,
            });
          } catch { /* 进度回调不允许影响传输 */ }
        }
        return;
      }
      case FrameType.NACK: {
        const idx = Number(obj['index'] ?? -1);
        if (idx >= 0 && idx < this.chunkTotal) this.resendQueue.push(idx);
        return;
      }
      case FrameType.PING:
        this.rawSend(FrameType.PONG, 0, new Uint8Array(0));
        return;
      case FrameType.ABORT: {
        const code = String(obj['code'] ?? 'E_NET');
        this.fail(new LftError(code as LftErrorCode, `接收端中止：${String(obj['detail'] ?? '')}`));
        return;
      }
      case FrameType.READY:
      case FrameType.PUSH_RESULT:
      case FrameType.RESUME_INFO:
      case FrameType.CHALLENGE:
      case FrameType.AUTH_S:
        this.resolveWaiter(f);
        return;
      default:
        // 未知帧忽略
        return;
    }
  }

  private resolveWaiter(f: Frame): void {
    const i = this.waiters.findIndex((w) => w.kinds.includes(f.type));
    if (i === -1) return;
    const w = this.waiters.splice(i, 1)[0]!;
    clearTimeout(w.timer);
    // 所有可等待帧（CHALLENGE/AUTH_S/READY/PUSH_RESULT/RESUME_INFO）均为 JSON 载荷：
    // 在此统一解码，调用方拿到的直接是消息对象而非 Frame 包装。
    let obj: Record<string, unknown>;
    try {
      obj = decodeJson<Record<string, unknown>>(f.payload);
    } catch {
      obj = {};
    }
    w.resolve(obj);
  }

  private waitFrame<T = Record<string, unknown>>(kinds: number[], timeoutMs: number, beforeWait?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.failed) return reject(new LftError(this.failed.code, this.failed.message));
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.kinds[0] === kinds[0]);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new LftError('E_TIMEOUT', `等待帧超时（${kinds.map((k) => k.toString(16)).join(',')}）`));
      }, timeoutMs);
      if (beforeWait) {
        try {
          beforeWait();
        } catch (err) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      this.waiters.push({ kinds: [...kinds], resolve: resolve as (f: unknown) => void, reject, timer });
    });
  }

  // ————— 看门狗（块超时 15s ×3） —————

  private startWatchdog(): void {
    this.watchdog = setInterval(() => {
      if (this.oldestUnackedAt === 0) return;
      if (Date.now() - this.oldestUnackedAt > CHUNK_TIMEOUT_MS) {
        this.timeoutCount += 1;
        this.oldestUnackedAt = Date.now();
        if (this.timeoutCount >= CHUNK_TIMEOUT_MAX) {
          this.fail(new LftError('E_TIMEOUT', 'ACK 超时 ×3'));
        }
      }
    }, 1000);
  }

  // ————— 本地作业与审计 —————

  private ensureBitmap(): void {    if (this.localBitmap.length !== Math.ceil(this.chunkTotal / 8)) {
      this.localBitmap = Buffer.alloc(Math.ceil(this.chunkTotal / 8));
    }
  }

  private jobStart(): void {
    this.pushBegun = true;
    this.ensureBitmap();
    try {
      // 直接使用 PushSession（不经 SendService）时，发送端本地还没有 packages 行；
      // transfer_jobs.package_id 有外键约束，必须先补记录（INSERT OR IGNORE，SendService 已建时无副作用）。
      const h = this.opts.parsed.header;
      this.opts.db
        .prepare(
          `INSERT OR IGNORE INTO packages (id, direction, header_digest, recipient_count, file_count, total_bytes, file_path, content_state, created_at)
           VALUES (?, 'sent', ?, ?, ?, ?, ?, 'ready', ?)`,
        )
        .run(
          h.package_id,
          this.headerDigest(),
          h.recipient_count,
          h.files.length,
          this.fileSize,
          this.opts.packPath,
          new Date().toISOString(),
        );
      upsertJob(this.opts.db, {
        sessionId: this.sessionId,
        packageId: this.opts.parsed.header.package_id,
        direction: 'send',
        peerDeviceId: '',
        state: 'STREAMING',
        chunkSize: CHUNK_SIZE,
        chunkTotal: this.chunkTotal,
        chunksDone: 0,
        chunkBitmap: this.localBitmap,
        bytesDone: 0,
      });
      appendAudit(this.opts.db, {
        actor: `device:${this.opts.deviceId.slice(0, 12)}`,
        event: 'transfer.started',
        object: this.opts.parsed.header.package_id,
        detail: { session_id: this.sessionId, peer: `${this.opts.host}:${this.opts.port}`, resume: this.resumeBase > 0 },
      });
    } catch (err) {
      // 簿记失败不掩盖传输主流程（与 receive 端原则一致），但留痕便于排查。
      console.error('[client] jobStart bookkeeping failed:', err instanceof Error ? err.message : err);
    }
  }

  private markAcked(next: number): void {
    this.ensureBitmap();
    for (let i = 0; i < next; i++) this.localBitmap[i >> 3]! |= 1 << (i & 7);
    const bytesDone = next >= this.chunkTotal ? this.fileSize : next * CHUNK_SIZE;
    saveChunkBitmap(this.opts.db, this.sessionId, this.localBitmap, next, bytesDone);
  }

  private jobDone(): void {
    saveChunkBitmap(this.opts.db, this.sessionId, this.localBitmap, this.chunkTotal, this.fileSize);
    upsertJob(this.opts.db, {
      sessionId: this.sessionId,
      packageId: this.opts.parsed.header.package_id,
      direction: 'send',
      peerDeviceId: '',
      state: 'DONE',
      chunkSize: CHUNK_SIZE,
      chunkTotal: this.chunkTotal,
      chunksDone: this.chunkTotal,
      bytesDone: this.fileSize,
    });
  }

  private jobPaused(code: string, message: string): void {
    // DONE 是终态：传输确认完成后不再降级
    if (this.done) return;
    try {
      this.ensureBitmap();
      upsertJob(this.opts.db, {
        sessionId: this.sessionId,
        packageId: this.opts.parsed.header.package_id,
        direction: 'send',
        peerDeviceId: '',
        state: this.cancelled ? 'CANCELLED' : 'PAUSED',
        chunkSize: CHUNK_SIZE,
        chunkTotal: this.chunkTotal,
        chunksDone: this.ackedGlobal,
        chunkBitmap: this.localBitmap,
        bytesDone: this.ackedGlobal >= this.chunkTotal ? this.fileSize : this.ackedGlobal * CHUNK_SIZE,
        errorCode: code,
        errorDetail: message.slice(0, 200),
      });
      appendAudit(this.opts.db, {
        actor: `device:${this.opts.deviceId.slice(0, 12)}`,
        event: 'transfer.aborted',
        object: this.opts.parsed.header.package_id,
        detail: { session_id: this.sessionId, reason: message.slice(0, 200) },
      });
    } catch {
      /* 记录失败不掩盖主流程 */
    }
  }

  private headerDigest(): string {
    return 'blake3:' + Buffer.from(blake3(this.opts.parsed.headerBytes)).toString('hex');
  }

  // ————— 关闭 —————

  /** 优雅关闭：ABORT(normal) 后 FIN（docs/04 §4.4） */
  private async gracefulClose(): Promise<void> {
    const abort: AbortMsg = { ...protoHeader(), code: 'E_OK', detail: 'normal close' };
    this.ctrlSend(FrameType.ABORT, abort as unknown as Record<string, unknown>);
    await new Promise((r) => setTimeout(r, 50));
    this.cleanup();
  }

  private fail(err: LftError): void {
    if (this.closed) return;
    this.closed = true;
    this.failed = { code: err.code, message: err.message };
    if (this.pushBegun) this.jobPaused(err.code, err.message);
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters = [];
    this.cleanup();
  }

  private cleanup(): void {
    this.closed = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    this.socket = null;
  }
}

/** 流式整文件 BLAKE3 */
export async function blake3File(filePath: string): Promise<Uint8Array> {
  const hasher = blake3.create({ dkLen: 32 });
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hasher.update(new Uint8Array(buf.subarray(0, bytesRead)));
    }
  } finally {
    await fh.close();
  }
  return hasher.digest();
}

/** 便捷入口：构建会话并推送 */
export async function pushPackage(opts: PushOptions): Promise<void> {
  const s = new PushSession(opts);
  await s.run();
}
