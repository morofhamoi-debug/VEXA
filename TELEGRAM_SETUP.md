# VEXA — Render deployment and Telegram integration

The Render Web Service serves the Mini App, the authenticated application API, and the Telegram bot webhook. Supabase remains the authoritative database and Auth provider; Supabase Edge Functions continue to validate Telegram initData and enforce the NFT marketplace's transactional rules behind Render's API proxy.

## Render service

Connect repository morofhamoi-debug/VEXA, branch main.

- Runtime: Node.js 22 (see .node-version)
- Build command: npm install
- Start command: npm start
- Health check path: /health

The server listens on 0.0.0.0:$PORT. Render supplies PORT and RENDER_EXTERNAL_URL. The root / serves index.html; config.js remains browser-visible and contains only the Supabase publishable key.

## Required Render environment variables

Set these under Render → Web Service → Environment. Never commit their values to GitHub.

- TELEGRAM_BOT_TOKEN — BotFather token.
- TELEGRAM_WEBHOOK_SECRET — private random value made only of letters, digits, underscores or hyphens.
- SUPABASE_URL — Supabase project URL.
- SUPABASE_SERVICE_ROLE_KEY — service-role key, server-side only.
- SUPABASE_PUBLISHABLE_KEY — Supabase publishable/anon key used by Render when proxying authenticated Edge Function requests. This key is public by design; it is not a substitute for user authorization.
- OWNER_ID — owner's numeric Telegram user ID, digits only. This is the primary owner setting and is read only by Render.

Optional:
- MINI_APP_URL — public HTTPS URL of the Mini App. When omitted, the Render service's own RENDER_EXTERNAL_URL/ is used.
- TELEGRAM_WEBHOOK_URL — explicit webhook URL override. Normally leave unset; Render derives it as RENDER_EXTERNAL_URL/telegram/webhook.
- BOT_OWNER_ID — legacy alias for OWNER_ID, retained temporarily for backward compatibility. Prefer OWNER_ID.
- SUPABASE_ANON_KEY — legacy alias for SUPABASE_PUBLISHABLE_KEY.
- SUPABASE_SECRET_KEYS — legacy JSON fallback for the service key; normally leave unset.

## Render endpoints

- GET / — serves the Mini App.
- GET /health — health and boolean configuration checks; never returns secret values.
- GET /api/me — validates the Supabase access token with Auth and resolves OWNER, ADMIN or USER.
- GET /api/bootstrap — returns the authenticated user's profile, wallet, published NFT assets/collections and owned collectibles.
- POST /api/auth/telegram — forwards Telegram initData to the HMAC-validating Supabase Auth function.
- POST /api/reward — validates that the signed-in Supabase account matches its linked Telegram ID, then forwards the reward check/claim.
- POST /api/market — validates the Supabase session and forwards the user JWT to the marketplace Edge Function.
- POST /telegram/webhook — Telegram bot updates.

Core Mini App profile, wallet, NFT list, role resolution, reward checks and marketplace/admin API requests are routed through Render. Supabase performs the underlying database operations.

## OWNER / ADMIN / USER access

Render reads OWNER_ID (or the temporary legacy alias BOT_OWNER_ID) and compares it with a Telegram ID stored on the verified Supabase account. Telegram identity originates from Telegram's signed Mini App initData or authenticated bot webhook update — not from a browser-supplied role or username.

Render writes the resulting role into Auth app_metadata.vexa_role using the server-side service key. The user cannot update app_metadata from a normal client session. A database migration extends private.market_is_admin so OWNER is recognized by the same SQL authorization check used by the marketplace admin APIs. Existing private.market_admins membership continues to grant ADMIN. All other accounts resolve to USER.

After changing OWNER_ID, restart/redeploy Render and sign in again through the Telegram Mini App. The client refreshes its Supabase session after Render assigns the trusted role. /id in the bot displays the Telegram account ID to compare locally with the Render environment setting; do not post the ID or secrets publicly.

## Webhook registration

On startup Render calls Telegram setWebhook with:

RENDER_EXTERNAL_URL/telegram/webhook

The secret header X-Telegram-Bot-Api-Secret-Token is checked for every Telegram update. The webhook records update IDs in market_telegram_bot_updates to prevent duplicate processing. Do not enable polling alongside this webhook for the same bot.

If manual registration is required, send a POST to https://YOUR-SERVICE.onrender.com/telegram/webhook with header x-setup-secret: YOUR_TELEGRAM_WEBHOOK_SECRET and JSON body {"setup_webhook":true}.

## Supabase Edge Function secrets

Keep these in Supabase → Edge Functions → Secrets because the deployed functions use them internally:

- TELEGRAM_BOT_TOKEN
- SUPABASE_URL
- SUPABASE_SERVICE_ROLE_KEY

The deployed functions are tracked in this repository under supabase/functions/. Do not put the bot token or service-role key in config.js, browser code, or GitHub.

## Operational notes

- Use a Render Web Service, not a Static Site or Background Worker.
- Supabase is still the authoritative data store. Render hosts the public application/backend and proxies the authenticated Supabase operations; it does not replace PostgreSQL.
- The previous supabase/functions/khamoi-bot source is retained for rollback. The active Telegram webhook should point to Render.
- A free Render service may spin down after inactivity; check the current Render plan and operational requirements before relying on it for time-sensitive bot actions.
