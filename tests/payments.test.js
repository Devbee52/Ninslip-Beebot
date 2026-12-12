'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmp = path.join(os.tmpdir(), `ninslip-pay-${Date.now()}.sqlite`);
process.env.DB_PATH = tmp;
process.env.PAYSTACK_SECRET_KEY = 'sk_test_secret';
process.env.LOG_LEVEL = 'silent';

const db = require('../src/services/db');
const credits = require('../src/services/credits');
const payments = require('../src/services/payments');

function seedUser(id) {
  db.userStmts().upsert.run({
    id, username: 'u', first_name: 'a', last_name: null, language_code: 'en',
    is_admin: 0, free_queries: 0, created_at: db.nowIso(), last_seen_at: db.nowIso(),
  });
}

test('isEnabled reflects PAYSTACK_SECRET_KEY', () => {
  assert.strictEqual(payments.isEnabled(), true);
});

test('Paystack HMAC signature verification', () => {
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'R1', amount: 100000 } });
  const good = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
  assert.strictEqual(payments.isValidSignature(raw, good), true);
  assert.strictEqual(payments.isValidSignature(raw, 'nope'), false);
  assert.strictEqual(payments.isValidSignature(raw, ''), false);
});

test('charge.success webhook auto-credits the mapped user once', async () => {
  db.open();
  seedUser(7);
  db.paymentLinkStmts().insert.run({ reference: 'R1', user_id: 7, amount: 1000, status: 'pending', created_at: db.nowIso() });

  const s1 = await payments.handleEvent({ event: 'charge.success', data: { reference: 'R1', amount: 100000 } });
  assert.strictEqual(s1.amount, 1000);
  assert.strictEqual(credits.balance(7), 1000);
  assert.strictEqual(db.paymentLinkStmts().getByRef.get('R1').status, 'credited');

  // Second delivery of the same webhook must NOT double-credit.
  const s2 = await payments.handleEvent({ event: 'charge.success', data: { reference: 'R1', amount: 100000 } });
  assert.strictEqual(s2.duplicate, true);
  assert.strictEqual(credits.balance(7), 1000);
});

test('creditAmount is clamped to the reserved link amount', async () => {
  db.paymentLinkStmts().insert.run({ reference: 'R2', user_id: 7, amount: 500, status: 'pending', created_at: db.nowIso() });
  await payments.handleEvent({ event: 'charge.success', data: { reference: 'R2', amount: 99999999 } });
  assert.strictEqual(credits.balance(7), 1000 + 500);
});

test('transfer.received credits user by dedicated virtual account', async () => {
  db.userStmts().setVirtualAccount.run('0123456789', 'CUS_x', 7);
  const s = await payments.handleEvent({
    event: 'transfer.received',
    data: { amount: 250000, reference: 'TRF1', recipient: { details: { account_number: '0123456789' } } },
  });
  assert.strictEqual(s.amount, 2500);
  assert.strictEqual(credits.balance(7), 1000 + 500 + 2500);
});

test('transfer.success credits by customer code when no account number', async () => {
  const s = await payments.handleEvent({
    event: 'transfer.success',
    data: { amount: 50000, reference: 'TRF2', customer: { customer_code: 'CUS_x' } },
  });
  assert.strictEqual(s.amount, 500);
  assert.strictEqual(credits.balance(7), 1000 + 500 + 2500 + 500);
});

test('dedicated_account.assign.success stores the virtual account', async () => {
  const s = await payments.handleEvent({
    event: 'dedicated_account.assign.success',
    data: { customer: { customer_code: 'CUS_7', email: '7@ninslip.fund' }, dedicated_account: { number: '1111222233' } },
  });
  assert.strictEqual(s.number, '1111222233');
  const row = db.userStmts().byVirtualAccount.get('1111222233');
  assert.ok(row);
  assert.strictEqual(row.id, 7);
});

test('unmapped / unknown events return null (acked, not settled)', async () => {
  assert.strictEqual(await payments.handleEvent({ event: 'charge.success', data: { reference: 'UNKNOWN' } }), null);
  assert.strictEqual(await payments.handleEvent({ event: 'some.other', data: {} }), null);
  assert.strictEqual(await payments.handleEvent({}), null);
});

test('clampAmount bounds to min/max config', () => {
  assert.strictEqual(payments.clampAmount(1234), 1234);
  assert.strictEqual(payments.clampAmount(1), require('../src/config').payment.minAmount);
  assert.strictEqual(payments.clampAmount(999999999), require('../src/config').payment.maxAmount);
});

test('cleanup temp db', () => {
  try { fs.unlinkSync(tmp); } catch (_) {}
});
