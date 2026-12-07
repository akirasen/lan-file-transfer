/**
 * 接收端（B 电脑）服务与会话状态机（docs/04 §4、§5.1、§6）。
 *
 * 流程：TLS1.3(设备证书) → HELLO/CHALLENGE/AUTH 双向活体证明（明文控制帧）→
 * 之后控制帧用 K_ctrl AEAD（flags bit1）。PUSH_BEGIN 预检磁盘水位与同名 →
 * READY（预分配 ftruncate）→ DATA 顺序写盘+位图 → 每 8 块累积 ACK →
 * PUSH_END 整包 BLAKE3 复算 → PUSH_RESULT。断点续传：RESUME_QUERY → RESUME_INFO（位图）。
 */
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import {
  CHUNK_SIZE,
  LftError,
  bytesToHex,
  wipe,
} from '@lft/core';
import { appendAudit } from '../store/auditlog.ts';
import {
  findResumableJob,
  recordPackageReceivedBegin,
  setPackageFilePath,
  saveChunkBitmap,
  upsertJob,
} from '../store/packages.ts';
import { FrameReader, FrameType, FrameFlags, encodeFrame, encodeJson, decodeJson, CTRL_MAX_PAYLOAD, FRAME_HEADER_LEN, type Frame } from './frames.ts';
import {
  CtrlCipher,
  authProof,
  buildChallenge,
  buildHello,
  deriveSessionKeys,
  jcsOf,
  newEphemeral,
  newNonce32,
  newSessionId,
  proofsEqual,
  type HelloMsg,
} from './handshake.ts';
import { parsePushBegin, protoHeader, requireProto, assertHex64 } from './messages.ts';
import type { AbortMsg, NackMsg, PushBeginMsg, PushEndMsg, PushResultMsg, ReadyMsg, RejectMsg, ResumeInfoMsg } from './messages.ts';
import type { DeviceCert } from './certs.ts';
import type { Db } from '../store/db.ts';

/** 握手失败封禁（docs/04 §4.1：3 次/分钟/IP → 15 分钟，内存表） */
const AUTH_FAIL_WINDOW_MS = 60_000;
const AUTH_FAIL_MAX = 3;
const AUTH_BAN_MS = 15 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const ACK_WINDOW = 8;
const CHUNK_TIMEOUT_MS = 15_000;
const CHUNK_TIMEOUT_MAX = 3;
const IDLE_DISCONNECT_MS = 40_000; // 心跳 15s×2 无 PONG → 中断

export interface DeviceIdentityLike {
  deviceId: string;
  deviceName: string;
}

export interface LftServerOptions {
  db: Db;
  identity: DeviceIdentityLike;
  cert: DeviceCert;
  inboxDir: string;
  /** 剩余空间查询（注入便于测试）；默认 fs.statfs */
  freeBytesFn?: (dir: string) => Promise<number>;
  maxConcurrent?: number;
  /** 每包预检倍率（docs/04 §6：剩余 < 包大小 ×1.2 拒收） */
  diskWatermarkRatio?: number;
  log?: (msg: string) => void;
}

type SessionState = 'HANDSHAKE' | 'ESTABLISHED' | 'RECEIVING' | 'CLOSED';

class AuthBanList {
  private fails = new Map<string, { count: number; windowStart: number }>();
  private bans = new Map<string, number>();

  isBanned(ip: string): boolean {
    const until = this.bans.get(ip);
    return until !== undefined && until > Date.now();
  }

  recordFail(ip: string): void {
    const now = Date.now();
    const cur = this.fails.get(ip);
    if (!cur || now - cur.windowStart > AUTH_FAIL_WINDOW_MS) {
      this.fails.set(ip, { count: 1, windowStart: now });
    } else {
      cur.count += 1;
      if (cur.count >= AUTH_FAIL_MAX) this.bans.set(ip, now + AUTH_BAN_MS);
    }
  }
}

interface HandshakeCtx {
  sessionId: string;
  helloJcs: string;
  challengeJcs: string;
  peerEphPubB64: string;
  ephSeed: Uint8Array;
  nonceC: Uint8Array;
  nonceS: Uint8Array;
  peerDeviceId: string;
  peerDeviceName: string;
  kAuth: Uint8Array | null;
}

export class ReceiveSession {
  private state: SessionState = 'HANDSHAKE';
  private hs: HandshakeCtx | null = null;
  private ctrl: CtrlCipher | null = null;
  private reader: FrameReader;
  private fd: number | null = null;
  private tempPath = '';
  private begin: PushBeginMsg | null = null;
  private chunkTotal = 0;
  private bitmap: Buffer = Buffer.alloc(0);
  /** 本次连接续传基准：前缀已具备的块数（docs/04 §4.3：DATA 隐含序号从 0 重计，块序 = resumeBase + 隐含序号） */
  private resumeBase = 0;
  /** 本次连接已收 DATA 帧数 */
  private framesReceived = 0;
  private ackPending = 0;
  private timeoutCount = 0;
  private lastFrameAt = Date.now();
  private handshakeTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private aborted = false;
  /** PUSH_END 校验通过并落位后置位：之后的 ABORT/close 不再把作业降级 PAUSED */
  private completed = false;

  private readonly server: LftServer;
  private readonly socket: tls.TLSSocket;
  private readonly remoteIp: string;

  constructor(server: LftServer, socket: tls.TLSSocket, remoteIp: string) {
    this.server = server;
    this.socket = socket;
    this.remoteIp = remoteIp;
    this.reader = new FrameReader((f) => this.onFrame(f));
    socket.on('data', (chunk: Buffer) => {
      this.lastFrameAt = Date.now();
      try {
        this.reader.push(chunk);
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error(String(err)), 'E_INTEGRITY');
      }
    });
    socket.on('error', (err) => this.fail(err, 'E_NET'));
    socket.on('close', () => this.onDead('socket closed'));
    socket.setTimeout(CHUNK_TIMEOUT_MS, () => {
      if (this.state === 'ESTABLISHED' || this.state === 'RECEIVING') {
        this.timeoutCount += 1;
        if (this.timeoutCount >= CHUNK_TIMEOUT_MAX) this.fail(new Error('块超时 ×3'), 'E_TIMEOUT');
        else socket.setTimeout(CHUNK_TIMEOUT_MS);
      }
    });
    this.handshakeTimer = setTimeout(() => {
      if (this.state === 'HANDSHAKE') this.fail(new Error('握手超时'), 'E_TIMEOUT');
    }, HANDSHAKE_TIMEOUT_MS);
    // 心跳空转检测（docs/04 §4.4）
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastFrameAt > IDLE_DISCONNECT_MS) {
        this.fail(new Error('对端无响应'), 'E_TIMEOUT');
      }
    }, 15_000);
  }

  private get log(): (m: string) => void {
    return this.server.opts.log ?? (() => undefined);
  }

  private onFrame(f: Frame): void {
    try {
      if (this.state === 'HANDSHAKE') {
        this.onHandshakeFrame(f);
      } else if (f.type === FrameType.PING) {
        this.rawSend(FrameType.PONG, 0, new Uint8Array(0));
      } else if (f.flags & FrameFlags.ENCRYPTED) {
        // 握手完成后 ABORT 也走 K_ctrl 加密通道（与客户端 ctrlSend 一致），
        // 必须先于明文 ABORT 分支判断，否则会把密文当 JSON 解析而误判 E_STATE。
        this.onCtrlFrame(f);
      } else if (f.type === FrameType.ABORT) {
        const msg = decodeJson<AbortMsg>(f.payload);
        this.onPeerAbort(msg);
      } else if (f.type === FrameType.DATA) {
        this.onData(f.payload);
      } else {
        this.fail(new Error(`意外明文帧 type=0x${f.type.toString(16)}`), 'E_BAD_ARGS');
      }
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)), 'E_STATE');
    }
  }

  // ---------- 握手（明文控制帧，docs/03 §8.1） ----------

  private onHandshakeFrame(f: Frame): void {
    if (f.type === FrameType.HELLO && this.hs === null) {
      return void this.onHello(f);
    }
    if (f.type === FrameType.AUTH_C && this.hs !== null && this.ctrl === null) {
      return void this.onAuthC(f);
    }
    return this.fail(new Error('握手帧序非法'), 'E_BAD_ARGS');
  }

  private onHello(f: Frame): void {
    const hello = decodeJson<Record<string, unknown>>(f.payload);
    requireProto(hello);
    if (hello['role'] !== 'sender') return this.fail(new Error('role 非法'), 'E_BAD_ARGS');
    const sessionId = String(hello['session_id'] ?? '');
    if (!/^[0-9a-f]{32}$/.test(sessionId)) return this.fail(new Error('session_id 非法'), 'E_BAD_ARGS');
    const peerDeviceId = assertHex64(hello['device_id'], 'device_id');
    const ephPubB64 = String(hello['eph_pub'] ?? '');
    const ephPub = new Uint8Array(Buffer.from(ephPubB64, 'base64'));
    const nonceC = new Uint8Array(Buffer.from(String(hello['nonce_c'] ?? ''), 'base64'));
    if (ephPub.length !== 32 || nonceC.length !== 32) return this.fail(new Error('eph_pub/nonce_c 非法'), 'E_BAD_ARGS');
    const eph = newEphemeral();
    const nonceS = newNonce32();
    const helloObj: HelloMsg = {
      v: 1,
      proto: 'lft/1',
      session_id: sessionId,
      device_id: peerDeviceId,
      device_name: String(hello['device_name'] ?? '').slice(0, 64),
      eph_pub: ephPubB64,
      nonce_c: String(hello['nonce_c']),
      role: 'sender',
    };
    const helloJcs = jcsOf(helloObj);
    const challenge = buildChallenge(eph.pub, nonceS, this.server.opts.cert.spkiSha256);
    const challengeJcs = jcsOf(challenge);
    this.rawSend(FrameType.CHALLENGE, 0, encodeJson(JSON.parse(challengeJcs) as Record<string, unknown>));
    this.hs = {
      sessionId,
      helloJcs,
      challengeJcs,
      peerEphPubB64: ephPubB64,
      ephSeed: eph.seed,
      nonceC,
      nonceS,
      peerDeviceId,
      peerDeviceName: helloObj.device_name,
      kAuth: null,
    };
    this.log(`[server] hello session=${sessionId} peer=${peerDeviceId.slice(0, 12)}`);
  }

  private onAuthC(f: Frame): void {
    const hs = this.hs!;
    const msg = decodeJson<Record<string, unknown>>(f.payload);
    requireProto(msg);
    const keys = deriveSessionKeys({
      sessionId: hs.sessionId,
      ephSeed: hs.ephSeed,
      peerEphPub: new Uint8Array(Buffer.from(hs.peerEphPubB64, 'base64')),
      helloJcs: hs.helloJcs,
      challengeJcs: hs.challengeJcs,
    });
    const proof = new Uint8Array(Buffer.from(String(msg['proof'] ?? ''), 'base64'));
    // C 证明消息 = ‖session‖nonce_s‖nonce_c（对端 nonce 在前 → 对 C 而言 peer=nonce_s）
    const expected = authProof(keys.kAuth, 'C', hs.sessionId, hs.nonceC, hs.nonceS);
    if (proof.length !== 32 || !proofsEqual(proof, expected)) {
      this.server.recordAuthFail(this.remoteIp);
      return this.fail(new Error('AUTH_C 证明不符'), 'E_UNTRUSTED');
    }
    hs.kAuth = keys.kAuth;
    this.ctrl = new CtrlCipher(keys.kCtrl);
    const proofS = authProof(keys.kAuth, 'S', hs.sessionId, hs.nonceS, hs.nonceC);
    this.rawSend(FrameType.AUTH_S, 0, encodeJson({ v: 1, proto: 'lft/1', proof: Buffer.from(proofS).toString('base64') }));
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    // 状态迁移：AUTH_S 发出即握手完成；否则后续加密控制帧（RESUME_QUERY/PUSH_BEGIN）
    // 仍会被 onFrame 路由进 onHandshakeFrame 而报"握手帧序非法"。
    this.state = 'ESTABLISHED';
    this.log(`[server] ESTABLISHED session=${hs.sessionId}`);
  }

  private onCtrlFrame(f: Frame): void {
    if (!this.ctrl) return this.fail(new Error('控制帧先于握手完成'), 'E_STATE');
    if (f.payload.length > CTRL_MAX_PAYLOAD) return this.fail(new Error('控制帧超限'), 'E_INTEGRITY');
    let plain: Uint8Array;
    try {
      plain = this.ctrl.decrypt(f.payload);
    } catch {
      return this.fail(new Error('控制帧解密失败'), 'E_INTEGRITY');
    }
    const obj = decodeJson<Record<string, unknown>>(plain);
    switch (f.type) {
      case FrameType.PUSH_BEGIN:
        return void this.onPushBegin(obj);
      case FrameType.PUSH_END:
        return void this.onPushEnd(obj);
      case FrameType.RESUME_QUERY:
        return this.onResumeQuery(obj);
      case FrameType.ABORT:
        return this.onPeerAbort(obj as unknown as AbortMsg);
      default:
        return this.fail(new Error(`意外控制帧 type=0x${f.type.toString(16)}`), 'E_BAD_ARGS');
    }
  }

  // ---------- 传输 ----------

  private async onPushBegin(o: Record<string, unknown>): Promise<void> {
    let begin: PushBeginMsg;
    try {
      begin = parsePushBegin(o);
    } catch (err) {
      return this.fail(err instanceof Error ? err : new Error(String(err)), 'E_BAD_ARGS');
    }
    const opts = this.server.opts;
    const { db } = opts;
    const freeBytes = await this.server.freeBytes(opts.inboxDir);
    const ratio = opts.diskWatermarkRatio ?? 1.2;
    if (freeBytes < begin.total_bytes * ratio) {
      const msg: RejectMsg = { ...protoHeader(), code: 'E_DISK_FULL', detail: `free ${freeBytes} < need ${begin.total_bytes * ratio}` };
      this.ctrlSend(FrameType.READY, msg);
      return this.fail(new Error('磁盘水位不足'), 'E_DISK_FULL');
    }
    const tempName = `${begin.package_id}.lftpart`;
    this.tempPath = path.join(opts.inboxDir, tempName);
    this.chunkTotal = Math.max(1, Math.ceil(begin.total_bytes / CHUNK_SIZE));
    let resume = false;
    if (begin.resume) {
      const job = findResumableJob(db, begin.package_id, begin.header_digest);
      if (job && fs.existsSync(this.tempPath) && fs.statSync(this.tempPath).size === begin.total_bytes) {
        this.bitmap = Buffer.from(job.chunkBitmap);
        const prefix = prefixBits(this.bitmap, this.chunkTotal);
        // 位图必须是完整前缀（顺序写盘保证）；有内部空洞 → 不可续传，按全新开始
        if (prefix === popcount(this.bitmap, this.chunkTotal) && prefix > 0 && prefix < this.chunkTotal) {
          resume = true;
          this.resumeBase = prefix;
        }
      }
    }
    const fresh = !resume;
    try {
      this.fd = fs.openSync(this.tempPath, fresh ? 'w' : 'r+');
      if (fresh) {
        fs.ftruncateSync(this.fd, begin.total_bytes);
        this.bitmap = Buffer.alloc(Math.ceil(this.chunkTotal / 8));
        this.resumeBase = 0;
      }
    } catch (err) {
      return this.fail(err instanceof Error ? err : new Error(String(err)), 'E_IO');
    }
    recordPackageReceivedBegin(db, {
      packageId: begin.package_id,
      headerDigest: begin.header_digest,
      senderDeviceId: this.hs?.peerDeviceId ?? null,
      senderDeviceName: this.hs?.peerDeviceName ?? null,
      recipientCount: begin.manifest_slots.length,
      fileCount: begin.file_count,
      totalBytes: begin.total_bytes,
      filePath: this.tempPath,
    });
    upsertJob(db, {
      sessionId: this.hs?.sessionId ?? newSessionId(),
      packageId: begin.package_id,
      direction: 'recv',
      peerDeviceId: this.hs?.peerDeviceId ?? '',
      state: 'STREAMING',
      chunkSize: CHUNK_SIZE,
      chunkTotal: this.chunkTotal,
      chunksDone: popcount(this.bitmap, this.chunkTotal),
      chunkBitmap: this.bitmap,
      bytesDone: bytesOfChunks(this.bitmap, this.chunkTotal, begin.total_bytes),
    });
    appendAudit(this.server.opts.db, {
      actor: `device:${this.server.opts.identity.deviceId.slice(0, 12)}`,
      event: 'transfer.started',
      object: begin.package_id,
      detail: { session_id: this.hs?.sessionId ?? '', header_digest: begin.header_digest, peer: this.hs?.peerDeviceId ?? '', resume: !fresh },
    });
    this.begin = begin;
    this.state = 'RECEIVING';
    const ready: ReadyMsg = { ...protoHeader(), inbox_file: tempName, resume_from: this.resumeBase };
    this.ctrlSend(FrameType.READY, ready);
    this.log(`[server] PUSH_BEGIN ok pkg=${begin.package_id} chunks=${this.chunkTotal} resumeFrom=${this.resumeBase}`);
  }

  private onData(payload: Uint8Array): void {
    if (this.state !== 'RECEIVING' || !this.begin || this.fd === null) {
      return this.fail(new Error('DATA 先于 PUSH_BEGIN'), 'E_STATE');
    }
    // DATA 隐含序号从 0 重计（续传时跳过前缀块）；真实块序 = resumeBase + 隐含序号
    const chunkIdx = this.resumeBase + this.framesReceived;
    if (chunkIdx >= this.chunkTotal) return this.fail(new Error('DATA 超出块总数'), 'E_INTEGRITY');
    const isLast = chunkIdx === this.chunkTotal - 1;
    const expected = isLast ? this.begin.total_bytes - chunkIdx * CHUNK_SIZE : CHUNK_SIZE;
    if (payload.length !== expected) {
      const nack: NackMsg = { ...protoHeader(), index: chunkIdx, code: 'E_INTEGRITY' };
      this.ctrlSend(FrameType.NACK, nack);
      return; // 等待重发该块（隐含序号不前进）
    }
    const offset = chunkIdx * CHUNK_SIZE;
    const written = fs.writeSync(this.fd, payload, 0, payload.length, offset);
    if (written !== payload.length) return this.fail(new Error('磁盘写入不完整'), 'E_IO');
    this.bitmap[chunkIdx >> 3]! |= 1 << (chunkIdx & 7);
    this.framesReceived += 1;
    this.ackPending += 1;
    this.timeoutCount = 0;
    saveChunkBitmap(this.server.opts.db, this.hs?.sessionId ?? '', this.bitmap, popcount(this.bitmap, this.chunkTotal), bytesOfChunks(this.bitmap, this.chunkTotal, this.begin.total_bytes));
    if (this.ackPending >= ACK_WINDOW || isLast) {
      // ACK.next_index = 全局块序（0..next_index-1 已落盘，docs/04 §4.2）
      const ack = { ...protoHeader(), next_index: chunkIdx + 1, window: ACK_WINDOW };
      this.ctrlSend(FrameType.ACK, ack);
      this.ackPending = 0;
    }
  }

  private async onPushEnd(o: Record<string, unknown>): Promise<void> {
    const started = Date.now();
    let msg: PushEndMsg;
    try {
      requireProto(o);
      msg = {
        v: 1,
        proto: 'lft/1',
        package_id: String(o['package_id'] ?? ''),
        whole_digest: String(o['whole_digest'] ?? ''),
        chunk_total: Number(o['chunk_total'] ?? 0),
      };
      if (!/^[0-9a-f]{8}-/.test(msg.package_id) || !/^blake3:[0-9a-f]{64}$/.test(msg.whole_digest) || msg.chunk_total !== this.chunkTotal) {
        throw new LftError('E_BAD_ARGS', 'PUSH_END 字段非法');
      }
    } catch (err) {
      return this.fail(err instanceof Error ? err : new Error(String(err)), 'E_BAD_ARGS');
    }
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
    const expect = bytesOfChunks(this.bitmap, this.chunkTotal, this.begin?.total_bytes ?? 0);
    if (popcount(this.bitmap, this.chunkTotal) !== this.chunkTotal || expect !== (this.begin?.total_bytes ?? 0)) {
      const res: PushResultMsg = { ...protoHeader(), ok: false, code: 'E_INTEGRITY' };
      this.ctrlSend(FrameType.PUSH_RESULT, res);
      return this.fail(new Error('位图不完整'), 'E_INTEGRITY');
    }
    // 整包 BLAKE3 复算（流式，4 MiB 读）
    const actual = await blake3File(this.tempPath);
    const verifyMs = Date.now() - started;
    if ('blake3:' + bytesToHex(actual) !== msg.whole_digest) {
      try {
        fs.rmSync(this.tempPath, { force: true });
      } catch {
        /* ignore */
      }
      upsertJob(this.server.opts.db, {
        sessionId: this.hs?.sessionId ?? '',
        packageId: msg.package_id,
        direction: 'recv',
        peerDeviceId: this.hs?.peerDeviceId ?? '',
        state: 'CORRUPT',
        chunkSize: CHUNK_SIZE,
        chunkTotal: this.chunkTotal,
        chunksDone: 0,
        bytesDone: 0,
        errorCode: 'E_INTEGRITY',
        errorDetail: 'whole_digest mismatch',
      });
      appendAudit(this.server.opts.db, { actor: 'device', event: 'integrity.fail', object: msg.package_id, detail: { session_id: this.hs?.sessionId ?? '', stage: 'push_end' } });
      const res: PushResultMsg = { ...protoHeader(), ok: false, code: 'E_INTEGRITY' };
      this.ctrlSend(FrameType.PUSH_RESULT, res);
      return this.fail(new Error('整包摘要不符'), 'E_INTEGRITY');
    }
    const finalPath = path.join(this.server.opts.inboxDir, `${msg.package_id}.lftpack`);
    fs.renameSync(this.tempPath, finalPath);
    // 包文件路径从 .lftpart 更新为 .lftpack（认领页按 packages.file_path 读取）
    setPackageFilePath(this.server.opts.db, msg.package_id, finalPath);
    this.completed = true;
    upsertJob(this.server.opts.db, {
      sessionId: this.hs?.sessionId ?? '',
      packageId: msg.package_id,
      direction: 'recv',
      peerDeviceId: this.hs?.peerDeviceId ?? '',
      state: 'DONE',
      chunkSize: CHUNK_SIZE,
      chunkTotal: this.chunkTotal,
      chunksDone: this.chunkTotal,
      bytesDone: expect,
    });
    appendAudit(this.server.opts.db, {
      actor: `device:${this.server.opts.identity.deviceId.slice(0, 12)}`,
      event: 'transfer.completed',
      object: msg.package_id,
      detail: { session_id: this.hs?.sessionId ?? '', whole_digest: msg.whole_digest, verify_ms: verifyMs },
    });
    const res: PushResultMsg = { ...protoHeader(), ok: true, inbox_id: msg.package_id, verify_ms: verifyMs };
    this.ctrlSend(FrameType.PUSH_RESULT, res);
    this.log(`[server] transfer completed pkg=${msg.package_id} verify=${verifyMs}ms`);
    this.close(0);
  }

  private onResumeQuery(o: Record<string, unknown>): void {
    let packageId = '';
    let headerDigest = '';
    try {
      requireProto(o);
      packageId = String(o['package_id'] ?? '');
      headerDigest = String(o['header_digest'] ?? '');
      if (!/^blake3:[0-9a-f]{64}$/.test(headerDigest)) throw new LftError('E_BAD_ARGS', 'header_digest 非法');
    } catch {
      const info: ResumeInfoMsg = { ...protoHeader(), found: false };
      return this.ctrlSend(FrameType.RESUME_INFO, info);
    }
    const job = findResumableJob(this.server.opts.db, packageId, headerDigest);
    const fileOk = job !== undefined && fs.existsSync(path.join(this.server.opts.inboxDir, `${packageId}.lftpart`));
    let info: ResumeInfoMsg = { ...protoHeader(), found: false };
    if (fileOk && job) {
      const bitmap = Buffer.from(job.chunkBitmap);
      const prefix = prefixBits(bitmap, job.chunkTotal);
      if (prefix === job.chunksDone && prefix > 0 && prefix < job.chunkTotal) {
        info = { ...protoHeader(), found: true, chunks_have: prefix, bitmap_b64: bitmap.toString('base64') };
      }
    }
    this.ctrlSend(FrameType.RESUME_INFO, info);
  }

  private onPeerAbort(msg: AbortMsg): void {
    this.log(`[server] peer abort: ${msg.code} ${msg.detail ?? ''}`);
    if (!this.completed) this.markAborted(`peer abort: ${msg.code}`);
    this.close(0);
  }

  // ---------- 会话工具 ----------

  /** 明文帧（握手阶段） */
  private rawSend(type: number, flags: number, payload: Uint8Array): void {
    if (!this.socket.destroyed) this.socket.write(encodeFrame(type as never, flags, payload));
  }

  /** K_ctrl 加密控制帧 */
  private ctrlSend(type: number, obj: object): void {
    if (!this.ctrl || this.socket.destroyed) return;
    const plain = encodeJson(obj);
    this.socket.write(encodeFrame(type as never, FrameFlags.ENCRYPTED, this.ctrl.encrypt(plain)));
  }

  private fail(err: Error, code: string): void {
    if (this.aborted) return;
    this.aborted = true;
    this.log(`[server] fail(${code}): ${err.message}`);
    const abort: AbortMsg = { ...protoHeader(), code, detail: err.message };
    if (this.ctrl) this.ctrlSend(FrameType.ABORT, abort);
    this.markAborted(`${code}: ${err.message}`);
    // end() 而非 destroy()：确保 ABORT/REJECT 控制帧冲刷到对端后再 FIN
    this.socket.end();
  }

  private markAborted(reason: string): void {
    // 传输已完成（DONE 已落库、transfer.completed 已入审计）后到来的 ABORT/断连
    // 不再降级作业状态、不重复写中止审计。
    if (this.completed) return;
    if (!this.begin || !this.hs) return;
    try {
      upsertJob(this.server.opts.db, {
        sessionId: this.hs.sessionId,
        packageId: this.begin.package_id,
        direction: 'recv',
        peerDeviceId: this.hs.peerDeviceId,
        state: 'PAUSED',
        chunkSize: CHUNK_SIZE,
        chunkTotal: this.chunkTotal,
        chunksDone: popcount(this.bitmap, this.chunkTotal),
        chunkBitmap: this.bitmap,
        bytesDone: bytesOfChunks(this.bitmap, this.chunkTotal, this.begin.total_bytes),
        errorCode: 'E_ABORTED',
        errorDetail: reason.slice(0, 200),
      });
      appendAudit(this.server.opts.db, {
        actor: `device:${this.server.opts.identity.deviceId.slice(0, 12)}`,
        event: 'transfer.aborted',
        object: this.begin.package_id,
        detail: { session_id: this.hs.sessionId, reason: reason.slice(0, 200) },
      });
    } catch {
      /* 记录失败不掩盖主流程 */
    }
  }

  private onDead(reason: string): void {
    if (this.state === 'CLOSED') return;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
    }
    if (!this.aborted && this.state === 'RECEIVING') this.markAborted(`dead: ${reason}`);
    this.state = 'CLOSED';
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.hs) {
      wipe(this.hs.ephSeed);
      this.hs = null;
    }
    this.server.sessionClosed(this);
  }

  /** 服务端主动终止（关闭/过载）：标记 PAUSED 并断开 */
  endSession(): void {
    if (this.state === 'CLOSED') return;
    this.markAborted('server shutdown');
    this.state = 'CLOSED';
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
    }
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.hs) wipe(this.hs.ephSeed);
    this.socket.destroy();
    this.server.sessionClosed(this);
  }

  private close(_exitCode: number): void {
    this.state = 'CLOSED';
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
    }
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.hs) wipe(this.hs.ephSeed);
    this.socket.end();
    this.server.sessionClosed(this);
  }
}

export class LftServer {
  readonly opts: LftServerOptions;
  private server: tls.Server | null = null;
  private active = new Set<ReceiveSession>();
  private bans = new AuthBanList();
  private listening = false;
  private readonly maxConcurrent: number;
  private readonly freeFn: (dir: string) => Promise<number>;

  constructor(opts: LftServerOptions) {
    this.opts = opts;
    this.maxConcurrent = opts.maxConcurrent ?? 4;
    this.freeFn = opts.freeBytesFn ?? defaultFreeBytes;
    fs.mkdirSync(opts.inboxDir, { recursive: true });
  }

  /** 剩余空间查询（委托注入实现，默认 fs.statfs） */
  freeBytes(dir: string): Promise<number> {
    return this.freeFn(dir);
  }

  async listen(port = 0): Promise<number> {
    const server = tls.createServer({
      key: this.opts.cert.keyPem,
      cert: this.opts.cert.certPem,
      minVersion: 'TLSv1.3',
      ALPNProtocols: ['lft/1'],
    });
    server.on('secureConnection', (socket) => {
      const ip = socket.remoteAddress ?? '';
      if (this.bans.isBanned(ip) || this.active.size >= this.maxConcurrent) {
        socket.destroy();
        return;
      }
      this.active.add(new ReceiveSession(this, socket, ip));
    });
    server.on('tlsClientError', () => {
      /* TLS 握手失败（扫描/错误指纹）→ 静默拒绝 */
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.listening = true;
    return (server.address() as { port: number }).port;
  }

  async close(): Promise<void> {
    this.listening = false;
    for (const s of [...this.active]) s.endSession();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  get isListening(): boolean {
    return this.listening;
  }

  sessionClosed(s: ReceiveSession): void {
    this.active.delete(s);
  }

  recordAuthFail(ip: string): void {
    this.bans.recordFail(ip);
  }

  /** 供测试与 UI 观测：该 IP 是否处于握手封禁期 */
  isBannedIp(ip: string): boolean {
    return this.bans.isBanned(ip);
  }

  get activeSessions(): number {
    return this.active.size;
  }
}

/** 默认剩余空间（字节） */
export async function defaultFreeBytes(dir: string): Promise<number> {
  try {
    const st = await fs.promises.statfs(dir);
    return st.bsize * st.bavail;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** 首个缺失块下标（位图前缀扫描） */
export function prefixBits(bitmap: Buffer, total: number): number {
  let n = 0;
  for (let i = 0; i < total; i++) {
    if ((bitmap[i >> 3]! & (1 << (i & 7))) === 0) break;
    n += 1;
  }
  return n;
}

export function popcount(bitmap: Buffer, total: number): number {
  let n = 0;
  for (let i = 0; i < total; i++) {
    if ((bitmap[i >> 3]! & (1 << (i & 7))) !== 0) n += 1;
  }
  return n;
}

export function bytesOfChunks(bitmap: Buffer, total: number, fileBytes: number): number {
  let sum = 0;
  for (let i = 0; i < total; i++) {
    if ((bitmap[i >> 3]! & (1 << (i & 7))) !== 0) {
      const isLast = i === total - 1;
      sum += isLast ? fileBytes - i * CHUNK_SIZE : CHUNK_SIZE;
    }
  }
  return sum;
}

/** 流式整文件 BLAKE3（4 MiB 步进，避免大包常驻内存） */
export async function blake3File(filePath: string): Promise<Uint8Array> {
  const { blake3 } = await import('@lft/core');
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

export { FRAME_HEADER_LEN };
