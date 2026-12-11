'use strict';

const config = require('../config');
const db = require('./db');
const logger = require('../utils/logger');

/**
 * Interaction-lock registry (per user id). Telegram sendMessage can be
 * slightly slower than the DB writes below, so a per-user mutex prevents
 * double-processing when fast typists send two numbers back-to-back while
 * their previous query is still mid-flight.
 */
const locks = new Map();

/** @returns {() => void} release function */
function acquire(userId) {
  let release;
  const p = new Promise((resolve) => { release = resolve; });
  const prev = locks.get(userId) || Promise.resolve();
  const next = prev.then(() => p);
  locks.set(userId, next);
  return release;
}

function canQuery(userId) {
  const user = db.userStmts().get.get(userId);
  if (!user) return { ok: false, reason: 'User not found' };
  if (user.status === 'banned') return { ok: false, reason: 'BANNED' };
  return { ok: true, user };
}

/** Persian-free, stable tag used by the admin panel. */
function isAdmin(userId) {
  return config.admins.includes(Number(userId));
}

module.exports = { acquire, canQuery, isAdmin };