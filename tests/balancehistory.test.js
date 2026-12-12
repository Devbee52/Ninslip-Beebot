'use strict';

/**
 * Regression tests for the My Balance / My History "An error occurred" bug.
 *
 * Root cause: better-sqlite3 Statement objects are NOT directly callable, so
 * `db.queryStmts().byUser(id, n, 0)` throws "byUser is not a function" before
 * `.all()` was ever reached. The correct invocation is
 * `db.queryStmts().byUser.all(id, n, 0)`.
 *
 * These tests drive the real handlers (handleCallback for action:balance /
 * action:history and handleCommand for /balance) end-to-end with a mock bot
 * to prove no TypeError is thrown and the expected reply is produced.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ninslip-bh-'));
process.env.DB_PATH = path.join(tmpDir, 'bh.sqlite');
process.env.BOT_TOKEN = '123:BH';
process.env.ADMIN_IDS = '7';
process.env.LOG_LEVEL = 'silent';
process.env.NINSLIP_API_KEY = 'a0'.repeat(32);

const db = require('../src/services/db');
const credits = require('../src/services/credits');
const { handleCallback, handleCommand } = require('../src/bot');
const config = require('../src/config');

const UID = 9001;

// ---- mock bot captures edits / sends ----
const edits = [];
const sent = [];
const fakeBot = {
  message: null,
  async editMessageText(text, opts) { edits.push({ text, opts }); return Promise.resolve(); },
  async sendMessage(chatId, text, opts) { sent.push({ chatId, text, opts }); return Promise.resolve(); },
  async answerCallbackQuery() { return Promise.resolve(); },
  async sendDocument() { return Promise.resolve(); },
};
// handleCallback needs cb.message.chat.id and cb.message.message_id
function mkCb(data) {
  return {
    id: 'cb-1',
    data,
    from: { id: UID, first_name: 'Balance', username: 'bh' },
    message: { chat: { id: UID }, message_id: 55 },
  };
}

test('set up user + funds + a query so handlers have data', () => {
  db.open();
  db.userStmts().upsert.run({
    id: UID, username: 'bh', first_name: 'Balance', last_name: null,
    language_code: 'en', is_admin: 0, free_queries: 0,
    created_at: db.nowIso(), last_seen_at: db.nowIso(),
  });
  db.userStmts().useFree.run(UID); // ensure free_queries stays 0
  credits.grant(UID, 5000, 'funding', 'BH-FUND');
  credits.grant(UID, -300, 'phone query', 'BH-Q1');
  db.queryStmts().insert.run({
    user_id: UID, query_type: 'phone', input_value: '08012345678',
    report_id: 'BH-REPORT', status: 'success', api_message: 'ok',
    slip_tier: 'regular', cost: 300, used_free: 0, ip: null,
    created_at: db.nowIso(), completed_at: db.nowIso(),
  });
});

test('action:balance does NOT throw and sends a balance message', async () => {
  await handleCallback(fakeBot, mkCb('action:balance'));
  assert.ok(edits.length >= 1, 'expected an edit reply');
  const txt = edits[edits.length - 1].text;
  assert.match(txt, /balance|Balance|₦|💰/i, 'reply mentions balance');
  // balance should be 4700 after the -300 charge (rendered with commas)
  assert.match(txt, /4[,]?700/, `expected 4700 balance in reply, got: ${txt}`);
});

test('action:history does NOT throw and lists combined activity', async () => {
  edits.length = 0;
  await handleCallback(fakeBot, mkCb('action:history'));
  assert.ok(edits.length >= 1, 'expected an edit reply');
  const txt = edits[edits.length - 1].text;
  assert.match(txt, /4[,]?700/, 'history shows current balance 4700');
  assert.match(txt, /Credits|phone|08012345678/i, 'history lists funding + queries');
});

test('/balance command does NOT throw', async () => {
  edits.length = 0; sent.length = 0;
  await handleCommand(fakeBot, { from: { id: UID, first_name: 'Balance', username: 'bh' }, text: '/balance' });
  // handleCommand uses bot.sendMessage
  assert.ok(sent.length >= 1, 'expected a sendMessage reply');
  assert.match(sent[0].text, /4[,]?700/, 'balance message contains updated balance');
});

test('cleanup', () => {
  db.raw.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
