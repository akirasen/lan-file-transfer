/**
 * 设置 KV（docs 05 §2.4）—— 值为 JSON，带默认值表。
 */
import type { Db } from './db.ts';

/** docs 05 §2.4 设置键默认值 */
export const DEFAULT_SETTINGS: Record<string, unknown> = {
  'net.listen_port': 45871,
  'net.enable_mdns': true,
  'net.allow_discover': true,
  'net.rate_limit_bps': 0,
  'store.inbox_dir': '<data>/inbox',
  'store.outbox_dir': '<data>/outbox',
  'store.min_free_bytes': 268435456,
  'store.conflict': 'rename',
  'sec.autolock_sec': 600,
  'sec.log_mask_filename': true,
  'app.role': 'both',
  'app.language': 'zh-CN',
};

export function getSetting<T>(db: Db, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function setSetting(db: Db, key: string, value: unknown): void {
  db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, JSON.stringify(value), new Date().toISOString());
}

/** 读取设置；未设置时返回默认值（docs 05 §2.4 默认值表） */
export function getSettingWithDefault<T>(db: Db, key: string): T {
  const v = getSetting<T>(db, key);
  return v !== undefined ? v : (DEFAULT_SETTINGS[key] as T);
}

/** 幂等写入全部默认值（已设置的键不动） */
export function ensureDefaultSettings(db: Db): void {
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (getSetting(db, key) === undefined) setSetting(db, key, value);
  }
}
