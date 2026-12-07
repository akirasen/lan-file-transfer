/**
 * LFT1 帧编解码（docs/04 §3）。
 *
 * 帧头 10 字节定长：magic "LFT1"(4) + type(1) + flags(1) + length(4, u32BE ≤ 16 MiB)。
 * 帧 = 帧头 + payload。握手完成后控制帧 payload 为 K_ctrl AEAD 密文（flags bit1）。
 * DATA 帧 payload 为包文件 4 MiB 块原样字节（不加 JSON 包装，flags bit0/bit1 均为 0）。
 */
import { utf8ToBytes } from '@lft/core';

export const FRAME_MAGIC = 0x4c465431; // "LFT1"
export const FRAME_HEADER_LEN = 10;
export const FRAME_MAX_PAYLOAD = 16 * 1024 * 1024; // 16 MiB（docs/04 §6 帧长上限）
export const CTRL_MAX_PAYLOAD = 1024 * 1024; // 控制帧 ≤ 1 MiB

/** 帧类型（docs/04 §3.2） */
export const FrameType = {
  HELLO: 0x01,
  CHALLENGE: 0x02,
  AUTH_C: 0x03,
  AUTH_S: 0x04,
  PUSH_BEGIN: 0x05,
  READY: 0x06, // READY / REJECT 共用
  DATA: 0x07,
  ACK: 0x08,
  NACK: 0x09,
  PUSH_END: 0x0a,
  PUSH_RESULT: 0x0b,
  PING: 0x0c,
  PONG: 0x0d,
  ABORT: 0x0e,
  RESUME_QUERY: 0x0f,
  RESUME_INFO: 0x10,
} as const;
export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

/** flags bit1: encrypted(app-layer, K_ctrl)；bit0: compressed（v1 未用） */
export const FrameFlags = {
  COMPRESSED: 0x01,
  ENCRYPTED: 0x02,
} as const;

export interface Frame {
  type: FrameTypeValue;
  flags: number;
  payload: Uint8Array;
}

export class FrameError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** 编码一帧（含 10B 头）。 */
export function encodeFrame(type: FrameTypeValue, flags: number, payload: Uint8Array): Buffer {
  if (payload.length > FRAME_MAX_PAYLOAD) {
    throw new FrameError('E_BAD_ARGS', `帧载荷超限: ${payload.length} > ${FRAME_MAX_PAYLOAD}`);
  }
  const out = Buffer.allocUnsafe(FRAME_HEADER_LEN + payload.length);
  out.writeUInt32BE(FRAME_MAGIC, 0);
  out.writeUInt8(type, 4);
  out.writeUInt8(flags, 5);
  out.writeUInt32BE(payload.length, 6);
  Buffer.from(payload).copy(out, FRAME_HEADER_LEN);
  return out;
}

/**
 * 流式帧读取器：把任意到达的 socket 数据块喂给 push()，凑齐一帧时由 onFrame 回调。
 * magic 不符 / length 超限抛 FrameError（调用方立即 ABORT 并断开，docs/04 §3.3）。
 */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  private readonly onFrame: (f: Frame) => void;

  constructor(onFrame: (f: Frame) => void) {
    this.onFrame = onFrame;
  }

  push(chunk: Uint8Array): void {
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, Buffer.from(chunk)]);
    // 可能一次到达多帧
    for (;;) {
      if (this.buf.length < FRAME_HEADER_LEN) return;
      const magic = this.buf.readUInt32BE(0);
      if (magic !== FRAME_MAGIC) {
        throw new FrameError('E_INTEGRITY', `帧 magic 不符: 0x${magic.toString(16)}`);
      }
      const type = this.buf.readUInt8(4) as FrameTypeValue;
      const flags = this.buf.readUInt8(5);
      const length = this.buf.readUInt32BE(6);
      if (length > FRAME_MAX_PAYLOAD) {
        throw new FrameError('E_INTEGRITY', `帧长超限: ${length}`);
      }
      if (this.buf.length < FRAME_HEADER_LEN + length) return;
      const payload = Buffer.from(this.buf.subarray(FRAME_HEADER_LEN, FRAME_HEADER_LEN + length));
      this.buf = this.buf.subarray(FRAME_HEADER_LEN + length);
      this.onFrame({ type, flags, payload });
    }
  }

  /** 已缓冲但未成帧的字节数（诊断用） */
  get buffered(): number {
    return this.buf.length;
  }
}

/** JSON 控制帧 payload（JCS 单行 UTF-8）。 */
export function encodeJson(obj: object): Uint8Array {
  return utf8ToBytes(JSON.stringify(obj));
}

export function decodeJson<T = Record<string, unknown>>(payload: Uint8Array): T {
  return JSON.parse(Buffer.from(payload).toString('utf8')) as T;
}
