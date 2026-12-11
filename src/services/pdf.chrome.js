'use strict';

/**
 * Headless-chromium HTML renderer stub for PDF_RENDERER=chrome.
 *
 * Swap in puppeteer-core + chrome-remote-interface (or any chromium launcher)
 * and render templates/slip.html to PDF here. This keeps the default Railway
 * deployment dependency-free.
 */

async function buildPdf(data, opts = {}) {
  throw new Error('PDF_RENDERER=chrome is not implemented. Use the default pdfmake renderer (PDF_RENDERER=pdfmake).');
}

module.exports = { buildPdf };