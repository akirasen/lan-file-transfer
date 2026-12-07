/**
 * M4 传输层集成测试（loopback）：全链路推送、整包校验、断点续传、指纹钉扎、
 * 磁盘水位 REJECT、握手失败封禁。运行方式见 run-tests.mjs（electron-as-node）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CHUNK_SIZE,
  blake3,
  buildPackage,
  bytesToHex,
  LftError,
  parsePackage,
  randomBytes,
  randomKey32,
  wipe,
} from '@lft/core';
import {
  aeadBox,
  ensureDefaultSettings,
  ensureDeviceIdentity,
  getPackage,
  initAuditChain,
  openDatabase,
  queryAudit,
  verifyAuditChain,
  type Db,
} from '../src/main/store/index.ts';
import { LftServer } from '../src/main/net/server.ts';
import { PushSession } from '../src/main/net/client.ts';
import { generateDeviceCert } from '../src/main/net/certs.ts';
import { FrameReader, FrameType, FrameFlags, encodeFrame, decodeJson, type Frame } from '../src/main/net/frames.ts';
import { buildAuth, buildHello, authProof, CtrlCipher, deriveSessionKeys, jcsOf, newEphemeral, newNonce32, newSessionId, type SessionKeys } from '../src/main/net/handshake.ts';
import { connectPinned } from '../src/main/net/tls.ts';
import { protoHeader } from '../src/main/net/messages.ts';

// ————————— 公共脚手架 —————————

const tmpBase = path.join(process.cwd(), '.tmp');

function tempDir(prefix: string): string {
  mkdirSync(tmpBase, { recursive: true });
  return mkdtempSync(path.join(tmpBase, prefix));
}

interface Ctx {
  db: Db;
  dir: string;
  deviceId: string;
  deviceName: string;
  seed: Uint8Array;
}

function setupDevice(prefix: string): Ctx {
  const dir = tempDir(prefix);
  const db = openDatabase(dir);
  ensureDefaultSettings(db);
  initAuditChain(db);
  const box = aeadBox(randomKey32());
  const id = ensureDeviceIdentity(db, box, '测试机-' + prefix);
  return { db, dir, deviceId: id.deviceId, deviceName: id.deviceName, seed: id.seed };
}

function makePlain(len: number, seed = 11): Uint8Array {
  const out = new Uint8Array(len);
  let x = seed;
  for (let i = 0; i < len; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

function fileInput(name: string, relPath: string, plain: Uint8Array) {
  return {
    name,
    rel_path: relPath,
    size: plain.length,
    mtime: '2026-12-01T10:00:00.000+08:00',
    digest: 'blake3:' + bytesToHex(blake3(plain)),
    readChunk: (index: number) => {
      const lo = index * CHUNK_SIZE;
      return plain.subarray(lo, Math.min(plain.length, lo + CHUNK_SIZE));
    },
  };
}

interface Fixture {
  bytes: Uint8Array;
  packPath: string;
  packageId: string;
  packSize: number;
  chunkTotal: number;
}

/** 2 账户 3 文件（0B / 1KiB / 4MiB+5）→ 包文件 ~4.5MiB → chunkTotal=2 */
function buildFixture(dir: string, sender: Ctx): Fixture {
  const bytes = buildPackage({
    sender: { device_id: sender.deviceId, device_name: sender.deviceName, name: '测试发送者', org: '测试单位', devSeed: sender.seed },
    recipients: [
      { account: 'alice', password: 'pw-alice-1', note: '给 A 的留言' },
      { account: 'bob', password: 'pw-bob-22' },
    ],
    files: [
      fileInput('空.txt', 'docs/空.txt', new Uint8Array(0)),
      fileInput('小.bin', 'data/小.bin', makePlain(1024, 3)),
      fileInput('大.bin', 'data/大.bin', makePlain(CHUNK_SIZE + 5, 9)),
    ],
  });
  const parsed = parsePackage(bytes);
  const packageId = parsed.header.package_id;
  const packPath = path.join(dir, packageId + '.lftpack');
  writeFileSync(packPath, bytes);
  return { bytes, packPath, packageId, packSize: bytes.length, chunkTotal: Math.max(1, Math.ceil(bytes.length / CHUNK_SIZE)) };
}

interface ServerHandle {
  server: LftServer;
  port: number;
  spki: string;
  inboxDir: string;
  ctx: Ctx;
  stop: () => Promise<void>;
}

async function startServer(prefix: string, overrides?: { freeBytes?: number }): Promise<ServerHandle> {
  const ctx = setupDevice(prefix + '-srv');
  const cert = await generateDeviceCert(ctx.deviceName);
  wipe(ctx.seed);
  const inboxDir = path.join(ctx.dir, 'inbox');
  mkdirSync(inboxDir, { recursive: true });
  const server = new LftServer({
    db: ctx.db,
    identity: { deviceId: ctx.deviceId, deviceName: ctx.deviceName },
    cert,
    inboxDir,
    ...(overrides?.freeBytes !== undefined ? { freeBytesFn: async (): Promise<number> => overrides.freeBytes! } : {}),
  });
  const port = await server.listen(0);
  return { server, port, spki: cert.spkiSha256, inboxDir, ctx, stop: () => server.close() };
}

// ————————— 测试用「裸客户端」（握手后手工发帧，用于续传/封禁场景） —————————

class TestFrameSink {
  readonly frames: Frame[] = [];
  private waiter: { kinds: number[]; resolve: (f: Frame) => void } | null = null;
  readonly reader = new FrameReader((f) => {
    if (this.waiter && this.waiter.kinds.includes(f.type)) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(f);
      return;
    }
    this.frames.push(f);
  });
  push(chunk: Uint8Array): void {
    this.reader.push(chunk);
  }
  async wait(kinds: number[], timeoutMs = 8000): Promise<Frame> {
    const i = this.frames.findIndex((f) => kinds.includes(f.type));
    if (i !== -1) return this.frames.splice(i, 1)[0]!;
    return new Promise((resolve, reject) => {
      this.waiter = { kinds, resolve };
      setTimeout(() => {
        console.error(`[sink] 超时触发 kinds=${kinds.join(',')} buffered=${this.reader.buffered}`);
        if (this.waiter) {
          this.waiter = null;
          reject(new Error(`等待帧超时: ${kinds.join(',')}`));
        }
      }, timeoutMs);
    });
  }
}

async function rogueConnect(
  host: string,
  port: number,
  spki: string,
  sender: Ctx,
  opts?: { auth?: boolean },
): Promise<{
  socket: import('node:tls').TLSSocket;
  sink: TestFrameSink;
  keys: SessionKeys;
  sessionId: string;
  helloJcs: string;
  nonceC: Uint8Array;
  nonceS: Uint8Array;
}> {
  const { socket } = await connectPinned({ host, port, pinnedSpkiSha256: spki });
  const sink = new TestFrameSink();
  socket.on('data', (c: Buffer) => sink.push(c));
  const sessionId = newSessionId();
  const eph = newEphemeral();
  const nonceC = newNonce32();
  const hello = buildHello(sessionId, sender.deviceId, sender.deviceName, eph.pub, nonceC);
  const helloJcs = jcsOf(hello);
  socket.write(encodeFrame(FrameType.HELLO, 0, new TextEncoder().encode(helloJcs)));
  const ch = await sink.wait([FrameType.CHALLENGE]);
  const challenge = decodeJson<Record<string, unknown>>(ch.payload);
  const peerEphPub = Buffer.from(String(challenge['eph_pub']), 'base64');
  const nonceS = Buffer.from(String(challenge['nonce_s']), 'base64');
  const challengeJcs = jcsOf({
    v: 1,
    proto: 'lft/1',
    eph_pub: String(challenge['eph_pub']),
    nonce_s: String(challenge['nonce_s']),
    spki_sha256: String(challenge['spki_sha256']),
  });
  const keys = deriveSessionKeys({ sessionId, ephSeed: eph.seed, peerEphPub: new Uint8Array(peerEphPub), helloJcs, challengeJcs });
  if (opts?.auth) {
    // 完成认证：合法 AUTH_C → AUTH_S
    const proof = authProof(keys.kAuth, 'C', sessionId, nonceC, new Uint8Array(nonceS));
    socket.write(encodeFrame(FrameType.AUTH_C, 0, new TextEncoder().encode(jcsOf(buildAuth(proof)))));
    await sink.wait([FrameType.AUTH_S]);
  }
  return { socket, sink, keys, sessionId, helloJcs, nonceC, nonceS: new Uint8Array(nonceS) };
}

// ————————— 用例 —————————

test('M4 全链路：推送成功+整包校验+两端作业与审计', async () => {
  const srv = await startServer('m4-full');
  const sender = setupDevice('m4-send');
  const fx = buildFixture(sender.dir, sender);
  const parsed = parsePackage(fx.bytes);
  try {
    const session = new PushSession({
      db: sender.db,
      deviceId: sender.deviceId,
      deviceName: sender.deviceName,
      packPath: fx.packPath,
      parsed,
      host: '127.0.0.1',
      port: srv.port,
      pinnedSpkiSha256: srv.spki,
    });
    const sid = await session.run();
    assert.match(sid, /^[0-9a-f]{32}$/);
    // 收到的 .lftpack 字节一致
    const got = path.join(srv.inboxDir, fx.packageId + '.lftpack');
    assert.equal(existsSync(got), true, '收件箱应有最终文件');
    assert.deepEqual(readFileSync(got), Buffer.from(fx.bytes));
    // 无残留 .lftpart
    assert.equal(existsSync(path.join(srv.inboxDir, fx.packageId + '.lftpart')), false);
    // 两端作业 DONE
    const rJob = srv.ctx.db.prepare(`SELECT * FROM transfer_jobs WHERE direction='recv' ORDER BY started_at DESC LIMIT 1`).get() as { state: string; chunks_done: number; chunk_total: number };
    assert.equal(rJob.state, 'DONE');
    assert.equal(rJob.chunks_done, rJob.chunk_total);
    const sJob = sender.db.prepare(`SELECT * FROM transfer_jobs WHERE direction='send' AND id=?`).get(sid) as { state: string; chunks_done: number };
    assert.equal(sJob.state, 'DONE');
    assert.equal(sJob.chunks_done, fx.chunkTotal);
    // packages 记录（收端）
    const pkg = getPackage(srv.ctx.db, fx.packageId);
    assert.ok(pkg, '收端应有 packages 行');
    assert.equal(pkg!.direction, 'received');
    // 审计：两端 transfer.started/completed；日志链完好
    const rStarted = queryAudit(srv.ctx.db, { eventPrefix: 'transfer.started' });
    const rDone = queryAudit(srv.ctx.db, { eventPrefix: 'transfer.completed' });
    assert.equal(rStarted.length >= 1, true);
    assert.equal(rDone.length >= 1, true);
    const sStarted = queryAudit(sender.db, { eventPrefix: 'transfer.started' });
    const sDone = queryAudit(sender.db, { eventPrefix: 'transfer.completed' });
    assert.equal(sStarted.length >= 1 && sDone.length >= 1, true);
    assert.equal(verifyAuditChain(srv.ctx.db).ok, true);
    assert.equal(verifyAuditChain(sender.db).ok, true);
  } finally {
    await srv.stop();
    try { sender.db.close(); } catch { /* 已关 */ }
    try { srv.ctx.db.close(); } catch { /* 已关 */ }
    rmSync(sender.dir, { recursive: true, force: true });
    rmSync(srv.ctx.dir, { recursive: true, force: true });
  }
});

test('M4 断点续传：中断 1 块后续传至完成', async () => {
  const trace = (m: string): void => console.error(`[resume-test] ${m}`);
  trace('开始');
  const srv = await startServer('m4-resume');
  const sender = setupDevice('m4-rsend');
  const fx = buildFixture(sender.dir, sender);
  const parsed = parsePackage(fx.bytes);
  const headerDigest = 'blake3:' + bytesToHex(blake3(parsed.headerBytes));
  try {
    // —— 第一次：完成握手认证，查无续传 → 推 1 块 → ABORT ——
    trace('rogueConnect 前');
    const rogue = await rogueConnect('127.0.0.1', srv.port, srv.spki, sender, { auth: true });
    trace('rogueConnect 完成');
    const ctrl = new CtrlCipher(rogue.keys.kCtrl);
    rogue.socket.write(encodeFrame(FrameType.RESUME_QUERY, FrameFlags.ENCRYPTED, ctrl.encrypt(new TextEncoder().encode(JSON.stringify({ ...protoHeader(), package_id: fx.packageId, header_digest: headerDigest })))));
    trace('RESUME_QUERY 已发');
    const ri = await rogue.sink.wait([FrameType.RESUME_INFO]);
    trace('RESUME_INFO 已收');
    const riMsg = decodeJson<Record<string, unknown>>(ctrl.decrypt(ri.payload));
    assert.equal(riMsg['found'], false, '首次应无可续传作业');
    const begin = {
      ...protoHeader(),
      package_id: fx.packageId,
      header_len: parsed.headerBytes.length,
      header_digest: headerDigest,
      manifest_slots: parsed.slots.map((s) => ({ account_tag: s.account_tag, offset: s.offset, len: s.len })),
      total_bytes: fx.packSize,
      file_count: parsed.header.files.length,
      note_present: parsed.header.note_present,
      resume: false,
    };
    rogue.socket.write(encodeFrame(FrameType.PUSH_BEGIN, FrameFlags.ENCRYPTED, ctrl.encrypt(new TextEncoder().encode(JSON.stringify(begin)))));
    trace('PUSH_BEGIN 已发');
    const ready = await rogue.sink.wait([FrameType.READY]);
    trace('READY 已收');
    const readyMsg = decodeJson<Record<string, unknown>>(ctrl.decrypt(ready.payload));
    assert.equal(readyMsg['resume_from'], 0);
    // 发第 1 块
    const chunk0 = fx.bytes.subarray(0, CHUNK_SIZE);
    rogue.socket.write(encodeFrame(FrameType.DATA, 0, chunk0));
    await new Promise((r) => setTimeout(r, 120)); // 等落盘+位图
    // ABORT 中断
    rogue.socket.write(encodeFrame(FrameType.ABORT, FrameFlags.ENCRYPTED, ctrl.encrypt(new TextEncoder().encode(JSON.stringify({ ...protoHeader(), code: 'E_OK', detail: 'test abort' })))));
    await new Promise((r) => setTimeout(r, 120));
    rogue.socket.destroy();
    const paused = srv.ctx.db.prepare(`SELECT * FROM transfer_jobs WHERE direction='recv' ORDER BY started_at DESC LIMIT 1`).get() as { state: string; chunks_done: number };
    assert.equal(paused.state, 'PAUSED');
    assert.equal(paused.chunks_done, 1);
    // lftpart 保留
    assert.equal(existsSync(path.join(srv.inboxDir, fx.packageId + '.lftpart')), true);
    // —— 第二次：正常客户端 tryResume 续传完成 ——
    trace('第二次会话开始');
    const session = new PushSession({
      db: sender.db,
      deviceId: sender.deviceId,
      deviceName: sender.deviceName,
      packPath: fx.packPath,
      parsed,
      host: '127.0.0.1',
      port: srv.port,
      pinnedSpkiSha256: srv.spki,
    });
    await session.run();
    trace('第二次会话完成');
    const got = path.join(srv.inboxDir, fx.packageId + '.lftpack');
    assert.deepEqual(readFileSync(got), Buffer.from(fx.bytes));
    const done = srv.ctx.db.prepare(`SELECT * FROM transfer_jobs WHERE direction='recv' ORDER BY started_at DESC LIMIT 1`).get() as { state: string; chunks_done: number };
    assert.equal(done.state, 'DONE');
    // 第二次会话审计应带 resume:true（detail 可能是 JCS 字符串或已解析对象）
    const evts = queryAudit(srv.ctx.db, { eventPrefix: 'transfer.started' });
    const resumed = evts.some((e) => {
      const d = typeof e.detail === 'string' ? (JSON.parse(e.detail) as Record<string, unknown>) : (e.detail as Record<string, unknown>);
      return d['resume'] === true;
    });
    assert.equal(resumed, true, '第二次会话应为续传');
  } catch (err) {
    trace('异常: ' + (err instanceof Error ? err.message : String(err)));
    throw err;
  } finally {
    trace('finally: stop 前');
    await srv.stop();
    trace('finally: stop 后');
    try { sender.db.close(); } catch { /* 已关 */ }
    try { srv.ctx.db.close(); } catch { /* 已关 */ }
    rmSync(sender.dir, { recursive: true, force: true });
    rmSync(srv.ctx.dir, { recursive: true, force: true });
  }
});

test('M4 指纹钉扎：伪造证书拒绝', async () => {
  const srv = await startServer('m4-fp');
  try {
    const fakeCert = await generateDeviceCert('伪设备');
    await assert.rejects(
      () => connectPinned({ host: '127.0.0.1', port: srv.port, pinnedSpkiSha256: fakeCert.spkiSha256 }),
      (err: unknown) => err instanceof LftError && err.code === 'E_UNTRUSTED',
    );
  } finally {
    await srv.stop();
    try { srv.ctx.db.close(); } catch { /* 已关 */ }
    rmSync(srv.ctx.dir, { recursive: true, force: true });
  }
});

test('M4 磁盘水位：REJECT E_DISK_FULL', async () => {
  const srv = await startServer('m4-disk', { freeBytes: 0 });
  const sender = setupDevice('m4-dsend');
  const fx = buildFixture(sender.dir, sender);
  const parsed = parsePackage(fx.bytes);
  try {
    const session = new PushSession({
      db: sender.db,
      deviceId: sender.deviceId,
      deviceName: sender.deviceName,
      packPath: fx.packPath,
      parsed,
      host: '127.0.0.1',
      port: srv.port,
      pinnedSpkiSha256: srv.spki,
    });
    await assert.rejects(
      () => session.run(),
      (err: unknown) => err instanceof LftError && err.code === 'E_DISK_FULL',
    );
    // 收端：REJECT 发生在任何作业建立之前 → 无 transfer_jobs 行、无最终文件
    const job = srv.ctx.db.prepare(`SELECT * FROM transfer_jobs WHERE direction='recv' ORDER BY started_at DESC LIMIT 1`).get() as { state: string } | undefined;
    assert.equal(job === undefined || job.state === 'FAILED', true, 'REJECT 前不应有进行中的收端作业');
    assert.equal(existsSync(path.join(srv.inboxDir, fx.packageId + '.lftpack')), false);
  } finally {
    await srv.stop();
    try { sender.db.close(); } catch { /* 已关 */ }
    try { srv.ctx.db.close(); } catch { /* 已关 */ }
    rmSync(sender.dir, { recursive: true, force: true });
    rmSync(srv.ctx.dir, { recursive: true, force: true });
  }
});

test('M4 握手封禁：3 次坏 AUTH_C → IP 封禁', async () => {
  const srv = await startServer('m4-ban');
  const sender = setupDevice('m4-bsend');
  try {
    for (let i = 0; i < 3; i++) {
      const rogue = await rogueConnect('127.0.0.1', srv.port, srv.spki, sender);
      const badProof = randomBytes(32);
      rogue.socket.write(encodeFrame(FrameType.AUTH_C, 0, new TextEncoder().encode(jcsOf(buildAuth(badProof)))));
      await new Promise((r) => setTimeout(r, 100));
      rogue.socket.destroy();
    }
    assert.equal(srv.server.isBannedIp('127.0.0.1'), true, '3 次失败后应封禁');
  } finally {
    await srv.stop();
    try { sender.db.close(); } catch { /* 已关 */ }
    try { srv.ctx.db.close(); } catch { /* 已关 */ }
    rmSync(sender.dir, { recursive: true, force: true });
    rmSync(srv.ctx.dir, { recursive: true, force: true });
  }
});
