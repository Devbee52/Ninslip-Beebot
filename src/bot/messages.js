'use strict';

const { TIERS } = require('../services/credits');
const config = require('../config');
const keyboards = require('./keyboards');

const fmtN = (n) => `₦${Number(n).toLocaleString()}`;

function startMessage(firstName) {
  const free = config.pricing.freeTrialQueries;
  const freeLine = free > 0
    ? `🎁 You currently have **${free} free trial ${free === 1 ? 'query' : 'queries'}** on first use.`
    : '';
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
    freeLine,
    '',
    'Use the buttons below 👇',
  ].filter((l) => l !== '').join('\n');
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



function balanceMessage(user, queryCount) {
  return [
    '💰 **Wallet Balance**',
    '',
    `Balance: **${fmtN(user.balance)}**`,
    `Free queries left: **${user.free_queries}**`,
    `Total queries used: **${queryCount}**`,
  ].join('\n');
}

function fundMessage(balance) {
  const p = config.payment;
  const lines = [
    '📥 **Fund your wallet**',
    '',
    `Current balance: **${fmtN(balance)}**`,
  ];
  if (p.method === 'link' && p.linkUrl) {
    lines.push(
      '',
      `Tap **💳 Pay with Card / Transfer** below to open the secure checkout.`,
      `Minimum top-up: **${fmtN(p.minAmount)}** · Maximum: **${fmtN(p.maxAmount)}**`,
      '',
      '_After paying, tap **✅ I have paid** and send the transaction reference so an admin credits your wallet instantly._',
    );
  } else if (config.flutterwave.secretKey) {
    lines.push(
      '',
      `Top up between **${fmtN(p.minAmount)} and ${fmtN(p.maxAmount)}** NGN.`,
      '',
      'Tap **⚡ Instant Top-up** and we\u2019ll generate a **virtual account number** for exactly the amount you want. Once you transfer, your wallet is **credited automatically** — no admin needed.',
      '',
      '_After paying, tap **✅ I have paid** and we\u2019ll confirm the credit instantly._',
    );
  } else if (config.paystack.secretKey) {
    lines.push(
      '',
      `Top up between **${fmtN(p.minAmount)} and ${fmtN(p.maxAmount)}** via bank transfer to:`,
      '',
      `**Bank:** ${p.bankName || '—'}`,
      `**Account Name:** ${p.accountName || '—'}`,
      `**Account Number:** \`${p.accountNumber}\``,
      '',
      `_After transfer, tap **✅ I have paid** and send your transaction reference/receipt so an admin credits you._`,
    );
  } else {
    lines.push(
      '',
      'Please contact support for the transfer details, then send your payment reference so an admin credits your wallet. 🙏',
    );
  }
  return lines.join('\n');
}

function dedicatedAccountMessage(acct) {
  if (!acct || !acct.number) {
    return '⚠️ Could not create a dedicated account right now. Please try again shortly, or use **⚡ Instant Top-up** if available.';
  }
  return [
    '🏦 **Your dedicated bank account**',
    '',
    'Use this account for **bank-transfer funding** — your wallet is credited **automatically** once money lands (no admin needed).',
    '',
    `**Bank:** ${acct.bank || '—'}`, 
    `**Account Name:** ${acct.accountName || '—'}`, 
    `**Account Number:** \`${acct.number}\``, 
    '',
    'Transfers to this number are attributed to your profile instantly.', 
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
  dedicatedAccountMessage,
  balanceMessage,
  confirmChargeMessage,
  insufficientFunds,
  processingMessage,
  resultText,
  errorMessage,
  adminStats,
  fmtN,
};