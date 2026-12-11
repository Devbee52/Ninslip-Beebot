'use strict';

/**
 * Per-user conversational state kept in memory (fast, zero-DB). Survives
 * potato restarts; the DB is the source of truth for anything important.
 *
 * Steps:
 *   AWAIT_PHONE        -> user was asked for the phone number to verify
 *   AWAIT_NIN          -> user was asked for the NIN to verify
 *   AWAIT_BVN          -> user was asked for the BVN to verify
 *   AWAIT_BROADCAST    -> admin is typing the broadcast message
 *   AWAIT_FUND_REF     -> user is typing the top-up reference/amount
 */
const sessions = new Map();

function get(userId) {
  return sessions.get(userId) || { step: null, tier: 'regular', lastPhone: null };
}

function set(userId, patch) {
  const cur = get(userId);
  const next = { ...cur, ...patch };
  sessions.set(userId, next);
  return next;
}

function clear(userId) {
  sessions.delete(userId);
}

function tick(userId) {
  // 6h inactivity eviction
  for (const [id, s] of sessions) {
    if (s.updatedAt && Date.now() - s.updatedAt > 6 * 3600 * 1000) sessions.delete(id);
  }
  const s = get(userId);
  s.updatedAt = Date.now();
  sessions.set(userId, s);
}

module.exports = { get, set, clear, tick };