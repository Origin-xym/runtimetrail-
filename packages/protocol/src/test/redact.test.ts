import assert from 'node:assert/strict';
import test from 'node:test';

import { isSensitiveName, redactArgs, truncateArg } from '../redact.js';

test('敏感参数名大小写不敏感', () => {
  assert.equal(isSensitiveName('password'), true);
  assert.equal(isSensitiveName('Password'), true);
  assert.equal(isSensitiveName('user_password'), true);
  assert.equal(isSensitiveName('accessToken'), true);
  assert.equal(isSensitiveName('phoneNumber'), true);
  assert.equal(isSensitiveName('idCard'), true);
  assert.equal(isSensitiveName('username'), false);
  assert.equal(isSensitiveName('tokenizer'), false);
  assert.equal(isSensitiveName('passenger'), false);
  assert.equal(isSensitiveName('emailAddress'), true);
});

test('按参数名脱敏，缺失名字回退 argN', () => {
  const values = ['alice', 'secret123', '13800000000', 'ok'];
  const out = redactArgs(['username', 'password', 'phone', null], values);
  assert.deepEqual(out, ['alice', '<redacted>', '<redacted>', 'ok']);
});

test('字符串参数截断', () => {
  const long = 'x'.repeat(260);
  const r = truncateArg(long, 200);
  assert.equal(r.truncated, true);
  assert.equal(String(r.value).length, 201);
  assert.deepEqual(truncateArg(42), { value: 42, truncated: false });
  assert.deepEqual(truncateArg({ a: 1 }), { value: '<Object>', truncated: false });
});
