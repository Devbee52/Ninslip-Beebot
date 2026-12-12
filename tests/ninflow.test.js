'use strict';

/**
 * End-to-end NIN query flow through the REAL bot handlers (no shortcuts):
 *
 *   action:verify_nin  -> state AWAIT_NIN
 *   user types NIN     -> handleText validates 11-digit NIN, stores lastNin,
 *                         shows tier picker
 *   tier:nin:regular   -> confirm-charge prompt (balance/price check)
 *   confirm:run:nin    -> rate-limit check -> runQuery -> POST /nin/ ->
 *                         PDF + result message -> DB row success
 *
 * Also covers the retry flow after a failed query (retry:nin:<input>).
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ninslip-nin-'));
process.env.DB_PATH = path.join(tmpDir, 'nin.sqlite');
process.env.BOT_TOKEN = '123:NIN';
process.env.ADMIN_IDS = '7';
process.env.LOG_LEVEL = 'silent';
process.env.NINSLIP_API_KEY = 'a0'.repeat(32);

const db = require('../src/services/db');
const credits = require('../src/services/credits');
const state = require('../src/bot/state');
const { handleCallback, handleText } = require('../src/bot');
const { RateLimitedClient } = require('../src/services/ninslipApi');

const UID = 7007;

const edits = [];
const sent = [];
const fakeBot = {
  async editMessageText(text, opts) { edits.push({ text, opts }); return Promise.resolve(); },
  async sendMessage(chatId, text, opts) { sent.push({ text, opts }); return Promise.resolve(); },
  async sendDocument() { return Promise.resolve(); },
  async answerCallbackQuery() { return Promise.resolve(); },
};
function mkCb(data) {
  return {
    id: 'cb',
    data,
    from: { id: UID, first_name: 'Nin', username: 'nin' },
    message: { chat: { id: UID }, message_id: 1 },
  };
}

const fakePayload = {
  status: 'success',
  reportID: 'NIN-ENDTOEND-0001',
  message: 'ID Verified Successfully',
  data: {
    firstname: 'Ada', middlename: 'C', surname: 'Okafor',
    gender: 'Female', nin: '12345678901', birthdate: '1990-01-01',
    telephoneno: '08012345678', residence_state: 'Lagos', residence_town: 'Ikeja',
  },
};

test('seed user with wallet', () => {
  db.open();
  db.userStmts().upsert.run({
    id: UID, username: 'nin', first_name: 'Nin', last_name: null,
    language_code: 'en', is_admin: 0, free_queries: 0,
    created_at: db.nowIso(), last_seen_at: db.nowIso(),
  });
  credits.grant(UID, 5000, 'funding', 'NIN-FUND');
});

test('full NIN flow: verify_nin -> type NIN -> tier -> confirm -> success', async () => {
  const { _setClientForTesting } = require('../src/bot/queryRunner');
  class NinClient {
    async verify(endpoint, body) {
      assert.strictEqual(endpoint, '/nin/');
      assert.strictEqual(body.nin, '12345678901');
      return { raw: fakePayload, data: fakePayload.data };
    }
  }
  _setClientForTesting(new RateLimitedClient(new NinClient(), 1));

  // 1) user taps "Verify by NIN"
  edits.length = 0; sent.length = 0;
  await handleCallback(fakeBot, mkCb('action:verify_nin'));
  assert.strictEqual(state.get(UID).step, 'AWAIT_NIN', 'enters AWAIT_NIN state');

  // 2) user types the 11-digit NIN
  await handleText(fakeBot, { from: { id: UID, first_name: 'Nin' }, text: '12345678901' });
  assert.strictEqual(state.get(UID).lastNin, '12345678901', 'lastNin stored');
  assert.strictEqual(state.get(UID).step, null, 'left AWAIT_NIN');
  assert.match(sent[sent.length - 1].text, /slip type/i, 'tier picker shown');

  // 3) user picks Regular slip
  await handleCallback(fakeBot, mkCb('tier:nin:regular'));
  assert.match(edits[edits.length - 1].text, /Confirm|confirm|₦/i, 'confirm-charge prompt shown');

  // 4) user confirms
  const before = credits.balance(UID);
  await handleCallback(fakeBot, mkCb('confirm:run:nin'));
  const after = credits.balance(UID);
  assert.strictEqual(after, before - 300, 'regular (₦300) charged');

  const row = db.queryStmts().get.get(db.raw.prepare('SELECT id FROM queries WHERE user_id=? ORDER BY id DESC LIMIT 1').get(UID).id);
  assert.strictEqual(row.status, 'success');
  assert.strictEqual(row.query_type, 'nin');
  assert.strictEqual(row.input_value, '12345678901');
  assert.strictEqual(row.report_id, 'NIN-ENDTOEND-0001');
  assert.strictEqual(state.get(UID).step, null, 'state cleared after flow');
});

test('retry callback after a failed NIN query restores the flow', async () => {
  // simulate: query failed earlier, state was cleared; user taps "Try Again"
  state.clear(UID);
  edits.length = 0;
  await handleCallback(fakeBot, mkCb('retry:nin:12345678901'));
  const s = state.get(UID);
  assert.strictEqual(s.lastNin, '12345678901', 'NIN restored into state');
  assert.strictEqual(s.step, null);
  assert.match(edits[edits.length - 1].text, /slip type/i, 'tier picker shown for retry');
  assert.strictEqual(edits[edits.length - 1].opts.reply_markup.inline_keyboard[0][0].callback_data, 'tier:nin:standard');

  // and a phone retry
  state.clear(UID);
  edits.length = 0;
  await handleCallback(fakeBot, mkCb('retry:phone:08012345678'));
  assert.strictEqual(state.get(UID).lastPhone, '08012345678');
  assert.strictEqual(edits[edits.length - 1].opts.reply_markup.inline_keyboard[0][0].callback_data, 'tier:phone:standard');
});

test('cleanup', () => {
  db.raw.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
