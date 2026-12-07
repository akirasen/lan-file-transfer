import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jcs } from '../src/jcs.ts';
import { LftError } from '../src/errors.ts';

test('JCS：键按字典序重排（docs 05 §5）', () => {
  const input = { z: 1, a: 2, m: { y: 3, b: 4 }, arr: [{ d: 5, c: 6 }] };
  assert.equal(jcs(input), '{"a":2,"arr":[{"c":6,"d":5}],"m":{"b":4,"y":3},"z":1}');
});

test('JCS：数字序列化与 ES6 Number::toString 一致', () => {
  assert.equal(jcs({ x: 4.5 }), '{"x":4.5}');
  assert.equal(jcs({ x: 0.002 }), '{"x":0.002}');
  assert.equal(jcs({ x: 1e21 }), '{"x":1e+21}');
  assert.equal(jcs({ x: -0 }), '{"x":0}');
  assert.equal(jcs({ x: 1048576 }), '{"x":1048576}');
});

test('JCS：字符串转义与 JSON.stringify 一致', () => {
  assert.equal(jcs({ s: '引号"与\\反斜杠' }), '{"s":"引号\\"与\\\\反斜杠"}');
  assert.equal(jcs({ s: '换行\n制表\t' }), '{"s":"换行\\n制表\\t"}');
  // 中文原样输出（无 \u 转义，JCS 要求最短表示）
  assert.equal(jcs({ s: '张三' }), '{"s":"张三"}');
});

test('JCS：null/布尔/数组/空对象', () => {
  assert.equal(jcs(null), 'null');
  assert.equal(jcs(true), 'true');
  assert.equal(jcs([]), '[]');
  assert.equal(jcs({}), '{}');
  assert.equal(jcs([1, 'two', null, false]), '[1,"two",null,false]');
});

test('JCS：undefined 成员被剔除', () => {
  assert.equal(jcs({ a: 1, b: undefined }), '{"a":1}');
});

test('JCS：非法值抛 E_BAD_ARGS', () => {
  assert.throws(() => jcs({ x: NaN }), LftError);
  assert.throws(() => jcs({ x: Infinity }), LftError);
  assert.throws(() => jcs(42n), LftError);
});

test('JCS：相同对象无论键插入顺序输出一致（日志可复现的前提）', () => {
  const a = jcs({ seq: 1, ts: 'T', actor: 'A', event: 'E', object: 'O', detail: { k: 1 } });
  const b = jcs({ detail: { k: 1 }, object: 'O', event: 'E', actor: 'A', ts: 'T', seq: 1 });
  assert.equal(a, b);
});
