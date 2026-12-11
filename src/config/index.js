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
    path: process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'ninslip.sqlite'),
  },

  pdf: {
    renderer: process.env.PDF_RENDERER || 'pdfmake',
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
    return errors;
  },
};

module.exports = config;