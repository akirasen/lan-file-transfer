/**
 * 全局常量基线 —— 与 README §3 / docs 03 §3 / docs 05 §4 保持一致。
 *
 * ⚠ 禁改区（docs 08 §5）：本文件任何改动需设计评审，且影响全部测试向量。
 */

/** 主格式版本 */
export const FORMAT_VER = 1;

/** 包魔数（docs 05 §4.1 offset 0） */
export const MAGIC = 'LFT1' as const;

/** 明文分块大小：4 MiB（README §3） */
export const CHUNK_SIZE = 4 * 1024 * 1024;

/** Argon2id 档案与读侧上限（docs 03 §3 / §5，docs 05 §4.3） */
export const ARGON2 = {
  /** 默认内存 KiB（64 MiB） */
  mKiB: 65536,
  /** 迭代次数 */
  t: 3,
  /** 并行度 */
  p: 1,
  /** 盐长度 */
  saltLen: 16,
  /** 输出长度 */
  outLen: 32,
  /** 版本号（keybag kdf_ver 字段） */
  version: 0x13,
  /** 读侧上限：m ≤ 256 MiB */
  maxMKiB: 262144,
  /** 读侧上限：t ≤ 10 */
  maxT: 10,
  /** 读侧上限：p ≤ 4 */
  maxP: 4,
} as const;

/** 密钥与 nonce 尺寸（字节） */
export const SIZES = {
  key: 32,
  nonce: 24,
  noncePrefix: 16,
  chunkCounter: 8,
  aeadTag: 16,
  salt: 16,
  accountTag: 16,
  session: 16,
  /** Ed25519 公钥/私钥种子 */
  ed25519Pub: 32,
  ed25519Seed: 32,
  ed25519Sig: 64,
  digest: 32,
  /** keybag 单条定长（docs 05 §4.3） */
  keybagEntry: 160,
  /** 包头固定前缀：magic(4)+ver(1)+flags(1)+5×len(8×5)+layout_digest(32) */
  packFixedPrefix: 78,
  /** trailer：sig_len(4)+Ed25519(64) */
  trailer: 68,
} as const;

/** 网络常量（docs 04 §1） */
export const NET = {
  tcpPort: 45871,
  udpPort: 45872,
  mdnsService: '_lft._tcp',
  mdnsTxtVersion: 'v1',
} as const;

/**
 * 域分隔字符串（domain separation，docs 03 §3 唯一事实来源）。
 * 派生/AAD 使用的每一处 info 字符串必须在此登记。
 */
export const INFO = {
  /** 账户标签派生 */
  accountTag: 'LFT1/account-tag',
  /** 清单密钥派生 PK_acct */
  manifestKey: 'LFT1/manifest-key',
  /** 文件密钥封装 AAD 前缀 */
  fileKeyWrap: 'LFT1/file-key-wrap',
  /** 分块 AEAD AAD 前缀 */
  chunk: 'LFT1/chunk',
  /** 清单 AEAD AAD 前缀（docs 03 §6.5） */
  manifest: 'LFT1/manifest',
  /** 包头签名前缀（docs 03 §6.5） */
  header: 'LFT1/header',
  /** K_auth 派生（docs 03 §8.1） */
  auth: 'LFT1/auth',
  /** 认证证明 HMAC 前缀（docs 03 §8.1） */
  authProof: 'LFT1/auth-proof',
  /** 日志链（docs 05 §6.2） */
  log: 'LFT1/log',
  /** 设备私钥封装（本机 keyring） */
  deviceVault: 'LFT1/device-vault',
  /** 账户主密钥封装（本机） */
  accountVault: 'LFT1/account-vault',
} as const;

export type InfoKey = keyof typeof INFO;
