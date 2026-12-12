'use strict';

/**
 * Integration test for the full query pipeline without touching Telegram:
 *   - user with funded wallet
 *   - upstream client stubbed to return a realistic Ninslip payload
 *   - verifies: charge applied, PDF produced+delivered, query row recorded
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Isolated env before requiring app modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ninslip-it-'));
process.env.DB_PATH = path.join(tmpDir, 'it.sqlite');
process.env.BOT_TOKEN = '123:IT';
process.env.ADMIN_IDS = '1';
process.env.NINSLIP_API_KEY = 'a0'.repeat(32);
process.env.LOG_LEVEL = 'silent';

const db = require('../src/services/db');
const credits = require('../src/services/credits');
const { runQuery } = require('../src/bot/queryRunner');
const { NinslipClient, RateLimitedClient } = require('../src/services/ninslipApi');

// Seed a user + wallet
db.open();
db.userStmts().upsert.run({
  id: 4242,
  username: 'ituser',
  first_name: 'Integration',
  last_name: 'Tester',
  language_code: 'en',
  is_admin: 0,
  free_queries: 2,
  created_at: db.nowIso(),
  last_seen_at: db.nowIso(),
});
credits.grant(4242, 5000, 'test funding', 'IT-FUND');

// Stub the shared client with a fake upstream
const fakePayload = {
  status: 'success',
  reportID: '280325-ITEST-0001',
  message: 'ID Verified Successfully',
  data: {
    firstname: 'Ada',
    middlename: 'Chidinma',
    surname: 'Okafor',
    telephoneno: '08012345678',
    residence_state: 'Lagos',
    residence_town: 'Ikeja',
    residence_address: '12 Admiralty Way, Lekki',
    residence_lga: 'Eti-Osa',
    birthcountry: 'Nigeria',
    birthstate: 'Anambra',
    birthlga: 'Onitsha North',
    gender: 'Female',
    nin: '12345678901',
    birthdate: '1990-01-01',
  },
};

class FakeClient {
  async verify(endpoint, body) {
    assert.strictEqual(endpoint, '/phone/');
    assert.ok(body.number === '08012345678');
    return { raw: fakePayload, data: fakePayload.data };
  }
}
// Swap the internal shared client so runQuery uses ours
const { _setClientForTesting } = require('../src/bot/queryRunner');
_setClientForTesting(new RateLimitedClient(new FakeClient(), 2));

const sentDocs = [];
const sentMsgs = [];
const fakeBot = {
  async sendDocument(chatId, buffer, opts) { sentDocs.push({ chatId, bytes: buffer.length, opts }); },
  async sendMessage(chatId, text, opts) { sentMsgs.push({ chatId, text, opts }); },
};

test('runQuery charges, calls API, generates PDF and delivers', async () => {
  // free trial already consumed — must charge the wallet
  db.userStmts().addFree.run(-2, 4242);
  assert.strictEqual(db.userStmts().get.get(4242).free_queries, 0);

  const user = db.userStmts().get.get(4242);
  const before = credits.balance(4242);

  const res = await runQuery({
    bot: fakeBot,
    userId: 4242,
    chatId: 4242,
    user,
    tier: 'premium',
    type: 'phone',
    input: '08012345678',
  });

  assert.strictEqual(res.ok, true, `query should succeed, got ${JSON.stringify(res)}`);
  const after = credits.balance(4242);
  assert.strictEqual(after, before - credits.tierPrice('premium'), 'premium price charged');

  assert.strictEqual(sentDocs.length, 1, 'one document sent');
  const doc = sentDocs[0];
  assert.ok(doc.bytes > 5000, 'PDF looks real');
  assert.strictEqual(doc.opts.contentType, 'application/pdf');
  assert.match(doc.opts.filename, /\.pdf$/);

  const row = db.queryStmts().get.get(res.rowId);
  assert.strictEqual(row.status, 'success');
  assert.strictEqual(row.report_id, '280325-ITEST-0001');
  assert.strictEqual(row.slip_tier, 'premium');
  assert.strictEqual(row.cost, credits.tierPrice('premium'));
});

test('runQuery refunds on upstream failure', async () => {
  // fresh balance snapshot
  const before = credits.balance(4242);

  class FailingClient {
    async verify() { throw new (require('../src/services/ninslipApi').NinslipApiError)('boom', { code: 'UPSTREAM_ERROR' }); }
  }
  const qr2 = require('../src/bot/queryRunner');
  _setClientForTesting(new RateLimitedClient(new FailingClient(), 1));

  const res = await qr2.runQuery({
    bot: fakeBot,
    userId: 4242,
    chatId: 4242,
    user: db.userStmts().get.get(4242),
    tier: 'standard',
    type: 'phone',
    input: '08012345678',
  });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'UPSTREAM_ERROR');
  const after = credits.balance(4242);
  assert.strictEqual(after, before, 'wallet untouched after refund');
});

test('runQuery rejects bad input without charging', async () => {
  const before = credits.balance(4242);
  const res = await runQuery({
    bot: fakeBot, userId: 4242, chatId: 4242,
    user: db.userStmts().get.get(4242), tier: 'regular', type: 'phone', input: '080',
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.charged, false);
  assert.strictEqual(credits.balance(4242), before);
});

// ---- NIN (by NIN) end-to-end: charge -> POST /nin/ -> PDF -> deliver -> record ----
test('NIN query flow works end-to-end via /nin/ endpoint', async () => {
  const qr = require('../src/bot/queryRunner');

  class NinFakeClient {
    async verify(endpoint, body) {
      assert.strictEqual(endpoint, '/nin/');
      assert.strictEqual(body.nin, '12345678901');
      return { raw: fakePayload, data: fakePayload.data };
    }
  }
  _setClientForTesting(new RateLimitedClient(new NinFakeClient(), 1));

  const before = credits.balance(4242);
  const sentNinDocs = [];
  const fakeBotNin = {
    async sendDocument(c, b, o) { sentNinDocs.push({ bytes: b.length }); },
    async sendMessage() {},
  };

  // Ensure the handleText AWAIT_NIN gate accepts the NIN then it lands here
  const res = await qr.runQuery({
    bot: fakeBotNin, userId: 4242, chatId: 4242,
    user: db.userStmts().get.get(4242), tier: 'regular', type: 'nin', input: '12345678901',
  });

  assert.strictEqual(res.ok, true, `NIN query should succeed: ${JSON.stringify(res)}`);
  assert.strictEqual(sentNinDocs.length, 1, 'NIN result PDF delivered');
  assert.ok(sentNinDocs[0].bytes > 5000);
  assert.strictEqual(credits.balance(4242), before - credits.tierPrice('regular'), 'regular price charged');
  const row = db.queryStmts().get.get(res.rowId);
  assert.strictEqual(row.status, 'success');
  assert.strictEqual(row.query_type, 'nin');
});

test('cleanup temp db', () => {
  db.raw.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});