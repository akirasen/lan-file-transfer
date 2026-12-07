/**
 * 设备身份（docs 03 §7 / docs 05 §2.1）。
 * - SK_dev（Ed25519 32B 种子）经 SecretBox 封装后存 settings 'device.seed_enc'
 * - PK_dev 与 device_id（PK_dev 的 BLAKE3，hex64）存 device_identity 单行
 * - cert_pem（自签 X.509）在 M4 TLS 接入时填充，此前为空串
 */
import { blake3, ed25519Keypair, randomKey32, wipe } from '@lft/core';
import { SIZES } from '@lft/core';
import { appendAudit } from './auditlog.ts';
import type { Db } from './db.ts';
import type { SecretBox } from './secretbox.ts';

export interface DeviceIdentity {
  deviceId: string; // hex64
  pkDev: string; // hex64
  seed: Uint8Array; // 32B —— 仅内存，用毕 wipe
  deviceName: string;
  createdAt: string;
}

const DEVICE_SEED_KEY = 'device.seed_enc';

/** 首次调用生成身份并落库；此后从库恢复。box 用于封装种子（safeStorage/AEAD）。 */
export function ensureDeviceIdentity(db: Db, box: SecretBox, deviceName?: string): DeviceIdentity {
  const existing = loadDeviceIdentity(db, box);
  if (existing) return existing;

  const seed = randomKey32();
  const kp = ed25519Keypair(seed);
  const pkHex = Buffer.from(kp.pub).toString('hex');
  // docs 05 §2.1：device_id = hex(BLAKE3(PK_dev))
  const deviceId = Buffer.from(blake3(kp.pub, { dkLen: SIZES.digest })).toString('hex');
  const createdAt = new Date().toISOString();
  const name = deviceName?.trim() || '我的设备';

  const enc = box.seal(seed);
  db.transaction(() => {
    db.prepare(
      'INSERT INTO device_identity (id, device_id, device_name, pk_dev, cert_pem, created_at) ' +
        "VALUES ('local', ?, ?, ?, '', ?)",
    ).run(deviceId, name, pkHex, createdAt);
    upsertSettingRaw(db, DEVICE_SEED_KEY, Buffer.from(enc).toString('base64'));
  })();

  const identity: DeviceIdentity = { deviceId, pkDev: pkHex, seed, deviceName: name, createdAt };
  // docs/05 §5：设备首次创建必须落审计（链已由调用方 initAuditChain 初始化）
  appendAudit(db, { actor: 'system', event: 'device.created', object: deviceId, detail: { device_name: name } });
  return identity;
}

/** 从库恢复设备身份（未初始化返回 undefined）。 */
export function loadDeviceIdentity(db: Db, box: SecretBox): DeviceIdentity | undefined {
  const row = db
    .prepare('SELECT device_id, device_name, pk_dev, created_at FROM device_identity WHERE id = ?')
    .get('local') as { device_id: string; device_name: string; pk_dev: string; created_at: string } | undefined;
  if (!row) return undefined;
  const seedEnc = getSettingRaw(db, DEVICE_SEED_KEY);
  if (!seedEnc) throw new Error('设备身份行存在但种子缺失（库被部分破坏）');
  const seed = box.open(Buffer.from(seedEnc, 'base64'));
  if (seed.length !== 32) {
    wipe(seed);
    throw new Error('设备种子长度不合法');
  }
  return { deviceId: row.device_id, pkDev: row.pk_dev, seed, deviceName: row.device_name, createdAt: row.created_at };
}

/** 重置设备身份（docs 05 §5 device.reset 事件由调用方记审计）。旧种子即刻失效。 */
export function resetDeviceIdentity(db: Db, box: SecretBox, deviceName?: string): DeviceIdentity {
  db.prepare("DELETE FROM device_identity WHERE id = 'local'").run();
  db.prepare('DELETE FROM settings WHERE key = ?').run(DEVICE_SEED_KEY);
  return ensureDeviceIdentity(db, box, deviceName);
}

function upsertSettingRaw(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, new Date().toISOString());
}

function getSettingRaw(db: Db, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}
