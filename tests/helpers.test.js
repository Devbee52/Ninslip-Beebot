'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { normalizePhone, cleanData } = require('../src/utils/helpers');

test('normalizePhone accepts common valid formats', () => {
  for (const input of ['08012345678', '0801 234 5678', '+2348012345678', '2348012345678', '8012345678']) {
    assert.deepStrictEqual(normalizePhone(input), { ok: true, phone: '08012345678' }, `input: ${input}`);
  }
});

test('normalizePhone rejects invalid inputs', () => {
  for (const input of ['', '123', '012345678901', 'abcdefghijk', '090', '00000000000']) {
    const r = normalizePhone(input);
    assert.strictEqual(r.ok, false, `input: ${input}`);
    assert.ok(r.reason, 'has a reason');
  }
});

test('cleanData strips EXAMPLE_ placeholders', () => {
  const clean = cleanData({
    firstname: 'EXAMPLE_FIRSTNAME',
    surname: 'Okafor',
    nin: '12345678901',
    photo: 'data:image/jpeg;base64,AAAA',
    missing: null,
  }, 'phone verification');
  assert.strictEqual(clean.firstname, undefined);
  assert.strictEqual(clean.surname, 'Okafor');
  assert.strictEqual(clean.nin, '12345678901');
  assert.strictEqual(clean.photo, 'data:image/jpeg;base64,AAAA');
  assert.strictEqual(clean._source, 'phone verification');
});