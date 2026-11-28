# NFT 𝙺𝚑𝚊𝚖𝚘𝚒 — Telegram / Supabase setup

The Mini App is served from `index.html`. Public Supabase connection settings stay in `config.js`. Telegram bot tokens and webhook secrets must remain in Supabase Edge Function Secrets.

## Supabase Edge Function Secrets

Open Supabase → Project → Edge Functions → Secrets and add:

- `TELEGRAM_BOT_TOKEN` — token from BotFather (used by Telegram sign-in, membership checks and the bot).
- `TELEGRAM_WEBHOOK_SECRET` — a private random value consisting only of letters, digits, underscores or hyphens. Keep it private.
- `MINI_APP_URL` — the public HTTPS URL of the deployed Mini App root (the URL that serves `index.html`). Use the trailing slash if the site is deployed under a subpath.
- `BOT_OWNER_ID` — your numeric Telegram user ID (digits only, without `@` or spaces). The bot compares it with Telegram's trusted `from.id` and grants owner-only commands only on an exact match.

Never place these secrets in `config.js`, browser JavaScript, GitHub or messages. Do not use the Supabase `service_role` key in the frontend.

## Channel subscription bonus

Add the bot as an administrator of channel `@khamoi`. It needs to be able to access member information; it does not need permission to post messages.

The `khamoi-reward` Edge Function checks membership using Telegram `getChatMember`. The Mini App displays a join button and a check/claim button. The database uses a unique claim record and a single transaction, so the 100 DEMO bonus can only be issued once per Telegram account.

Important: the current wallet schema is a simulation wallet with currency code `DEMO`. The reward is 100 internal DEMO units, not withdrawable rubles or a real-money deposit.

## Bot webhook

The `khamoi-bot` function is deployed at:

`https://jdcypiuvykyfqfyllsji.supabase.co/functions/v1/khamoi-bot`

After saving the secrets, open the Supabase Dashboard → Edge Functions → `khamoi-bot` → Test. Send a POST request with:

- Header `x-setup-secret`: enter the same value you saved as `TELEGRAM_WEBHOOK_SECRET`.
- JSON body: `{"setup_webhook":true}`.

The function will call Telegram `setWebhook` and register the webhook URL. Normal Telegram webhook requests are authenticated with Telegram's `X-Telegram-Bot-Api-Secret-Token` header; do not disable that check.

## Bot controls

The bot menu supports:
- wallet balance and reserved balance;
- own NFT collection;
- NFT catalog;
- currently open sell listings;
- creating sell orders by entering a DEMO price;
- buying from an open sell listing;
- viewing and cancelling the user's own open orders;
- checking and claiming the one-time channel bonus.

Each NFT in the bot can open the corresponding item in the Mini App through a Telegram Web App button. The Mini App reads the `nft` / `collectible` query parameters after authentication.

## Bot owner access

Set the owner secret with the exact key name `BOT_OWNER_ID` and the owner's numeric Telegram ID as its value. Do not put the ID in frontend files or in GitHub. The bot reads this secret only on the server.

After deployment, send `/start` to the bot. If the ID matches, the greeting will say that the owner was recognized and the main menu will show **👑 Панель владельца**. You can also send `/owner` or `/admin` directly. The owner panel contains platform counters and a bot/webhook health check. Other users do not receive the owner button or owner command in their per-chat command list, and every owner callback is checked again on the server.

Send `/id` to display the Telegram ID associated with the current chat. Compare it with the value saved in `BOT_OWNER_ID`; do not share the secret value in chat.

## Logo

The interface and bot photo fallback reference `KH.JPEG` at the root of the deployed website. Commit the image file to the root of the same GitHub branch that publishes `index.html`, with exactly this capitalization. The current repository tree does not yet contain that file, so the app will use its text fallback until the image is present.

## Mini App launch

In BotFather, configure the bot's menu button to open the deployed HTTPS URL of this Mini App. The Telegram bot should be started with `/start` once the webhook is set.

When the website is opened outside Telegram, Telegram identity cannot be inferred from ordinary browser fields; open the app through Telegram for automatic account linking.

