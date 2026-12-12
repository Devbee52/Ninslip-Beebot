'use strict';

/**
 * Regression test for the missing Telegram webhook ingress route.
 * Bug caught: POST /webhook returned 404, so POLLING=false mode would never
 * receive updates even though setWebHook succeeded.
 */

const test = require('node:test');
const assert = require('node:assert');

process.env.BOT_TOKEN = '123:test';
process.env.ADMIN_IDS = '1';
process.env.NINSLIP_API_KEY = 'a0'.repeat(32);
process.env.DB_PATH = '/tmp/webhook-test.sqlite';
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
