/**
 * 链式审计日志（docs 05 §6）：SQLite 持久化 + 单行链头状态。
 * entry_hash = BLAKE3("LFT1/log" ‖ prev ‖ BE64(seq) ‖ ts ‖ JCS({...}))，见 @lft/core audit-chain。
 */
import {
  appendEvent,
  GENESIS_PREV_HASH,
  jcs,
  verifyChain,
  type AuditEvent,
  type ChainedAuditEvent,
} from '@lft/core';
import type { Db } from './db.ts';

/** 本地时区 ISO 串（含偏移），如 2026-12-01T13:40:00.123+08:00 */
export function nowIsoLocal(): string {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return (
    d.getFullYear() +
    '-' + String(d.getMonth() + 1).padStart(2, '0') +
    '-' + String(d.getDate()).padStart(2, '0') +
    'T' + String(d.getHours()).padStart(2, '0') +
    ':' + String(d.getMinutes()).padStart(2, '0') +
    ':' + String(d.getSeconds()).padStart(2, '0') +
    '.' + String(d.getMilliseconds()).padStart(3, '0') +
    sign + hh + ':' + mm
  );
}

export interface AuditAppendInput {
  actor: string; // 'A:<device_id 前 12>' | 'B:<…>' | 'local'
  event: string; // docs 05 §5 事件枚举
  object: string; // package_id / session_id / file_id / '-'
  detail: unknown; // 会被 JCS 序列化（禁含口令/密钥）
}

interface Row {
  seq: number;
  ts: string;
  actor: string;
  event: string;
  object: string;
  detail: string;
  prev_hash: string;
  entry_hash: string;
}

function rowToEvent(r: Row): ChainedAuditEvent {
  return {
    seq: r.seq,
    ts: r.ts,
    actor: r.actor,
    event: r.event,
    object: r.object,
    detail: JSON.parse(r.detail),
    prev_hash: r.prev_hash,
    entry_hash: r.entry_hash,
  };
}

interface HeadRow {
  head_seq: number;
  head_hash: string;
}

function queryHead(db: Db): HeadRow | undefined {
  return db.prepare('SELECT head_seq, head_hash FROM audit_chain_state WHERE id = 1').get() as HeadRow | undefined;
}

/** 初始化链头（幂等）：head_seq=0，head_hash=genesis（32B 零） */
export function initAuditChain(db: Db): void {
  db.prepare(
    'INSERT INTO audit_chain_state (id, head_seq, head_hash, algo) VALUES (1, 0, ?, ?) ' +
      'ON CONFLICT(id) DO NOTHING',
  ).run('blake3:' + '00'.repeat(32), 'blake3');
}

/** 追加事件（事务内读链头→appendEvent→写行+更新链头）。 */
export function appendAudit(db: Db, input: AuditAppendInput): ChainedAuditEvent {
  return db.transaction(() => {
    const head = queryHead(db);
    if (!head) throw new Error('审计链未初始化（先调用 initAuditChain）');
    // appendEvent 需要上一条事件对象（取其 entry_hash）；首条传 undefined
    const last = head.head_seq > 0
      ? (db.prepare('SELECT * FROM audit_events WHERE seq = ?').get(head.head_seq) as Row | undefined)
      : undefined;
    const prevEvent = last ? rowToEvent(last) : undefined;
    const ev: AuditEvent = {
      seq: head.head_seq + 1,
      ts: nowIsoLocal(),
      actor: input.actor,
      event: input.event,
      object: input.object,
      detail: input.detail,
    };
    const chained = appendEvent(prevEvent, ev);
    db.prepare(
      'INSERT INTO audit_events (seq, ts, actor, event, object, detail, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(chained.seq, chained.ts, chained.actor, chained.event, chained.object, jcs(chained.detail), chained.prev_hash, chained.entry_hash);
    db.prepare('UPDATE audit_chain_state SET head_seq = ?, head_hash = ? WHERE id = 1').run(chained.seq, chained.entry_hash);
    return chained;
  })();
}

export interface AuditQuery {
  limit?: number;
  offset?: number;
  eventPrefix?: string;
}

/** 查询审计事件（seq 升序）。 */
export function queryAudit(db: Db, q: AuditQuery = {}): ChainedAuditEvent[] {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 10_000);
  const rows = (
    q.eventPrefix
      ? db
          .prepare("SELECT * FROM audit_events WHERE event LIKE ? || '%' ORDER BY seq LIMIT ? OFFSET ?")
          .all(q.eventPrefix, limit, q.offset ?? 0)
      : db.prepare('SELECT * FROM audit_events ORDER BY seq LIMIT ? OFFSET ?').all(limit, q.offset ?? 0)
  ) as Row[];
  return rows.map(rowToEvent);
}

/** 全链校验（docs 05 §6.4）：重算 entry_hash + prev_hash 衔接。损坏抛 E_INTEGRITY。 */
export function verifyAuditChain(db: Db): { ok: true; count: number; headHash: string } {
  const rows = db.prepare('SELECT * FROM audit_events ORDER BY seq').all() as Row[];
  const events: ChainedAuditEvent[] = rows.map(rowToEvent);
  verifyChain(events);
  const head = queryHead(db);
  return { ok: true, count: rows.length, headHash: head?.head_hash ?? '' };
}
