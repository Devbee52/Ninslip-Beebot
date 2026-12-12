'use strict';

/**
 * Regression test for the missing Telegram webhook ingress route.
 * Bug caught: POST /webhook returned 404, so POLLING=false mode would never
 * receive updates even though setWebHook succeeded.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

// The fixed temp DB path can survive between runs (parallel node --test).
// Remove any leftover so the UNIQUE-constraint on payment_links.reference
// doesn't trip on a stale 'WH1' row from a previous execution.
const fs = require('fs');
['sqlite', 'sqlite-shm', 'sqlite-wal'].forEach((ext) => {
  try { fs.unlinkSync(`/tmp/webhook-test.${ext}`); } catch (_) {}
});

process.env.BOT_TOKEN = '123:test';
process.env.ADMIN_IDS = '1';
process.env.NINSLIP_API_KEY = 'a0'.repeat(32);
process.env.DB_PATH = '/tmp/webhook-test.sqlite';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_webhook';
process.env.LOG_LEVEL = 'silent';

test('webhook POST route calls processUpdate and acks 200', async () => {
  const { createWebApp } = require('../src/admin/web');

  const received = [];
  const app = createWebApp({
    webhookPath: '/webhook',
    onUpdate: (body) => { received.push(body); },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: 42, message: { text: 'hello' } }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].update_id, 42);

    // health panel still alive on the same app
    const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.strictEqual(health.ok, true);
  } finally {
    server.close();
  }
});

test('without onUpdate the webhook route is not registered', async () => {
  const { createWebApp } = require('../src/admin/web');
  const app = createWebApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'POST' });
    assert.strictEqual(res.status, 404);
  } finally {
    server.close();
  }
});

test('Paystack webhook rejects bad signatures and settles valid charge.success', async () => {
  const { createWebApp } = require('../src/admin/web');
  const db = require('../src/services/db');
  const credits = require('../src/services/credits');
  db.open();
  db.userStmts().upsert.run({
    id: 77, username: 'u', first_name: 'a', last_name: null, language_code: 'en',
    is_admin: 0, free_queries: 0, created_at: db.nowIso(), last_seen_at: db.nowIso(),
  });
  db.paymentLinkStmts().insert.run({ reference: 'WH1', user_id: 77, amount: 500, status: 'pending', created_at: db.nowIso() });

  const app = createWebApp({});
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/webhook/paystack`;
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'WH1', amount: 50000 } });
  try {
    // Bad signature -> 401, no credit.
    const bad = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-paystack-signature': 'bad' },
      body,
    });
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(credits.balance(77), 0);

    // Valid signature -> 200 and auto-credit.
    const sig = crypto.createHmac('sha512', 'sk_test_webhook').update(body).digest('hex');
    const good = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-paystack-signature': sig },
      body,
    });
    assert.strictEqual(good.status, 200);
    assert.strictEqual(credits.balance(77), 500);
    assert.strictEqual(db.paymentLinkStmts().getByRef.get('WH1').status, 'credited');
  } finally {
    server.close();
  }
});
