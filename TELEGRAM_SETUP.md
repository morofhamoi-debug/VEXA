# VEXA — Telegram Mini App setup

The main app is served from `index.html`. Public Supabase connection settings are in `config.js`.

## Telegram sign-in

The Supabase project already contains the `telegram-auth` Edge Function. It verifies Telegram's signed `initData`, creates or reuses the Supabase Auth user, links the Telegram account, and returns a one-time Supabase magic-link token for the client to exchange into a session.

Before production use:

1. In Supabase Project Settings → Edge Functions → Secrets, add `TELEGRAM_BOT_TOKEN` using the token from BotFather. Never put this token in `config.js` or browser code.
2. In `config.js`, set `TELEGRAM_BOT_URL` to the real bot link, for example `https://t.me/your_bot`. This is used only for the browser handoff message.
3. In BotFather, configure the Mini App/menu button to open the deployed HTTPS URL of this VEXA site.
4. Open the Mini App from the bot to test automatic Telegram sign-in and profile creation.

When the website is opened in an ordinary browser, the Telegram button intentionally shows a message instructing the visitor to open the bot. Telegram identity data is not accepted from ordinary browser form fields.

## Email sign-in

The email button uses Supabase passwordless email sign-in. Configure the Supabase Auth URL allow-list to include the deployed VEXA site URL.
