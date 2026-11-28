# VEXA — Render deployment and Telegram integration

The Render Web Service serves the Mini App, the authenticated application API, and the Telegram bot webhook. Supabase remains the authoritative database and Auth provider; Supabase Edge Functions validate Telegram Mini App initData, Telegram Login OIDC ID tokens and NFT marketplace transactions.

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
- TELEGRAM_LOGIN_CLIENT_ID — numeric Client ID shown in BotFather's Login section. This is public configuration, but must match the value configured in the Supabase Edge Function.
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

## Telegram website login setup (current OIDC SDK)

The website uses Telegram's current Login SDK and OpenID Connect ID token flow. It does not trust the decoded user object returned by the browser. The server verifies the signed ID token against Telegram's JWKS and validates issuer, audience, expiry, issued-at time and one-time nonce.

1. Open @BotFather → select the bot → Login Widget / Telegram Login.
2. Add the exact Render website origin (for example https://YOUR-SERVICE.onrender.com) to the Allowed URLs / Trusted Origins configured for the Telegram Login integration. Add any custom domain separately if the site uses one.
3. Copy the numeric Client ID from that page into Render's TELEGRAM_LOGIN_CLIENT_ID.
4. Add the same TELEGRAM_LOGIN_CLIENT_ID value to Supabase → Edge Functions → Secrets.
5. Redeploy/restart the Render service after setting the variable.

The website preloads the Telegram Login SDK and obtains a short-lived, single-use nonce from Render before the button is clicked. The SDK returns an id_token; the browser sends only that token and the nonce to Render. The Supabase telegram-auth Edge Function validates the JWT signature with https://oauth.telegram.org/.well-known/jwks.json and checks iss, aud, exp, iat and nonce before creating or linking a Supabase account. The existing Mini App path continues to validate Telegram initData using the Bot Token and HMAC.

Do not use the archived iframe-based Telegram Login Widget or its old /setdomain-only setup for this flow. The current Login SDK uses the Allowed URLs configured in the Login integration. Do not send id_token, Client Secret, bot token or service-role key to browser logs.

## Render endpoints

- GET / — serves the Mini App.
- GET /health — configuration checks plus live webhook registration state (pending/registered/failed/skipped); never returns secret values.
- GET /api/config — exposes only the public Telegram Login Client ID.
- POST /api/auth/telegram/nonce — creates a 5-minute, single-use server nonce stored hashed in Supabase.
- POST /api/auth/telegram-oidc — forwards the OIDC ID token and nonce to the server-verifying Supabase Auth function.
- POST /api/auth/telegram — forwards Telegram Mini App initData to the HMAC-validating Supabase Auth function.
- GET /api/me — validates the Supabase access token with Auth and resolves OWNER, ADMIN or USER.
- GET /api/bootstrap — returns the authenticated user's profile, wallet, published NFT assets/collections and owned collectibles.
- POST /api/reward — validates that the signed-in Supabase account matches its linked Telegram ID, then forwards the reward check/claim.
- POST /api/market — validates the Supabase session and forwards the user JWT to the marketplace Edge Function.
- POST /telegram/webhook — Telegram bot updates.

Core Mini App profile, wallet, NFT list, role resolution, reward checks and marketplace/admin API requests are routed through Render. Supabase performs the underlying database operations.

## OWNER / ADMIN / USER access

Render reads OWNER_ID (or the temporary legacy alias BOT_OWNER_ID) and compares it with a Telegram ID stored on the verified Supabase account. Telegram identity originates from Telegram's signed Mini App initData, verified OIDC ID token or authenticated bot webhook update — not from a browser-supplied role or username.

Render writes the resulting role into Auth app_metadata.vexa_role using the server-side service key. The user cannot update app_metadata from a normal client session. A database migration extends private.market_is_admin so OWNER is recognized by the same SQL authorization check used by the marketplace admin APIs. Existing private.market_admins membership continues to grant ADMIN. All other accounts resolve to USER.

ADMIN can view platform statistics, search users, inspect user cards, apply limited restrictions and change catalog publication status. OWNER-only actions include creating collections/gift types/NFT variants, minting collectibles, adjusting balances, changing trading settings, and applying or lifting full-access restrictions. These boundaries are enforced by the market-api Edge Function through a separate market_owner_is_authorized database check; hiding a button in the Mini App is not the security control.

After changing OWNER_ID, restart/redeploy Render and sign in again through Telegram. The client refreshes its Supabase session after Render assigns the trusted role. /id in the bot displays the Telegram account ID to compare locally with the Render environment setting; do not post the ID or secrets publicly.

## Webhook registration

On startup Render calls Telegram setWebhook with:

RENDER_EXTERNAL_URL/telegram/webhook

The secret header X-Telegram-Bot-Api-Secret-Token is checked for every Telegram update. The webhook records update IDs in market_telegram_bot_updates to prevent duplicate processing. Do not enable polling alongside this webhook for the same bot.

If manual registration is required, send a POST to https://YOUR-SERVICE.onrender.com/telegram/webhook with header x-setup-secret: YOUR_TELEGRAM_WEBHOOK_SECRET and JSON body {"setup_webhook":true}.

## Supabase Edge Function secrets

Keep these in Supabase → Edge Functions → Secrets because the deployed functions use them internally:

- TELEGRAM_BOT_TOKEN
- TELEGRAM_LOGIN_CLIENT_ID
- SUPABASE_URL
- SUPABASE_SERVICE_ROLE_KEY
- BOT_OWNER_ID — optional legacy-only owner setting for the retired Supabase webhook bot. The active bot reads OWNER_ID only from Render; do not copy OWNER_ID into Supabase secrets.

The website Login SDK call uses its supported `profile` option; the SDK returns an OIDC ID token and the underlying OIDC flow includes the required `openid` scope. The server verifies the token signature and claims. Do not add `openid` to the SDK's `scope` array: the JavaScript SDK options list `profile`, `phone` and `write`.

The Telegram Login SDK uses Telegram's registered Allowed URLs; keep the exact Render origin registered in BotFather. The popup flow requires that the page not send `Cross-Origin-Opener-Policy: same-origin`; the Render server currently does not set that restrictive header.

The Telegram login nonce table market_telegram_oidc_nonces has RLS enabled, no client policies, and permissions restricted to service_role.

The deployed functions are tracked in this repository under supabase/functions/. Do not put the bot token, Client Secret or service-role key in config.js, browser code, or GitHub.

## Legacy pages and schema boundary

The following files belong to an older seller/PVZ/e-commerce prototype, not to the current NFT marketplace:

- marketplace.html — its current API provider is configured with empty Supabase credentials and therefore selects browser-local storage mode; the legacy admin screen is disabled.
- seller.html — seller/POS prototype backed by IndexedDB/localStorage; the source itself labels its HTTP backend contracts as inactive.
- pvz.html — browser-local storage prototype; it has no Supabase/Render API calls.
- is/seller.js. — orphaned legacy integration file; seller.html does not load it.
- supabase/schema.sql and supabase/002_seller_rpc.sql — legacy profiles/sellers/products/orders schema and RPCs. They are explicitly marked as separate from the NFT production schema.

Do not treat data in those pages as production data. Do not run the legacy schema against the current NFT Supabase project. A separate migration and backend integration is required before those modules can be considered production-ready.

## Operational notes

- Use a Render Web Service, not a Static Site or Background Worker.
- Supabase is still the authoritative data store. Render hosts the public application/backend and proxies the authenticated Supabase operations; it does not replace PostgreSQL.
- The previous supabase/functions/khamoi-bot source is retained for rollback. The active Telegram webhook should point to Render.
- A free Render service may spin down after inactivity; check the current Render plan and operational requirements before relying on it for time-sensitive bot actions.
