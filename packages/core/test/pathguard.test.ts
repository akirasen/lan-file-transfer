import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSafeRelPath, sanitizeRelPath } from '../src/pathguard.ts';
import { LftError } from '../src/errors.ts';

/** docs 01 FR-SEND-06：允许合法中文/空格/多级相对路径 */
test('合法路径通过并规范化为 / 分隔', () => {
  assert.equal(sanitizeRelPath('报表.xlsx'), '报表.xlsx');
  assert.equal(sanitizeRelPath('2026/12/报表 01.xlsx'), '2026/12/报表 01.xlsx');
  assert.equal(sanitizeRelPath('a/b/c/d.tar.gz'), 'a/b/c/d.tar.gz');
  assert.equal(isSafeRelPath('财务数据/2026/报告.docx'), true);
});

/** docs 01：禁 `..` 穿越（硬性验收） */
test('穿越组件一律拒绝（.. 防护）', () => {
  assert.throws(() => sanitizeRelPath('..'), LftError);
  assert.throws(() => sanitizeRelPath('../x'), LftError);
  assert.throws(() => sanitizeRelPath('a/../b'), LftError);
  assert.throws(() => sanitizeRelPath('a/..'), LftError);
  assert.throws(() => sanitizeRelPath('.'), LftError);
  assert.throws(() => sanitizeRelPath('./x'), LftError);
  assert.equal(isSafeRelPath('a/../../b'), false);
});

test('绝对路径/盘符/UNC 拒绝', () => {
  assert.throws(() => sanitizeRelPath('C:/x/y'), LftError);
  assert.throws(() => sanitizeRelPath('C:\\x'), LftError);
  assert.throws(() => sanitizeRelPath('/abs/path'), LftError);
  assert.throws(() => sanitizeRelPath('//server/share'), LftError);
});

/** docs 01 兼容性表：非法字符 `\ / : * ? " < > |`（/ 为分隔符，其余拒绝） */
test('Windows 非法字符拒绝', () => {
  assert.throws(() => sanitizeRelPath('a<b'), LftError);
  assert.throws(() => sanitizeRelPath('a>b'), LftError);
  assert.throws(() => sanitizeRelPath('a:b'), LftError);
  assert.throws(() => sanitizeRelPath('a"b'), LftError);
  assert.throws(() => sanitizeRelPath('a|b'), LftError);
  assert.throws(() => sanitizeRelPath('a?b'), LftError);
  assert.throws(() => sanitizeRelPath('a*b'), LftError);
  assert.throws(() => sanitizeRelPath('a\\b'), LftError); // 反斜杠不是合法分隔符
});

test('Windows 保留名与结尾点/空格拒绝', () => {
  for (const bad of ['con', 'CON.txt', 'prn', 'aux', 'nul', 'com1', 'LPT4']) {
    assert.throws(() => sanitizeRelPath(bad), LftError, `应拒绝保留名: ${bad}`);
  }
  assert.throws(() => sanitizeRelPath('report.'), LftError); // 结尾点
  assert.throws(() => sanitizeRelPath('report '), LftError); // 结尾空格
});

test('控制字符与空组件拒绝', () => {
  assert.throws(() => sanitizeRelPath('a\x01b'), LftError);
  assert.throws(() => sanitizeRelPath('a//b'), LftError);
  assert.throws(() => sanitizeRelPath(''), LftError);
});

test('超长路径拒绝', () => {
  const longName = 'x'.repeat(256);
  assert.throws(() => sanitizeRelPath(longName), LftError);
  const longPath = Array.from({ length: 300 }, (_, i) => `d${i}`).join('/');
  assert.throws(() => sanitizeRelPath(longPath), LftError);
  // 边界：255 字符组件合法
  assert.equal(isSafeRelPath('x'.repeat(255)), true);
});
