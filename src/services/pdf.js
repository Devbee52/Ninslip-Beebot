'use strict';

/**
 * Slip PDF renderer.
 *
 * Default renderer: pdfmake (pure JS, no headless browser, works on Railway
 * with zero extra system packages). If PDF_RENDERER=chrome is set, we fall
 * back to a headless-chromium HTML renderer stub (implement in pdf.chrome.js).
 */

const config = require('../config');

function buildPdf(data, { tier, reportId, reference, userDisplayName, issuedAt } = {}) {
  const renderer = config.pdf.renderer === 'chrome'
    ? require('./pdf.chrome')
    : require('./pdfmake.renderer');
  return renderer.buildPdf(data, { tier, reportId, reference, userDisplayName, issuedAt });
}

module.exports = { buildPdf };