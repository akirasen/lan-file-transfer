/**
 * 本地数据库（docs 05 §2/§2.4）—— SQLite（better-sqlite3，主进程独占）。
 * schema v1：全部表结构与 docs 05 §2 保持一致；package_files 为补充表
 * （docs 05 未列，但 06 历史详情页需要文件名级记录）。
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Db = Database.Database;

export const SCHEMA_VERSION = 3;

const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- docs 05 §2.1 设备身份（单行，id 固定 'local'）
CREATE TABLE IF NOT EXISTS device_identity (
  id TEXT PRIMARY KEY,                    -- 固定 'local'
  device_id TEXT NOT NULL UNIQUE,         -- hex64（PK_dev 的 BLAKE3）
  device_name TEXT NOT NULL,              -- 用户可见名
  pk_dev TEXT NOT NULL,                   -- hex64
  cert_pem TEXT NOT NULL,                 -- 自签 X.509（M4 填充；此前为空串）
  created_at TEXT NOT NULL
);

-- docs 05 §2.2 账户（A 端账户库）
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL UNIQUE,           -- 登录名，NFKC+lower 规范
  display_name TEXT NOT NULL,             -- 姓名 ≤32
  org TEXT NOT NULL,                      -- 单位 ≤64
  status TEXT NOT NULL DEFAULT 'active',  -- active | disabled
  salt TEXT NOT NULL,                     -- hex32（本机账户库派生盐 salt_acct）
  kdf_params TEXT NOT NULL,               -- JSON {m,t,p,v}
  wrapped_mk TEXT NOT NULL,               -- b64(wrap_nonce ‖ wrapped_mk)  AEAD(KEK, MK)
  mk_ver INTEGER NOT NULL DEFAULT 1,      -- 封装版本（改口令 +1）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- docs 05 §2.2 配对设备
CREATE TABLE IF NOT EXISTS peers (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL UNIQUE,         -- hex64
  device_name TEXT NOT NULL,
  pk_dev TEXT NOT NULL,
  spki_sha256 TEXT NOT NULL,              -- hex64，TLS 钉扎
  trust TEXT NOT NULL DEFAULT 'paired',   -- paired | manual | revoked
  last_seen_at TEXT,
  ip TEXT NOT NULL DEFAULT '',            -- 最近一次发现的传输地址（v3）
  port INTEGER NOT NULL DEFAULT 0,        -- 最近一次发现的 TCP 端口（v3）
  created_at TEXT NOT NULL
);

-- docs 05 §2.3 包记录（我方生成（A 端）或收到（B 端）的包）
CREATE TABLE IF NOT EXISTS packages (
  id TEXT PRIMARY KEY,                    -- package_id（UUIDv4，与包头一致）
  direction TEXT NOT NULL,                -- sent | received | imported
  header_digest TEXT NOT NULL,            -- blake3:…
  whole_digest TEXT,                      -- 完整包摘要（发送完成/接收完成后填）
  sender_device_id TEXT,
  sender_device_name TEXT,
  sender_name TEXT NOT NULL DEFAULT '',   -- 发送者姓名（A 端操作者；B 端认领后由 manifest 补记）
  sender_org TEXT NOT NULL DEFAULT '',    -- 发送者单位
  recipient_count INTEGER NOT NULL,
  file_count INTEGER NOT NULL,            -- 明文索引中的数量（非秘密）
  total_bytes INTEGER NOT NULL,           -- 密文总量
  file_path TEXT NOT NULL,                -- .lftpack 位置
  content_state TEXT NOT NULL,            -- ready | content_pending
  created_at TEXT NOT NULL
);

-- 补充表（docs 05 §2.3 未定义；供历史详情展示文件名级记录）
CREATE TABLE IF NOT EXISTS package_files (
  package_id TEXT NOT NULL REFERENCES packages(id),
  file_id TEXT NOT NULL,
  name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime TEXT NOT NULL,
  digest TEXT NOT NULL,                   -- blake3:（明文摘要）
  chunk_count INTEGER NOT NULL,
  PRIMARY KEY (package_id, file_id)
);

CREATE TABLE IF NOT EXISTS package_recipients (
  package_id TEXT NOT NULL REFERENCES packages(id),
  account TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  org TEXT NOT NULL DEFAULT '',
  note TEXT,
  state TEXT NOT NULL DEFAULT 'pending',  -- pending | claimed | completed | failed
  updated_at TEXT,
  PRIMARY KEY (package_id, account)
);

-- docs 05 §2.3 传输作业
CREATE TABLE IF NOT EXISTS transfer_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,        -- hex32，双端对账键
  package_id TEXT NOT NULL REFERENCES packages(id),
  direction TEXT NOT NULL,                -- send | recv
  peer_device_id TEXT NOT NULL,
  state TEXT NOT NULL,                    -- DRAFT/CONNECTING/STREAMING/PAUSED/
                                          -- VERIFYING/DONE/FAILED/CORRUPT/CANCELLED
  chunk_size INTEGER NOT NULL DEFAULT 4194304,
  chunk_total INTEGER NOT NULL,
  chunks_done INTEGER NOT NULL DEFAULT 0,
  chunk_bitmap BLOB NOT NULL,             -- 位图，断点续传
  bytes_done INTEGER NOT NULL DEFAULT 0,
  rate_bps INTEGER,
  error_code TEXT,
  error_detail TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

-- docs 05 §2.3 认领会话（B 端，内存态的持久投影）
CREATE TABLE IF NOT EXISTS claim_sessions (
  id TEXT PRIMARY KEY,                    -- session uuid
  package_id TEXT NOT NULL REFERENCES packages(id),
  account_id TEXT,                        -- 解开后填
  state TEXT NOT NULL,                    -- LOCKED/UNLOCKED/LOCKED_OUT
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  unlocked_at TEXT,
  locked_at TEXT,
  created_at TEXT NOT NULL
);

-- docs 05 §2.3 失败锁定计数（防重启绕过；docs 03 §10 计数键 account_tag‖device_id）
CREATE TABLE IF NOT EXISTS auth_failures (
  account_tag TEXT NOT NULL,              -- hex32
  device_id TEXT NOT NULL,                -- 本机
  fail_count INTEGER NOT NULL,
  locked_until TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_tag, device_id)
);

-- docs 05 §6.1 审计日志（链式）
CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  object TEXT NOT NULL,
  detail TEXT NOT NULL,          -- JCS JSON
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL UNIQUE
);

-- docs 05 §6.3 链头状态（单行）
CREATE TABLE IF NOT EXISTS audit_chain_state (
  id INTEGER PRIMARY KEY CHECK (id=1),
  head_seq INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  algo TEXT NOT NULL DEFAULT 'blake3'
);

-- docs 05 §2.4 设置（KV，值 JSON）
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/** 打开（或创建）数据库并应用 schema。dataDir 必须已存在或可创建。 */
export function openDatabase(dataDir: string, fileName = 'lft.db'): Db {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, fileName));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA_SQL);
  migrateColumns(db);
  const cur = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as { value: string } | undefined;
  if (!cur) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  } else {
    const v = Number(cur.value);
    if (!Number.isInteger(v) || v > SCHEMA_VERSION) {
      db.close(); // 先释放句柄，否则调用方无法清理目录（EBUSY）
      throw new Error(`数据库 schema 版本不识别: ${cur.value}（当前支持 ≤ ${SCHEMA_VERSION}）`);
    } else if (v < SCHEMA_VERSION) {
      db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(SCHEMA_VERSION), 'schema_version');
    }
  }
  return db;
}

/** 幂等列迁移（v2：packages 补发送者姓名/单位；v3：peers 补最近发现地址）。 */
function migrateColumns(db: Db): void {
  const pkgCols = (db.prepare('PRAGMA table_info(packages)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!pkgCols.includes('sender_name')) db.exec("ALTER TABLE packages ADD COLUMN sender_name TEXT NOT NULL DEFAULT ''");
  if (!pkgCols.includes('sender_org')) db.exec("ALTER TABLE packages ADD COLUMN sender_org TEXT NOT NULL DEFAULT ''");
  const peerCols = (db.prepare('PRAGMA table_info(peers)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!peerCols.includes('ip')) db.exec("ALTER TABLE peers ADD COLUMN ip TEXT NOT NULL DEFAULT ''");
  if (!peerCols.includes('port')) db.exec("ALTER TABLE peers ADD COLUMN port INTEGER NOT NULL DEFAULT 0");
}

/** 关闭数据库（WAL checkpoint 由 SQLite 自动完成）。 */
export function closeDatabase(db: Db): void {
  db.close();
}
