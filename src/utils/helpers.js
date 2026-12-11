'use strict';

/**
 * Validate & normalize a Nigerian phone number to the 11-digit format the
 * Ninslip phone endpoint expects.
 *
 * Accepted inputs (spaces, dashes, parens and a leading +234 or 234 stripped):
 *   08012345678, 0801 234 5678, +2348012345678, 2348012345678, 8012345678
 *
 * @param {string} raw
 * @returns {{ ok: true, phone: string } | { ok: false, reason: string }}
 */
function normalizePhone(raw) {
  if (!raw || typeof raw !== 'string') {
    return { ok: false, reason: 'Please enter a phone number.' };
  }
  let s = raw.trim().replace(/[\s\-()]/g, '');

  // Strip leading +, then convert 234 international prefix to leading 0
  s = s.replace(/^\+/, '');
  if (/^234/.test(s) && s.length === 13) s = '0' + s.slice(3);
  if (s.length === 10 && /^[789]0\d{8}$/.test(s)) s = '0' + s; // 8012345678 -> 08012345678

  if (!/^0\d{10}$/.test(s)) {
    return { ok: false, reason: 'Invalid phone number. Please enter a valid 11-digit Nigerian number (e.g. 08012345678).' };
  }
  // Reject obviously fake inputs: repeated digits, all zeros, etc.
  if (/^0(\d)\1{9}$/.test(s) || /^0{11}$/.test(s)) {
    return { ok: false, reason: 'That phone number looks invalid (fake/repeated digits). Please check and retry.' };
  }
  return { ok: true, phone: s };
}

/**
 * Convert a Ninslip response "data" object into a stable, printable record.
 * Filters placeholders ("EXAMPLE_*") so misuse of the demo docs never renders
 * fake data onto a slip.
 */
function cleanData(data, source) {
  const d = data && typeof data === 'object' ? data : {};
  const clean = {};
  for (const [k, v] of Object.entries(d)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && /^EXAMPLE_/i.test(v.trim())) continue;
    clean[k] = v;
  }
  clean._source = source;
  return clean;
}

module.exports = { normalizePhone, cleanData };