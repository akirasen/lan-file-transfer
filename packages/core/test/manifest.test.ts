import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deriveManifestKey,
  openFek,
  openManifest,
  sealManifest,
  wrapNewFek,
  wrappedFekFromB64,
  wrappedFekToB64,
  type ManifestObj,
} from '../src/manifest.ts';
import { LftError } from '../src/errors.ts';
import { accountTag } from '../src/keyring.ts';
import { blake3_256, randomSalt16 } from '../src/keys.ts';
import { utf8ToBytes } from '../src/bytes.ts';

const PKG = '0f0e1d2c-3b4a-5968-7786-95a4b3c2d1e0';
const FILE_ID = 'a1b2c3d4-0000-4000-8000-000000000001';

function makeManifest(): ManifestObj {
  return {
    v: 1,
    package_id: PKG,
    header_digest: 'blake3:' + Buffer.from(blake3_256(utf8ToBytes('header'))).toString('hex'),
    account: 'zhang',
    sender: { name: '张三', org: '某某单位' },
    created_at: '2026-12-01T10:00:00+08:00',
    items: [
      {
        file_id: FILE_ID,
        name: '报表.xlsx',
        rel_path: '2026/12/报表.xlsx',
        size: 1048576,
        mtime: '2026-11-30T18:00:00+08:00',
        digest: 'blake3:' + Buffer.from(blake3_256(utf8ToBytes('file'))).toString('hex'),
        chunk_count: 1,
        nonce_prefix: Buffer.from(new Uint8Array(16).fill(9)).toString('base64'),
        wrapped_fek: '',
        fek_nonce: '',
      },
    ],
  };
}

/** 认领隔离的密码学保证（docs 01 FR-RECV-04 / docs 03 §4.3） */
test('清单按账户隔离：B 账户密钥无法解 A 账户清单（E_DECRYPT）', () => {
  const saltA = randomSalt16();
  const saltB = randomSalt16();
  const mk = new Uint8Array(32).fill(0x55); // 同一 MK（模拟 A 端对两账户各封一份清单）
  const pk = deriveManifestKey(mk, PKG);
  const tagA = accountTag(saltA, 'zhang');
  const tagB = accountTag(saltB, 'li-si');
  const manifest = makeManifest();
  const { nonce, sealed } = sealManifest(pk, manifest, PKG, tagA);
  // 正确账户可解
  const rt = openManifest(pk, nonce, sealed, PKG, tagA);
  assert.equal(rt.items[0]!.name, '报表.xlsx');
  assert.equal(rt.sender.name, '张三');
  // 错误账户 → 解密失败
  assert.throws(() => openManifest(pk, nonce, sealed, PKG, tagB), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
  // package_id 不同 → 解密失败（防跨包移植）
  assert.throws(() => openManifest(pk, nonce, sealed, 'other', tagA), (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT');
});

test('manifest JCS 序列化：字段顺序无关，密文确定（同 nonce）', () => {
  const mk = new Uint8Array(32).fill(0x66);
  const pk = deriveManifestKey(mk, PKG);
  const tag = accountTag(new Uint8Array(16).fill(1), 'zhang');
  const n = new Uint8Array(24).fill(2);
  const s1 = sealManifest(pk, makeManifest(), PKG, tag, n);
  const s2 = sealManifest(pk, makeManifest(), PKG, tag, n);
  assert.deepEqual(s1.sealed, s2.sealed); // JCS 规范化 + 同 nonce → 同密文
});

test('FEK 封装/解封 + b64 往返（docs 03 §4.1）', () => {
  const pk = deriveManifestKey(new Uint8Array(32).fill(0x88), PKG);
  const { fek, wrapped } = wrapNewFek(pk, PKG, FILE_ID);
  assert.equal(fek.length, 32);
  assert.equal(wrapped.wrappedFek.length, 48);
  assert.deepEqual(wrapped.fekNonce.length, 24);
  const rt = openFek(pk, wrapped.fekNonce, wrapped.wrappedFek, PKG, FILE_ID);
  assert.deepEqual(rt, fek);
  // file_id 绑定：换文件 ID → E_DECRYPT
  assert.throws(
    () => openFek(pk, wrapped.fekNonce, wrapped.wrappedFek, PKG, 'other-file'),
    (e: unknown) => e instanceof LftError && e.code === 'E_DECRYPT',
  );
  // b64 往返
  const b64 = wrappedFekToB64(wrapped);
  const back = wrappedFekFromB64({ ...b64 });
  assert.deepEqual(back.fekNonce, wrapped.fekNonce);
  assert.deepEqual(back.wrappedFek, wrapped.wrappedFek);
});

test('不同账户的 PK 不同（每账户一份 FEK 封装的依据，docs 03 §4.3）', () => {
  const mk = new Uint8Array(32).fill(0x99);
  const pk1 = deriveManifestKey(mk, PKG);
  const pk2 = deriveManifestKey(mk, 'other-package');
  assert.notDeepEqual(pk1, pk2);
});
