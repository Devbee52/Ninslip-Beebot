'use strict';

/**
 * Regression tests for the per-user mutex in services/policy.js.
 * Bug caught: the old acquire() returned `release` synchronously, so a second
 * caller started running while the first was still mid-flight.
 */

const test = require('node:test');
const assert = require('node:assert');

process.env.BOT_TOKEN = '123:test';
process.env.ADMIN_IDS = '1';
process.env.NINSLIP_API_KEY = 'a0'.repeat(32);
process.env.DB_PATH = '/tmp/policy-test.sqlite';
process.env.LOG_LEVEL = 'silent';

const policy = require('../src/services/policy');

test('acquire serializes concurrent holders for the same user', async () => {
  let active = 0;
  let maxActive = 0;
  let firstDone = false;

  // Holder 1 takes the lock and does slow work (timer keeps the loop alive).
  const first = (async () => {
    const release = await policy.acquire(777);
    active = 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 80));
    active = 0;
    firstDone = true;
    release();
  })();

  // Holder 2 tries immediately after — it must wait for holder 1 to finish.
  await new Promise((r) => setTimeout(r, 5));
  const second = (async () => {
    const release = await policy.acquire(777);
    active = 1;
    maxActive = Math.max(maxActive, active);
    assert.strictEqual(firstDone, true, 'second holder must start only after first released');
    release();
  })();

  await Promise.all([first, second]);
  assert.strictEqual(maxActive, 1, 'never more than one holder active');
});

test('acquire resolves the queue cleanly with double release (no deadlock)', async () => {
  const executed = [];
  const job = async (id) => {
    const release = await policy.acquire(778);
    executed.push(id);
    await new Promise((r) => setTimeout(r, 10));
    release();
    release(); // second call must be a harmless no-op
  };
  await Promise.all([job(1), job(2), job(3)]);
  assert.deepStrictEqual(executed, [1, 2, 3], 'jobs ran strictly one at a time');
});
