/**
 * A 端账户库（docs 05 §2.2 accounts 表 / docs 03 §6.4、§9）。
 * - MK 永不明文落盘：KEK = Argon2id(口令, salt_acct)，wrapped_mk 存本行
 * - 本机封装域：AAD = "LFT1/account-vault" ‖ account_tag（区别于包 keybag）
 * - account 存规范形（NFKC+lower）
 */
import {
  LftError,
  accountTag,
  accountTagHex,
  createAccountSecret,
  deriveKek,
  jcs,
  normalizeAccount,
  randomSalt16,
  unwrapMkLocal,
  uuidV4,
  wipe,
  wrapMkLocal,
  ARGON2,
} from '@lft/core';
import type { Db } from './db.ts';
import { appendAudit } from './auditlog.ts';

/** docs 05 §2.2 accounts.kdf_params JSON（m=KiB） */
export interface KdfParamsJson {
  m: number;
  t: number;
  p: number;
  v: number;
}

export interface AccountRow {
  id: string;
  account: string; // 规范形
  displayName: string;
  org: string;
  status: 'active' | 'disabled';
  saltHex: string;
  kdfParams: KdfParamsJson;
  mkVer: number;
  createdAt: string;
  updatedAt: string;
}

/** 账户名规范：非空 ≤64 字符（docs 06 界面约束） */
function assertAccountName(account: string): string {
  const norm = normalizeAccount(account);
  if (!norm || norm.length > 64) throw new LftError('E_BAD_ARGS', '账号名必须为 1~64 个字符');
  return norm;
}

export function createAccount(
  db: Db,
  input: { account: string; displayName: string; org: string; password: string },
): AccountRow {
  const account = assertAccountName(input.account);
  const displayName = input.displayName.trim();
  const org = input.org.trim();
  if (!displayName || displayName.length > 32) throw new LftError('E_BAD_ARGS', '姓名必须为 1~32 个字符');
  if (!org || org.length > 64) throw new LftError('E_BAD_ARGS', '单位必须为 1~64 个字符');
  if (typeof input.password !== 'string' || input.password.length < 8) {
    throw new LftError('E_BAD_ARGS', '口令至少 8 个字符');
  }
  if (getAccountByAccount(db, account)) throw new LftError('E_STATE', '账号已存在');

  // createAccountSecret 生成 salt_acct + MK 并按 keybag 域封装；
  // 本机库需要 account-vault 域 → 在此重封装（内部重新随机 wrap_nonce）。
  const secret = createAccountSecret(account, input.password, '__vault_only__');
  const kek = deriveKek(input.password, secret.salt);
  const wrapped = wrapMkLocal(kek, secret.mk, secret.accountTag);
  wipe(kek);
  wipe(secret.mk);

  const id = uuidV4();
  const now = new Date().toISOString();
  const kdfParams: KdfParamsJson = { m: ARGON2.mKiB, t: ARGON2.t, p: ARGON2.p, v: ARGON2.version };
  const wrappedB64 = Buffer.concat([
    Buffer.from(wrapped.wrapNonce),
    Buffer.from(wrapped.wrappedMk),
  ]).toString('base64');

  db.prepare(
    'INSERT INTO accounts (id, account, display_name, org, status, salt, kdf_params, wrapped_mk, mk_ver, created_at, updated_at) ' +
      "VALUES (?, ?, ?, ?, 'active', ?, ?, ?, 1, ?, ?)",
  ).run(id, account, displayName, org, Buffer.from(secret.salt).toString('hex'), jcs(kdfParams), wrappedB64, now, now);

  // docs/05 §5：账户生命周期必须落审计（明细不落口令等敏感值）
  appendAudit(db, { actor: 'system', event: 'account.created', object: id, detail: { account, display_name: displayName, org } });

  return {
    id,
    account,
    displayName,
    org,
    status: 'active',
    saltHex: Buffer.from(secret.salt).toString('hex'),
    kdfParams,
    mkVer: 1,
    createdAt: now,
    updatedAt: now,
  };
}

type Row = {
  id: string;
  account: string;
  display_name: string;
  org: string;
  status: string;
  salt: string;
  kdf_params: string;
  wrapped_mk: string;
  mk_ver: number;
  created_at: string;
  updated_at: string;
};

function queryRawByAccount(db: Db, accountNorm: string): Row | undefined {
  return db.prepare('SELECT * FROM accounts WHERE account = ?').get(accountNorm) as Row | undefined;
}

function getAccountByAccount(db: Db, accountNorm: string): AccountRow | undefined {
  const row = queryRawByAccount(db, accountNorm);
  return row ? rowToAccount(row) : undefined;
}

export function getAccountById(db: Db, id: string): AccountRow | undefined {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
  return row ? rowToAccount(row) : undefined;
}

export function listAccounts(db: Db): AccountRow[] {
  const rows = db.prepare('SELECT * FROM accounts ORDER BY created_at').all() as Row[];
  return rows.map(rowToAccount);
}

/**
 * 口令解锁：恢复 MK（用毕由调用方 wipe）。
 * 账户不存在 → E_BAD_ARGS；口令错误/条目被篡改 → E_DECRYPT（docs 03 §9）。
 * 账户被禁用 → E_STATE。
 */
export function unlockAccount(db: Db, account: string, password: string): { row: AccountRow; mk: Uint8Array } {
  const norm = normalizeAccount(account);
  const raw = queryRawByAccount(db, norm);
  if (!raw) throw new LftError('E_BAD_ARGS', '账户不存在');
  const row = rowToAccount(raw);
  if (row.status !== 'active') throw new LftError('E_STATE', '账户已禁用');
  const salt = Buffer.from(row.saltHex, 'hex');
  const tag = accountTag(salt, norm);
  const kek = deriveKek(password, salt, { mKiB: row.kdfParams.m, t: row.kdfParams.t, p: row.kdfParams.p });
  const blob = Buffer.from(raw.wrapped_mk, 'base64');
  try {
    const mk = unwrapMkLocal(kek, blob.subarray(0, 24), blob.subarray(24), tag);
    return { row, mk };
  } catch {
    throw new LftError('E_DECRYPT', '口令不正确');
  } finally {
    wipe(kek);
  }
}

/** 改口令：MK 不变，重新生成 salt_acct 并重封装，mk_ver+1（docs 05 §2.2 mk_ver 语义） */
export function changeAccountPassword(db: Db, id: string, oldPassword: string, newPassword: string): void {
  const target = getAccountById(db, id);
  if (!target) throw new LftError('E_BAD_ARGS', '账户不存在');
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    throw new LftError('E_BAD_ARGS', '新口令至少 8 个字符');
  }
  const { row, mk } = unlockAccount(db, target.account, oldPassword);
  try {
    const salt = randomSalt16();
    const tag = accountTag(salt, row.account);
    const kek = deriveKek(newPassword, salt);
    const wrapped = wrapMkLocal(kek, mk, tag);
    wipe(kek);
    const wrappedB64 = Buffer.concat([Buffer.from(wrapped.wrapNonce), Buffer.from(wrapped.wrappedMk)]).toString(
      'base64',
    );
    db.prepare('UPDATE accounts SET salt = ?, wrapped_mk = ?, mk_ver = mk_ver + 1, updated_at = ? WHERE id = ?').run(
      Buffer.from(salt).toString('hex'),
      wrappedB64,
      new Date().toISOString(),
      id,
    );
    appendAudit(db, { actor: 'system', event: 'account.updated', object: id, detail: { account: row.account, action: 'password_changed', mk_ver: row.mkVer + 1 } });
  } finally {
    wipe(mk);
  }
}

export function setAccountStatus(db: Db, id: string, status: 'active' | 'disabled'): void {
  const res = db.prepare('UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?').run(
    status,
    new Date().toISOString(),
    id,
  );
  if (Number(res.changes) === 0) throw new LftError('E_BAD_ARGS', '账户不存在');
  appendAudit(db, {
    actor: 'system',
    event: status === 'disabled' ? 'account.disabled' : 'account.updated',
    object: id,
    detail: { status },
  });
}

/** 认领路径使用：accountTagHex（不泄露账号名的稳定标识） */
export function accountTagHexOf(db: Db, id: string): string {
  const row = getAccountById(db, id);
  if (!row) throw new LftError('E_BAD_ARGS', '账户不存在');
  return accountTagHex(accountTag(Buffer.from(row.saltHex, 'hex'), row.account));
}

function rowToAccount(r: Row): AccountRow {
  return {
    id: r.id,
    account: r.account,
    displayName: r.display_name,
    org: r.org,
    status: r.status === 'active' ? 'active' : 'disabled',
    saltHex: r.salt,
    kdfParams: JSON.parse(r.kdf_params) as KdfParamsJson,
    mkVer: r.mk_ver,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
