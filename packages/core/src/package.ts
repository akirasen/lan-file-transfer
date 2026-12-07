/**
 * .lftpack 包格式（docs 05 §4 / docs 03 §6.5）——M2 核心。
 *
 * 布局：
 *   [固定前缀 78B][header JSON][keybag 160B*n][manifest 槽表 JSON][各槽密文][file_index JSON][data 区][trailer 68B]
 *
 * 安全不变量（docs 01/03/05）：
 *   - header/file_index 明文但禁含文件名/路径/mtime/账号名（仅 file_id/大小/块数/nonce 前缀）；
 *   - 文件名、路径、备注、发送者姓名/单位只存在于按账户加密的 manifest 内；
 *   - FEK 每文件一份，数据区只加密一次；每账户清单内各持一份 wrapped_fek；
 *   - layout_digest = BLAKE3(header‖keybag‖槽表‖file_index)；
 *   - 包签名 = Ed25519( SK_dev, BLAKE3(前 78B ‖ 五区全部字节) )，写入 trailer。
 */
import { blake3 } from '@noble/hashes/blake3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { chunkAad, chunkNonce, open as aeadOpen, seal as aeadSeal } from './aead.ts';
import { be64Decode, b64decode, b64encode, randomKey32 } from './bytes.ts';
import { ARGON2, CHUNK_SIZE, FORMAT_VER, MAGIC, SIZES } from './constants.ts';
import { LftError, assertArg } from './errors.ts';
import { ed25519Keypair, ed25519Sign, ed25519Verify } from './keys.ts';
import {
  deriveManifestKey,
  openManifest,
  sealManifest,
  wrapExistingFek,
  wrappedFekToB64,
  type ManifestItem,
  type ManifestObj,
} from './manifest.ts';
import {
  KEYBAG_ENTRY_LEN,
  createAccountSecret,
  packKeybag,
  parseKeybag,
  type KeybagEntry,
} from './keyring.ts';
import { jcs } from './jcs.ts';

// ————————————————————————————————————————————————————————————
// JSON 结构（docs 05 §4.2）
// ————————————————————————————————————————————————————————————

/** 包头 sender 块 */
export interface HeaderSender {
  device_id: string; // hex64
  device_name: string;
  pub_dev: string; // b64(32B Ed25519 公钥)
}

/** 包头文件条目（禁敏感字段） */
export interface HeaderFile {
  file_id: string;
  size: number;
  chunk_count: number;
  nonce_prefix: string; // b64(16B)
}

/** 包头 JSON（明文） */
export interface PackageHeader {
  v: number;
  package_id: string;
  created_at: string;
  sender: HeaderSender;
  recipient_count: number;
  files: HeaderFile[];
  note_present: boolean;
}

/** manifest 槽表条目（明文 JSON） */
export interface ManifestSlot {
  account_tag: string; // hex32
  offset: number; // 槽密文在包内的绝对偏移
  len: number; // 槽密文长度
  nonce: string; // b64(24B)
  digest: string; // "blake3:<hex>"，槽密文摘要
}

/** manifest 槽表 JSON */
export interface ManifestSlotIndex {
  slots: ManifestSlot[];
}

/** file_index 文件条目（明文 JSON，禁敏感字段） */
export interface FileIndexEntry {
  file_id: string;
  data_offset: number; // 该文件首块密文绝对偏移
  data_len: number; // 该文件密文总长
  chunk_count: number;
  chunk_size: number;
  nonce_prefix: string; // b64(16B)
}

/** file_index JSON */
export interface FileIndex {
  data_offset_base: number; // data 区起始绝对偏移
  files: FileIndexEntry[];
}

/** 包 flags（固定前缀 bit 位，docs 05 §4.1） */
export interface PackFlags {
  notePresent: boolean;
  contentPending: boolean;
}

// ————————————————————————————————————————————————————————————
// 工具
// ————————————————————————————————————————————————————————————

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** UUIDv4（randomBytes 生成，置版本/变体位） */
export function uuidV4(): string {
  const b = randomKey32();
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** 空文件也按 1 个 final 块处理（锁定决策：chunk_count = max(1, ceil(size/CHUNK))） */
export function chunkCountFor(size: number): number {
  assertArg(Number.isInteger(size) && size >= 0, 'size 必须为非负整数');
  return size === 0 ? 1 : Math.ceil(size / CHUNK_SIZE);
}

/** 第 i 块明文长度（size=0 → 1 块 0B） */
export function blockPlainLen(size: number, chunkIndex: number, chunkSize = CHUNK_SIZE): number {
  const n = chunkCountFor(size);
  assertArg(chunkIndex >= 0 && chunkIndex < n, 'chunkIndex 越界');
  if (size === 0) return 0;
  return chunkIndex === n - 1 ? ((size - 1) % chunkSize) + 1 : chunkSize;
}

/** Σ(块明文长 + 16B tag) */
export function sumChunkCipherLens(size: number, chunkSize = CHUNK_SIZE): number {
  const n = chunkCountFor(size);
  if (size === 0) return SIZES.aeadTag;
  const lastPlain = ((size - 1) % chunkSize) + 1;
  const fullCount = (size - lastPlain) / chunkSize;
  return fullCount * (chunkSize + SIZES.aeadTag) + lastPlain + SIZES.aeadTag;
}

function digestOf(parts: Uint8Array[]): Uint8Array {
  const h = blake3.create({ dkLen: SIZES.digest });
  for (const p of parts) h.update(p);
  return h.digest();
}

function digestHex(bytes: Uint8Array): string {
  return 'blake3:' + [...digestOf([bytes])].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function tagHex(tag: Uint8Array): string {
  return [...tag].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** 包签名摘要：BLAKE3(前 78B 前缀 ‖ 五区全部字节) */
export function packSignatureDigest(prefix: Uint8Array, regions: Uint8Array[]): Uint8Array {
  return digestOf([prefix, ...regions]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ————————————————————————————————————————————————————————————
// 构建
// ————————————————————————————————————————————————————————————

export interface PackSender {
  device_id: string;
  device_name: string;
  /** 发送者（A 电脑账户）登记的姓名/单位：仅进入各接收账户的 manifest */
  name: string;
  org: string;
  /** Ed25519 种子（用于包签名） */
  devSeed: Uint8Array;
}

export interface PackRecipient {
  account: string;
  password: string;
  /** 发送者给该账户的留言（仅进入该账户 manifest） */
  note?: string;
}

export interface PackFileInput {
  /** 缺省自动生成 UUIDv4 */
  file_id?: string;
  name: string;
  rel_path: string;
  size: number;
  mtime: string;
  /** 整文件明文摘要 "blake3:<hex>" */
  digest: string;
  /** 返回第 index 块明文；最后一块为余数；空文件返回 1 个空块 */
  readChunk: (index: number) => Uint8Array;
}

export interface BuildPackageOptions {
  sender: PackSender;
  recipients: PackRecipient[];
  files: PackFileInput[];
  createdAt?: string;
  contentPending?: boolean;
}

interface BuiltFile {
  fileId: string;
  input: PackFileInput;
  chunkCount: number;
  noncePrefix: Uint8Array;
  fek: Uint8Array;
  dataLen: number;
  cipher: Uint8Array[];
}

/**
 * 构建完整 .lftpack（内存版；M4 换流式）。
 * 对每个 recipient 生成独立 MK（Argon2id 封装入 keybag），清单按账户分别加密，
 * 数据区用每文件一份的 FEK 只加密一次。
 */
export function buildPackage(opts: BuildPackageOptions): Uint8Array {
  assertArg(opts.recipients.length >= 1, '至少一个接收账户');
  assertArg(opts.files.length >= 1, '至少一个文件');
  assertArg(opts.sender.devSeed.length === SIZES.ed25519Seed, 'devSeed 必须 32B');
  assertArg(/^[0-9a-f]{64}$/.test(opts.sender.device_id), 'device_id 必须 hex64');
  for (const f of opts.files) {
    assertArg(Number.isInteger(f.size) && f.size >= 0, `文件 ${f.name} size 非法`);
  }

  const packageId = uuidV4();
  const createdAt = opts.createdAt ?? new Date().toISOString();
  const notePresent = opts.recipients.some((r) => r.note !== undefined);
  const contentPending = opts.contentPending === true;

  // —— 数据区：每文件一份 FEK，只加密一次 ——
  const built: BuiltFile[] = opts.files.map((f) => {
    const fileId = f.file_id ?? uuidV4();
    assertArg(UUID_RE.test(fileId), `file_id 必须 UUIDv4：${fileId}`);
    const chunkCount = chunkCountFor(f.size);
    const noncePrefix = randomKey32().slice(0, SIZES.noncePrefix);
    const fek = randomKey32();
    const cipher: Uint8Array[] = [];
    for (let i = 0; i < chunkCount; i++) {
      const plain = f.readChunk(i);
      const final = i === chunkCount - 1;
      assertArg(
        plain.length === blockPlainLen(f.size, i),
        `文件 ${f.name} 第 ${i} 块长度非法`,
      );
      cipher.push(aeadSeal(fek, chunkNonce(noncePrefix, i), plain, chunkAad(packageId, fileId, i, final)));
    }
    let dataLen = 0;
    for (const c of cipher) dataLen += c.length;
    assertArg(dataLen === sumChunkCipherLens(f.size), `dataLen 自洽校验失败：${f.name}`);
    return { fileId, input: f, chunkCount, noncePrefix, fek, dataLen, cipher };
  });

  // —— header（pub_dev 由 devSeed 推导，避免调用方传错）——
  const devKp = ed25519Keypair(opts.sender.devSeed);  const headerFiles: HeaderFile[] = built.map((b) => ({
    file_id: b.fileId,
    size: b.input.size,
    chunk_count: b.chunkCount,
    nonce_prefix: b64encode(b.noncePrefix),
  }));
  const header: PackageHeader = {
    v: FORMAT_VER,
    package_id: packageId,
    created_at: createdAt,
    sender: {
      device_id: opts.sender.device_id,
      device_name: opts.sender.device_name,
      pub_dev: b64encode(devKp.pub),
    },
    recipient_count: opts.recipients.length,
    files: headerFiles,
    note_present: notePresent,
  };
  const headerBytes = utf8ToBytes(jcs(header));
  const headerDigest = digestHex(headerBytes);

  // —— 各账户：MK/keybag 条目 + 按账户清单（各自 wrapped_fek）+ 槽密文 ——
  const keybagEntries: KeybagEntry[] = [];
  const sealedSlots: Array<{ accountTagHex: string; nonce: Uint8Array; sealed: Uint8Array }> = [];
  for (const r of opts.recipients) {
    const secret = createAccountSecret(r.account, r.password, packageId);
    keybagEntries.push({
      accountTag: secret.accountTag,
      salt: secret.salt,
      params: { mKiB: ARGON2.mKiB, t: ARGON2.t, p: ARGON2.p },
      kdfVer: ARGON2.version,
      wrapNonce: secret.wrapped.wrapNonce,
      wrappedMk: secret.wrapped.wrappedMk,
    });
    const pk = deriveManifestKey(secret.mk, packageId);
    const items: ManifestItem[] = built.map((b) => {
      const wrapped = wrapExistingFek(pk, packageId, b.fileId, b.fek);
      return {
        file_id: b.fileId,
        name: b.input.name,
        rel_path: b.input.rel_path,
        size: b.input.size,
        mtime: b.input.mtime,
        digest: b.input.digest,
        chunk_count: b.chunkCount,
        nonce_prefix: b64encode(b.noncePrefix),
        ...wrappedFekToB64(wrapped),
      };
    });
    const manifest: ManifestObj = {
      v: FORMAT_VER,
      package_id: packageId,
      header_digest: headerDigest,
      account: r.account,
      sender: { name: opts.sender.name, org: opts.sender.org },
      ...(r.note !== undefined ? { note: r.note } : {}),
      created_at: createdAt,
      items,
    };
    const { nonce, sealed } = sealManifest(pk, manifest, packageId, secret.accountTag);
    sealedSlots.push({ accountTagHex: tagHex(secret.accountTag), nonce, sealed });
  }

  const keybagBytes = packKeybag(keybagEntries);
  const slotsCtTotal = sealedSlots.reduce((acc, s) => acc + s.sealed.length, 0);

  // —— 槽表/file_index 自引用长度收敛（offset 为 JSON 数字，位数随值变化）——
  const slots: ManifestSlot[] = sealedSlots.map((s) => ({
    account_tag: s.accountTagHex,
    offset: 0,
    len: s.sealed.length,
    nonce: b64encode(s.nonce),
    digest: digestHex(s.sealed),
  }));
  const headerLen = headerBytes.length;
  const keybagLen = keybagBytes.length;
  let slotsLen = utf8ToBytes(jcs({ slots })).length;
  let fileIndexLen = 0;
  let dataOff = 0;
  let fileIndex: FileIndex = { data_offset_base: 0, files: [] };
  for (let round = 0; round < 10; round++) {
    const slotCtBase = SIZES.packFixedPrefix + headerLen + keybagLen + slotsLen;
    let off = slotCtBase;
    for (const s of slots) {
      s.offset = off;
      off += s.len;
    }
    const slotsJsonLen = utf8ToBytes(jcs({ slots })).length;
    const fiBase = slotCtBase + slotsCtTotal; // slotCtBase 已含槽表长度
    dataOff = fiBase + fileIndexLen;
    let fo = dataOff;
    fileIndex = {
      data_offset_base: dataOff,
      files: built.map((b) => {
        const e: FileIndexEntry = {
          file_id: b.fileId,
          data_offset: fo,
          data_len: b.dataLen,
          chunk_count: b.chunkCount,
          chunk_size: CHUNK_SIZE,
          nonce_prefix: b64encode(b.noncePrefix),
        };
        fo += b.dataLen;
        return e;
      }),
    };
    const fiJsonLen = utf8ToBytes(jcs(fileIndex)).length;
    if (slotsJsonLen === slotsLen && fiJsonLen === fileIndexLen) break;
    if (round === 9) throw new LftError('E_STATE', '槽表/file_index 长度未收敛');
    slotsLen = slotsJsonLen;
    fileIndexLen = fiJsonLen;
  }
  const slotsBytes = utf8ToBytes(jcs({ slots }));
  const fileIndexBytes = utf8ToBytes(jcs(fileIndex));
  const slotsRegion = concat(sealedSlots.map((s) => s.sealed));
  const dataRegion = concat(built.flatMap((b) => b.cipher));

  // —— 固定前缀 ——
  const layoutDigest = digestOf([headerBytes, keybagBytes, slotsBytes, fileIndexBytes]);
  const prefix = new Uint8Array(SIZES.packFixedPrefix);
  prefix.set(utf8ToBytes(MAGIC), 0);
  prefix[4] = FORMAT_VER;
  prefix[5] = (contentPending ? 0b10 : 0) | (notePresent ? 0b01 : 0);
  const dv = new DataView(prefix.buffer);
  dv.setBigUint64(6, BigInt(headerLen), false);
  dv.setBigUint64(14, BigInt(keybagLen), false);
  dv.setBigUint64(22, BigInt(slotsBytes.length), false);
  dv.setBigUint64(30, BigInt(fileIndexBytes.length), false);
  dv.setBigUint64(38, BigInt(dataRegion.length), false);
  prefix.set(layoutDigest, 46);

  // —— 签名与 trailer ——
  const sigMsg = packSignatureDigest(prefix, [headerBytes, keybagBytes, slotsBytes, slotsRegion, fileIndexBytes, dataRegion]);
  const sig = ed25519Sign(opts.sender.devSeed, sigMsg);
  const trailer = new Uint8Array(SIZES.trailer);
  new DataView(trailer.buffer).setUint32(0, sig.length, false);
  trailer.set(sig, 4);

  return concat([prefix, headerBytes, keybagBytes, slotsBytes, slotsRegion, fileIndexBytes, dataRegion, trailer]);
}

// ————————————————————————————————————————————————————————————
// 解析
// ————————————————————————————————————————————————————————————

export interface ParsedPackage {
  formatVer: number;
  flags: PackFlags;
  header: PackageHeader;
  headerBytes: Uint8Array;
  keybagEntries: KeybagEntry[];
  slots: ManifestSlot[];
  slotCiphertexts: Uint8Array[];
  fileIndex: FileIndex;
  data: Uint8Array;
  sig: Uint8Array;
}

/**
 * 解析并完整校验 .lftpack：
 * magic/版本/长度边界/槽连续性/layout_digest/禁敏感字段/data 区覆盖/包签名/槽摘要。
 */
export function parsePackage(bytes: Uint8Array): ParsedPackage {
  const min = SIZES.packFixedPrefix + SIZES.trailer;
  if (bytes.length < min) throw new LftError('E_UNSUPPORTED', '不是 LFT1 包：长度不足');
  const magic = new TextDecoder().decode(bytes.slice(0, 4));
  if (magic !== MAGIC) throw new LftError('E_UNSUPPORTED', `魔数不符：${magic}`);
  const formatVer = bytes[4]!;
  if (formatVer !== FORMAT_VER) throw new LftError('E_UNSUPPORTED', `不支持的 format_ver=${formatVer}`);
  const flagBits = bytes[5]!;
  const flags: PackFlags = {
    contentPending: (flagBits & 0b10) !== 0,
    notePresent: (flagBits & 0b01) !== 0,
  };
  const headerLen = Number(be64Decode(bytes, 6));
  const keybagLen = Number(be64Decode(bytes, 14));
  const slotsLen = Number(be64Decode(bytes, 22));
  const fileIndexLen = Number(be64Decode(bytes, 30));
  const dataLen = Number(be64Decode(bytes, 38));
  const layoutDigest = bytes.slice(46, 78);

  const headerOff = SIZES.packFixedPrefix;
  const keybagOff = headerOff + headerLen;
  const slotsOff = keybagOff + keybagLen;
  const slotCtBase = slotsOff + slotsLen;
  if (keybagLen % KEYBAG_ENTRY_LEN !== 0) throw new LftError('E_INTEGRITY', 'keybag 长度非 160B 整数倍');
  if (keybagLen === 0) throw new LftError('E_INTEGRITY', 'keybag 为空');
  if (bytes.length < slotCtBase + SIZES.trailer) throw new LftError('E_INTEGRITY', '包被截断');

  const headerBytes = bytes.slice(headerOff, keybagOff);
  const keybagBytes = bytes.slice(keybagOff, keybagOff + keybagLen);
  const slotsBytes = bytes.slice(slotsOff, slotsOff + slotsLen);
  const slotIndex = JSON.parse(new TextDecoder().decode(slotsBytes)) as ManifestSlotIndex;
  const slots = slotIndex.slots ?? [];
  const slotCiphertexts: Uint8Array[] = [];
  let expectedOff = slotCtBase;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i]!;
    if (!Number.isInteger(s.offset) || !Number.isInteger(s.len) || s.len <= 0) {
      throw new LftError('E_INTEGRITY', `槽 ${i} offset/len 非法`);
    }
    if (s.offset !== expectedOff) throw new LftError('E_INTEGRITY', `槽 ${i} 不连续：期望偏移 ${expectedOff} 实际 ${s.offset}`);
    expectedOff += s.len;
    slotCiphertexts.push(bytes.slice(s.offset, s.offset + s.len));
  }
  const fileIndexOff = expectedOff;
  const dataOff = fileIndexOff + fileIndexLen;
  const total = dataOff + dataLen + SIZES.trailer;
  if (total !== bytes.length) throw new LftError('E_INTEGRITY', `长度边界不符：期望 ${total} 实际 ${bytes.length}`);

  const fileIndexBytes = bytes.slice(fileIndexOff, dataOff);
  const data = bytes.slice(dataOff, dataOff + dataLen);
  const trailerOff = dataOff + dataLen;
  const sigLen = new DataView(bytes.buffer, bytes.byteOffset + trailerOff, 4).getUint32(0, false);
  if (sigLen !== SIZES.ed25519Sig) throw new LftError('E_INTEGRITY', `sig_len 非法：${sigLen}`);
  const sig = bytes.slice(trailerOff + 4, trailerOff + 4 + sigLen);

  // 布局摘要（常时比较）
  const expectLayout = digestOf([headerBytes, keybagBytes, slotsBytes, fileIndexBytes]);
  if (!timingSafe(expectLayout, layoutDigest)) throw new LftError('E_INTEGRITY', 'layout_digest 不符');

  // 结构解析与禁敏感字段检查
  const header = JSON.parse(new TextDecoder().decode(headerBytes)) as PackageHeader;
  assertPackageHeader(header);
  const keybagEntries = parseKeybag(keybagBytes, keybagLen / KEYBAG_ENTRY_LEN);
  if (keybagEntries.length !== header.recipient_count) {
    throw new LftError('E_INTEGRITY', `recipient_count 与 keybag 条数不符：${header.recipient_count} vs ${keybagEntries.length}`);
  }
  const fileIndex = JSON.parse(new TextDecoder().decode(fileIndexBytes)) as FileIndex;
  assertFileIndex(fileIndex, header, dataOff);
  // data 区连续覆盖
  let expectData = dataOff;
  for (const e of fileIndex.files) {
    if (e.data_offset !== expectData) throw new LftError('E_INTEGRITY', `data 区不连续：file_id=${e.file_id}`);
    expectData += e.data_len;
  }
  if (expectData !== dataOff + dataLen) throw new LftError('E_INTEGRITY', 'data 区总长与 file_index 不符');

  // 包签名（前 78B + 五区）
  const sigMsg = digestOf([
    bytes.slice(0, SIZES.packFixedPrefix),
    headerBytes,
    keybagBytes,
    slotsBytes,
    ...slotCiphertexts,
    fileIndexBytes,
    data,
  ]);
  const pubDev = b64decode(header.sender.pub_dev);
  if (!ed25519Verify(pubDev, sigMsg, sig)) throw new LftError('E_INTEGRITY', '包签名验签失败');

  // 槽摘要逐一校验（先于任何解密）
  for (let i = 0; i < slots.length; i++) {
    if (slots[i]!.digest !== digestHex(slotCiphertexts[i]!)) throw new LftError('E_INTEGRITY', `槽 ${i} 摘要不符`);
  }

  return { formatVer, flags, header, headerBytes, keybagEntries, slots, slotCiphertexts, fileIndex, data, sig };
}

const HEADER_FORBIDDEN_KEYS = ['name', 'rel_path', 'mtime', 'account', 'org', 'note'];

/** docs 05 §4.2：header 禁含敏感字段 + 结构校验 */
export function assertPackageHeader(header: PackageHeader): void {
  assertArg(header && typeof header === 'object', 'header 结构非法');
  assertArg(header.v === FORMAT_VER, `header.v 必须 ${FORMAT_VER}`);
  assertArg(UUID_RE.test(header.package_id), 'package_id 必须 UUIDv4');
  assertArg(typeof header.created_at === 'string' && header.created_at.length > 0, 'created_at 非法');
  assertArg(/^[0-9a-f]{64}$/.test(header.sender.device_id), 'sender.device_id 必须 hex64');
  assertArg(typeof header.sender.device_name === 'string', 'sender.device_name 非法');
  assertArg(b64decode(header.sender.pub_dev).length === SIZES.ed25519Pub, 'sender.pub_dev 必须 32B');
  assertArg(Array.isArray(header.files) && header.files.length >= 1, 'files 至少 1 项');
  assertArg(typeof header.recipient_count === 'number' && header.recipient_count >= 1, 'recipient_count 非法');
  assertArg(typeof header.note_present === 'boolean', 'note_present 非法');
  for (const key of HEADER_FORBIDDEN_KEYS) {
    if (key in header) throw new LftError('E_INTEGRITY', `header 禁含敏感字段：${key}`);
  }
  for (const f of header.files) {
    assertArg(UUID_RE.test(f.file_id), 'file_id 必须 UUIDv4');
    assertArg(Number.isInteger(f.size) && f.size >= 0, 'size 非法');
    assertArg(Number.isInteger(f.chunk_count) && f.chunk_count >= 1, 'chunk_count 非法');
    assertArg(b64decode(f.nonce_prefix).length === SIZES.noncePrefix, 'nonce_prefix 必须 16B');
    if (chunkCountFor(f.size) !== f.chunk_count) {
      throw new LftError('E_INTEGRITY', `chunk_count 与 size 不符：file_id=${f.file_id}`);
    }
  }
}

function assertFileIndex(fi: FileIndex, header: PackageHeader, dataOff: number): void {
  assertArg(fi && Array.isArray(fi.files), 'file_index 结构非法');
  assertArg(fi.data_offset_base === dataOff, 'data_offset_base 必须等于 data 区起始偏移');
  if (fi.files.length !== header.files.length) throw new LftError('E_INTEGRITY', 'file_index 与 header 文件数不符');
  const byId = new Map(header.files.map((f) => [f.file_id, f]));
  for (const key of HEADER_FORBIDDEN_KEYS) {
    if (key in fi) throw new LftError('E_INTEGRITY', `file_index 禁含敏感字段：${key}`);
  }
  for (const e of fi.files) {
    const h = byId.get(e.file_id);
    if (!h) throw new LftError('E_INTEGRITY', `file_index 含未知 file_id：${e.file_id}`);
    assertArg(e.chunk_size === CHUNK_SIZE, 'chunk_size 必须 4MiB');
    assertArg(Number.isInteger(e.data_len) && e.data_len > 0, 'data_len 非法');
    assertArg(Number.isInteger(e.data_offset) && e.data_offset >= dataOff, 'data_offset 越界');
    if (sumChunkCipherLens(h.size, e.chunk_size) !== e.data_len) {
      throw new LftError('E_INTEGRITY', `data_len 与 size 不符：file_id=${e.file_id}`);
    }
    if (e.nonce_prefix !== h.nonce_prefix) throw new LftError('E_INTEGRITY', 'nonce_prefix 与 header 不一致');
    if (e.chunk_count !== h.chunk_count) throw new LftError('E_INTEGRITY', 'chunk_count 与 header 不一致');
  }
}

function timingSafe(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

// ————————————————————————————————————————————————————————————
// 认领/解密辅助（内存版；M5 换流式）
// ————————————————————————————————————————————————————————————

/** 解封某账户槽密文（digest/AAD 已由 parsePackage+openManifest 校验），返回 manifest 对象 */
export function openSlot(parsed: ParsedPackage, accountTag16: Uint8Array, mk: Uint8Array): ManifestObj {
  const idx = parsed.slots.findIndex((s) => s.account_tag === tagHex(accountTag16));
  if (idx < 0) throw new LftError('E_DECRYPT', '本包内无此账户的清单槽');
  const slot = parsed.slots[idx]!;
  const pk = deriveManifestKey(mk, parsed.header.package_id);
  return openManifest(pk, b64decode(slot.nonce), parsed.slotCiphertexts[idx]!, parsed.header.package_id, accountTag16);
}

/** 用 manifest 条目与 FEK 解密第 index 块（内存版） */
export function decryptChunk(
  parsed: ParsedPackage,
  item: Pick<ManifestItem, 'file_id' | 'size' | 'chunk_count' | 'nonce_prefix'>,
  fek: Uint8Array,
  chunkIndex: number,
): Uint8Array {
  assertArg(chunkIndex >= 0 && chunkIndex < item.chunk_count, 'chunkIndex 越界');
  const entry = parsed.fileIndex.files.find((e) => e.file_id === item.file_id);
  if (!entry) throw new LftError('E_INTEGRITY', `file_index 缺少 ${item.file_id}`);
  const cs = entry.chunk_size;
  const final = chunkIndex === item.chunk_count - 1;
  const lastPlain = item.size === 0 ? 0 : ((item.size - 1) % cs) + 1;
  const plainAt = (i: number) => (i === item.chunk_count - 1 ? lastPlain : cs);
  // entry.data_offset 是包内绝对偏移；parsed.data 从 data_offset_base 开始
  let abs = entry.data_offset - parsed.fileIndex.data_offset_base;
  for (let i = 0; i < chunkIndex; i++) abs += plainAt(i) + SIZES.aeadTag;
  const ctLen = plainAt(chunkIndex) + SIZES.aeadTag;
  const ct = parsed.data.slice(abs, abs + ctLen);
  const prefix = b64decode(item.nonce_prefix);
  return aeadOpen(fek, chunkNonce(prefix, chunkIndex), ct, chunkAad(parsed.header.package_id, item.file_id, chunkIndex, final));
}
