/**
 * M5 认领层（docs 02 §4.4 / docs 03 §6 / docs 06 §2.5）：
 * B 电脑从 .lftpack 中解出自己的清单并解密落盘。
 *
 * 流程：parsePackage（完整完整性校验含包签名）→ 锁定预检 → 遍历 keybag 尝试
 * recoverMk（错口令/异账户统一 E_DECRYPT，不泄露哪个槽存在）→ openSlot 得到
 * 本账户 manifest → 校验 header_digest 绑定 → UI 勾选文件 → 逐块 decryptChunk
 * → pathguard 校验 rel_path → 冲突策略落盘 → BLAKE3 复核 → 记录与审计。
 *
 * 失败锁定：docs 03 §9（5 次/15 分钟，持久化）。计数键本应 account_tag‖device_id，
 * 但认领入口在解密成功前无法得知输入账号对应哪个槽（tag 由盐+账号派生，不可反查），
 * 故用稳定伪标签 hex32(BLAKE3("LFT1/claim-fail"‖package_id‖account))[0..16] 作计数键，
 * 对同一包同一账号输入稳定、不泄露信息；成功后清零。A 端本机账户解锁仍用真实 account_tag。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  blake3,
  bytesToHex,
  decryptChunk,
  deriveManifestKey,
  LftError,
  openFek,
  openSlot,
  parsePackage,
  recoverMk,
  sanitizeRelPath,
  wipe,
  wrappedFekFromB64,
  type KeybagEntry,
  type ManifestObj,
  type ParsedPackage,
} from '@lft/core';
import { appendAudit } from './store/auditlog.ts';
import { fillClaimedFileMeta, setRecipientState, updatePackageSenderInfo } from './store/packages.ts';
import { getSettingWithDefault } from './store/settings.ts';
import type { Db } from './store/db.ts';
import {
  assertNotLockedOut,
  clearAuthFailures,
  LOCKOUT,
  recordAuthFailure,
} from './store/lockout.ts';

/** 认领失败计数的稳定伪标签（hex32；见文件头注释） */
export function claimFailureTag(packageId: string, account: string): string {
  return bytesToHex(blake3(Buffer.concat([Buffer.from('LFT1/claim-fail'), Buffer.from(packageId), Buffer.from(account)]), { dkLen: 16 }));
}

export type ConflictPolicy = 'rename' | 'overwrite' | 'skip';

export interface ClaimedFile {
  fileId: string;
  name: string;
  relPath: string;
  size: number;
  digest: string;
  /** 落盘成功才有值；skip/失败为 null */
  destPath: string | null;
  /** BLAKE3 与清单摘要一致 */
  verified: boolean;
  error?: string;
}

export interface SenderCard {
  deviceId: string;
  deviceName: string;
  name: string;
  org: string;
}

export interface UnlockResult {
  sessionId: string;
  packageId: string;
  sender: SenderCard;
  note: string | null;
  fileCount: number;
  totalBytes: number;
  /** ISO，超过需重新解锁（docs 06 §2.5 空闲 10 分钟自动锁定） */
  expiresAt: string;
}

export interface DecryptOptions {
  fileIds: string[];
  destDir: string;
  conflict?: ConflictPolicy;
}

interface Session {
  id: string;
  packageId: string;
  parsed: ParsedPackage;
  manifest: ManifestObj;
  mk: Uint8Array;
  pk: Uint8Array;
  sender: SenderCard;
  createdAt: number;
  expiresAt: number;
}

function readPackageFile(packagePath: string): ParsedPackage {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(fs.readFileSync(packagePath));
  } catch (err) {
    throw new LftError('E_BAD_ARGS', `无法读取包文件: ${packagePath}`, err instanceof Error ? err.message : String(err));
  }
  return parsePackage(bytes); // 完整校验：布局/签名/槽摘要，任何破坏先于此拒绝
}

function senderCardOf(parsed: ParsedPackage): SenderCard {
  const h = parsed.header.sender;
  return {
    deviceId: h.device_id,
    deviceName: h.device_name,
    // manifest.sender 在解锁前不可得，登录后由 claimManager 补 name/org
    name: '',
    org: '',
  };
}

function headerDigestOf(parsed: ParsedPackage): string {
  return 'blake3:' + bytesToHex(blake3(parsed.headerBytes));
}

/** 目标绝对路径（destDir + 安全 rel_path），并确保父目录存在 */
function resolveDest(destDir: string, relPath: string): string {
  const safe = sanitizeRelPath(relPath);
  const parts = safe.split('/');
  const abs = path.join(destDir, ...parts);
  const parent = path.dirname(abs);
  fs.mkdirSync(parent, { recursive: true });
  return abs;
}

/** rename 冲突：在扩展名前插入 " (n)" */
function renameIfExists(abs: string): string {
  if (!fs.existsSync(abs)) return abs;
  const dir = path.dirname(abs);
  const ext = path.extname(abs);
  const stem = path.basename(abs, ext);
  for (let i = 1; i < 10_000; i++) {
    const cand = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
  throw new LftError('E_STATE', `无法为 ${abs} 生成不冲突的文件名`);
}

/** 认领管理器：持有已解锁会话（密钥仅存主进程内存，空闲自动清除） */
export class ClaimManager {
  private readonly sessions = new Map<string, Session>();
  private readonly db: Db;
  private readonly opts: { sessionTtlMs?: number; actor?: string };

  constructor(db: Db, opts: { sessionTtlMs?: number; actor?: string } = {}) {
    this.db = db;
    this.opts = opts;
  }

  private get ttlMs(): number {
    return this.opts.sessionTtlMs ?? 600_000; // docs 06 §2.5：10 分钟
  }

  private actor(deviceId: string): string {
    return this.opts.actor ?? `device:${deviceId.slice(0, 12)}`;
  }

  /**
   * 解锁包清单：账号+口令 → manifest。失败计入锁定（docs 03 §9）。
   * 注意：返回对象只含元数据，文件清单经 manifestOf(sessionId) 获取。
   */
  unlock(packagePath: string, account: string, password: string): UnlockResult {
    if (!account || !password) throw new LftError('E_BAD_ARGS', '账号与口令不能为空');
    const parsed = readPackageFile(packagePath);
    const packageId = parsed.header.package_id;
    const failKey = claimFailureTag(packageId, account);
    assertNotLockedOut(this.db, failKey, 'local');

    // 遍历 keybag：口令正确即 unwrap 成功（错口令对每槽都失败 → 统一 E_DECRYPT）
    let hit: { entry: KeybagEntry; mk: Uint8Array } | null = null;
    for (const entry of parsed.keybagEntries) {
      try {
        const mk = recoverMk(entry, password, packageId);
        hit = { entry, mk };
        break;
      } catch {
        /* 尝试下一槽 */
      }
    }
    if (!hit) {
      const st = recordAuthFailure(this.db, failKey, 'local');
      this.audit(parsed, 'claim.login_fail', { account_input: account.length, remaining: Math.max(LOCKOUT.maxFails - st.failCount, 0) });
      if (st.lockedUntil) {
        // docs 03 §8.3：达到阈值即反馈锁定（且后续尝试不再执行 Argon2id）
        this.audit(parsed, 'claim.locked_out', { account_input: account.length, until: st.lockedUntil });
        throw new LftError('E_LOCKED_OUT', `尝试次数过多，请 ${LOCKOUT.lockSec / 60} 分钟后再试`);
      }
      throw new LftError('E_DECRYPT', `账号或口令不正确（还可尝试 ${LOCKOUT.maxFails - st.failCount} 次）`);
    }

    let manifest: ManifestObj;
    try {
      manifest = openSlot(parsed, hit.entry.accountTag, hit.mk);
    } catch (err) {
      wipe(hit.mk);
      const st = recordAuthFailure(this.db, failKey, 'local');
      this.audit(parsed, 'claim.login_fail', { stage: 'open_slot', remaining: Math.max(LOCKOUT.maxFails - st.failCount, 0) });
      if (st.lockedUntil) {
        this.audit(parsed, 'claim.locked_out', { stage: 'open_slot', until: st.lockedUntil });
        throw new LftError('E_LOCKED_OUT', `尝试次数过多，请 ${LOCKOUT.lockSec / 60} 分钟后再试`);
      }
      throw err;
    }
    // 账号一致性：口令碰对别的账户时在此拒绝（防呆，不泄露存在性）
    const wanted = account.trim().toLowerCase();
    if (manifest.account.trim().toLowerCase() !== wanted) {
      wipe(hit.mk);
      const st = recordAuthFailure(this.db, failKey, 'local');
      this.audit(parsed, 'claim.login_fail', { stage: 'account_mismatch', remaining: Math.max(LOCKOUT.maxFails - st.failCount, 0) });
      if (st.lockedUntil) {
        this.audit(parsed, 'claim.locked_out', { stage: 'account_mismatch', until: st.lockedUntil });
        throw new LftError('E_LOCKED_OUT', `尝试次数过多，请 ${LOCKOUT.lockSec / 60} 分钟后再试`);
      }
      throw new LftError('E_DECRYPT', `账号或口令不正确（还可尝试 ${Math.max(LOCKOUT.maxFails - st.failCount, 0)} 次）`);
    }
    // manifest 与包头的绑定（docs 03 §6.5 header_digest）
    if (manifest.header_digest !== headerDigestOf(parsed)) {
      wipe(hit.mk);
      this.audit(parsed, 'integrity.fail', { stage: 'manifest_header_digest' });
      throw new LftError('E_INTEGRITY', '清单与包头不匹配，包可能被篡改');
    }

    clearAuthFailures(this.db, failKey, 'local');
    const sender = senderCardOf(parsed);
    sender.name = manifest.sender.name;
    sender.org = manifest.sender.org;

    // docs/05 §2：离线导入（U 盘拷贝等）没有传输记录 → 以 direction='imported' 补录 packages 行，
    // 满足 claim_sessions.package_id 外键；已有行（在线接收）时 INSERT OR IGNORE 无副作用。
    const packSize = fs.statSync(packagePath).size;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO packages (id, direction, header_digest, recipient_count, file_count, total_bytes, file_path, content_state, created_at) " +
          "VALUES (?, 'imported', ?, ?, ?, ?, ?, 'ready', ?)",
      )
      .run(
        packageId,
        headerDigestOf(parsed),
        parsed.header.recipient_count,
        parsed.header.files.length,
        packSize,
        packagePath,
        new Date().toISOString(),
      );

    const now = Date.now();
    const session: Session = {
      id: randomUUID().replace(/-/g, ''),
      packageId,
      parsed,
      manifest,
      mk: hit.mk,
      pk: deriveManifestKey(hit.mk, packageId),
      sender,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.sessions.set(session.id, session);
    // 持久投影（docs 05 §2.3 claim_sessions）
    this.db
      .prepare(
        "INSERT INTO claim_sessions (id, package_id, account_id, state, fail_count, unlocked_at, created_at) VALUES (?, ?, ?, 'UNLOCKED', ?, ?, ?) " +
          'ON CONFLICT(id) DO UPDATE SET state = ?, account_id = ?, unlocked_at = ?, locked_until = NULL',
      )
      .run(session.id, packageId, manifest.account, 0, new Date(now).toISOString(), new Date(now).toISOString(), 'UNLOCKED', manifest.account, new Date(now).toISOString());
    this.audit(parsed, 'claim.login_ok', { account: manifest.account, session: session.id });
    return {
      sessionId: session.id,
      packageId,
      sender,
      note: manifest.note ?? null,
      fileCount: manifest.items.length,
      totalBytes: manifest.items.reduce((a, it) => a + it.size, 0),
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  }

  /** 取会话（含过期清扫）；不存在/已过期抛 E_STATE */
  private mustSession(sessionId: string): Session {
    const s = this.sessions.get(sessionId);
    if (!s) throw new LftError('E_STATE', '认领会话不存在或已锁定，请重新解锁');
    if (Date.now() > s.expiresAt) {
      this.lock(sessionId);
      throw new LftError('E_STATE', '认领会话已超时，请重新解锁');
    }
    return s;
  }

  manifestOf(sessionId: string): ManifestObj {
    return this.mustSession(sessionId).manifest;
  }

  senderOf(sessionId: string): SenderCard {
    return this.mustSession(sessionId).sender;
  }

  /** 手动锁定（UI [锁定] 按钮） */
  lock(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    wipe(s.mk, s.pk);
    this.sessions.delete(sessionId);
    this.db
      .prepare("UPDATE claim_sessions SET state = 'LOCKED', locked_at = ? WHERE id = ?")
      .run(new Date().toISOString(), sessionId);
    this.audit(s.parsed, 'claim.locked', { session: sessionId });
  }

  /** 清扫过期会话（主进程定时调用） */
  sweep(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now > s.expiresAt) this.lock(id);
    }
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  /** 释放全部（退出前） */
  dispose(): void {
    for (const id of [...this.sessions.keys()]) this.lock(id);
  }

  /**
   * 解密选中文件到 destDir（docs 06 §2.5）。逐文件独立：单个失败不影响其余。
   * 完成后更新 package_files 真实文件名/摘要与接收进度。
   */
  decrypt(sessionId: string, opts: DecryptOptions): ClaimedFile[] {
    const s = this.mustSession(sessionId);
    if (!opts.destDir) throw new LftError('E_BAD_ARGS', '目标目录不能为空');
    const conflict: ConflictPolicy = opts.conflict ?? 'rename';
    const out: ClaimedFile[] = [];
    let okCount = 0;
    let failCount = 0;
    this.audit(s.parsed, 'decrypt.started', { session: sessionId, files: opts.fileIds.length, dest: opts.destDir });

    for (const fileId of opts.fileIds) {
      const item = s.manifest.items.find((it) => it.file_id === fileId);
      if (!item) {
        out.push({ fileId, name: '', relPath: '', size: 0, digest: '', destPath: null, verified: false, error: '清单中无此文件' });
        failCount += 1;
        this.audit(s.parsed, 'decrypt.file_failed', { file_id: fileId, name_masked: null, error: '清单中无此文件' });
        continue;
      }
      try {
        const fek = openFek(s.pk, wrappedFekFromB64(item).fekNonce, wrappedFekFromB64(item).wrappedFek, s.packageId, item.file_id);
        try {
          const plain = new Uint8Array(item.size);
          let off = 0;
          for (let i = 0; i < item.chunk_count; i++) {
            const chunk = decryptChunk(s.parsed, item, fek, i);
            plain.set(chunk, off);
            off += chunk.length;
          }
          if (off !== item.size) throw new LftError('E_INTEGRITY', `明文长度 ${off} ≠ 清单声明 ${item.size}`);
          const digest = 'blake3:' + bytesToHex(blake3(plain));
          if (digest !== item.digest) {
            this.audit(s.parsed, 'integrity.fail', { file_id: item.file_id, name_masked: maskNameOf(this.db, item.name) });
            throw new LftError('E_INTEGRITY', '文件校验失败：数据在传输或存储中被改动');
          }
          const abs = resolveDest(opts.destDir, item.rel_path);
          let finalPath = abs;
          if (fs.existsSync(abs)) {
            if (conflict === 'skip') {
              out.push({ fileId, name: item.name, relPath: item.rel_path, size: item.size, digest, destPath: null, verified: true, error: '同名文件已存在，已跳过' });
              okCount += 1;
              continue;
            }
            if (conflict === 'overwrite') fs.rmSync(abs, { force: true });
            else finalPath = renameIfExists(abs);
          }
          fs.writeFileSync(finalPath, plain);
          applyMtime(finalPath, item.mtime);
          out.push({ fileId, name: item.name, relPath: item.rel_path, size: item.size, digest, destPath: finalPath, verified: true });
          okCount += 1;
        } finally {
          wipe(fek);
        }
      } catch (err) {
        failCount += 1;
        const msg = err instanceof Error ? err.message : String(err);
        this.audit(s.parsed, 'decrypt.file_failed', { file_id: item.file_id, name_masked: maskNameOf(this.db, item.name), error: msg });
        out.push({ fileId, name: item.name, relPath: item.rel_path, size: item.size, digest: item.digest, destPath: null, verified: false, error: msg });
      }
    }

    // 本机记录：真实文件名/相对路径/摘要补录 + 发送者姓名/单位（台账） + 接收方进度
    fillClaimedFileMeta(
      this.db,
      s.packageId,
      s.manifest.items.map((it) => ({ file_id: it.file_id, name: it.name, rel_path: it.rel_path, size: it.size, digest: it.digest, chunk_count: it.chunk_count })),
    );
    updatePackageSenderInfo(this.db, s.packageId, s.manifest.sender.name, s.manifest.sender.org);
    try {
      setRecipientState(this.db, s.packageId, s.manifest.account, failCount === 0 ? 'completed' : 'claimed');
    } catch {
      /* B 端库无该账户行（A 端记录），忽略 */
    }
    this.audit(s.parsed, 'decrypt.completed', { session: sessionId, ok: okCount, failed: failCount });
    return out;
  }

  private audit(parsed: ParsedPackage, event: string, detail: Record<string, unknown>): void {
    appendAudit(this.db, {
      actor: this.actor(parsed.header.sender.device_id),
      event,
      object: parsed.header.package_id,
      detail,
    });
  }
}

/** 审计文件名掩码：受 sec.log_mask_filename 设置控制（docs 05 §5，默认 true） */
function maskNameOf(db: Db, name: string): string {
  const enabled = getSettingWithDefault<boolean>(db, 'sec.log_mask_filename');
  if (!enabled) return name;
  return name.length <= 4 ? '****' : name.slice(0, 2) + '***' + name.slice(-2);
}

/** 尽力恢复 mtime（非法值忽略） */
function applyMtime(abs: string, mtimeIso: string): void {
  try {
    const t = new Date(mtimeIso);
    if (!Number.isNaN(t.getTime())) fs.utimesSync(abs, t, t);
  } catch {
    /* mtime 恢复失败不影响数据 */
  }
}
