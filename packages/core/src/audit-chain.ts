import { blake3 } from '@noble/hashes/blake3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { be64, bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import { INFO, SIZES } from './constants.ts';
import { LftError, assertArg } from './errors.ts';
import { jcs } from './jcs.ts';

/**
 * 审计日志链（docs 05 §6.2，normative）：
 * canon      = JCS({ seq, ts, actor, event, object, detail })   // 不含 prev_hash/entry_hash
 * entry_hash = BLAKE3("LFT1/log" ‖ prev_hash_bytes(32B) ‖ BE64(seq) ‖ UTF8(ts) ‖ canon)
 * 首条 prev_hash = 32B 零。
 */

/** 日志事件（应用侧填好后追加进链） */
export interface AuditEvent {
  /** 单调递增，从 1 开始 */
  seq: number;
  /** ISO8601 时间戳（参与哈希） */
  ts: string;
  /** actor：如 "A:dev" / "B:dev" / "auditor" */
  actor: string;
  /** 事件类型（docs 05 §6.3 事件字典） */
  event: string;
  /** 操作对象：如 package_id / session_id / file_id */
  object: string;
  /** 任意 JSON 可序列化明细 */
  detail: unknown;
}

/** 首条 prev_hash：32B 零 */
export const GENESIS_PREV_HASH = new Uint8Array(SIZES.digest);

/** 规范化 JSON（不含 prev_hash/entry_hash —— docs 05 §6.2 明确排除） */
export function canonicalLogJson(e: AuditEvent): string {
  return jcs({
    seq: e.seq,
    ts: e.ts,
    actor: e.actor,
    event: e.event,
    object: e.object,
    detail: e.detail,
  });
}

/** 计算单条 entry_hash（32B 原始字节） */
export function entryHashBytes(prevHash32: Uint8Array, e: AuditEvent): Uint8Array {
  assertArg(prevHash32.length === SIZES.digest, 'prev_hash 必须 32B');
  assertArg(Number.isInteger(e.seq) && e.seq >= 0 && e.seq < 2 ** 53, 'seq 必须为安全整数');
  const parts: Uint8Array[] = [
    utf8ToBytes(INFO.log),
    prevHash32,
    be64(e.seq),
    utf8ToBytes(e.ts),
    utf8ToBytes(canonicalLogJson(e)),
  ];
  return blake3(concatBytes(...parts), { dkLen: SIZES.digest });
}

/** entry_hash 的日志文本格式："blake3:<hex>"（docs 05 §5/§6） */
export function entryHashHex(prevHash32: Uint8Array, e: AuditEvent): string {
  return 'blake3:' + bytesToHex(entryHashBytes(prevHash32, e));
}

/** 带链接字段的完整日志条目（持久化形态，对应 docs 05 §6.1 JSON 视图） */
export interface ChainedAuditEvent extends AuditEvent {
  prev_hash: string; // "blake3:<hex>"；首条为 32B 零的 hex
  entry_hash: string; // "blake3:<hex>"
}

/** 追加事件：校验 seq 连续性并计算链哈希 */
export function appendEvent(
  prev: ChainedAuditEvent | undefined,
  e: AuditEvent,
): ChainedAuditEvent {
  const expectedSeq = prev ? prev.seq + 1 : 1;
  if (e.seq !== expectedSeq) {
    throw new LftError('E_STATE', `seq 不连续: 期望 ${expectedSeq}, 实际 ${e.seq}`);
  }
  const prevBytes = prev ? hashFromHex(prev.entry_hash) : GENESIS_PREV_HASH;
  return { ...e, prev_hash: 'blake3:' + bytesToHex(prevBytes), entry_hash: entryHashHex(prevBytes, e) };
}

/** 校验整条链（seq 连续 + prev 链接 + 哈希重算）。通过返回 undefined，失败抛 E_INTEGRITY。 */
export function verifyChain(events: readonly ChainedAuditEvent[]): void {
  let prevEntryHash: string | undefined;
  let expectedSeq = 1;
  for (const e of events) {
    if (e.seq !== expectedSeq) {
      throw new LftError('E_INTEGRITY', `日志 seq 不连续: 期望 ${expectedSeq}, 实际 ${e.seq}`);
    }
    const prevBytes = prevEntryHash ? hashFromHex(prevEntryHash) : GENESIS_PREV_HASH;
    if (e.prev_hash !== 'blake3:' + bytesToHex(prevBytes)) {
      throw new LftError('E_INTEGRITY', `日志 prev_hash 断链 @ seq=${e.seq}`);
    }
    const recomputed = entryHashHex(prevBytes, e);
    if (e.entry_hash !== recomputed) {
      throw new LftError('E_INTEGRITY', `日志 entry_hash 校验失败 @ seq=${e.seq}`);
    }
    prevEntryHash = e.entry_hash;
    expectedSeq++;
  }
}

function hashFromHex(h: string): Uint8Array {
  if (!h.startsWith('blake3:')) throw new LftError('E_INTEGRITY', `哈希格式非法: ${h.slice(0, 16)}`);
  const b = hexToBytes(h.slice(7));
  assertArg(b.length === SIZES.digest, '哈希必须 32B');
  return b;
}
