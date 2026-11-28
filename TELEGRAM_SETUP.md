# VEXA / Khamoi Telegram bot — Render deployment

The Telegram bot webhook runs on a Render **Web Service**. Supabase remains the database and authentication backend for user profiles, wallets, NFTs, orders and reward claims.

## Render service

Connect the GitHub repository `morofhamoi-debug/VEXA`, branch `main`.

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/health`

The server listens on `0.0.0.0:$PORT`. Render supplies `PORT` and `RENDER_EXTERNAL_URL` automatically. On startup, the server registers Telegram's webhook at:

`RENDER_EXTERNAL_URL/telegram/webhook`

You can check the service at `/` or `/health`. The Telegram update endpoint is `/telegram/webhook`.

## Required Render environment variables

Add these in Render → your Web Service → Environment. Never commit their values to GitHub.

- `TELEGRAM_BOT_TOKEN` — token from BotFather.
- `TELEGRAM_WEBHOOK_SECRET` — private value containing only letters, digits, underscores or hyphens.
- `SUPABASE_URL` — Supabase project URL.
- `SUPABASE_SERVICE_ROLE_KEY` — Supabase service-role key. Keep it server-side only.
- `BOT_OWNER_ID` — owner's numeric Telegram user ID, digits only.
- `MINI_APP_URL` — public HTTPS URL serving the Mini App.

Optional:
- `TELEGRAM_WEBHOOK_URL` — override the automatically generated webhook URL. Normally leave this unset; Render's `RENDER_EXTERNAL_URL` is used.
- `SUPABASE_SECRET_KEYS` — legacy JSON fallback for the service key. Normally leave unset.

## Webhook registration

Webhook registration happens automatically when the Render process starts, using `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` and `RENDER_EXTERNAL_URL`.

To register manually, send a POST request to `https://YOUR-SERVICE.onrender.com/telegram/webhook` with header `x-setup-secret: YOUR_TELEGRAM_WEBHOOK_SECRET` and JSON body `{"setup_webhook":true}`.

The live Telegram webhook is authenticated by Telegram's `X-Telegram-Bot-Api-Secret-Token` header. The secret check must remain enabled.

## Supabase Edge Function secrets

The separate `khamoi-reward` Edge Function still verifies Telegram Mini App identity and checks channel membership. Keep these secrets configured in Supabase → Edge Functions → Secrets as well:

- `TELEGRAM_BOT_TOKEN`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

Do not put the service-role key or bot token in `config.js`, browser code, or GitHub.

## Owner access

Set `BOT_OWNER_ID` in Render to the exact numeric ID returned by the bot's `/id` command. After Render deploys and the webhook is active, send `/start`; the bot should recognize the owner and show the owner panel. Use `/owner` to open it and `/id` to confirm your Telegram account ID.

## Notes

- The bot is a Render Web Service, not a Static Site or Background Worker.
- Supabase is still the authoritative data store. Render hosts the bot's HTTP webhook process; it does not replace the Supabase database.
- A free Render web service may spin down after inactivity. An always-on plan is preferable for a production Telegram webhook.
- The previous `supabase/functions/khamoi-bot` source is retained for rollback, but the webhook should point to Render after this deployment.
