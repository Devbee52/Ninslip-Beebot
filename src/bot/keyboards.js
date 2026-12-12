'use strict';

const { TIERS } = require('../services/credits');

/**
 * All inline keyboards used by the bot. Built with node-telegram-bot-api
 * callback_data strings (max 64 bytes each).
 */

function mainMenu(userIsAdmin = false) {
  const rows = [
    [
      { text: '🪪 Verify NIN by Phone', callback_data: 'action:verify_phone' },
      { text: '🆔 Verify by NIN', callback_data: 'action:verify_nin' },
    ],
    [
      { text: '💳 Fund Wallet', callback_data: 'action:fund' },
      { text: '💰 My Balance', callback_data: 'action:balance' },
    ],
    [
      { text: '📜 My History', callback_data: 'action:history' },
      { text: 'ℹ️ Help', callback_data: 'action:help' },
    ],
  ];
  if (userIsAdmin) {
    rows.push([{ text: '🛠 Admin Panel', callback_data: 'action:admin' }]);
  }
  return { inline_keyboard: rows };
}

function tierKeyboard(action = 'tier') {
  return {
    inline_keyboard: [
      [
        {
          text: `⭐ Standard — ₦${TIERS.standard.price.toLocaleString()}`,
          callback_data: `${action}:standard`,
        },
        {
          text: `💎 Premium — ₦${TIERS.premium.price.toLocaleString()}`,
          callback_data: `${action}:premium`,
        },
      ],
      [
        {
          text: `📄 Regular — ₦${TIERS.regular.price.toLocaleString()}`,
          callback_data: `${action}:regular`,
        },
      ],
      [{ text: '◀️ Cancel', callback_data: 'action:menu' }],
    ],
  };
}

function retryKeyboard(input, type = 'phone') {
  // callback_data carries both the query type and the raw input so the retry
  // handler can restore the exact flow (max 64 bytes; inputs are digits only).
  return {
    inline_keyboard: [
      [
        { text: '🔄 Try Again', callback_data: `retry:${type}:${input}` },
        { text: '◀️ Menu', callback_data: 'action:menu' },
      ],
    ],
  };
}

function adminMenu() {
  return {
    inline_keyboard: [
      [
        { text: '📣 Broadcast', callback_data: 'admin:broadcast' },
        { text: '📊 Stats', callback_data: 'admin:stats' },
      ],
      [
        { text: '👥 Users', callback_data: 'admin:users:0' },
        { text: '🚫 Ban / Unban', callback_data: 'admin:ban' },
      ],
      [
        { text: '⏸️ Pause / Resume', callback_data: 'admin:pause' },
        { text: '💳 Top-up', callback_data: 'admin:topup' },
      ],
      [
        { text: '🌐 Open Web Panel', callback_data: 'admin:web' },
        { text: '◀️ Close', callback_data: 'action:menu' },
      ],
    ],
  };
}

function usersPage(offset, perPage, total) {
  const rows = [[{ text: '⬅️ Prev', callback_data: `admin:users:${Math.max(0, offset - perPage)}` },
    { text: 'Next ➡️', callback_data: `admin:users:${offset + perPage}` }]];
  return { inline_keyboard: rows, perPage, total };
}

function fundKeyboard({ linkUrl, instant, flutterwave } = {}) {
  const rows = [];
  if (instant) {
    rows.push([{ text: '⚡ Instant Top-up (Card/Transfer)', callback_data: 'action:pay_now' }]);
  } else if (linkUrl) {
    rows.push([{ text: '💳 Pay with Card / Transfer', url: linkUrl }]);
  }
  // Under Flutterwave the wallet auto-credits via webhook; the button just
  // re-checks status. In legacy mode it's the manual receipt entry point.
  rows.push([{ text: flutterwave ? '✅ I have paid' : '✅ I have paid (send receipt)', callback_data: 'action:fund_done' }]);
  rows.push([{ text: '◀️ Back', callback_data: 'action:menu' }]);
  return { inline_keyboard: rows };
}

function backToMenu() {
  return { inline_keyboard: [[{ text: '◀️ Back to Menu', callback_data: 'action:menu' }]] };
}

module.exports = { mainMenu, tierKeyboard, retryKeyboard, adminMenu, usersPage, fundKeyboard, backToMenu };