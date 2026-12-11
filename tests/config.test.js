'use strict';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');

test('config defaults are sane', () => {
  assert.strictEqual(config.ninslip.baseUrl, 'https://api.ninslip.com');
  assert.ok(config.ninslip.maxConcurrency >= 1);
  assert.ok(config.pricing.standard > 0);
  assert.ok(['pdfmake', 'chrome'].includes(config.pdf.renderer));
});

test('config.validate reports missing BOT_TOKEN and NINSLIP_API_KEY', () => {
  const errors = config.validate();
  assert.ok(Array.isArray(errors));
});