'use strict';

const config = require('../config');
const logger = require('../utils/logger');
const db = require('../services/db');
const credits = require('../services/credits');
const policy = require('../services/policy');
const payments = require('../services/payments');
const state = require('./state');
const keyboards = require('./keyboards');
const messages = require('./messages');
const { runQuery } = require('./queryRunner');

function displayName(u) {
  return [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);
}

function registerUpsert(bot, user) {
  const row = db.userStmts().upsert.run({
    id: user.id,
    username: user.username || null,
    first_name: user.first_name || null,
    last_name: user.last_name || null,
    language_code: user.language_code || null,
    is_admin: policy.isAdmin(user.id) ? 1 : 0,
    free_queries: config.pricing.freeTrialQueries,
    created_at: db.nowIso(),
    last_seen_at: db.nowIso(),
  });
  return row;
}

async function handleCommand(bot, msg) {
  const u = msg.from;
  if (!u) return;
  const cmd = (msg.text || '').split(' ')[0].toLowerCase();

  if (['/start', '/menu'].includes(cmd)) {
    try { registerUpsert(bot, u); } catch (e) { logger.warn({ err: e.message }, 'upsert'); }
    const kb = keyboards.mainMenu(policy.isAdmin(u.id));
    await bot.sendMessage(u.id, messages.startMessage(u.first_name), { parse_mode: 'Markdown', reply_markup: kb }).catch(() => {});
    return;
  }

  if (cmd === '/help') {
    await bot.sendMessage(u.id, messages.helpMessage(), { parse_mode: 'Markdown' }).catch(() => {});
    return;
  }

  if (cmd === '/balance') {
    const row = db.userStmts().get.get(u.id);
    if (!row) { await bot.sendMessage(u.id, 'Please /start first.', {}).catch(() => {}); return; }
    const bal = credits.balance(u.id);
    const qc = db.queryStmts().byUser.all(u.id, 1000, 0).length;
    await bot.sendMessage(u.id, messages.balanceMessage({ balance: bal, free_queries: row.free_queries }, qc), { parse_mode: 'Markdown' }).catch(() => {});
    return;
  }

  if (cmd === '/query') {
    const phone = (msg.text || '').split(' ').slice(1).join(' ').trim();
    if (!phone) {
      state.set(u.id, { step: 'AWAIT_PHONE', tier: 'regular' });
      await bot.sendMessage(u.id, 'Send the **11-digit phone number** to verify, e.g. `08012345678`.', { parse_mode: 'Markdown' }).catch(() => {});
      return;
    }
    state.set(u.id, { step: null, tier: 'regular', lastPhone: phone });
    await bot.sendMessage(u.id, `Verify ${phone} with which slip?`, { reply_markup: keyboards.tierKeyboard('tier:phone') }).catch(() => {});
    return;
  }

  await bot.sendMessage(u.id, 'Unknown command. Use /start.', {}).catch(() => {});
}

async function handleCallback(bot, cb) {
  const data = cb.data || '';
  const u = cb.from || {};
  const chatId = cb.message ? cb.message.chat.id : u.id;
  const messageId = cb.message && cb.message.message_id;

  try { registerUpsert(bot, u); } catch (e) { logger.warn({ err: e.message }, 'upsert.callback'); }
  state.tick(u.id);

  const edit = async (text, opts) => {
    if (!cb.message) {
      return bot.sendMessage(chatId, text, { parse_mode: 'Markdown', ...opts }).catch(() => {});
    }
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      ...opts,
    }).catch(() => {});
  };

  // ---------- navigation ----------
  if (data === 'action:menu') {
    await edit(messages.startMessage(u.first_name), { reply_markup: keyboards.mainMenu(policy.isAdmin(u.id)) });
    return;
  }
  if (data === 'action:help') { await edit(messages.helpMessage(), { reply_markup: keyboards.backToMenu() }); return; }
  if (data === 'action:balance') {
    const row = db.userStmts().get.get(u.id);
    const bal = credits.balance(u.id);
    const qc = row ? db.queryStmts().byUser.all(u.id, 1000, 0).length : 0;
    await edit(messages.balanceMessage({ balance: bal, free_queries: row ? row.free_queries : 0 }, qc), { reply_markup: keyboards.backToMenu() });
    return;
  }
  if (data === 'action:history') {
    const rows = db.queryStmts().byUser.all(u.id, 10, 0);
    const funding = db.creditStmts().history.all(u.id, 10, 0);
    const bal = credits.balance(u.id);
    const items = [];
    for (const c of funding) {
      const amt = Number(c.amount) || 0;
      items.push(`${amt >= 0 ? '➕' : '➖'} **Credits ${amt >= 0 ? '+' : ''}${amt.toLocaleString()}** — ${c.reason || 'funding'} ${c.created_at ? '(\`' + c.created_at.slice(0, 16) + '\`)' : ''}`);
    }
    for (const r of rows) {
      items.push(`• **${r.query_type}** \`${r.input_value}\` — **${r.status}**${r.report_id ? ` (${r.report_id})` : ''} (\`${r.created_at.slice(0, 16)}\`)`);
    }
    if (!items.length) {
      await edit(`📜 No activity yet.\n\n💰 **Current balance: ${messages.fmtN(bal)}**`, { reply_markup: keyboards.backToMenu() });
      return;
    }
    await edit(`📜 **Wallet activity**\n\n💰 Balance: **${messages.fmtN(bal)}**\n\n${items.slice(0, 12).join('\n')}`, { reply_markup: keyboards.backToMenu() });
    return;
  }

  // ---------- retry a failed query ----------
  const retryMatch = /^retry:(phone|nin|bvn):(.+)$/.exec(data);
  if (retryMatch) {
    const rtype = retryMatch[1];
    const rinput = retryMatch[2];
    const cur = state.get(u.id);
    // Restore the pending input so the user can pick a slip type and confirm
    // again without re-typing the number.
    const patch = {
      step: null,
      tier: cur.tier || 'regular',
      lastPhone: rtype === 'phone' ? rinput : (cur.lastPhone || null),
      lastNin: rtype === 'nin' ? rinput : (cur.lastNin || null),
      lastBvn: rtype === 'bvn' ? rinput : (cur.lastBvn || null),
    };
    state.set(u.id, patch);
    await edit(`🔄 Retrying **${rtype === 'phone' ? rinput : (rtype === 'nin' ? 'NIN ' + rinput : 'BVN ' + rinput)}** — choose your **slip type**:`, {
      parse_mode: 'Markdown',
      reply_markup: keyboards.tierKeyboard(`tier:${rtype}`),
    });
    return;
  }

  // ---------- verify flow ----------
  if (data === 'action:verify_phone') {
    state.set(u.id, { step: 'AWAIT_PHONE', tier: 'regular' });
    await edit('📞 Send the **11-digit phone number** to verify (e.g. `08012345678`).\n\n_You can also just type the number directly._', { reply_markup: keyboards.backToMenu() });
    return;
  }
  if (data === 'action:verify_nin') {
    state.set(u.id, { step: 'AWAIT_NIN', tier: 'regular' });
    await edit('🆔 Send the **11-digit NIN** to verify.', { reply_markup: keyboards.backToMenu() });
    return;
  }

  // ---------- tier selection ----------
  const tierMatch = /^tier:(phone|nin|bvn):(standard|premium|regular)$/.exec(data);
  if (tierMatch) {
    const type = tierMatch[1];
    const tier = tierMatch[2];
    const s = state.get(u.id);
    const input = type === 'phone' ? (s.lastPhone || '') : type === 'nin' ? (s.lastNin || '') : (s.lastBvn || '');
    if (!input) {
      await edit('No pending input. Please start a new query.', { reply_markup: keyboards.backToMenu() });
      return;
    }
    state.set(u.id, { tier });
    const user = db.userStmts().get.get(u.id);
    const bal = credits.balance(u.id);
    const price = credits.tierPrice(tier);
    if (bal < price && !(type === 'phone' && user && user.free_queries > 0)) {
      await edit(messages.insufficientFunds(price, bal), { reply_markup: keyboards.tierKeyboard(`tier:${type}`) });
      return;
    }
    await edit(messages.confirmChargeMessage(input, tier, price, bal), {
      reply_markup: { inline_keyboard: [
        [{ text: '✅ Confirm', callback_data: `confirm:run:${type}` }],
        [{ text: '🔄 Change slip type', callback_data: `action:pick_tier:${type}` }],
        [{ text: '◀️ Cancel', callback_data: 'action:menu' }],
      ] },
    });
    return;
  }

  // ---------- pick tier (before charging) ----------
  const pickMatch = /^action:pick_tier:(phone|nin|bvn)$/.exec(data);
  if (pickMatch) {
    const type = pickMatch[1];
    await edit('Choose your **slip type**:', { reply_markup: keyboards.tierKeyboard(`tier:${type}`) });
    return;
  }

  // ---------- confirm run ----------
  const runMatch = /^confirm:run:(phone|nin|bvn)$/.exec(data);
  if (runMatch) {
    const type = runMatch[1];
    const s = state.get(u.id);
    const input = type === 'phone' ? (s.lastPhone || '') : (type === 'nin' ? (s.lastNin || '') : (s.lastBvn || ''));
    if (!input) {
      await edit('No pending number. Please start a new query.', { reply_markup: keyboards.backToMenu() });
      return;
    }
    const user = db.userStmts().get.get(u.id);
    if (!user) {
      await edit('Please press /start first.', { reply_markup: keyboards.backToMenu() });
      return;
    }
    const tier = state.get(u.id).tier || 'regular';

    // ---- per-user rolling hourly rate limit (0 = off) ----
    const hourlyCap = config.limits.queriesPerHour;
    if (hourlyCap > 0) {
      const since = new Date(Date.now() - 3600 * 1000).toISOString();
      const recent = db.queryStmts().countSince.get(u.id, since).n;
      if (recent >= hourlyCap) {
        await edit(`🕒 **Rate limit reached.** You have used **${recent}** queries in the last hour (max **${hourlyCap}**). Please try again later.`, { reply_markup: keyboards.backToMenu() });
        return;
      }
    }

    // execute full query flow
    let release;
    try {
      release = await policy.acquire(u.id);
      await edit(messages.processingMessage(), {});
      const res = await runQuery({ bot, userId: u.id, chatId, user, tier, type, input });
      if (res && res.ok) {
        // resultText already sent by runQuery via sendMessage
      } else if (res && res.reason === 'INSUFFICIENT_FUNDS') {
        await bot.editMessageText(messages.insufficientFunds(credits.tierPrice(tier), credits.balance(u.id)), {
          chat_id: chatId, message_id: messageId, parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '💳 Fund Wallet', callback_data: 'action:fund' }, { text: '◀️ Menu', callback_data: 'action:menu' }]] },
        }).catch(() => {});
      } else if (res && res.reason) {
        await bot.sendMessage(chatId, messages.errorMessage({ code: res.reason }), { parse_mode: 'Markdown', reply_markup: keyboards.retryKeyboard(input, type) }).catch(() => {});
      } else {
        await bot.sendMessage(chatId, messages.errorMessage({}), { parse_mode: 'Markdown', reply_markup: keyboards.retryKeyboard(input, type) }).catch(() => {});
      }
    } finally {
      if (release) release();
      state.clear(u.id);
    }
    return;
  }

  // ---------- funding ----------
  if (data === 'action:fund') {
    const bal = credits.balance(u.id);
    await edit(messages.fundMessage(bal), {
      reply_markup: keyboards.fundKeyboard({ linkUrl: config.payment.linkUrl, instant: payments.isEnabled(), flutterwave: payments.isFlutterwave() }),
    });
    return;
  }
  if (data === 'action:dedicated_account') {
    if (!payments.isEnabled()) {
      await edit('⚠️ Bank-transfer auto-settlement is not enabled. Please use the other top-up options.', { reply_markup: keyboards.backToMenu() });
      return;
    }
    try {
      // Prefer an already-assigned account; otherwise provision a new one.
      const row = db.userStmts().get.get(u.id);
      let acct = null;
      if (row && row.virtual_account_number) {
        acct = { number: row.virtual_account_number, bank: row.virtual_account_bank || '' };
      } else {
        const created = await payments.generateVirtualAccount(u.id);
        acct = { number: created.number, bank: created.bank };
      }
      await edit(messages.dedicatedAccountMessage(acct), {
        reply_markup: {
          inline_keyboard: [
            [{ text: '⚡ Instant Top-up', callback_data: 'action:pay_now' }],
            [{ text: '◀️ Back', callback_data: 'action:fund' }],
          ],
        },
      });
    } catch (e) {
      // Under Flutterwave, permanent accounts need a customer BVN/NIN. Guide
      // users to the dynamic (single-use) Instant Top-up path instead.
      if (e && e.code === 'FLW_STATIC_REQUIRES_KYC') {
        await edit('🚫 Permanent per-user accounts aren\u2019t enabled right now — they require your BVN/NIN.\n\nInstead, tap **⚡ Instant Top-up** and we\u2019ll generate a **temporary virtual account number** for exactly what you want to pay (no KYC needed).', {
          reply_markup: {
            inline_keyboard: [
              [{ text: '⚡ Instant Top-up', callback_data: 'action:pay_now' }],
              [{ text: '◀️ Back', callback_data: 'action:fund' }],
            ],
          },
        });
        return;
      }
      logger.error({ err: (e && e.message) || String(e) }, 'dedicated_account.error');
      await edit(messages.dedicatedAccountMessage(null), { reply_markup: keyboards.backToMenu() });
    }
    return;
  }
  if (data === 'action:pay_now') {
    if (!payments.isEnabled()) {
      await edit('⚠️ Instant checkout is not enabled. Please use the bank transfer option.', { reply_markup: keyboards.backToMenu() });
      return;
    }
    state.set(u.id, { step: 'AWAIT_FUND_AMOUNT' });
    await edit(`⚡ **Instant Top-up**

Send the amount you want to top up.

We'll create a **virtual account number** for you to transfer into — your wallet is **credited automatically** once the transfer lands (no admin needed).

Min: **${config.payment.minAmount}** NGN · Max: **${config.payment.maxAmount}** NGN`,
      { reply_markup: keyboards.backToMenu() });
    return;
  }
  if (data === 'action:fund_done') {
    if (payments.isFlutterwave()) {
      // Flutterwave auto-credits via webhook — never fall back to the legacy
      // manual receipt state. Find the user's most recent top-up link and
      // check whether it has already been credited.
      const links = db.paymentLinkStmts().listByUser.all(u.id, 1, 0);
      const latest = links[0];
      if (latest && latest.status === 'credited') {
        const bal = credits.balance(u.id);
        await edit(`✅ **Confirmed!** Your payment of **${messages.fmtN(latest.amount)}** has been credited to your wallet.\n\n💰 **New balance: ${messages.fmtN(bal)}**`, { reply_markup: keyboards.backToMenu() });
        return;
      }
      // Still pending. Try a live Flutterwave status re-check, but do NOT ask
      // for a manual receipt or admin approval.
      if (latest && latest.reference) {
        try {
          const v = await payments.verifyTransactionStatus(latest.reference);
          if (v && v.success) {
            // Verified and settled via the API — confirm immediately.
            const bal = credits.balance(u.id);
            await edit(`✅ **Confirmed!** Your payment of **${messages.fmtN(latest.amount)}** has been credited to your wallet.\n\n💰 **New balance: ${messages.fmtN(bal)}**`, { reply_markup: keyboards.backToMenu() });
            return;
          }
        } catch (e) {
          logger.warn({ err: e && e.message, ref: latest.reference }, 'fund.verify_status_error');
        }
      }
      await edit('**Payment still being confirmed automatically.**\n\nOnce your bank transfer settles, your wallet updates within **seconds** — you don\u2019t need to do anything or wait for a manual admin approval.', { reply_markup: keyboards.backToMenu() });
      return;
    }
    // Legacy (Paystack) manual-receipt flow.
    state.set(u.id, { step: 'AWAIT_FUND_REF' });
    await edit('Please send your **transaction reference or receipt text** (or just say "done"), and an admin will credit you shortly.', { reply_markup: keyboards.backToMenu() });
    return;
  }

  // ---------- admin ----------
  if (data === 'action:admin') {
    if (!policy.isAdmin(u.id)) { await edit('⛔ Only admins.', {}); return; }
    await edit('🛠 **Admin Panel**', { reply_markup: keyboards.adminMenu() });
    await bot.answerCallbackQuery(cb.id, { text: 'Admin panel open' }).catch(() => {});
    return;
  }

  if (data === 'admin:broadcast') {
    if (!policy.isAdmin(u.id)) return;
    state.set(u.id, { step: 'AWAIT_BROADCAST' });
    await edit('📣 Send the **broadcast message** (Markdown supported). Reply with `/cancel_broadcast` to abort.\n\n_It will be sent to all users._', { reply_markup: keyboards.backToMenu() });
    return;
  }

  if (data === 'admin:pause') {
    if (!policy.isAdmin(u.id)) return;
    const cur = db.stateStmts().get.get('paused');
    const paused = cur && cur.value === '1';
    db.stateStmts().set.run('paused', paused ? '0' : '1');
    logger.info({ paused: !paused }, 'admin.toggle_pause');
    await edit(`⏸️ Bot is now **${paused ? 'resumed' : 'paused'}** (queries blocked for regular users).`, { reply_markup: keyboards.backToMenu() });
    return;
  }

  if (data === 'admin:stats') {
    if (!policy.isAdmin(u.id)) return;
    const totalUsers = db.userStmts().count.get().n;
    const activeUsers = db.userStmts().countActive.get().n;
    const totalQueries = db.queryStmts().count.get().n;
    const last24 = db.queryStmts().last24h.get(new Date(Date.now() - 24 * 3600 * 1000).toISOString()).n;
    const spent = db.raw.prepare('SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END),0) AS s FROM credit_logs').get();
    const pool = db.raw.prepare('SELECT COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END),0) AS s FROM credit_logs').get();
    await edit(messages.adminStats({ totalUsers, activeUsers, totalQueries, queries24h: last24, totalSpend: spent.s, balancePool: pool.s }), { reply_markup: keyboards.backToMenu() });
    return;
  }

  if (data === 'admin:ban') {
    if (!policy.isAdmin(u.id)) return;
    state.set(u.id, { step: 'AWAIT_BAN_USER' });
    await edit('Send the **user ID** to ban/unban (or their Telegram username).', { reply_markup: keyboards.backToMenu() });
    return;
  }

  if (data === 'admin:topup') {
    if (!policy.isAdmin(u.id)) return;
    state.set(u.id, { step: 'AWAIT_TOPUP' });
    await edit('Send balance topup in format: `<user_id> <amount>`\ne.g. `123456789 5000`', { parse_mode: 'Markdown', reply_markup: keyboards.backToMenu() });
    return;
  }

  if (data === 'admin:web') {
    if (!policy.isAdmin(u.id)) return;
    await bot.sendMessage(u.id, '🌐 **Web admin panel:**\n\nThe Express panel is served on the app port. On Railway, open the public URL.\n\nRun locally: `npm start` then visit the admin URL from logs.', { reply_markup: keyboards.backToMenu() }).catch(() => {});
    return;
  }

  const usersMatch = /^admin:users:(\d+)$/.exec(data);
  if (usersMatch) {
    if (!policy.isAdmin(u.id)) return;
    const offset = Number(usersMatch[1]) || 0;
    const users = db.userStmts().list.all(10, offset);
    const total = db.userStmts().count.get().n;
    if (!users.length) { await edit('No users.', { reply_markup: keyboards.backToMenu() }); return; }
    const lines = users.map((x) => `• \`${x.id}\` ${x.first_name || ''} @${x.username || '—'} — ${x.status}${x.is_admin ? ' (admin)' : ''}`);
    await edit(`👥 **Users (${total} total)**\n\n${lines.join('\n')}`, {
      reply_markup: { inline_keyboard: [[
        { text: '⬅️ Prev', callback_data: `admin:users:${Math.max(0, offset - 10)}` },
        { text: 'Next ➡️', callback_data: `admin:users:${offset + 10}` },
      ]] },
    });
    return;
  }

  await bot.answerCallbackQuery(cb.id, { text: 'Unknown action' }).catch(() => {});
}

async function handleText(bot, msg) {
  const u = msg.from;
  if (!u || !msg.text) return;
  const text = msg.text.trim();

  if (text === '/cancel_broadcast') {
    state.clear(u.id);
    await bot.sendMessage(u.id, 'Broadcast cancelled.', {}).catch(() => {});
    return;
  }

  const s = state.get(u.id);
  const user = db.userStmts().get.get(u.id);

  // ---- admin: awaiting broadcast
  if (policy.isAdmin(u.id) && s.step === 'AWAIT_BROADCAST') {
    state.clear(u.id);
    const all = db.userStmts().list.all(100000, 0).map((x) => x.id);
    await bot.sendMessage(u.id, `📣 Broadcasting to **${all.length} users**... this may take a while.`, {}).catch(() => {});
    let sent = 0, failed = 0;
    for (const id of all) {
      try {
        await bot.sendMessage(id, text, { parse_mode: 'Markdown' });
        sent++;
      } catch (e) {
        failed++;
        if (e && e.response && e.response.statusCode === 403) {
          db.userStmts().setStatus.run('banned', id);
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    await bot.sendMessage(u.id, `✅ Broadcast done: **${sent} sent**, **${failed} failed**.`, {}).catch(() => {});
    return;
  }

  // ---- admin: awaiting ban target
  if (policy.isAdmin(u.id) && s.step === 'AWAIT_BAN_USER') {
    state.clear(u.id);
    const target = text.replace(/^@/, '');
    const byId = /^\d+$/.test(target) ? db.userStmts().get.get(Number(target)) : null;
    const byName = /^\d+$/.test(target) ? null : db.raw.prepare('SELECT * FROM users WHERE username = ?').get(target);
    const row = byId || byName;
    if (!row) { await bot.sendMessage(u.id, '❌ User not found.', {}).catch(() => {}); return; }
    const newStatus = row.status === 'banned' ? 'active' : 'banned';
    db.userStmts().setStatus.run(newStatus, row.id);
    await bot.sendMessage(u.id, `✅ User \`${row.id}\` (${row.first_name || ''}) set to **${newStatus}**.`, { parse_mode: 'Markdown' }).catch(() => {});
    return;
  }

  // ---- admin: awaiting topup
  if (policy.isAdmin(u.id) && s.step === 'AWAIT_TOPUP') {
    state.clear(u.id);
    const m = /^(\d+)\s+(\d+)$/.exec(text);
    if (!m) { await bot.sendMessage(u.id, '❌ Format: `<user_id> <amount>` e.g. `123456789 5000`', { parse_mode: 'Markdown' }).catch(() => {}); return; }
    const uid = Number(m[1]);
    const amount = Number(m[2]);
    const row = db.userStmts().get.get(uid);
    if (!row) { await bot.sendMessage(u.id, `❌ User ${uid} not found.`, {}).catch(() => {}); return; }
    credits.grant(uid, amount, 'admin topup', `ADMIN:${u.id}`);
    const bal = credits.balance(uid);
    await bot.sendMessage(u.id, `✅ Credited **₦${amount.toLocaleString()}** to user \`${uid}\`. New balance: **₦${bal.toLocaleString()}**.`, { parse_mode: 'Markdown' }).catch(() => {});
    return;
  }

  // ---- regular text handling
  if (!user || user.status !== 'active') {
    await bot.sendMessage(u.id, '⛔ Your account is not active. Please contact support.', {}).catch(() => {});
    return;
  }

  // paused global flag
  const paused = db.stateStmts().get.get('paused');
  if (paused && paused.value === '1' && !policy.isAdmin(u.id)) {
    await bot.sendMessage(u.id, '⏸️ The bot is temporarily paused by the operator. Please check back soon.', {}).catch(() => {});
    return;
  }

  // ---- verify flow: NIN input MUST be checked before the phone fast-path
  // (a stray 11-digit number typed during AWAIT_NIN must not be treated as phone)
  if (s.step === 'AWAIT_NIN') {
    const nin = text.replace(/\D/g, '');
    if (!/^\d{11}$/.test(nin)) {
      await bot.sendMessage(u.id, '❌ Invalid NIN. Please enter the 11-digit NIN.', { reply_markup: keyboards.backToMenu() }).catch(() => {});
      return;
    }
    state.set(u.id, { step: null, lastNin: nin, tier: s.tier || null });
    await bot.sendMessage(u.id, `🆔 \`${nin}\` — choose your **slip type**:`, {
      parse_mode: 'Markdown',
      reply_markup: keyboards.tierKeyboard('tier:nin'),
    }).catch(() => {});
    return;
  }

  // ---- verify flow: phone input (explicit step OR bare Nigerian number)
  const looksLikePhone = /^(0\d{10}|\+?234\d{10})$/.test(text);
  if (s.step === 'AWAIT_PHONE' || looksLikePhone) {
    const norm = require('../utils/helpers').normalizePhone(text);
    if (!norm.ok) {
      await bot.sendMessage(u.id, '❌ ' + norm.reason, { reply_markup: keyboards.backToMenu() }).catch(() => {});
      return;
    }
    state.set(u.id, { step: null, lastPhone: norm.phone, tier: s.tier || null });
    // Always let the user pick the slip tier before money moves.
    await bot.sendMessage(u.id, `📞 \`${norm.phone}\` — choose your **slip type**:`, {
      parse_mode: 'Markdown',
      reply_markup: keyboards.tierKeyboard('tier:phone'),
    }).catch(() => {});
    return;
  }

  if (s.step === 'AWAIT_FUND_AMOUNT') {
    const dollars = Number(text.replace(/[^0-9.]/g, ''));
    const amount = Math.round(dollars);
    if (!Number.isFinite(amount) || amount <= 0 || amount > config.payment.maxAmount || amount < config.payment.minAmount) {
      await bot.sendMessage(u.id, `⚠️ Enter an amount between **${config.payment.minAmount}** and **${config.payment.maxAmount}** NGN.`, {
        parse_mode: 'Markdown', reply_markup: keyboards.backToMenu(),
      }).catch(() => {});
      return;
    }
    try {
      const checkout = await payments.initializeCheckout(u.id, amount);
      // Flutterwave dynamic virtual account -> show the NUBAN + amount to pay.
      if (checkout.accountNumber) {
        await bot.sendMessage(u.id,
          `🏦 **Pay into your virtual account**

Amount: **${checkout.amount}** NGN

Transfer exactly **${checkout.amount} NGN** to the account below. Your wallet is **credited automatically** once the transfer confirms (usually within minutes).

**Bank:** ${checkout.bank}
**Account Number:** \`${checkout.accountNumber}\`
${checkout.note ? `*${checkout.note}*
` : ''}${checkout.expiresAt ? `\n⚠️ This account expires ${checkout.expiresAt}. If you miss it, tap Instant Top-up again for a fresh number.` : ''}`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: '✅ I have paid', callback_data: 'action:fund_done' }],
                [{ text: '◀️ Back', callback_data: 'action:fund' }],
              ],
            },
          },
        ).catch(() => {});
      } else {
        // Legacy Paystack hosted checkout.
        await bot.sendMessage(u.id,
          `💳 **Initiate payment**\n\nAmount: **${checkout.amount}** NGN\n\nTap the button to open the secure checkout. Your wallet is credited **automatically** once payment confirms — no admin needed.`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: '🔓 Open Checkout', url: checkout.authorizationUrl }],
                [{ text: '◀️ Back', callback_data: 'action:fund' }],
              ],
            },
          },
        ).catch(() => {});
      }
      state.clear(u.id);
    } catch (e) {
      logger.error({ err: (e && e.message) || String(e) }, 'fund.initialize_error');
      await bot.sendMessage(u.id, '⚠️ Could not start the checkout. Please try again later or use bank transfer.', { reply_markup: keyboards.backToMenu() }).catch(() => {});
      state.clear(u.id);
    }
    return;
  }

  if (s.step === 'AWAIT_FUND_REF') {
    state.clear(u.id);
    // Audit the request so admins have a record even if they miss the ping.
    db.fundStmts().insert.run({ user_id: u.id, ref_text: text.slice(0, 500), status: 'pending', created_at: db.nowIso() });
    logger.info({ userId: u.id, ref: text.slice(0, 80) }, 'fund.request');
    const who = displayName(u);
    for (const adminId of config.admins) {
      await bot.sendMessage(adminId,
        `💸 **New funding reference**\n\n👤 User: \`${u.id}\` (${who})\n📝 Reference: \`${text.slice(0, 120)}\`\n\nUse **Top-up** in the Admin Panel: \`${u.id} <amount>\``,
        { parse_mode: 'Markdown' },
      ).catch(() => {});
    }
    await bot.sendMessage(u.id, '✅ Thanks! Your payment reference has been noted. An admin will credit your wallet shortly.', {}).catch(() => {});
    return;
  }

  // fallthrough: user typed something unrelated while in a flow, or idle
  if (s.step === 'AWAIT_PHONE') {
    await bot.sendMessage(u.id, '📞 Please send a valid **11-digit phone number** (e.g. `08012345678`), or tap ◀️ Back.', {
      parse_mode: 'Markdown',
      reply_markup: keyboards.backToMenu(),
    }).catch(() => {});
    return;
  }
  if (s.step === 'AWAIT_NIN') {
    await bot.sendMessage(u.id, '🆔 Please send a valid **11-digit NIN**, or tap ◀️ Back.', {
      parse_mode: 'Markdown',
      reply_markup: keyboards.backToMenu(),
    }).catch(() => {});
    return;
  }
  if (s.step === null) {
    await bot.sendMessage(u.id, 'Tap a button below 👇', { reply_markup: keyboards.mainMenu(policy.isAdmin(u.id)) }).catch(() => {});
  }
}

function buildBot(api) {
  const bot = api; // node-telegram-bot-api instance (see index.js)

  bot.onText(/^\/(start|menu)(\s.+)?$/, async (msg) => { await handleCommand(bot, msg); });
  bot.onText(/^\/help$/, async (msg) => { await handleCommand(bot, msg); });
  bot.onText(/^\/balance$/, async (msg) => { await handleCommand(bot, msg); });
  bot.onText(/^\/query(\s.+)?$/, async (msg) => { await handleCommand(bot, msg); });

  bot.on('callback_query', async (cb) => {
    try {
      await handleCallback(bot, cb);
    } catch (e) {
      logger.error({ err: e.message, stack: e.stack }, 'callback.error');
      await bot.answerCallbackQuery(cb.id, { text: 'An error occurred' }).catch(() => {});
    }
  });

  bot.on('message', async (msg) => {
    try {
      if (msg.text) await handleText(bot, msg);
    } catch (e) {
      logger.error({ err: e.message }, 'message.error');
    }
  });

  return bot;
}

module.exports = { buildBot, handleCommand, handleCallback, handleText, displayName };