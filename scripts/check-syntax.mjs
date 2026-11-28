import { readFile } from "node:fs/promises";
import { Script } from "node:vm";

const files = [
  "index.html",
  "marketplace.html",
  "pvz.html",
  "seller.html",
  "config.js",
  "is/seller.js."
];

let checked = 0;
const failures = [];

for (const path of files) {
  let source;
  try {
    source = await readFile(new URL("../" + path, import.meta.url), "utf8");
  } catch (error) {
    failures.push(path + ": cannot read file (" + error.message + ")");
    continue;
  }

  if (path.endsWith(".html")) {
    const scriptTag = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    let match;
    let inlineIndex = 0;
    while ((match = scriptTag.exec(source))) {
      const attributes = match[1] || "";
      const code = match[2] || "";
      if (/\bsrc\s*=/.test(attributes) || !code.trim()) continue;
      const type = (attributes.match(/\btype\s*=\s*["']([^"']+)["']/i) || [])[1] || "text/javascript";
      if (!/^(text|application)\/(javascript|ecmascript)$|^module$/i.test(type)) continue;
      inlineIndex += 1;
      try {
        new Script(code, { filename: path + ":inline-" + inlineIndex });
        checked += 1;
      } catch (error) {
        failures.push(path + ":inline-" + inlineIndex + ": " + error.message);
      }
    }
  } else {
    try {
      new Script(source, { filename: path });
      checked += 1;
    } catch (error) {
      failures.push(path + ": " + error.message);
    }
  }
}

const [indexSource, renderSource, telegramAuthSource, marketApiSource, configSource, roleSource, botSource, rewardSource] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../server.ts", import.meta.url), "utf8"),
  readFile(new URL("../supabase/functions/telegram-auth/index.ts", import.meta.url), "utf8"),
  readFile(new URL("../supabase/functions/market-api/index.ts", import.meta.url), "utf8"),
  readFile(new URL("../config.js", import.meta.url), "utf8"),
  readFile(new URL("../lib/roles.mjs", import.meta.url), "utf8"),
  readFile(new URL("../supabase/functions/khamoi-bot/index.ts", import.meta.url), "utf8"),
  readFile(new URL("../supabase/functions/khamoi-reward/index.ts", import.meta.url), "utf8"),
]);

const invariants = [
  [/scope:\s*\[\s*["']profile["']\s*\]/, indexSource, "Telegram Login SDK must use supported profile scope"],
  [/fetch\("\/api\/bootstrap"/, indexSource, "Mini App account data must load through Render"],
  [/fetch\("\/api\/auth\/telegram-oidc"/, indexSource, "Website Telegram ID token must go to Render"],
  [/const OWNER_ID = \(process\.env\.OWNER_ID \|\| ""\)\.trim\(\)/, renderSource, "Render must read only OWNER_ID"],
  [/pathname === "\/api\/me"/, renderSource, "Render must expose the authenticated role resolver"],
  [/market_explicit_admin_is_authorized/, renderSource, "Render must resolve ADMIN only from explicit membership"],
  [/role_diagnostics:/, renderSource, "Render /api/me must expose safe role resolution diagnostics"],
  [/telegram_webhook_state: webhookRegistrationState/, renderSource, "Render health must report actual Telegram webhook registration state"],
  [/resolveVexaRole\(/, renderSource, "Render must use the centralized role resolver"],
  [/normalizeTelegramUserId\(/, renderSource, "Render must normalize Telegram user IDs before comparison"],
  [/refreshSession\(\)/, indexSource, "Frontend must refresh its session after server-side role assignment"],
  [/adminGiftTypeForm/, indexSource, "OWNER panel must expose gift type creation"],
  [/adminVariantForm/, indexSource, "OWNER panel must expose NFT variant creation"],
  [/adminMintForm/, indexSource, "OWNER panel must expose NFT minting"],
  [/admin_adjust_balance/, indexSource, "OWNER panel must expose balance adjustment"],
  [/asset:market_assets\(/, renderSource, "Owned NFT bootstrap must include canonical asset metadata"],
  [/verifiedTelegramId === configuredOwnerId/, roleSource, "OWNER must be resolved from the verified Telegram ID"],
  [/ownerIdConfigured === true/, roleSource, "OWNER resolution must fail closed when Render OWNER_ID is not configured"],
  [/const BOT_OWNER_ID_CONFIGURED =/, botSource, "Legacy bot owner configuration must use its dedicated BOT_OWNER_ID variable"],
  [/telegramId === BOT_OWNER_ID/, botSource, "Legacy bot owner comparison must use Telegram user ID"],
  [/^(?![\s\S]*Deno\.env\.get\("OWNER_ID"\))[\s\S]*$/, botSource, "Supabase legacy bot must not read Render OWNER_ID"],
  [/^(?![\s\S]*BOT_BOT_OWNER_ID_CONFIGURED)[\s\S]*$/, botSource, "Legacy bot must not reference an undefined owner configuration variable"],
  [/issuer: "https:\/\/oauth\.telegram\.org"/, telegramAuthSource, "Telegram OIDC issuer must be validated"],
  [/audience: clientId/, telegramAuthSource, "Telegram OIDC audience must be validated"],
  [/payload\.nonce !== nonce/, telegramAuthSource, "Telegram OIDC nonce must be validated"],
  [/claimed: !!confirmedClaim/, rewardSource, "Reward UI claimed state must reflect the persisted claim row"],
  [/authenticationFailure\) return json\(\{ error: message \}, 401\)/, rewardSource, "Reward errors must retain the authentication status without leaking internals"],
  [/Не удалось проверить подписку или начислить награду/, rewardSource, "Reward internal errors must be sanitized for clients"],
  [/Не удалось выполнить действие из-за технической ошибки/, botSource, "Legacy bot must not send raw exception messages to users"],
  [/^(?![\s\S]*console\.error\("\[khamoi bot update\]", error\))[\s\S]*$/, botSource, "Legacy bot logs must not dump raw error objects"],
  [/async function findAuthUserByEmail\(/, telegramAuthSource, "Telegram Auth recovery must paginate beyond the first Auth page"],
  [/page <= maxPages/, telegramAuthSource, "Telegram Auth recovery pagination must have a safety limit"],
  [/async function findAuthUserByEmail\(/, renderSource, "Render Telegram bot must paginate Auth recovery"],
  [/async function findAuthUserByEmail\(/, botSource, "Legacy bot must paginate Auth recovery"],
  [/ownerOnlyActions\.has\(action\)/, marketApiSource, "Sensitive market admin actions must require OWNER"],
  [/body\.restriction_type !== "trading"\) await requireOwner/, marketApiSource, "ADMIN must be limited to setting trading restrictions"],
  [/type !== "trading"\) await requireOwner/, marketApiSource, "ADMIN must be limited to lifting trading restrictions"],
  [/market_owner_is_authorized/, marketApiSource, "OWNER must be checked by the database-backed server function"],
  [/market_admin_is_authorized/, marketApiSource, "ADMIN must be checked by the database-backed server function"],
  [/async function ensureMarketAccountRecords\(/, renderSource, "Every authenticated account must be initialized"],
  [/await ensureMarketAccountRecords\(auth.user, client\)/, renderSource, "Bootstrap must ensure profile and wallet exist"],
  [/market_wallets"\)\.upsert\(/, renderSource, "Email login must receive an idempotent wallet"],
  [/ignoreDuplicates: true/, renderSource, "Account initialization must not overwrite existing data"],
  [/Здесь пока пусто/, indexSource, "Empty owned NFT state must show the expected message"],
  [/item\.asset && typeof item\.asset === "object"/, indexSource, "Owned NFT cards must render their canonical asset relation"],
  [/market_profiles|market_wallets|market_assets|market_collectibles/, renderSource, "Render bootstrap must read real VEXA data"],
];

for (const [pattern, source, message] of invariants) {
  if (!pattern.test(source)) failures.push("Invariant failed: " + message);
}

if (/service_role|SUPABASE_SERVICE_ROLE_KEY|sb_secret_/i.test(configSource)) {
  failures.push("config.js contains a server-side Supabase secret");
}

if (/supabase\.from\(/.test(indexSource)) {
  failures.push("index.html must not query marketplace tables directly from the browser");
}

if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(indexSource)) {
  failures.push("index.html contains an empty catch block");
}

if (/\.catch\(\(\)\s*=>\s*null\)/.test(renderSource)) {
  failures.push("server.ts contains an unlogged catch that discards an error");
}

if (/\.catch\(\(\)\s*=>\s*null\)/.test(botSource)) {
  failures.push("khamoi-bot contains an unlogged catch that discards an error");
}

console.log("Checked " + checked + " JavaScript source block(s) and " + invariants.length + " architecture/security invariants.");
if (failures.length) {
  for (const failure of failures) console.error("FAIL " + failure);
  process.exitCode = 1;
} else {
  console.log("JavaScript syntax and architecture checks passed.");
}
