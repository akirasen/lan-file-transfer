import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendEvent,
  canonicalLogJson,
  entryHashHex,
  GENESIS_PREV_HASH,
  verifyChain,
  type ChainedAuditEvent,
  type AuditEvent,
} from '../src/audit-chain.ts';
import { LftError } from '../src/errors.ts';

function ev(seq: number, ts: string, event: string, object: string, detail: unknown): AuditEvent {
  return { seq, ts, actor: 'A:dev', event, object, detail };
}

/** docs 05 §6.2 规范：canon 不含 prev_hash/entry_hash */
test('canonicalLogJson：排除链字段、键序规范', () => {
  const e = ev(1, '2026-12-01T10:00:00+08:00', 'package.created', 'pkg-1', { b: 2, a: 1 });
  assert.equal(
    canonicalLogJson(e),
    '{"actor":"A:dev","detail":{"a":1,"b":2},"event":"package.created","object":"pkg-1","seq":1,"ts":"2026-12-01T10:00:00+08:00"}',
  );
});

/** docs 05 §6.2 公式逐字段验证：域前缀 ‖ prev ‖ BE64(seq) ‖ ts ‖ canon */
test('entry_hash 确定性：同输入同哈希（docs 05 §6.2）', () => {
  const e = ev(1, '2026-12-01T10:00:00+08:00', 'package.created', 'pkg-1', { files: 3 });
  const h1 = entryHashHex(GENESIS_PREV_HASH, e);
  const h2 = entryHashHex(GENESIS_PREV_HASH, e);
  assert.equal(h1, h2);
  assert.match(h1, /^blake3:[0-9a-f]{64}$/);
  // 任一字段变化 → 哈希变化
  assert.notEqual(h1, entryHashHex(GENESIS_PREV_HASH, { ...e, seq: 2 }));
  assert.notEqual(h1, entryHashHex(GENESIS_PREV_HASH, { ...e, ts: '2026-12-01T10:00:01+08:00' }));
  assert.notEqual(h1, entryHashHex(GENESIS_PREV_HASH, { ...e, event: 'package.exported' }));
  assert.notEqual(h1, entryHashHex(GENESIS_PREV_HASH, { ...e, detail: { files: 4 } }));
  // prev_hash 参与
  const otherPrev = new Uint8Array(32).fill(1);
  assert.notEqual(h1, entryHashHex(otherPrev, e));
});

test('appendEvent：seq 连续性 + 首条 genesis（docs 05 §6.1）', () => {
  const e1 = appendEvent(undefined, ev(1, 'T1', 'package.created', 'p1', {}));
  assert.equal(e1.prev_hash, 'blake3:' + '00'.repeat(32)); // 首条 prev 为 32B 零
  assert.match(e1.entry_hash, /^blake3:[0-9a-f]{64}$/);
  const e2 = appendEvent(e1, ev(2, 'T2', 'transfer.started', 's1', {}));
  assert.equal(e2.prev_hash, e1.entry_hash);
  // seq 跳号 → E_STATE
  assert.throws(() => appendEvent(e1, ev(5, 'T5', 'x', 'y', {})), (err: unknown) => err instanceof LftError && err.code === 'E_STATE');
});

/** docs 05 §6.4：链校验（重算 + 断链检测） */
test('verifyChain：合法链通过；篡改/断链/重排抛 E_INTEGRITY', () => {
  const e1 = appendEvent(undefined, ev(1, 'T1', 'package.created', 'p1', { files: 2 })) as ChainedAuditEvent;
  const e2 = appendEvent(e1, ev(2, 'T2', 'transfer.started', 's1', { peer: 'B' })) as ChainedAuditEvent;
  const e3 = appendEvent(e2, ev(3, 'T3', 'decrypt.completed', 'f1', { ms: 812 })) as ChainedAuditEvent;
  verifyChain([e1, e2, e3]); // 不抛

  // 篡改 detail → 重算不一致
  const tampered = { ...e2, detail: { peer: 'C' } };
  assert.throws(() => verifyChain([e1, tampered, e3]), (err: unknown) => err instanceof LftError && err.code === 'E_INTEGRITY');
  // 断链：e3.prev_hash 被改
  const broken = { ...e3, prev_hash: 'blake3:' + '11'.repeat(32) };
  assert.throws(() => verifyChain([e1, e2, broken]), (err: unknown) => err instanceof LftError && err.code === 'E_INTEGRITY');
  // 重排（seq 顺序错）
  assert.throws(() => verifyChain([e2, e1, e3]), (err: unknown) => err instanceof LftError && err.code === 'E_INTEGRITY');
  // 篡改 ts（即使 detail 不变）
  const tShift = { ...e2, ts: '2030-01-01T00:00:00+08:00' };
  assert.throws(() => verifyChain([e1, tShift, e3]), (err: unknown) => err instanceof LftError && err.code === 'E_INTEGRITY');
});

test('空链通过校验', () => {
  verifyChain([]);
});
