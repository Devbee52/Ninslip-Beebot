'use strict';

/**
 * Paystack funding / auto-settlement layer.
 *
 * Enables fully automated wallet funding with a dedicated Paystack integration:
 *
 *   1. **Instant checkout** — `initializeCheckout(userId, amount)` creates a
 *      per-user Paystack `transaction/initialize` reference. The reference is
 *      persisted in `payment_links` together with the Telegram user id, so a
 *      verified `charge.success` webhook auto-credits the right user. No admin
 *      action is required.
 *
 *   2. **Bank-transfer (NUBAN) auto-settlement** — each user can be assigned a
 *      dedicated Paystack virtual account (`generateVirtualAccount`). When money
 *      lands in that account Paystack emits `transfer.received` / `transfer.success`;
 *      we attribute it to the user by account number / customer code and credit
 *      their wallet automatically.
 *
 * Signature verification uses HMAC-SHA512 of the raw request body, exactly how
 * Paystack signs webhooks.
 *
 * Service is inert unless `PAYSTACK_SECRET_KEY` is set. When it is not,
 * `isEnabled()` returns false and all methods throw a friendly PAYSTACK_DISABLED
 * error (callers should fall back to manual funding).
 */

const crypto = require('crypto');
const config = require('../config');
const db = require('./db');
const credits = require('./credits');
const logger = require('../utils/logger');

const PS_BASE = 'https://api.paystack.co';

/** True when the Paystack secret key is configured (service enabled). */
function isEnabled() {
  return Boolean(config.paystack.secretKey);
}

async function psRequest(method, path, body) {
  if (!isEnabled()) {
    const err = new Error('Paystack integration is disabled (PAYSTACK_SECRET_KEY not set)');
    err.code = 'PAYSTACK_DISABLED';
    throw err;
  }
  // Resolve undici lazily so tests can stub require('undici').request.
  const { request } = require('undici');
  const res = await request(`${PS_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.paystack.secretKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.body.json();
  if (res.statusCode >= 400 || (json && json.status === false)) {
    logger.error({ status: res.statusCode, path, message: json && json.message }, 'paystack.api_error');
    const err = new Error((json && json.message) || `Paystack HTTP ${res.statusCode}`);
    err.code = 'PAYSTACK_ERROR';
    throw err;
  }
  return json.data || json;
}

/** Clamp an amount to the configured min/max range. */
function clampAmount(amount) {
  const min = config.payment.minAmount;
  const max = config.payment.maxAmount;
  return Math.max(min, Math.min(max, Number(amount) || min));
}

/** Build a unique per-user reference. */
function makeReference(userId) {
  return `NS-${userId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Persist a pending payment link (before any network I/O). */
function createPaymentLink(userId, amount) {
  const reference = makeReference(userId);
  const clamped = clampAmount(amount);
  db.paymentLinkStmts().insert.run({
    reference,
    user_id: userId,
    amount: clamped,
    status: 'pending',
    created_at: db.nowIso(),
  });
  return { reference, amount: clamped };
}

/**
 * Create a per-user checkout, persist the reference->user mapping and return
 * the hosted authorization URL. Amount is clamped to the configured min/max.
 */
async function initializeCheckout(userId, amount) {
  const { reference, amount: clamped } = createPaymentLink(userId, amount);
  const email = `${userId}@ninslip.fund`;

  const data = await psRequest('POST', '/transaction/initialize', {
    email,
    amount: Math.round(clamped * 100), // kobo
    reference,
    currency: 'NGN',
    channels: ['card', 'bank', 'ussd', 'bank_transfer'],
    metadata: { ninslip_user_id: userId },
  });
  return { reference, authorizationUrl: data.authorization_url, amount: clamped };
}

/** Verify a Paystack X-Paystack-Signature header against the raw body. */
function isValidSignature(rawBody, sigHeader) {
  if (!sigHeader || !isEnabled()) return false;
  const expected = crypto
    .createHmac('sha512', config.paystack.secretKey)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(sigHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Handle a Paystack webhook event and auto-credit affected users.
 *
 * Supported events:
 *   charge.success              -> card / bank / ussd checkout (by reference)
 *   transfer.received/success   -> bank transfer / dedicated NUBAN (by account no / customer)
 *   dedicated_account.assign.success -> store the newly created virtual account
 *
 * Returns a settlement summary object, or null when the event is not fundable
 * (caller should still ack HTTP 200).
 */
async function handleEvent(event) {
  if (!event || !event.event || !event.data) return null;

  switch (event.event) {
    case 'charge.success': {
      const data = event.data || {};
      const reference = data.reference;
      const link = reference ? db.paymentLinkStmts().getByRef.get(reference) : null;
      if (!link) {
        logger.warn({ reference }, 'payments.charge_no_mapping');
        return null;
      }
      if (link.status === 'credited') return { duplicate: true, user_id: link.user_id };
      const amountKobo = Number(data.amount) || 0;
      const amount = Math.round(amountKobo / 100);
      if (amount <= 0) return null;
      // Never auto-credit more than the reserved amount (defence in depth).
      const creditAmount = Math.min(amount, link.amount);
      credits.grant(link.user_id, creditAmount, `paystack auto-settlement (${reference})`, `PS:${reference}`);
      db.paymentLinkStmts().mark.run({ status: 'credited', credited_at: db.nowIso(), reference });
      logger.info({ user_id: link.user_id, amount: creditAmount, reference }, 'payments.auto_credited');
      return { user_id: link.user_id, amount: creditAmount, reference };
    }

    case 'transfer.received':
    case 'transfer.success': {
      const data = event.data || {};
      const amount = Math.round((Number(data.amount) || 0) / 100);
      if (amount <= 0) return null;
      const customerCode = data.customer && data.customer.customer_code;
      const acctNo = data.recipient && data.recipient.details && data.recipient.details.account_number;
      const row = db.userStmts().byVirtualAccount.get(acctNo || '')
        || (customerCode ? db.userStmts().byCustomerCode.get(customerCode) : null);
      if (!row) {
        logger.warn({ amount, acctNo, customerCode }, 'payments.transfer_no_user');
        return null;
      }
      credits.grant(row.id, amount, `paystack transfer settlement (${data.reference || ''})`, `PSX:${data.reference || ''}`);
      logger.info({ user_id: row.id, amount, reference: data.reference }, 'payments.transfer_credited');
      return { user_id: row.id, amount, reference: data.reference };
    }

    case 'dedicated_account.assign.success': {
      const data = event.data || {};
      const customerCode = data.customer && data.customer.customer_code;
      const number = data.dedicated_account && data.dedicated_account.number;
      const userEmail = data.customer && data.customer.email;
      const userId = userEmail ? Number(String(userEmail).split('@')[0]) : NaN;
      if (Number.isFinite(userId) && number) {
        db.userStmts().setVirtualAccount.run(number, customerCode || '', userId);
        logger.info({ user_id: userId, number }, 'payments.virtual_account_assigned');
        return { user_id: userId, number };
      }
      return null;
    }

    default:
      return null;
  }
}

/** Ensure a Paystack customer exists for a user and return its customer_code. */
async function ensureCustomer(userId) {
  const row = db.userStmts().get.get(userId);
  if (row && row.paystack_customer) return row.paystack_customer;
  const data = await psRequest('POST', '/customer', { email: `${userId}@ninslip.fund` });
  db.userStmts().setCustomer.run(data.customer_code, userId);
  return data.customer_code;
}

/** (Re)create a Paystack dedicated virtual account for a user and store it. */
async function generateVirtualAccount(userId) {
  const customerCode = await ensureCustomer(userId);
  const reqBody = { customer: customerCode };
  if (config.paystack.preferredBank) reqBody.preferred_bank = config.paystack.preferredBank;
  const data = await psRequest('POST', '/dedicated_account', reqBody);
  const number = String(
    (data && (data.dedicated_account_number || (data.dedicated_account && data.dedicated_account.number))) || ''
  );
  const bankName = (data && data.bank && data.bank.name) || (data && data.bank && data.bank.slug) || '';
  if (number) db.userStmts().setVirtualAccount.run(number, customerCode, userId);
  return { number, customerCode, bank: bankName };
}

module.exports = {
  isEnabled,
  psRequest,
  clampAmount,
  createPaymentLink,
  initializeCheckout,
  isValidSignature,
  handleEvent,
  ensureCustomer,
  generateVirtualAccount,
};
