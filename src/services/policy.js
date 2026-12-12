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

/**
 * Acquire the per-user mutex.
 * @returns {Promise<() => void>} resolves to a release function once the lock
 * is actually obtained (i.e. the previous holder has released). Callers must
 * `await` it and always call the returned release() in a finally block.
 */
function acquire(userId) {
  const prev = locks.get(userId) || Promise.resolve();
  let release;
  const p = new Promise((resolve) => { release = resolve; });
  const next = prev.then(() => p);
  locks.set(userId, next);
  // Our turn starts when `prev` resolves (previous holder released, or we're
  // the first). Hand back a guarded release that resolves `p`, which in turn
  // unblocks the next waiter chained on `next`.
  return prev.then(() => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  });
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