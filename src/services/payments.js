'use strict';

/**
 * Flutterwave funding / auto-settlement layer (with Paystack as a legacy
 * fallback provider).
 *
 * This file is the single payments port for the bot. It exposes a provider
 * that prefers **Flutterwave** whenever `FLW_SECRET_KEY` is set, otherwise it
 * falls back to the legacy Paystack implementation. Callers keep using the
 * same stable API (`isEnabled`, `initializeCheckout`, `generateVirtualAccount`,
 * `isValidSignature`, `handleEvent`) regardless of which provider is active.
 *
 * ## Flutterwave dynamic virtual-account top-up (the active path)
 *
 *   POST https://api.flutterwave.com/v3/virtual-account-numbers
 *
 * Given an amount + customer email it returns a **temporary, single-use NUBAN**
 * (dynamic virtual account) that expires after 1 hour. The user pays into that
 * account via bank transfer; on success Flutterwave fires a
 * `charge.completed` webhook which we reconcile by `tx_ref` and auto-credit the
 * wallet — **no admin action, no CAC, no customer BVN/NIN required** (dynamic
 * accounts, unlike static ones, do not ask for the customer's KYC).
 *
 * ## Webhook verification
 *
 * Flutterwave sends a `verif-hash` header on every webhook. We compare it
 * against the value configured in the dashboard (`FLW_WEBHOOK_HASH`). This
 * mirrors how the legacy Paystack path used HMAC-SHA512.
 *
 * Service is inert unless a provider secret key is set. When neither is set,
 * `isEnabled()` returns false and methods throw either `FLUTTERWAVE_DISABLED`
 * or `PAYSTACK_DISABLED`.
 */

const crypto = require('crypto');
const config = require('../config');
const db = require('./db');
const credits = require('./credits');
const logger = require('../utils/logger');
const undici = require('undici');
// Resolve `request` from the module object per call (not a destructured copy)
// so runtimes and tests can stub `undici.request` and have it take effect.
const request = (url, opts) => undici.request(url, opts);

const FW_BASE = 'https://api.flutterwave.com/v3';
const PS_BASE = 'https://api.paystack.co';

/** True when any online payment provider is configured. */
function isEnabled() {
  return Boolean(config.flutterwave.secretKey || config.paystack.secretKey);
}

/** True when Flutterwave is the active provider. */
function isFlutterwave() {
  return Boolean(config.flutterwave.secretKey);
}

function fwRequest(method, path, body) {
  if (!config.flutterwave.secretKey) {
    const err = new Error('Flutterwave integration is disabled (FLW_SECRET_KEY not set)');
    err.code = 'FLUTTERWAVE_DISABLED';
    throw err;
  }
  return request(`${FW_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.flutterwave.secretKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (res) => {
    const json = await res.body.json().catch(() => ({}));
    // Flutterwave marks failures with status 'error' and a non-2xx code.
    if (res.statusCode >= 400 || json.status === 'error') {
      const message = (json && json.message) || (json && json.data && json.data.err && json.data.err.message) || `Flutterwave HTTP ${res.statusCode}`;
      logger.error({ status: res.statusCode, path, message, data: json && json.data }, 'flutterwave.api_error');
      const err = new Error(message);
      err.code = 'FLUTTERWAVE_ERROR';
      err.data = json && json.data;
      throw err;
    }
    return json.data || json;
  });
}

async function psRequest(method, path, body) {
  if (!config.paystack.secretKey) {
    const err = new Error('Paystack integration is disabled (PAYSTACK_SECRET_KEY not set)');
    err.code = 'PAYSTACK_DISABLED';
    throw err;
  }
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

/* ===========================================================================
 * F L U T T E R W A V E  (the active/advertised provider)
 * =========================================================================*/

/**
 * Create a Flutterwave **dynamic virtual account** for a single top-up and
 * persist the reference->user mapping. The resulting NUBAN is single-use and
 * expires after 1 hour. Dynamic accounts only need the customer's email +
 * amount (no CAC, no customer BVN/NIN).
 *
 * Returns an object safe to present to the user:
 *   { reference, amount, accountNumber, bank, note, expiresAt }
 */
async function initializeCheckout(userId, amount) {
  if (!isFlutterwave()) {
    // Legacy path retained for backwards compatibility with clients that still
    // expect a hosted checkout URL from Paystack.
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

  const { reference, amount: clamped } = createPaymentLink(userId, amount);
  const email = `${userId}@ninslip.fund`;
  const txRef = reference;

  const body = {
    email,
    amount: clamped,
    tx_ref: txRef,
    narration: 'Ninslip wallet top-up',
  };
  if (config.flutterwave.defaultBankCode) body.bank_code = config.flutterwave.defaultBankCode;

  const data = await fwRequest('POST', '/virtual-account-numbers', body);

  const accountNumber = String(
    (data && data.account_number) || (data && data.data && data.data.account_number) || ''
  );
  const bank = (data && data.bank_name) || (data && data.bank && data.bank.name) || (data && data.data && data.data.bank_name) || '—';
  const note = (data && data.note) || (data && data.data && data.data.note) || '';
  const expiresAt = (data && data.expiry_date) || (data && data.data && data.data.expiry_date) || '';

  if (!accountNumber) {
    logger.error({ data: data && data.data }, 'flutterwave.va_missing_account', 'Flutterwave returned no account_number for a dynamic VA');
    const err = new Error('Flutterwave did not return a virtual account number');
    err.code = 'FLUTTERWAVE_ERROR';
    throw err;
  }

  // Store the order reference against the link so webhook reconciliation can
  // cross-check tx_ref -> order_ref -> user.
  // setFlwRef is `UPDATE payment_links SET flw_ref = ? WHERE reference = ?`
  // (positional), so the order is (flw_ref value, reference).
  db.paymentLinkStmts().setFlwRef.run(data.order_ref || '', txRef);

  return {
    reference,
    amount: clamped,
    accountNumber,
    bank,
    note,
    expiresAt,
    provider: 'flutterwave',
  };
}

/** (Flutterwave) Re-issue an existing expired/none dynamic account stays single-use. */
// Dynamic accounts are single-use by design, so we don't persist them to the
// user record. `generateVirtualAccount` is retained only to keep the interface
// stable and to reflect the *static* route to the caller.
async function generateVirtualAccount(userId) {
  if (isFlutterwave()) {
    // Static/permanent virtual accounts require the customer's BVN or NIN,
    // which the dynamic route deliberately avoids. Surface a clear, actionable
    // error pointing at the instant top-up path.
    const err = new Error(
      'Permanent per-user accounts require the customer\'s BVN/NIN. Use **⚡ Instant Top-up** for a dynamic (single-use) account instead.'
    );
    err.code = 'FLW_STATIC_REQUIRES_KYC';
    throw err;
  }
  // Legacy Paystack dedicated-account path.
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

/* ===========================================================================
 * WEBHOOK VERIFICATION
 * =========================================================================*/

/**
 * Flutterwave verifies webhooks with a `verif-hash` header (a static value you
 * set on the dashboard). Paystack uses HMAC-SHA512. This helper detects which
 * provider the incoming request belongs to and verifies accordingly.
 */
function isValidSignature(rawBody, reqHeaders) {
  if (!isEnabled()) return false;
  const headers = reqHeaders || {};

  if (isFlutterwave()) {
    const expected = config.flutterwave.webhookHash;
    const sent = headers['verif-hash'] || headers['verif_hash'] || '';
    if (!expected) {
      logger.warn('flutterwave.webhook.no_hash_configured', 'FLW_WEBHOOK_HASH not set; webhook accepted without hash check');
      return true;
    }
    return typeof sent === 'string' && sent.length > 0 && timingSafeEqualStr(sent, expected);
  }

  // Legacy Paystack HMAC.
  const sigHeader = headers['x-paystack-signature'] || '';
  if (!sigHeader) return false;
  const expected = crypto
    .createHmac('sha512', config.paystack.secretKey)
    .update(rawBody)
    .digest('hex');
  return timingSafeEqualStr(sigHeader, expected);
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/* ===========================================================================
 * WEBHOOK SETTLEMENT
 * =========================================================================*/

/**
 * Handle an incoming payment webhook and auto-credit affected users.
 *
 * Flutterwave events:
 *   charge.completed   — a transfer landed in a dynamic virtual account.
 *                        We reconcile by `tx_ref` (stored on the payment link)
 *                        and credit the mapped user on `status === successful`.
 *
 * Legacy Paystack events:
 *   charge.success / transfer.received / transfer.success /
 *   dedicated_account.assign.success
 *
 * Returns a settlement summary object, or null when the event is not fundable
 * (callers should still ack HTTP 200).
 */
async function handleEvent(event, rawHeaders) {
  if (!event || !event.data) return null;

  // ---- Flutterwave ----
  if (event.event === 'charge.completed') {
    return handleFlutterwaveChargeCompleted(event.data);
  }
  if (event.event && event.event.indexOf('charge') !== -1 && !event.event.startsWith('charge.success')) {
    // Unknown Flutterwave charge event — ignore.
    return null;
  }

  // ---- Legacy Paystack ----
  if (!event.event) return null;
  switch (event.event) {
    case 'charge.success': {
      const data = event.data || {};
      const reference = data.reference;
      const link = reference ? db.paymentLinkStmts().getByRef.get(reference) : null;
      if (!link) { logger.warn({ reference }, 'payments.charge_no_mapping'); return null; }
      if (link.status === 'credited') return { duplicate: true, user_id: link.user_id };
      const amountKobo = Number(data.amount) || 0;
      const amount = Math.round(amountKobo / 100);
      if (amount <= 0) return null;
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

/**
 * Settle a Flutterwave `charge.completed` payload. The `tx_ref` is the id we
 * minted in `initializeCheckout`; we look it up, clamp the credit to the
 * reserved link amount, and idempotently credit the user's wallet.
 */
async function handleFlutterwaveChargeCompleted(data) {
  const reference = data && data.tx_ref;
  const status = data && data.status;

  if (!reference) { logger.warn({ data }, 'flw.charge_no_ref'); return null; }
  // Only settle successful transfers into our dynamic VA.
  if (!status || String(status).toLowerCase() !== 'successful') {
    logger.warn({ reference, status }, 'flw.charge_not_successful');
    return null;
  }

  const link = db.paymentLinkStmts().getByRef.get(reference);
  if (!link) {
    logger.warn({ reference }, 'flw.charge_no_mapping');
    return null;
  }
  if (link.status === 'credited') return { duplicate: true, user_id: link.user_id };

  // Flutterwave amounts are in NGN (whole naira). charge.completed exposes
  // `amount` (the fee-inclusive amount charged) and `charged_amount`.
  const amount = Number(data.amount) || 0;
  if (amount <= 0) return null;

  // Never auto-credit more than the reserved amount (defence in depth).
  const creditAmount = Math.min(amount, link.amount);
  credits.grant(link.user_id, creditAmount, `flutterwave auto-settlement (${reference})`, `FLW:${reference}`);
  db.paymentLinkStmts().mark.run({ status: 'credited', credited_at: db.nowIso(), reference });
  logger.info({ user_id: link.user_id, amount: creditAmount, reference }, 'flutterwave.auto_credited');
  return { user_id: link.user_id, amount: creditAmount, reference, provider: 'flutterwave' };
}

/**
 * (Flutterwave) Verify the live status of a transaction by its `tx_ref`.
 * Returns a normalized object, or null when no fundable status is found.
 * Used by the "I have paid" button to re-check a still-pending top-up.
 */
async function verifyTransactionStatus(txRef) {
  if (!isFlutterwave()) return null;
  const data = await fwRequest('GET', `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
  const status = String((data && data.status) || '').toLowerCase();
  const amount = Number((data && data.amount) || 0);
  if (status !== 'successful') return { status, amount, success: false };
  return { status, amount, success: true };
}

/** (Legacy Paystack) Ensure a unit customer exists; returns its customer_code. */
async function ensureCustomer(userId) {
  const row = db.userStmts().get.get(userId);
  if (row && row.paystack_customer) return row.paystack_customer;
  const data = await psRequest('POST', '/customer', { email: `${userId}@ninslip.fund` });
  db.userStmts().setCustomer.run(data.customer_code, userId);
  return data.customer_code;
}

module.exports = {
  isEnabled,
  isFlutterwave,
  clampAmount,
  createPaymentLink,
  initializeCheckout,
  isValidSignature,
  handleEvent,
  verifyTransactionStatus,
  ensureCustomer,
  generateVirtualAccount,
};
