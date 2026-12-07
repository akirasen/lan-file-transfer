/**
 * 协议消息类型与校验（docs/04 §4）。所有消息必含 v:1 与 proto:"lft/1"。
 */
import { LftError } from '@lft/core';

export function protoHeader(): { v: number; proto: string } {
  return { v: 1, proto: 'lft/1' };
}

export function requireProto(obj: Record<string, unknown>): void {
  if (obj['v'] !== 1 || obj['proto'] !== 'lft/1') {
    throw new LftError('E_UNSUPPORTED', `协议版本不符: v=${String(obj['v'])}, proto=${String(obj['proto'])}`);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const BLAKE3_RE = /^blake3:[0-9a-f]{64}$/;

export function assertUuid(v: unknown, field: string): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new LftError('E_BAD_ARGS', `${field} 不是 UUIDv4`);
  return v;
}
export function assertHex32(v: unknown, field: string): string {
  if (typeof v !== 'string' || !HEX32_RE.test(v)) throw new LftError('E_BAD_ARGS', `${field} 不是 hex32`);
  return v;
}
export function assertHex64(v: unknown, field: string): string {
  if (typeof v !== 'string' || !HEX64_RE.test(v)) throw new LftError('E_BAD_ARGS', `${field} 不是 hex64`);
  return v;
}
export function assertDigest(v: unknown, field: string): string {
  if (typeof v !== 'string' || !BLAKE3_RE.test(v)) throw new LftError('E_BAD_ARGS', `${field} 不是 blake3:hex64`);
  return v;
}
export function assertB64_32(v: unknown, field: string): Buffer {
  if (typeof v !== 'string') throw new LftError('E_BAD_ARGS', `${field} 不是 base64`);
  const buf = Buffer.from(v, 'base64');
  if (buf.length !== 32) throw new LftError('E_BAD_ARGS', `${field} 不是 32B`);
  return buf;
}

export interface PushBeginMsg {
  v: number;
  proto: string;
  package_id: string;
  header_len: number;
  header_digest: string;
  manifest_slots: Array<{ account_tag: string; len: number; offset: number }>;
  total_bytes: number;
  file_count: number;
  note_present: boolean;
  resume: boolean;
}

export interface ReadyMsg {
  v: number;
  proto: string;
  inbox_file: string;
  resume_from: number;
}
export interface RejectMsg {
  v: number;
  proto: string;
  code: string;
  detail?: string;
}

export interface AckMsg {
  v: number;
  proto: string;
  next_index: number;
  window: number;
}
export interface NackMsg {
  v: number;
  proto: string;
  index: number;
  code: string;
}

export interface PushEndMsg {
  v: number;
  proto: string;
  package_id: string;
  whole_digest: string;
  chunk_total: number;
}

export interface PushResultMsg {
  v: number;
  proto: string;
  ok: boolean;
  inbox_id?: string;
  verify_ms?: number;
  code?: string;
}

export interface ResumeQueryMsg {
  v: number;
  proto: string;
  package_id: string;
  header_digest: string;
}
export interface ResumeInfoMsg {
  v: number;
  proto: string;
  found: boolean;
  chunks_have?: number;
  bitmap_b64?: string;
}

export interface AbortMsg {
  v: number;
  proto: string;
  code: string;
  detail?: string;
}

/** 校验 PUSH_BEGIN 消息（docs/04 §4.2） */
export function parsePushBegin(o: Record<string, unknown>): PushBeginMsg {
  requireProto(o);
  const slotsRaw = o['manifest_slots'];
  if (!Array.isArray(slotsRaw) || slotsRaw.length === 0) throw new LftError('E_BAD_ARGS', 'manifest_slots 必须为非空数组');
  const manifest_slots = slotsRaw.map((s) => {
    const slot = s as Record<string, unknown>;
    const len = Number(slot['len']);
    const offset = Number(slot['offset']);
    if (!Number.isInteger(len) || len < 0 || !Number.isInteger(offset) || offset < 0) {
      throw new LftError('E_BAD_ARGS', '槽 offset/len 非法');
    }
    return { account_tag: assertHex32(slot['account_tag'], 'account_tag'), len, offset };
  });
  const header_len = Number(o['header_len']);
  const total_bytes = Number(o['total_bytes']);
  const file_count = Number(o['file_count']);
  if (!Number.isInteger(header_len) || header_len < 2 || !Number.isInteger(total_bytes) || total_bytes < 1 || !Number.isInteger(file_count) || file_count < 1) {
    throw new LftError('E_BAD_ARGS', 'PUSH_BEGIN 数值字段非法');
  }
  return {
    v: 1,
    proto: 'lft/1',
    package_id: assertUuid(o['package_id'], 'package_id'),
    header_len,
    header_digest: assertDigest(o['header_digest'], 'header_digest'),
    manifest_slots,
    total_bytes,
    file_count,
    note_present: o['note_present'] === true,
    resume: o['resume'] === true,
  };
}
