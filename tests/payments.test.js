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
  const headers = (sig) => ({ 'x-paystack-signature': sig });
  assert.strictEqual(payments.isValidSignature(raw, headers(good)), true);
  assert.strictEqual(payments.isValidSignature(raw, headers('nope')), false);
  assert.strictEqual(payments.isValidSignature(raw, headers('')), false);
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

test('generateVirtualAccount provisions and stores a dedicated NUBAN (stubbed API)', async () => {
  seedUser(9);
  // Patch undici's request so no real HTTP goes out.
  const undici = require('undici');
  const realRequest = undici.request;
  const calls = [];
  undici.request = async (url, opts) => ({
    statusCode: 200,
    body: {
      json: async () => {
        calls.push(opts && opts.body ? JSON.parse(opts.body) : null);
        if (url.includes('/customer')) return { status: true, data: { customer_code: 'CUS_9' } };
        return { status: true, data: { dedicated_account_number: '9876543210', bank: { name: 'Paystack Test Bank' } } };
      },
    },
  });
  try {
    const acct = await payments.generateVirtualAccount(9);
    assert.strictEqual(acct.number, '9876543210');
    assert.strictEqual(acct.customerCode, 'CUS_9');
    assert.strictEqual(acct.bank, 'Paystack Test Bank');
    // Persisted on the user row.
    const row = db.userStmts().byVirtualAccount.get('9876543210');
    assert.ok(row);
    assert.strictEqual(row.id, 9);
    assert.strictEqual(row.paystack_customer, 'CUS_9');
    // ensureCustomer called /customer, then /dedicated_account with the code.
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1], { customer: 'CUS_9' });
  } finally {
    undici.request = realRequest;
  }
});

test('generateVirtualAccount reuses an existing customer code', async () => {
  seedUser(10);
  const undici = require('undici');
  const realRequest = undici.request;
  const calls = [];
  undici.request = async (url, opts) => ({
    statusCode: 200,
    body: {
      json: async () => {
        calls.push(url.includes('/customer') ? 'customer' : 'dedicated');
        if (url.includes('/customer')) throw new Error('should not create customer again');
        return { status: true, data: { dedicated_account_number: '5550001111', bank: { name: 'B' } } };
      },
    },
  });
  try {
    db.userStmts().setCustomer.run('CUS_10', 10);
    const acct = await payments.generateVirtualAccount(10);
    assert.strictEqual(acct.customerCode, 'CUS_10');
    assert.strictEqual(acct.number, '5550001111');
    assert.deepStrictEqual(calls, ['dedicated']);
  } finally {
    undici.request = realRequest;
  }
});

test('dedicatedAccountMessage renders account number / bank', () => {
  const messages = require('../src/bot/messages');
  const out = messages.dedicatedAccountMessage({ number: '0123456789', bank: 'GTBank' });
  assert.ok(out.includes('0123456789'));
  assert.ok(out.includes('GTBank'));
  const err = messages.dedicatedAccountMessage(null);
  assert.ok(err.includes('Could not create'));
});

test('cleanup temp db', () => {
  try { fs.unlinkSync(tmp); } catch (_) {}
});
