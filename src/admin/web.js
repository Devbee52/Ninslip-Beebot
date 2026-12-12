'use strict';

const express = require('express');
const config = require('../config');
const logger = require('../utils/logger');
const db = require('../services/db');
const credits = require('../services/credits');
const policy = require('../services/policy');
const payments = require('../services/payments');


/**
 * Lightweight Express JSON admin / health API.
 * - GET  /healthz           liveness (for Railway/deploy monitors)
 * - GET  /                  HTML landing (small public stats)
 * - GET  /api/admin/stats   guarded JSON stats  (in production gate with ADMIN secret)
 * - GET  /api/admin/users   guarded user list
 * - POST /api/admin/ban     guarded ban/unban { user_id }
 * - POST /api/admin/topup   guarded credit topup { user_id, amount }
 */

// Simple shared secret gate when ADMIN_API_TOKEN is set.
function gate(req, res, next) {
  const token = process.env.ADMIN_API_TOKEN;
  if (!token) return next(); // no secret configured -> open (dev only)
  const auth = req.headers.authorization || '';
  if (auth === `Bearer ${token}`) return next();
  res.status(401).json({ error: 'unauthorized' });
}

function createWebApp({ onUpdate, bot, webhookPath = '/webhook' } = {}) {
  const app = express();

  // Capture the raw body for signature verification (Paystack HMAC is computed
  // over the exact bytes sent, before JSON parsing).
  app.use(express.json({
    verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); },
  }));

  app.get('/healthz', (req, res) => res.json({ ok: true, ts: Date.now() }));

  // Telegram webhook ingress (used when POLLING=false). Feed every update
  // to the bot; always ack with 200 so Telegram stops retrying promptly.
  if (typeof onUpdate === 'function') {
    app.post(webhookPath, (req, res) => {
      Promise.resolve(onUpdate(req.body))
        .then(() => res.sendStatus(200))
        .catch((e) => {
          logger.error({ err: (e && e.message) || String(e) }, 'webhook.process_error');
          res.sendStatus(200);
        });
    });
  }

  // Send a Telegram confirmation to the credited user right after an
  // auto-settled deposit (Flutterwave or legacy Paystack).
  function notifyCredit(summary) {
    if (!bot || !summary || !summary.user_id || !summary.amount) return;
    if (summary.duplicate) return;
    const amount = summary.amount;
    const reference = summary.reference || '';
    const balance = credits.balance(summary.user_id);
    const txt = [
      '✅ **Deposit confirmed & wallet credited!**',
      '',
      `Amount: **₦${Number(amount).toLocaleString()}**`,
      `Reference: \`${reference}\``,
      `New balance: **₦${Number(balance).toLocaleString()}**`,
    ].join('\n');
    return bot.sendMessage(summary.user_id, txt, { parse_mode: 'Markdown' })
      .then(() => logger.info({ user_id: summary.user_id, amount, reference }, 'payments.telegram_confirmed'))
      .catch((e) => logger.warn({ err: e && e.message }, 'payments.telegram_confirmation_failed'));
  }

  // Flutterwave auto-settlement webhook (active provider). Verify the
  // `verif-hash` header, then settle the charge. Always ack 200 so Flutterwave
  // stops retrying.
  if (payments.isFlutterwave()) {
    app.post(config.flutterwave.webhookPath, (req, res) => {
      if (!payments.isValidSignature('', { 'verif-hash': req.get('verif-hash') })) {
        logger.warn({ ip: req.ip }, 'flutterwave.webhook.bad_hash');
        return res.status(401).json({ error: 'invalid verif-hash' });
      }
      payments.handleEvent(req.body, req.headers)
        .then((summary) => {
          if (summary) logger.info(summary, 'flutterwave.webhook.settled');
          notifyCredit(summary);
          res.sendStatus(200);
        })
        .catch((e) => {
          logger.error({ err: (e && e.message) || String(e) }, 'flutterwave.webhook.error');
          res.sendStatus(200);
        });
    });
  }

  // Legacy Paystack auto-settlement webhook. Verify the HMAC signature, then
  // settle eligible events. Only mounted when Flutterwave is NOT active.
  if (payments.isEnabled() && !payments.isFlutterwave()) {
    app.post(config.paystack.webhookPath, (req, res) => {
      const raw = req.rawBody || '';
      const sig = req.get('x-paystack-signature') || '';
      if (!payments.isValidSignature(raw, { 'x-paystack-signature': sig })) {
        logger.warn({ ip: req.ip }, 'paystack.webhook.bad_signature');
        return res.status(401).json({ error: 'invalid signature' });
      }
      payments.handleEvent(req.body, req.headers)
        .then((summary) => {
          if (summary) logger.info(summary, 'paystack.webhook.settled');
          notifyCredit(summary);
          res.sendStatus(200);
        })
        .catch((e) => {
          logger.error({ err: (e && e.message) || String(e) }, 'paystack.webhook.error');
          res.sendStatus(200);
        });
    });
  }

  app.get('/', (req, res) => {
    const totalUsers = db.userStmts().count.get().n;
    const totalQueries = db.queryStmts().count.get().n;
    res.type('html').send(`
      <!doctype html><html><head><meta charset="utf-8"><title>Ninslip Bot — Ops</title>
      <style>body{font-family:-apple-system,Segoe UI,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#111}h1{font-size:24px}</style></head><body>
      <h1>NINSLIP TELEGRAM BOT</h1>
      <p>Service is running ✅</p>
      <p><b>${totalUsers}</b> users • <b>${totalQueries}</b> queries</p>
      <p><a href="/api/admin/stats">Admin stats</a> (JSON)</p>
      </body></html>
    `);
  });

  app.get('/api/admin/stats', gate, (req, res) => {
    const totalUsers = db.userStmts().count.get().n;
    const activeUsers = db.userStmts().countActive.get().n;
    const totalQueries = db.queryStmts().count.get().n;
    const last24 = db.queryStmts().last24h.get(new Date(Date.now() - 24 * 3600 * 1000).toISOString()).n;
    const spent = db.raw.prepare('SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END),0) AS s FROM credit_logs').get();
    const pool = db.raw.prepare('SELECT COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END),0) AS s FROM credit_logs').get();
    const byStatus = db.queryStmts().byStatus.all();
    res.json({ totalUsers, activeUsers, totalQueries, queries24h: last24, totalSpend: spent.s, balancePool: pool.s, queriesByStatus: byStatus });
  });

  app.get('/api/admin/users', gate, (req, res) => {
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const users = db.userStmts().list.all(100, offset).map((x) => ({
      id: x.id, username: x.username, first_name: x.first_name, status: x.status,
      is_admin: !!x.is_admin, free_queries: x.free_queries, created_at: x.created_at,
      balance: credits.balance(x.id),
    }));
    res.json({ total: db.userStmts().count.get().n, offset, users });
  });

  app.post('/api/admin/ban', gate, (req, res) => {
    const { user_id, status } = req.body || {};
    if (!user_id) return res.status(400).json({ error: 'user_id required' });
    const targetStatus = status === 'active' ? 'active' : 'banned';
    db.userStmts().setStatus.run(targetStatus, Number(user_id));
    logger.info({ admin: 'web', user_id, targetStatus }, 'web.ban');
    res.json({ ok: true, user_id: Number(user_id), status: targetStatus });
  });

  app.post('/api/admin/topup', gate, (req, res) => {
    const { user_id, amount } = req.body || {};
    const uid = Number(user_id); const amt = Number(amount);
    if (!uid || !Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'valid user_id and amount required' });
    const row = db.userStmts().get.get(uid);
    if (!row) return res.status(404).json({ error: 'user not found' });
    credits.grant(uid, amt, 'web admin topup', `WEB:${uid}`);
    res.json({ ok: true, balance: credits.balance(uid) });
  });

  return app;
}

module.exports = { createWebApp };

