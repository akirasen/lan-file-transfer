import { LftError } from './errors.ts';

/**
 * 相对路径安全检查（docs 01 FR-SEND-06 / docs 05 §4.2 可见性红线）。
 *
 * 规则：
 * - 仅接受相对路径，分隔符统一为 '/'（输入中的 '\' 视为非法字符，不接受）
 * - 组件禁止：空、'.'、'..'（防穿越）、Windows 保留名、结尾的 '.' 或空格
 * - 组件禁止字符：ASCII 控制符与 `< > : " | ? *`（docs 01 兼容性表）；'\'' 反斜杠
 * - 长度限制：单组件 ≤ 255 字符，全路径 ≤ 1024 字符
 * 返回规范化后的安全相对路径（'/' 分隔），任何违规抛 E_PATH。
 */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const FORBIDDEN_CHARS = /[<>:"|?*\\]/;
const MAX_COMPONENT = 255;
const MAX_PATH = 1024;

export function sanitizeRelPath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new LftError('E_PATH', '路径不能为空');
  }
  if (input.length > MAX_PATH) {
    throw new LftError('E_PATH', `路径超过 ${MAX_PATH} 字符上限`);
  }
  // 探测绝对路径：盘符 / UNC / 根分隔
  if (/^[a-zA-Z]:/.test(input)) throw new LftError('E_PATH', '禁止盘符路径');
  if (input.startsWith('//') || input.startsWith('\\\\')) throw new LftError('E_PATH', '禁止 UNC 路径');
  if (input.startsWith('/') || input.startsWith('\\')) throw new LftError('E_PATH', '禁止绝对路径');

  const components = input.split('/');
  if (components.length === 0 || components.every((c) => c.length === 0)) {
    throw new LftError('E_PATH', '路径组件为空');
  }
  for (const comp of components) {
    checkComponent(comp);
  }
  const out = components.join('/');
  if (out.length > MAX_PATH) throw new LftError('E_PATH', '路径规范化后超长');
  return out;
}

function checkComponent(comp: string): void {
  if (comp.length === 0) throw new LftError('E_PATH', '路径存在空组件（连续分隔符）');
  if (comp === '.' || comp === '..') {
    throw new LftError('E_PATH', `禁止相对穿越组件: "${comp}"`);
  }
  if (comp.length > MAX_COMPONENT) {
    throw new LftError('E_PATH', `组件超过 ${MAX_COMPONENT} 字符: ${comp.slice(0, 32)}…`);
  }
  for (let i = 0; i < comp.length; i++) {
    const c = comp.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) {
      throw new LftError('E_PATH', '路径含控制字符');
    }
  }
  if (FORBIDDEN_CHARS.test(comp)) {
    throw new LftError('E_PATH', `路径含非法字符 < > : " | ? * \\ : "${truncate(comp)}"`);
  }
  if (comp.endsWith('.') || comp.endsWith(' ')) {
    throw new LftError('E_PATH', `组件禁止以 '.' 或空格结尾: "${truncate(comp)}"`);
  }
  // 保留名带任意扩展名同样拒绝（CON.txt / com1.tar.gz），按主干名判定
  const stem = comp.replace(/\.[^.]*$/, '') || comp;
  if (RESERVED_NAMES.test(stem)) {
    throw new LftError('E_PATH', `组件为 Windows 保留名: "${truncate(comp)}"`);
  }
}

function truncate(s: string): string {
  return s.length > 32 ? s.slice(0, 32) + '…' : s;
}

/** 布尔版本（UI 预校验用） */
export function isSafeRelPath(input: string): boolean {
  try {
    sanitizeRelPath(input);
    return true;
  } catch {
    return false;
  }
}
