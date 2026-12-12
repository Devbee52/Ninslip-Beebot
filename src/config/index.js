'use strict';

const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

const bool = (v, d = false) => (v === undefined ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};
const list = (v) => String(v || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',

  telegram: {
    token: process.env.BOT_TOKEN || '',
    polling: bool(process.env.POLLING, true),
    webhookDomain: process.env.WEBHOOK_DOMAIN || '',
    webhookPath: process.env.WEBHOOK_PATH || '/webhook',
    webhookPort: int(process.env.WEBHOOK_PORT, 8080),
  },

  admins: list(process.env.ADMIN_IDS).map((s) => Number(s)),

  ninslip: {
    ownerEmail: process.env.NINSLIP_OWNER_EMAIL || '',
    apiKey: process.env.NINSLIP_API_KEY || '',
    baseUrl: (process.env.NINSLIP_API_BASE || 'https://api.ninslip.com').replace(/\/+$/, ''),
    timeoutMs: int(process.env.NINSLIP_API_TIMEOUT_MS, 20000),
    maxConcurrency: int(process.env.NINSLIP_MAX_CONCURRENCY, 4),
  },

  pricing: {
    standard: int(process.env.PRICE_STANDARD, 500),
    premium: int(process.env.PRICE_PREMIUM, 800),
    regular: int(process.env.PRICE_REGULAR, 300),
    freeTrialQueries: int(process.env.FREE_TRIAL_QUERIES, 0),
  },

  db: {
    // Persistent SQLite file. On Railway the container filesystem is wiped on
    // every deploy, so when no DB_PATH is set we default to /data (the
    // conventional Railway volume mount point) instead of a throwaway path
    // inside the image. Users who prefer PostgreSQL can point DATABASE_URL at
    // it later (see README) — the storage layer stays SQLite for now.
    path: process.env.DB_PATH
      || (process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_STATIC_URL ? '/data/ninslip.sqlite' : null)
      || path.join(__dirname, '..', '..', 'data', 'ninslip.sqlite'),
  },

  pdf: {
    renderer: process.env.PDF_RENDERER || 'pdfmake',
  },

  payment: {
    // Which top-up method to advertise: 'bank' (manual transfer + admin credit)
    // or 'link' (instant Paystack/Flutterwave/whatever checkout URL).
    method: process.env.PAYMENT_METHOD || 'bank',
    bankName: process.env.PAYMENT_BANK_NAME || 'GTBank',
    accountName: process.env.PAYMENT_ACCOUNT_NAME || '',
    accountNumber: process.env.PAYMENT_ACCOUNT_NUMBER || '',
    minAmount: int(process.env.PAYMENT_MIN_AMOUNT, 100),
    maxAmount: int(process.env.PAYMENT_MAX_AMOUNT, 100000),
    linkUrl: process.env.PAYMENT_LINK_URL || '',
  },

  paystack: {
    // (Legacy) Secret key used for the server-side calls AND HMAC signature
    // check on the auto-settlement webhook. Leave blank to keep payment manual.
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
    publicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
    webhookPath: process.env.PAYSTACK_WEBHOOK_PATH || '/webhook/paystack',
    preferredBank: process.env.PAYSTACK_PREFERRED_BANK || '',
  },

  flutterwave: {
    // Preferred provider. When FLW_SECRET_KEY is set, Flutterwave is used for
    // online payments (dynamic virtual-account top-ups). Falls back to Paystack
    // only if Flutterwave is not configured.
    secretKey: process.env.FLW_SECRET_KEY || '',
    webhookPath: process.env.FLW_WEBHOOK_PATH || '/webhook/flutterwave',
    // Set on the Flutterwave dashboard (Settings → Webhooks). Sent back as the
    // `verif-hash` header; we compare it to protect the settlement webhook.
    webhookHash: process.env.FLW_WEBHOOK_HASH || '',
    // Only used when the bot needs to mint its own webhook hash (less secure;
    // prefer setting FLW_WEBHOOK_HASH explicitly).
    defaultBankCode: process.env.FLW_DEFAULT_BANK_CODE || '',
  },

  limits: {
    // Max verification queries a user may run per rolling hour (0 = unlimited).
    queriesPerHour: int(process.env.RATE_LIMIT_QUERIES_PER_HOUR, 0),
  },

  logLevel: process.env.LOG_LEVEL || 'info',
  timezone: process.env.TZ || 'Africa/Lagos',

  validate() {
    const errors = [];
    if (!this.telegram.token) errors.push('BOT_TOKEN is required');
    if (!this.ninslip.apiKey) errors.push('NINSLIP_API_KEY is required (get it from https://dash.ninslip.com/api-settings)');
    if (this.telegram.polling === false && !this.telegram.webhookDomain) {
      errors.push('WEBHOOK_DOMAIN is required when POLLING=false');
    }
    if (this.payment.method === 'bank' && !this.payment.accountNumber) {
      // Not fatal: fall back to generic instructions, but warn loudly.
      console.warn('⚠ PAYMENT_ACCOUNT_NAME/PAYMENT_ACCOUNT_NUMBER not set — fund message will show generic instructions');
    }
    return errors;
  },
};

module.exports = config;