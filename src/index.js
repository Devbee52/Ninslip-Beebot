'use strict';

require('./config'); // load env first
const config = require('./config');
const logger = require('./utils/logger');
const db = require('./services/db');
const { buildBot } = require('./bot');
const { createWebApp } = require('./admin/web');

async function startTelegramBot() {
  const TelegramBot = require('node-telegram-bot-api');

  let bot;
  if (config.telegram.polling) {
    bot = new TelegramBot(config.telegram.token, { polling: true });
  } else {
    const url = `https://${config.telegram.webhookDomain}${config.telegram.webhookPath}`;
    bot = new TelegramBot(config.telegram.token);
    logger.info({ url }, 'webhook.set');
    await bot.setWebHook(url);
    logger.info({ url }, 'webhook.set.ok');
  }

  buildBot(bot);

  bot.on('polling_error', (err) => logger.error({ err: err.message }, 'polling_error'));
  bot.on('error', (err) => logger.error({ err: err.message }, 'bot_error'));
  logger.info({ polling: config.telegram.polling, webhookDomain: config.telegram.webhookDomain }, 'telegram.bot.started');
  return bot;
}

function startWeb(onUpdate, bot) {
  const app = createWebApp({ onUpdate, bot, webhookPath: config.telegram.webhookPath });
  // Honour Railway's PORT first, then WEBHOOK_PORT, then the config default.
  const port = Number(process.env.PORT) || config.telegram.webhookPort || 8080;
  // In polling mode we still expose the ops/web admin panel on the same port.
  const server = app.listen(port, () => {
    logger.info({ port, mode: config.telegram.polling ? 'polling+webpanel' : 'webhook' }, 'web.listen');
  });
  return server;
}

async function main() {
  const errors = config.validate();
  if (errors.length) {
    // Allow web panel to start even if BOT_TOKEN missing? No — fail fast is clearer.
    logger.error({ errors }, 'config.invalid');
    console.error('\n❌ Configuration errors:\n' + errors.map((e) => `  - ${e}`).join('\n'));
    console.error('\nCopy .env.example to .env and fill in BOT_TOKEN + NINSLIP_API_KEY\n');
    process.exit(1);
  }

  db.open();
  logger.info('db.ready');

  const bot = await startTelegramBot();
  startWeb((body) => bot.processUpdate(body), bot);

  process.on('SIGINT', () => { logger.info('shutdown'); process.exit(0); });
  process.on('SIGTERM', () => { logger.info('shutdown'); process.exit(0); });
  process.on('unhandledRejection', (err) => logger.error({ err: (err && err.stack) || String(err) }, 'unhandledRejection'));
}

if (require.main === module) {
  main().catch((err) => {
    logger.error({ err: (err && err.stack) || String(err) }, 'fatal');
    process.exit(1);
  });
}

module.exports = { main, startTelegramBot, startWeb };