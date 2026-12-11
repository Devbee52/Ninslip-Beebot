'use strict';

const config = require('../config');
const db = require('./db');
const logger = require('../utils/logger');

const TIERS = {
  standard: { label: 'Standard Slip', price: config.pricing.standard },
  premium: { label: 'Premium Slip', price: config.pricing.premium },
  regular: { label: 'Regular Slip', price: config.pricing.regular },
};

/** Price of a tier in Naira. */
function tierPrice(tier) {
  return (TIERS[tier] && TIERS[tier].price) || 0;
}

/** True if the tier is one of the known slip tiers. */
function isTier(t) {
  return Object.prototype.hasOwnProperty.call(TIERS, t);
}

/**
 * Grant credits (e.g. admin top-up, refunds). amount can be negative to
 * reverse a previous grant (clamped so balance never goes below zero).
 */
function grant(userId, amount, reason, ref = null) {
  const tx = db.raw.transaction(() => {
    const cur = db.creditStmts().balance.get(userId);
    const balance = cur ? cur.balance : 0;
    const final = Math.max(0, balance + amount);
    const applied = final - balance;
    if (applied === 0) return { applied: 0, balance: final };
    db.creditStmts().add.run({
      user_id: userId,
      amount: applied,
      reason: reason || 'admin adjustment',
      ref,
      created_at: db.nowIso(),
    });
    return { applied, balance: final };
  });
  const r = tx();
  logger.info({ userId, amount: r.applied, balance: r.balance, reason }, 'credits.grant');
  return r;
}

/** Current balance in Naira for a user. */
function balance(userId) {
  const row = db.creditStmts().balance.get(userId);
  return row ? row.balance : 0;
}

/**
 * Try to charge a user `amount` from their balance.
 * @returns {{ok: boolean, balance: number}}
 */
function charge(userId, amount, reason, ref = null) {
  const tx = db.raw.transaction(() => {
    const row = db.creditStmts().balance.get(userId);
    const cur = row ? row.balance : 0;
    if (cur < amount) return { ok: false, balance: cur };
    db.creditStmts().add.run({
      user_id: userId,
      amount: -amount,
      reason,
      ref,
      created_at: db.nowIso(),
    });
    return { ok: true, balance: cur - amount };
  });
  const r = tx();
  if (r.ok) logger.info({ userId, amount, balance: r.balance }, 'credits.charge');
  return r;
}

function history(userId, limit = 10, offset = 0) {
  return db.creditStmts().history.all(userId, limit, offset);
}

module.exports = { TIERS, tierPrice, isTier, grant, balance, charge, history };