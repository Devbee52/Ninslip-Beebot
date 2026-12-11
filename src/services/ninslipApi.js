'use strict';

const { request } = require('undici');
const config = require('../config');
const logger = require('../utils/logger');

const ENDPOINTS = {
  PHONE: '/phone/',
  NIN: '/nin/',
  BVN: '/bvn/',
  DEMOGRAPHY: '/demography/',
  NIN_VALIDATION: '/nin_validation/',
  IPE_CLEARANCE: '/ipe_clearance/',
};

class NinslipApiError extends Error {
  constructor(message, { status, code, body } = {}) {
    super(message);
    this.name = 'NinslipApiError';
    this.status = status;
    this.code = code || (status === 401 ? 'INVALID_API_KEY' : status === 503 ? 'SERVICE_UNAVAILABLE' : 'UPSTREAM_ERROR');
    this.body = body;
  }
}

class NinslipClient {
  constructor({ apiKey, baseUrl, timeoutMs } = {}) {
    this.apiKey = apiKey || config.ninslip.apiKey;
    this.baseUrl = baseUrl || config.ninslip.baseUrl;
    this.timeoutMs = timeoutMs || config.ninslip.timeoutMs;
  }

  /**
   * POST a verification request to the Ninslip API.
   *
   * @param {string} endpoint one of ENDPOINTS
   * @param {object} body
   * @returns {Promise<{raw, data}>} raw = full JSON, data = cleaned data record
   */
  async verify(endpoint, body) {
    const url = `${this.baseUrl}${endpoint}`;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      logger.debug({ endpoint, bodySafe: this._safeBody(body) }, 'ninslip.request');
      const res = await request(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'ninslip-telegram-bot/1.0',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await res.body.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        throw new NinslipApiError(`Unexpected upstream response (HTTP ${res.statusCode})`, {
          status: res.statusCode, code: 'INVALID_RESPONSE', body: rawText.slice(0, 500),
        });
      }

      if (res.statusCode === 401 || (json && json.status === 'error' && /invalid api key/i.test(json.message || ''))) {
        throw new NinslipApiError('Invalid API key. Check NINSLIP_API_KEY (Dashboard → API Settings).', {
          status: 401, code: 'INVALID_API_KEY', body: json,
        });
      }
      if (res.statusCode === 503) {
        throw new NinslipApiError('Service temporarily unavailable.', { status: 503, code: 'SERVICE_UNAVAILABLE', body: json });
      }
      if (res.statusCode >= 500) {
        throw new NinslipApiError(`Upstream error (HTTP ${res.statusCode}).`, { status: res.statusCode, code: 'UPSTREAM_ERROR', body: json });
      }
      if (res.statusCode >= 400 || (json && json.status === 'error')) {
        const message = (json && json.message) || `Request failed (HTTP ${res.statusCode})`;
        throw new NinslipApiError(String(message).slice(0, 300), { status: res.statusCode, code: 'REQUEST_FAILED', body: json });
      }

      return { raw: json, data: json && json.data };
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'UND_ERR_ABORTED' || err.code === 'UND_ERR_HEADERS_TIMEOUT') {
        throw new NinslipApiError('Upstream timeout. Please retry.', { code: 'TIMEOUT', status: 0 });
      }
      throw err;
    } finally {
      clearTimeout(t);
    }
  }

  _safeBody(body) {
    // Never log full phone/NIN payloads unnecessarily
    const b = { ...body };
    if (typeof b.number === 'string' && b.number.length > 4) b.number = `${b.number.slice(0, 2)}***${b.number.slice(-2)}`;
    if (typeof b.nin === 'string' && b.nin.length > 4) b.nin = `${b.nin.slice(0, 2)}***${b.nin.slice(-2)}`;
    if (typeof b.bvn === 'string' && b.bvn.length > 4) b.bvn = `${b.bvn.slice(0, 2)}***${b.bvn.slice(-2)}`;
    return b;
  }
}

// Simple concurrency limiter around the upstream client so a spike of users
// never hammers api.ninslip.com more than configured.
class RateLimitedClient {
  constructor(inner, maxConcurrency = config.ninslip.maxConcurrency) {
    this.inner = inner;
    this.queue = [];
    this.active = 0;
    this.max = Math.max(1, maxConcurrency);
  }

  async verify(endpoint, body) {
    return new Promise((resolve, reject) => {
      this.queue.push({ endpoint, body, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    while (this.active < this.max && this.queue.length) {
      const { endpoint, body, resolve, reject } = this.queue.shift();
      this.active++;
      this.inner
        .verify(endpoint, body)
        .then(resolve)
        .catch(reject)
        .finally(() => {
          this.active--;
          this._pump();
        });
    }
  }
}

module.exports = { NinslipClient, RateLimitedClient, NinslipApiError, ENDPOINTS };