/**
 * @lft/core —— 纯逻辑核心（禁依赖 Electron；docs 02 §3.2）。
 * 所有密码学构造与 docs 03/05 的 normative 定义一一对应。
 */

// 常量与错误
export * from './constants.ts';
export { LftError, assertArg, type LftErrorCode } from './errors.ts';

// 基础
export * from './bytes.ts';
export { jcs } from './jcs.ts';
export { blake3 } from '@noble/hashes/blake3.js';

// 密码学
export * from './kdf.ts';
export * from './aead.ts';
export * from './keys.ts';
export * from './keyring.ts';
export * from './manifest.ts';

// .lftpack 包格式
export * from './package.ts';

// 审计与安全
export * from './audit-chain.ts';
export * from './pathguard.ts';
