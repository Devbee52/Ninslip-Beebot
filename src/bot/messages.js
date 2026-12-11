'use strict';

const config = require('../config');
const { TIERS } = require('../services/credits');
const keyboards = require('./keyboards');

const fmtN = (n) => `₦${Number(n).toLocaleString()}`;

function startMessage(firstName) {
  return [
    `👋 Welcome, ${firstName || 'friend'}!`,
    '',
    'I am your **NIN / BVN Verification slip bot**.',
    '',
    '✅ Query your NIN details with just your phone number',
    '✅ Get an instant PDF slip — Standard, Premium or Regular',
    '✅ Print at any cybercafé or print shop later',
    '',
    `💡 Each query costs ${fmtN(TIERS.standard.price)} (Standard), ${fmtN(TIERS.premium.price)} (Premium) or ${fmtN(TIERS.regular.price)} (Regular).`,
    `You currently have a **free balance of ${fmtN(config.pricing.freeTrialQueries)}** on first use.`,
    '',
    'Use the buttons below 👇',
  ].join('\n');
}

function helpMessage() {
  return [
    'ℹ️ **How it works**',
    '',
    '1️⃣ Press **Verify NIN by Phone** and send your 11-digit number (e.g. `08012345678`)',
    '2️⃣ Pick your slip tier',
    '3️⃣ Fund your wallet if your balance is low',
    '4️⃣ Instantly receive the **PDF slip** to print',
    '',
    '**What you get in the slip:**',
    '• Full name, gender & date of birth',
    '• NIN number & phone on record',
    '• Residential & birth address',
    '• ID photo (when provided by the issuer)',
    '• Report ID & timestamp',
    '',
    '**Tiers:**',
    `• ⭐ Standard — ${fmtN(TIERS.standard.price)}`,
    `• 💎 Premium — ${fmtN(TIERS.premium.price)}`,
    `• 📄 Regular — ${fmtN(TIERS.regular.price)}`,
    '',
    'Contact @support if you need help.',
  ].join('\n');
}

function fundMessage(balance) {
  return [
    '📥 **Fund your wallet**',
    '',
    `Current balance: **${fmtN(balance)}**`,
    '',
    'Send an amount between **₦100 and ₦100,000** to the account below:',
    '',
    // Operator fills these in (admin panel / .env)
    '**Bank:** GTBank',
    '**Account Name:** Your Business Name',
    '**Account Number:** 0123456789',
    '',
    '_After transfer, send a message with your transaction reference/receipt (or use the button below) so an admin credits you._',
  ].join('\n');
}

function balanceMessage(user, queryCount) {
  return [
    '💰 **Wallet Balance**',
    '',
    `Balance: **${fmtN(user.balance)}**`,
    `Free queries left: **${user.free_queries}**`,
    `Total queries used: **${queryCount}**`,
  ].join('\n');
}

function confirmChargeMessage(phone, tier, price, balance) {
  return [
    '✅ **Ready to verify!**',
    '',
    `📞 Phone: \`${phone}\``,
    `📄 Slip: **${TIERS[tier].label}**`,
    `💳 Cost: **${fmtN(price)}**`,
    `💰 Your balance: **${fmtN(balance)}**`,
    '',
    `Press **Confirm** to run the query, or **Cancel** to go back.`,
  ].join('\n');
}

function insufficientFunds(price, balance) {
  return [
    '⚠️ **Insufficient balance**',
    '',
    `This ${fmtN(price)} query requires **${fmtN(price)}**, but your balance is **${fmtN(balance)}**.`,
    '',
    'Please **Fund Wallet** to continue.',
  ].join('\n');
}

function processingMessage() {
  return '⏳ Verifying... this usually takes a few seconds. Please wait.';
}

function resultText(data, query) {
  const name = [data.firstname, data.middlename, data.surname].filter(Boolean).join(' ').trim() || data.nin || '—';
  return [
    '✅ **Verification successful!**',
    '',
    `👤 **Name:** ${name}`,
    `🆔 **NIN:** ${data.nin || '—'}`,
    `📞 **Phone:** ${data.telephoneno || '—'}`,
    `🚻 **Gender:** ${data.gender || '—'}`,
    `🎂 **DOB:** ${data.birthdate || '—'}`,
    `🏠 **State:** ${data.residence_state || '—'}`,
    `📍 **Address:** ${data.residence_address || '—'}`,
    '',
    `📄 **Slip:** ${query.slip_tier && TIERS[query.slip_tier] ? TIERS[query.slip_tier].label : '—'}`,
    `🧾 **Report ID:** \`${query.report_id || '—'}\``,
    '',
    '📎 Your **PDF slip** is above — download and print it any time.',
  ].join('\n');
}

function errorMessage(err) {
  const map = {
    INVALID_API_KEY: '🚫 **Upstream API key is misconfigured.** Please contact support (admin should check Dashboard → API Settings).',
    TIMEOUT: '⏱️ The upstream service took too long. Please retry in a moment.',
    SERVICE_UNAVAILABLE: '🛠️ Upstream service is temporarily unavailable. Please retry shortly.',
    REQUEST_FAILED: `❌ Query failed: ${(err && err.message) || 'unknown error'}`,
    UPSTREAM_ERROR: '🔌 Upstream error. Please retry shortly.',
  };
  return map[err && err.code] || '❌ Something went wrong. Please try again later.';
}

function adminStats(stats) {
  return [
    '📊 **Bot Statistics**',
    '',
    `👥 Total users: **${stats.totalUsers}**`,
    `🟢 Active users: **${stats.activeUsers}**`,
    `📥 Total queries: **${stats.totalQueries}**`,
    `🕒 Queries (24h): **${stats.queries24h}**`,
    `💵 Total spend: **${fmtN(stats.totalSpend)}**`,
    `💰 Outstanding balance pool: **${fmtN(stats.balancePool)}**`,
  ].join('\n');
}

module.exports = {
  startMessage,
  helpMessage,
  fundMessage,
  balanceMessage,
  confirmChargeMessage,
  insufficientFunds,
  processingMessage,
  resultText,
  errorMessage,
  adminStats,
  fmtN,
};