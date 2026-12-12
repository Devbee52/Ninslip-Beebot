# NINSLIP TELEGRAM BOT 🚀

A production-grade Telegram bot that lets users query their **NIN slip (Standard / Premium / Regular PDF)** with just their phone number — mirroring the behavior of the site/bot we reverse-engineered (`@ninslip_bot` / `dash.ninslip.com`).

**Multi-user • Non-lagging • Strong error handling • Admin panel (broadcast, pause, ban, top-up, logs, stats)**

---

## How it works

```
User ──> Telegram ──> node-telegram-bot-api
                          │
                          ├─ SQLite (users, queries, credit logs, bot state)
                          │
                          ├─ Rate-limited Ninslip API client
                          │     POST https://api.ninslip.com/phone/
                          │     Authorization: Bearer <64-hex API key>
                          │     {"number": "08012345678"}
                          │
                          └─ pdfmake → A4 PDF slip (Standard/Premium/Regular)
                               └─ sent back to the user as a document 📎
```

The API contract is **verified** against the live endpoint:

| Item | Verified |
|---|---|
| Endpoint | `POST https://api.ninslip.com/phone/` |
| Auth | `Authorization: Bearer <64-char hex API key>` |
| Body | `{"number": "08012345678"}` |
| Success | `status/reportID/message/data{nin, names, gender, DOB, address, photo(base64)}` |
| Invalid key | `401 {"status":"error","message":"Invalid API key"}` |

The operator holds **one account API key** from `https://dash.ninslip.com/api-settings` (the same key used by the site dashboard). It is the only credential the bot needs against `api.ninslip.com`.

---

## Features

### Users
- 🔍 **Verify by phone number** (11-digit Nigerian, auto-normalizes `+234`/`234`/spaces/dashes)
- 🔍 **Verify by NIN** and **BVN** (same slip pipeline)
- 🖨️ **Three slip tiers**: ⭐ Standard · 💎 Premium · 📄 Regular (each with its own price)
- 💳 **Wallet funding**: balance, top-up reference workflow, refunds on failed queries
- 🎁 **Free trial queries** per new user (configurable)
- 🧾 **History** of past queries with statuses
- ⏳ Non-blocking processing: per-user lock + global concurrency cap → no lag under load

### Admin
- 📣 **Broadcast** to all users (with auto-ban of users who blocked the bot)
- ⏸️ **Pause / Resume** the whole bot
- 🚫 **Ban / Unban** by user ID or username
- 💸 **Top-up** any user's wallet
- 📊 **Stats**: total/active users, queries (all-time & 24h), spend, balance pool, per-status breakdown
- 👥 **User browser** with pagination
- 🌐 **Web panel** (Express): `/healthz`, `/`, JSON `/api/admin/*` — guarded by `ADMIN_API_TOKEN` in production

---

## Project layout

```
src/
  index.js              # entrypoint: wiring, graceful shutdown
  config/index.js       # env-based config + validation
  utils/                # logger, helpers (phone normalize, cleanData)
  services/
    db.js               # SQLite (WAL), prepared statements
    ninslipApi.js       # undici client + concurrency limiter + error taxonomy
    credits.js          # wallet grant/charge/balance (transactional)
    pdf.js / pdfmake.renderer.js   # A4 slip generator (pure JS, no headless browser)
    pdf.chrome.js       # optional chrome renderer stub
    policy.js           # per-user locks, ban/pause checks
  bot/
    index.js            # all handlers (commands, callbacks, admin flows)
    state.js            # per-user conversational state (in-memory)
    keyboards.js        # inline keyboards
    messages.js         # user-facing copy
    queryRunner.js      # end-to-end query: charge -> API -> PDF -> send
  admin/web.js          # Express ops panel + health API
tests/                  # node --test suite
scripts/                # one-off scripts (see below)
data/                   # SQLite lives here (gitignored)
```

---

## Quick start (local)

```bash
cp .env.example .env
# fill BOT_TOKEN, ADMIN_IDS, NINSLIP_API_KEY

npm install
npm start
```

`npm test` runs the unit suite. `npm run dev` runs with `node --watch`.

### Env vars – the ones that matter

| Var | What |
|---|---|
| `BOT_TOKEN` | Telegram bot token from @BotFather |
| `ADMIN_IDS` | Comma-separated Telegram numeric IDs with admin powers |
| `NINSLIP_API_KEY` | **Your 64-hex key** from `dash.ninslip.com/api-settings` |
| `PRICE_STANDARD / PREMIUM / REGULAR` | Naira price per slip tier |
| `FREE_TRIAL_QUERIES` | Free phone verifications per new user (0 = off) |
| `PDF_RENDERER` | `pdfmake` (default, zero deps) or `chrome` |
| `POLLING` | `true` = long-polling (Railway-friendly, no TLS), `false` + `WEBHOOK_DOMAIN` = webhook |
| `DB_PATH` | SQLite file path; **on Railway point it at a mounted volume** (`/data/ninslip.sqlite`). If unset on Railway it auto-defaults to `/data/ninslip.sqlite` |
| `DATABASE_URL` | **Reserved for future PostgreSQL** — not needed now; SQLite on a volume is fully durable |
| `ADMIN_API_TOKEN` | Optional bearer token guarding the web admin JSON API |
| `PAYSTACK_SECRET_KEY` | **Optional.** Enables instant top-up + NUBAN auto-settlement (see below) |

---

## Deploy on Railway 🚄 (with persistent data)

> **Data persistence is REQUIRED.** The container filesystem is wiped on every
> deploy/restart. Without a volume, every redeploy resets all users, wallets,
> query history and credit logs. The bot refuses to silently lose data:
> it logs a loud warning at startup if the DB lives inside the app directory.

1. Create a new Railway project from your GitHub repo.
2. Add the env vars above (`.env.example` blocks are commented per-var).
3. **Add a Volume** — Railway Dashboard → your service → **Settings → Volumes** → **New Volume**:
   - Mount path: **`/data`**
   - Size: 1 GB is plenty for thousands of users (SQLite is tiny)
   - Leave `DB_PATH` **unset** (the app auto-defaults to `/data/ninslip.sqlite` on Railway), or set it explicitly to `DB_PATH=/data/ninslip.sqlite`.
4. Deploy. `railway.json` already sets `node src/index.js` and a `/healthz` healthcheck.
5. Open the generated public URL: `/` shows ops status; `/api/admin/stats` shows JSON stats.

Notes:
- Default **polling mode** needs no domain/TLS — simplest & free-tier friendly.
- Railway's `PORT` is honored by the web panel automatically.
- **Render**: add a **Disk** mounted at `/data` and set `DB_PATH=/data/ninslip.sqlite`.
- **Fly.io**: `fly volumes create ninslip_data --size 1` then `fly deploy` (mount point `/data`).
- **Why not PostgreSQL?** The storage layer is synchronous `better-sqlite3`; SQLite with WAL on a volume is fully durable for this single-writer workload and needs zero extra services or credentials. A future `DATABASE_URL`/PostgreSQL migration is possible but unnecessary for persistence.

---

## Paystack instant top-up & NUBAN auto-settlement

When you set **`PAYSTACK_SECRET_KEY`** (from `dashboard.paystack.com/#/settings/developers`), funding becomes fully automatic — no more manual admin crediting:

- **Instant checkout** — users tap **⚡ Instant Top-up** in the Fund Wallet screen, enter an amount (clamped to `PAYMENT_MIN/MAX_AMOUNT`), and open a per-user Paystack checkout (card / transfer / USSD / bank). The reference is stored against their Telegram id.
- **Auto-credit** — Paystack posts `charge.success` to `PAYSTACK_WEBHOOK_PATH` (`/webhook/paystack`). We verify the **X-Paystack-Signature** (HMAC-SHA512 of the raw body) and credit the user's wallet **without any admin action**. Duplicate deliveries are de-duplicated and amounts are never credited beyond the reserved amount.
- **Bank-transfer (NUBAN) settlement** — optionally assign each user a dedicated virtual account via `generateVirtualAccount()` (`dedicated_account.assign.success` is captured), so transfers to their NUBAN are attributed by account number / customer code and auto-credited on `transfer.received` / `transfer.success`.

To receive webhooks, set the Paystack dashboard webhook URL to `https://<your-domain>/webhook/paystack`. In `POLLING=false` mode your bot webhook still lives at `WEBHOOK_PATH` (`/webhook`).

When `PAYSTACK_SECRET_KEY` is not set, the Paystack routes are simply not mounted and funding falls back to the manual bank transfer + admin top-up flow — the bot keeps working purely on that.

---

## Security notes

- The docs' demo key returns `EXAMPLE_*` placeholders — `cleanData()` strips those so they never appear on a printed slip.
- Failed upstream queries are **auto-refunded**; only successful queries cost the user.
- Upstream calls are **concurrency-capped** (default 4) to stay under any dashboard rate limit.
- The single API key is never sent to Telegram — it only leaves the process toward `api.ninslip.com`.
- Logs mask phone/NIN middle digits.

---

## Ops quick reference (Telegram admin commands)

| Do this | How |
|---|---|
| Open admin panel | `/start` → **Admin Panel** button |
| Broadcast | Admin panel → **Broadcast** → send your message |
| Pause bot | Admin panel → **Pause / Resume** |
| Ban / Unban | Admin panel → **Ban** → send user ID or @username |
| Top-up a user | Admin panel → **Top-up** → `<user_id> <amount>` |
| User logs | Admin panel → **Users** (paged), or `/api/admin/users` on the web panel |

---

## Roadmap (suggested next steps)

- [x] Webhook mode with a Railway domain (`POLLING=false` + `WEBHOOK_DOMAIN`) — **wired end-to-end, incl. the `/webhook` ingress route**
- [x] Funding: configurable bank details or instant checkout link + receipt/ref submission that **pings all admins** and stores a `fund_requests` audit trail
- [x] Rate-limit per user, per hour (`RATE_LIMIT_QUERIES_PER_HOUR`)
- [ ] chrome renderer for pixel-perfect HTML slips (`PDF_RENDERER=chrome`)
- [x] Auto-funding settlement webhook (Paystack → auto-credit wallets) — **built: instant checkout, HMAC-verified `charge.success` webhook, dedicated NUBAN `transfer` settlement**
- [ ] Export admin stats CSV / charts

---

*Built with ❤️ by BeeStudioAI — architecture-first, verified end-to-end.*