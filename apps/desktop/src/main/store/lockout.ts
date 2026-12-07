/**
 * 登录失败锁定（docs 03 §9 / docs 05 §2.6 auth_failures 表）：5 次失败锁 15 分钟（持久化）。
 * 计数键 = (account_tag hex32, device_id)（docs 03 §10）；本机解锁用 device_id='local'。
 */
import { LftError } from '@lft/core';
import type { Db } from './db.ts';

export const LOCKOUT = { maxFails: 5, lockSec: 900 } as const;

export interface LockoutState {
  failCount: number;
  lockedUntil: string | null;
}

function assertKey(accountTagHex: string, deviceId: string): void {
  if (!/^[0-9a-f]{32}$/.test(accountTagHex)) throw new LftError('E_BAD_ARGS', 'account_tag 必须为 hex32');
  if (!deviceId || deviceId.length > 64) throw new LftError('E_BAD_ARGS', 'device_id 不合法');
}

function nowIso(): string {
  return new Date().toISOString();
}

interface FailureRow {
  fail_count: number;
  locked_until: string | null;
}

function queryRow(db: Db, accountTagHex: string, deviceId: string): FailureRow | undefined {
  return db
    .prepare('SELECT fail_count, locked_until FROM auth_failures WHERE account_tag = ? AND device_id = ?')
    .get(accountTagHex, deviceId) as FailureRow | undefined;
}

/** 查询当前锁定状态；锁定已过期则顺手清零并返回干净状态。 */
export function getLockoutState(db: Db, accountTagHex: string, deviceId: string): LockoutState {
  assertKey(accountTagHex, deviceId);
  const row = queryRow(db, accountTagHex, deviceId);
  if (!row) return { failCount: 0, lockedUntil: null };
  if (row.locked_until && row.locked_until <= nowIso()) {
    db.prepare('DELETE FROM auth_failures WHERE account_tag = ? AND device_id = ?').run(accountTagHex, deviceId);
    return { failCount: 0, lockedUntil: null };
  }
  return { failCount: row.fail_count, lockedUntil: row.locked_until };
}

/** 是否处于锁定期内（含剩余毫秒）。 */
export function isLockedOut(db: Db, accountTagHex: string, deviceId: string): { locked: boolean; retryAfterMs: number } {
  const st = getLockoutState(db, accountTagHex, deviceId);
  if (!st.lockedUntil) return { locked: false, retryAfterMs: 0 };
  const remain = Date.parse(st.lockedUntil) - Date.now();
  if (remain <= 0) return { locked: false, retryAfterMs: 0 };
  return { locked: true, retryAfterMs: remain };
}

/** 记录一次失败；达到 5 次即锁定 15 分钟（docs 03 §9）。返回最新状态。 */
export function recordAuthFailure(db: Db, accountTagHex: string, deviceId: string): LockoutState {
  assertKey(accountTagHex, deviceId);
  return db.transaction(() => {
    // 先清理已过期的锁
    getLockoutState(db, accountTagHex, deviceId);
    const row = queryRow(db, accountTagHex, deviceId);
    const failCount = (row?.fail_count ?? 0) + 1;    const lockedUntil =
      failCount >= LOCKOUT.maxFails ? new Date(Date.now() + LOCKOUT.lockSec * 1000).toISOString() : null;
    db.prepare(
      'INSERT INTO auth_failures (account_tag, device_id, fail_count, locked_until, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(account_tag, device_id) DO UPDATE SET fail_count = excluded.fail_count, ' +
        'locked_until = excluded.locked_until, updated_at = excluded.updated_at',
    ).run(accountTagHex, deviceId, failCount, lockedUntil, nowIso());
    return { failCount, lockedUntil };
  })();
}

/** 成功登录后清零。 */
export function clearAuthFailures(db: Db, accountTagHex: string, deviceId: string): void {
  assertKey(accountTagHex, deviceId);
  db.prepare('DELETE FROM auth_failures WHERE account_tag = ? AND device_id = ?').run(accountTagHex, deviceId);
}

/** 若处于锁定期则抛 E_LOCKED_OUT（带剩余秒数），供各登录入口统一调用。 */
export function assertNotLockedOut(db: Db, accountTagHex: string, deviceId: string): void {
  const { locked, retryAfterMs } = isLockedOut(db, accountTagHex, deviceId);
  if (locked) {
    throw new LftError('E_LOCKED_OUT', `尝试次数过多，请 ${Math.ceil(retryAfterMs / 1000)} 秒后重试`);
  }
}
