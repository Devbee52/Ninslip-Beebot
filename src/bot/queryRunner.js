'use strict';

const config = require('../config');
const db = require('../services/db');
const credits = require('../services/credits');
const { NinslipClient, RateLimitedClient, NinslipApiError } = require('../services/ninslipApi');
const { buildPdf } = require('../services/pdf');
const logger = require('../utils/logger');
const { normalizePhone, cleanData } = require('../utils/helpers');

// Shared upstream client with a global concurrency gate.
let client = null;
function buildClient() {
  if (!config.ninslip.apiKey) {
    throw new NinslipApiError('NINSLIP_API_KEY is not configured', { code: 'INVALID_API_KEY' });
  }
  return new RateLimitedClient(new NinslipClient(), config.ninslip.maxConcurrency);
}
function getClient() {
  if (!client) client = buildClient();
  return client;
}
/** Test hook: replace the shared upstream client. */
function _setClientForTesting(c) {
  client = c;
}

/**
 * Execute a verification query end-to-end for a user:
 *   cost check -> charge -> upstream call -> PDF -> sendDocument
 *
 * @param {object} ctx
 * @param {object} ctx.bot        telegram bot instance
 * @param {number} ctx.userId
 * @param {string} ctx.username
 * @param {object} ctx.user       DB user row
 * @param {string} ctx.tier       standard | premium | regular
 * @param {string} ctx.type       phone | nin | bvn | demography
 * @param {string} ctx.input      raw user input
 * @param {object} [ctx.chatId]
 * @returns {Promise<object>} summary for logging/tests
 */
async function runQuery(ctx) {
  const { bot, userId, user, tier, type, input } = ctx;
  const chatId = ctx.chatId || userId;
  const price = credits.tierPrice(tier);
  const endpoint = type === 'phone' ? '/phone/' : type === 'nin' ? '/nin/' : type === 'bvn' ? '/bvn/' : (type === 'demography' ? '/demography/' : '/phone/');

  // ---- 1) Normalize input by type
  let payload;
  if (type === 'phone') {
    const norm = normalizePhone(input);
    if (!norm.ok) return { ok: false, reason: norm.reason, charged: false };
    payload = { number: norm.phone };
  } else if (type === 'nin') {
    const nin = String(input).replace(/\D/g, '');
    if (!/^\d{11}$/.test(nin)) return { ok: false, reason: 'Invalid NIN. Please enter the 11-digit NIN.', charged: false };
    payload = { nin };
  } else if (type === 'bvn') {
    const bvn = String(input).replace(/\D/g, '');
    if (!/^\d{11}$/.test(bvn)) return { ok: false, reason: 'Invalid BVN. Please enter the 11-digit BVN.', charged: false };
    payload = { bvn };
  } else {
    payload = { number: String(input).trim() };
  }

  // ---- 2) Free trial?
  let usedFree = 0;
  if (user.free_queries > 0 && type === 'phone') {
    usedFree = 1;
    db.userStmts().useFree.run(userId);
  }

  const reference = `NS-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const rowId = db.queryStmts().insert.run({
    user_id: userId,
    query_type: type,
    input_value: input,
    report_id: null,
    status: 'pending',
    api_message: null,
    slip_tier: tier,
    cost: usedFree ? 0 : price,
    used_free: usedFree,
    ip: null,
    created_at: db.nowIso(),
    completed_at: null,
  }).lastInsertRowid;

  // ---- 3) Charge (unless free trial consumed)
  if (!usedFree && price > 0) {
    const ch = credits.charge(userId, price, `${type} query (${tier})`, reference);
    if (!ch.ok) {
      db.queryStmts().update.run({
        id: rowId, status: 'insufficient', api_message: null, report_id: null, slip_tier: tier, cost: price, used_free: 0, completed_at: db.nowIso(),
      });
      return { ok: false, reason: 'INSUFFICIENT_FUNDS', charged: false, rowId };
    }
  }

  // ---- 4) Upstream call
  try {
    const { raw, data } = await getClient().verify(endpoint, payload);
    const clean = cleanData(data, `${type} verification`);

    // Simulated success from docs placeholders? Ninslip returns EXAMPLE_*
    // on the demo key; treat empty cleaned data as no-data failure.
    const hasReal = Object.keys(clean).some((k) => !k.startsWith('_') && clean[k] !== undefined && clean[k] !== null && /^EXAMPLE_/i.test(String(clean[k])) === false);
    if (!hasReal) {
      throw new NinslipApiError('No usable data returned for this number.', { code: 'NO_DATA', status: 200 });
    }

    // ---- 5) Generate PDF
    const userDisplayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || `User ${userId}`;
    const pdfBuffer = await buildPdf(clean, {
      tier,
      reportId: raw.reportID || null,
      reference,
      userDisplayName,
      issuedAt: db.nowIso(),
    });

    // ---- 6) Send
    const filename = `NIN_Slip_${(clean.nin || payload.number || 'result').replace(/\D/g, '').slice(-11)}_${tier}.pdf`;
    await bot.sendDocument(chatId, pdfBuffer, {
      filename,
      contentType: 'application/pdf',
      caption: '',
    });

    // PDFs over 49MB would fail — Ninslip photos are small base64, acceptable.
    const msg = await bot.sendMessage(chatId, require('../bot/messages').resultText(clean, { slip_tier: tier, report_id: raw.reportID || reference }), { parse_mode: 'Markdown' });

    db.queryStmts().update.run({
      id: rowId, status: 'success', api_message: (raw.message || 'success'), report_id: raw.reportID || reference, slip_tier: tier, cost: usedFree ? 0 : price, used_free: usedFree, completed_at: db.nowIso(),
    });

    return { ok: true, rowId, reportId: raw.reportID || reference, usedFree };
  } catch (err) {
    // The charge (or free-slot consumption) happened before the upstream
    // call, so ANY failure after that point means the user paid for nothing:
    // always refund, and restore a consumed free slot.
    if (!usedFree && price > 0) {
      credits.grant(userId, price, `refund for failed ${type} query`, reference);
      logger.info({ userId, amount: price, reference }, 'query.refund');
    } else if (usedFree) {
      db.userStmts().addFree.run(1, userId);
    }
    db.queryStmts().update.run({
      id: rowId, status: 'failed', api_message: (err && err.message) || 'error',
      report_id: null, slip_tier: tier, cost: 0, used_free: usedFree, completed_at: db.nowIso(),
    });
    logger.warn({ userId, type, tier, err: err.message, code: err.code }, 'query.failed');
    return { ok: false, reason: (err && err.code) || 'ERROR', charged: !usedFree && price > 0, rowId };
  }
}

module.exports = { runQuery, getClient, _setClientForTesting };