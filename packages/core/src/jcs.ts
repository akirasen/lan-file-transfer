import { LftError } from './errors.ts';

/**
 * JCS（RFC 8785）规范化序列化 —— 本项目值域的充分实现。
 *
 * 覆盖范围（docs 05 §5：manifest/header/日志 detail 均为普通 JSON）：
 * - null / boolean / number（有限数）/ string / array / object
 * - 对象键按 UTF-16 码元字典序排序（Array.prototype.sort 默认序，符合 RFC 8785）
 * - 数字序列化采用 ES6 Number::toString 规则（JSON.stringify 同规则，JCS 合规）
 * - 字符串转义与 JSON.stringify 一致（JCS 规定最短转义 + 原样 UTF-8）
 *
 * 不支持：循环引用、undefined（对象成员中的 undefined 视为不存在）、BigInt、
 * 非有限数（NaN/±Infinity 抛错）。
 */
export function jcs(value: unknown): string {
  return serialize(value);
}

function serialize(v: unknown): string {
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new LftError('E_BAD_ARGS', 'JCS: 非有限数不可序列化');
      return JSON.stringify(v);
    case 'string':
      return JSON.stringify(v);
    default:
      break;
  }
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    return '[' + v.map((x) => serialize(x)).join(',') + ']';
  }
  if (typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + serialize(obj[k])).join(',') + '}';
  }
  throw new LftError('E_BAD_ARGS', `JCS: 不支持的值类型 ${typeof v}`);
}
