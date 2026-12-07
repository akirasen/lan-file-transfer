/**
 * LFT 统一错误码（docs/06 §3.2 用户文案码 + 协议层扩展）。
 * code 为字符串枚举；协议帧与 IPC 错误面均直接透传该码。
 */
export type LftErrorCode =
  /** 参数非法/缺失 */
  | 'E_BAD_ARGS'
  /** 格式或参数版本不受支持（含 Argon2 参数超上限，防 DoS） */
  | 'E_UNSUPPORTED'
  /** 解密失败（AEAD tag / 口令错误统一表现） */
  | 'E_DECRYPT'
  /** 完整性校验失败（签名/摘要/链校验） */
  | 'E_INTEGRITY'
  /** 账户锁定中 */
  | 'E_LOCKED_OUT'
  /** 路径非法（pathguard） */
  | 'E_PATH'
  /** 文件名/路径不安全（对 docs/06 §3.2 E_PATH_UNSAFE 的别名场景） */
  | 'E_PATH_UNSAFE'
  /** 状态机不允许的迁移/当前状态不可操作 */
  | 'E_STATE'
  /** 设备/会话未解锁 */
  | 'E_LOCKED'
  /** 认证失败（账号或口令不正确） */
  | 'E_AUTH_FAILED'
  /** 网络错误（连接失败/中断） */
  | 'E_NET'
  /** 等待超时 */
  | 'E_TIMEOUT'
  /** 本地磁盘 I/O 错误 */
  | 'E_IO'
  /** 对端身份不可信（指纹/证明不符） */
  | 'E_UNTRUSTED'
  /** 磁盘空间不足 */
  | 'E_DISK_FULL'
  /** 正常关闭（ABORT 帧语义码，不作为异常上抛） */
  | 'E_OK';

export class LftError extends Error {
  readonly code: LftErrorCode;
  readonly detail?: string;

  constructor(code: LftErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'LftError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** 快捷断言：条件为假抛 E_BAD_ARGS */
export function assertArg(cond: unknown, message: string, detail?: string): asserts cond {
  if (!cond) throw new LftError('E_BAD_ARGS', message, detail);
}
