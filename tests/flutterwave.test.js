'use strict';

/**
 * Tests for the ACTIVE Flutterwave payment provider path in
 * src/services/payments.js (dynamic virtual-account top-ups + webhook
 * settlement). This file is separate from payments.test.js so the Paystack
 * legacy suite and the Flutterwave suite can set different env without
 * clashing on the shared config singleton.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmp = path.join(os.tmpdir(), `ninslip-flw-${Date.now()}.sqlite`);
process.env.DB_PATH = tmp;
// Flutterwave is the ACTIVE provider in this suite.
process.env.FLW_SECRET_KEY = 'FLWSECK_TEST-abcdef123456';
process.env.FLW_WEBHOOK_HASH = 'my-secret-webookhash';
// Deliberately leave PAYSTACK unset so the legacy path is inert here.
delete process.env.PAYSTACK_SECRET_KEY;
process.env.LOG_LEVEL = 'silent';

const db = require('../src/services/db');
const credits = require('../src/services/credits');
const payments = require('../src/services/payments');
const undici = require('undici');

function seedUser(id) {
  db.userStmts().upsert.run({
    id, username: 'u', first_name: 'a', last_name: null, language_code: 'en',
    is_admin: 0, free_queries: 0, created_at: db.nowIso(), last_seen_at: db.nowIso(),
  });
}

test('isEnabled and isFlutterwave reflect FLW_SECRET_KEY', () => {
  assert.strictEqual(payments.isEnabled(), true);
  assert.strictEqual(payments.isFlutterwave(), true);
});

test('Flutterwave verif-hash signature verification', () => {
  const raw = JSON.stringify({ event: 'charge.completed', data: { tx_ref: 'R1', amount: 5000 } });
  assert.strictEqual(payments.isValidSignature(raw, { 'verif-hash': 'my-secret-webookhash' }), true);
  assert.strictEqual(payments.isValidSignature(raw, { 'verif-hash': 'wrong-hash' }), false);
  assert.strictEqual(payments.isValidSignature(raw, { 'verif-hash': '' }), false);
  assert.strictEqual(payments.isValidSignature(raw, {}), false);
});

test('isValidSignature falls open when no webhook hash is configured (Flutterwave)', () => {
  // Temporarily blank the configured hash to exercise the warn-and-accept path.
  const config = require('../src/config');
  const saved = config.flutterwave.webhookHash;
  config.flutterwave.webhookHash = '';
  try {
    assert.strictEqual(payments.isValidSignature('{}', { 'verif-hash': 'anything' }), true);
  } finally {
    config.flutterwave.webhookHash = saved;
  }
});

test('initializeCheckout provisions a dynamic VA via POST /virtual-account-numbers', async () => {
  db.open();
  seedUser(77);
  const realRequest = undici.request;
  const calls = [];
  undici.request = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body && JSON.parse(opts.body) });
    return {
      statusCode: 200,
      body: {
        json: async () => ({
          status: 'success',
          data: {
            account_number: '0123456789',
            bank_name: 'Flutterwave Bank',
            order_ref: 'FLW-ORD-1',
            expiry_date: '2099-12-31T23:59:59.000Z',
            note: 'This account expires in 1 hour',
          },
        }),
      },
    };
  };
  try {
    const va = await payments.initializeCheckout(77, 5000);
    assert.strictEqual(va.provider, 'flutterwave');
    assert.strictEqual(va.accountNumber, '0123456789');
    assert.strictEqual(va.bank, 'Flutterwave Bank');
    assert.strictEqual(va.amount, 5000);
    assert.ok(va.reference.startsWith('NS-77-'));
    // Called the right endpoint with the right bearer + payload.
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/virtual-account-numbers'));
    assert.strictEqual(calls[0].method, 'POST');
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer FLWSECK_TEST-abcdef123456');
    assert.strictEqual(calls[0].body.email, '77@ninslip.fund');
    assert.strictEqual(calls[0].body.amount, 5000);
    assert.strictEqual(calls[0].body.tx_ref, va.reference);
  } finally {
    undici.request = realRequest;
  }
});

test('initializeCheckout sets the flw_ref on the pending link for reconciliation', async () => {
  db.open();
  seedUser(77);
  const realRequest = undici.request;
  undici.request = async () => ({
    statusCode: 200,
    body: {
      json: async () => ({ status: 'success', data: { account_number: '1111222233', order_ref: 'FLW-ORD-2' } }),
    },
  });
  try {
    const va = await payments.initializeCheckout(77, 750);
    const link = db.paymentLinkStmts().getByRef.get(va.reference);
    assert.strictEqual(link.flw_ref, 'FLW-ORD-2');
    assert.strictEqual(link.status, 'pending');
    assert.strictEqual(link.user_id, 77);
    assert.strictEqual(link.amount, 750);
  } finally {
    undici.request = realRequest;
  }
});

test('charge.completed webhook auto-credits the user for a successful dynamic VA payment', async () => {
  const reference = `FW-TEST-A-${Date.now()}`;
  db.paymentLinkStmts().insert.run({
    reference, user_id: 77, amount: 4000, status: 'pending', created_at: db.nowIso(),
  });
  const s = await payments.handleEvent({
    event: 'charge.completed',
    data: { tx_ref: reference, status: 'successful', amount: 4000 },
  });
  assert.strictEqual(s.provider, 'flutterwave');
  assert.strictEqual(s.user_id, 77);
  assert.strictEqual(s.amount, 4000);
  assert.strictEqual(credits.balance(77), 4000);
  assert.strictEqual(db.paymentLinkStmts().getByRef.get(reference).status, 'credited');
});

test('charge.completed is idempotent (no double credit on webhook replay)', async () => {
  const reference = `FW-TEST-B-${Date.now()}`;
  seedUser(78);
  db.paymentLinkStmts().insert.run({
    reference, user_id: 78, amount: 2000, status: 'pending', created_at: db.nowIso(),
  });
  const payload = { event: 'charge.completed', data: { tx_ref: reference, status: 'successful', amount: 2000 } };
  const s1 = await payments.handleEvent(payload);
  assert.strictEqual(s1.amount, 2000);
  const s2 = await payments.handleEvent(payload);
  assert.strictEqual(s2.duplicate, true);
  assert.strictEqual(credits.balance(78), 2000); // still only credited once
});

test('charge.completed clamps credit to the reserved link amount', async () => {
  const reference = `FW-TEST-C-${Date.now()}`;
  seedUser(79);
  db.paymentLinkStmts().insert.run({
    reference, user_id: 79, amount: 500, status: 'pending', created_at: db.nowIso(),
  });
  const s = await payments.handleEvent({
    event: 'charge.completed',
    data: { tx_ref: reference, status: 'successful', amount: 999999 },
  });
  assert.strictEqual(s.amount, 500);
  assert.strictEqual(credits.balance(79), 500);
});

test('charge.completed with non-successful status is NOT settled', async () => {
  const reference = `FW-TEST-D-${Date.now()}`;
  seedUser(80);
  db.paymentLinkStmts().insert.run({
    reference, user_id: 80, amount: 1000, status: 'pending', created_at: db.nowIso(),
  });
  const before = credits.balance(80);
  const s = await payments.handleEvent({
    event: 'charge.completed',
    data: { tx_ref: reference, status: 'failed', amount: 1000 },
  });
  assert.strictEqual(s, null);
  assert.strictEqual(credits.balance(80), before);
});

test('charge.completed for an unmapped tx_ref returns null (acked, not settled)', async () => {
  const s = await payments.handleEvent({
    event: 'charge.completed',
    data: { tx_ref: 'DOES-NOT-EXIST', status: 'successful', amount: 9999 },
  });
  assert.strictEqual(s, null);
});

test('multiple Flutterwave charges with the same reference settle once', async () => {
  const reference = `FW-TEST-E-${Date.now()}`;
  seedUser(81);
  db.paymentLinkStmts().insert.run({
    reference, user_id: 81, amount: 300, status: 'pending', created_at: db.nowIso(),
  });
  const payload = { event: 'charge.completed', data: { tx_ref: reference, status: 'successful', amount: 300 } };
  await payments.handleEvent(payload);
  const link = db.paymentLinkStmts().getByRef.get(reference);
  assert.strictEqual(link.status, 'credited');
  // A second identical event must short-circuit before granting again.
  const dup = await payments.handleEvent(payload);
  assert.strictEqual(dup.duplicate, true);
  assert.strictEqual(credits.balance(81), 300);
});

test('generateVirtualAccount surfaces a KYC error while Flutterwave is active (no static VA)', async () => {
  await assert.rejects(
    () => payments.generateVirtualAccount(77),
    (err) => err.code === 'FLW_STATIC_REQUIRES_KYC'
  );
});

test('fwRequest throws FLUTTERWAVE_ERROR on non-2xx / status error', async () => {
  const realRequest = undici.request;
  undici.request = async () => ({
    statusCode: 403,
    body: { json: async () => ({ status: 'error', message: 'permission denied', data: {} }) },
  });
  try {
    await assert.rejects(
      () => payments.initializeCheckout(77, 1000),
      (err) => err.code === 'FLUTTERWAVE_ERROR' && /permission denied/.test(err.message)
    );
  } finally {
    undici.request = realRequest;
  }
});

test('unknown Flutterwave charge event is ignored', async () => {
  const s = await payments.handleEvent({ event: 'charge.failed', data: { tx_ref: 'X' } });
  assert.strictEqual(s, null);
});

test('cleanup temp db', () => {
  try { fs.unlinkSync(tmp); } catch (_) {}
});
