import { createClient } from "@supabase/supabase-js";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeTelegramUserId, resolveVexaRole } from "./lib/roles.mjs";

const JSON_HEADERS = { "content-type": "application/json" };
const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim();
const SUPABASE_PUBLISHABLE_KEY = (process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "").trim();
let SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
try {
  const secretKeys = JSON.parse(process.env.SUPABASE_SECRET_KEYS || "{}");
  SERVICE_KEY = secretKeys.default || SERVICE_KEY;
} catch {
  // Keep the explicit service-role variable as a fallback.
}
const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
const MINI_APP_URL = (process.env.MINI_APP_URL || (RENDER_EXTERNAL_URL ? `${RENDER_EXTERNAL_URL}/` : "")).trim();
const TELEGRAM_WEBHOOK_URL = (process.env.TELEGRAM_WEBHOOK_URL || (RENDER_EXTERNAL_URL ? `${RENDER_EXTERNAL_URL}/telegram/webhook` : "")).trim();
const WEBHOOK_SECRET_VALID = /^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET);
const TELEGRAM_WEBHOOK_URL_VALID = (() => {
  try {
    const url = new URL(TELEGRAM_WEBHOOK_URL);
    return url.protocol === "https:" && !!url.hostname;
  } catch {
    return false;
  }
})();
const TELEGRAM_LOGIN_CLIENT_ID = (process.env.TELEGRAM_LOGIN_CLIENT_ID || "").trim();
const OWNER_ID = (process.env.OWNER_ID || "").trim();
const OWNER_ID_SOURCE = process.env.OWNER_ID?.trim() ? "OWNER_ID" : "not configured";
const OWNER_ID_CONFIGURED = /^[1-9][0-9]{0,15}$/.test(OWNER_ID);
const ROOT_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const TG_API = "https://api.telegram.org/bot" + BOT_TOKEN + "/";
let admin: any = null;
let webhookRegistrationState: "pending" | "registered" | "failed" | "skipped" = "pending";
let webhookLastCheckedAt: string | null = null;
let webhookLastErrorCode: string | null = null;

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function getAdminClient() {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("Supabase server credentials are not configured");
  if (!admin) admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return admin;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

async function serveStatic(pathname: string, method: string) {
  let decodedPath: string;
  try { decodedPath = decodeURIComponent(pathname); } catch { return json({ error: "Invalid URL path" }, 400); }
  if (decodedPath.includes(String.fromCharCode(0)) || decodedPath.includes("\\")) return json({ error: "Invalid URL path" }, 400);
  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const targetPath = resolve(ROOT_DIR, relativePath);
  if (targetPath !== ROOT_DIR && !targetPath.startsWith(ROOT_DIR + sep)) return json({ error: "Forbidden" }, 403);
  const contentType = STATIC_TYPES[extname(targetPath).toLowerCase()];
  if (!contentType) return json({ error: "Not found" }, 404);
  try {
    const info = await stat(targetPath);
    if (!info.isFile()) return json({ error: "Not found" }, 404);
    const headers = {
      "content-type": contentType, "content-length": String(info.size),
      "x-content-type-options": "nosniff",
      "cache-control": contentType.startsWith("text/html") || targetPath.endsWith("config.js") ? "no-cache" : "public, max-age=3600",
    };
    if (method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(await readFile(targetPath), { status: 200, headers });
  } catch (error: any) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return json({ error: "Not found" }, 404);
    console.error("[render static]", error);
    return json({ error: "Unable to serve file" }, 500);
  }
}

async function getAuthenticatedUser(req: Request) {
  const match = /^Bearer\s+([^\s]+)$/i.exec(req.headers.get("authorization") || "");
  if (!match) return { user: null, response: json({ error: "Authentication required" }, 401, { "cache-control": "no-store" }) };
  const client = getAdminClient();
  const { data, error } = await client.auth.getUser(match[1]);
  if (error || !data?.user) return { user: null, response: json({ error: "Invalid or expired session" }, 401, { "cache-control": "no-store" }) };
  return { user: data.user, token: match[1] };
}

async function proxyEdgeFunction(slug: string, body: unknown, accessToken?: string) {
  if (!SUPABASE_PUBLISHABLE_KEY) return json({ error: "SUPABASE_PUBLISHABLE_KEY is not configured on Render" }, 503);
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "apikey": SUPABASE_PUBLISHABLE_KEY,
    };
    if (accessToken) headers.authorization = "Bearer " + accessToken;
    const upstream = await fetch(SUPABASE_URL + "/functions/v1/" + slug, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const data = await upstream.json().catch(() => ({ error: "Invalid response from Supabase function" }));
    return json(data, upstream.status, { "cache-control": "no-store" });
  } catch (error) {
    console.error("[render edge proxy]", slug, error instanceof Error ? error.message : "unknown error");
    return json({ error: "Backend function is temporarily unavailable" }, 502);
  }
}

async function handleTelegramNonce() {
  if (!/^\d+$/.test(TELEGRAM_LOGIN_CLIENT_ID)) {
    return json({ error: "Telegram Login Client ID is not configured on Render" }, 503);
  }
  try {
    const client = getAdminClient();
    const now = new Date();
    const { error: cleanupError } = await client.from("market_telegram_oidc_nonces").delete()
      .lt("expires_at", new Date(now.getTime() - 60 * 60 * 1000).toISOString());
    if (cleanupError) throw cleanupError;
    const nonce = randomBytes(32).toString("base64url");
    const nonceHash = createHash("sha256").update(nonce).digest("hex");
    const { error } = await client.from("market_telegram_oidc_nonces").insert({
      nonce_hash: nonceHash,
      expires_at: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
    });
    if (error) throw error;
    return json({ ok: true, nonce }, 200, { "cache-control": "no-store" });
  } catch (error) {
    console.error("[render telegram nonce]", (error as any)?.code || "nonce_store_error");
    return json({ error: "Could not prepare Telegram sign-in" }, 500, { "cache-control": "no-store" });
  }
}

async function handleTelegramOidcAuth(req: Request) {
  const body = await parseRequestJson(req, "telegramOidcAuth");
  const idToken = body && typeof body === "object" ? (body as any).id_token : null;
  const nonce = body && typeof body === "object" ? (body as any).nonce : null;
  if (typeof idToken !== "string" || !idToken || idToken.length > 16_384 ||
      typeof nonce !== "string" || nonce.length < 32 || nonce.length > 128) {
    return json({ error: "Invalid Telegram OIDC response" }, 400);
  }
  return await proxyEdgeFunction("telegram-auth", { id_token: idToken, nonce });
}

async function handleTelegramAuth(req: Request) {
  const body = await parseRequestJson(req, "telegramInitDataAuth");
  const initData = body && typeof body === "object" ? (body as any).init_data : null;
  if (typeof initData !== "string" || !initData || initData.length > 16_384) {
    return json({ error: "Invalid Telegram initData" }, 400);
  }
  return await proxyEdgeFunction("telegram-auth", { init_data: initData });
}

async function handleRewardApi(req: Request) {
  const auth = await getAuthenticatedUser(req);
  if (!auth.user) return auth.response!;
  const body = await parseRequestJson(req, "rewardApi");
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      !["claim", "status"].includes((body as any).action)) {
    return json({ error: "Invalid reward action" }, 400);
  }
  const action = (body as any).action;
  const initData = (body as any).init_data;
  if (typeof initData !== "string" || !initData || initData.length > 16_384) {
    return json({ error: "Invalid Telegram initData" }, 400);
  }

  let linkedTelegramId = String(auth.user.app_metadata?.telegram_id || "").trim();
  if (!/^[0-9]{1,16}$/.test(linkedTelegramId)) {
    const { data: link, error } = await getAdminClient().from("market_telegram_accounts")
      .select("telegram_id").eq("user_id", auth.user.id).maybeSingle();
    if (error) return json({ error: "Unable to verify linked Telegram account" }, 500);
    linkedTelegramId = String(link?.telegram_id || "").trim();
  }
  if (!/^[0-9]{1,16}$/.test(linkedTelegramId)) return json({ error: "Telegram account is not linked" }, 403);

  try {
    const params = new URLSearchParams(initData);
    const rawUser = params.get("user");
    const telegramUser = rawUser ? JSON.parse(rawUser) : null;
    if (String(telegramUser?.id || "") !== linkedTelegramId) {
      return json({ error: "Telegram account does not match the signed-in user" }, 403);
    }
  } catch {
    return json({ error: "Invalid Telegram user data" }, 400);
  }
  return await proxyEdgeFunction("khamoi-reward", { action, init_data: initData });
}

async function ensureMarketAccountRecords(user: any, client: ReturnType<typeof getAdminClient>) {
  const userId = user.id;
  const emailName = typeof user.email === "string" ? user.email.split("@")[0] : "";
  const displayName = String(
    user.user_metadata?.display_name || user.user_metadata?.name || emailName || "Пользователь"
  ).trim().slice(0, 80) || "Пользователь";
  const handle = "u" + String(userId).replace(/-/g, "").slice(0, 20);

  const [profileResult, walletResult] = await Promise.all([
    client.from("market_profiles").upsert({
      id: userId,
      handle,
      display_name: displayName,
    }, { onConflict: "id", ignoreDuplicates: true }),
    client.from("market_wallets").upsert({
      user_id: userId,
      balance: 0,
      reserved_balance: 0,
      currency_code: "DEMO",
    }, { onConflict: "user_id", ignoreDuplicates: true }),
  ]);
  if (profileResult.error) throw profileResult.error;
  if (walletResult.error) throw walletResult.error;
}

async function handleBootstrap(req: Request) {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth.user) return auth.response!;
    const userId = auth.user.id;
    const client = getAdminClient();
    await ensureMarketAccountRecords(auth.user, client);
    const [profile, wallet, assets, collections, mine] = await Promise.all([
      client.from("market_profiles").select("id,handle,display_name,avatar_url,bio").eq("id", userId).maybeSingle(),
      client.from("market_wallets").select("balance,currency_code").eq("user_id", userId).maybeSingle(),
      client.from("market_assets").select("id,name,description,image_url,rarity,initial_price").eq("status", "published").order("published_at", { ascending: false }).limit(60),
      client.from("market_collections").select("id,name,description,cover_url").eq("status", "published").order("created_at", { ascending: false }).limit(40),
      client.from("market_collectibles").select("id,serial_number,minted_at,asset_id,asset:market_assets(id,name,description,image_url,rarity,initial_price)").eq("owner_id", userId).order("minted_at", { ascending: false }).limit(100),
    ]);
    const failures = [
      ["market_profiles", profile.error], ["market_wallets", wallet.error],
      ["market_assets", assets.error], ["market_collections", collections.error],
      ["market_collectibles", mine.error],
    ].filter(([, error]) => !!error);
    if (failures.length) {
      for (const [table, error] of failures) console.error("[render bootstrap]", table, (error as any)?.code || "query_failed");
      return json({ error: "Не удалось загрузить данные аккаунта", code: "DATA_QUERY_FAILED" }, 500, { "cache-control": "no-store" });
    }
    return json({
      ok: true,
      profile: profile.data || null,
      wallet: wallet.data || null,
      assets: assets.data || [],
      collections: collections.data || [],
      mine: mine.data || [],
    }, 200, { "cache-control": "no-store", "vary": "authorization" });
  } catch (error) {
    console.error("[render bootstrap]", error instanceof Error ? error.message : "unknown error");
    return json({ error: "Не удалось загрузить данные аккаунта" }, 500, { "cache-control": "no-store" });
  }
}

async function handleMarketApi(req: Request) {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth.user) return auth.response!;
    if (!SUPABASE_PUBLISHABLE_KEY) return json({ error: "SUPABASE_PUBLISHABLE_KEY is not configured on Render" }, 503);
    const body = await parseRequestJson(req, "marketApi");
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        typeof (body as any).action !== "string" || (body as any).action.length > 80) {
      return json({ error: "Invalid market API request" }, 400);
    }
    const upstream = await fetch(SUPABASE_URL + "/functions/v1/market-api", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer " + auth.token,
        "apikey": SUPABASE_PUBLISHABLE_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const data = await upstream.json().catch(() => ({ error: "Invalid response from market API" }));
    return json(data, upstream.status, { "cache-control": "no-store" });
  } catch (error) {
    console.error("[render market api]", error instanceof Error ? error.message : "unknown error");
    return json({ error: "Market API is temporarily unavailable" }, 502);
  }
}

async function handleMe(req: Request) {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth.user) return auth.response!;
    const client = getAdminClient();
    const user = auth.user;
    let telegramId = normalizeTelegramUserId(user.app_metadata?.telegram_id);
    let telegramIdSource: "auth_app_metadata" | "telegram_accounts" | "missing" =
      telegramId ? "auth_app_metadata" : "telegram_accounts";
    if (!telegramId) {
      const { data: link, error: linkError } = await client.from("market_telegram_accounts")
        .select("telegram_id").eq("user_id", user.id).maybeSingle();
      if (linkError) throw linkError;
      telegramId = normalizeTelegramUserId(link?.telegram_id);
      if (!telegramId) telegramIdSource = "missing";
    }
    const { data: isAdmin, error: roleError } = await client.rpc("market_explicit_admin_is_authorized", { p_actor_id: user.id });
    if (roleError) throw roleError;
    const role = resolveVexaRole({
      telegramId,
      ownerId: OWNER_ID,
      ownerIdConfigured: OWNER_ID_CONFIGURED,
      isAdmin: isAdmin === true,
    });
    const currentMetadata = user.app_metadata || {};
    const refreshRequired = currentMetadata.vexa_role !== role;
    if (refreshRequired) {
      const { error: updateError } = await client.auth.admin.updateUserById(user.id, {
        app_metadata: { ...currentMetadata, vexa_role: role },
      });
      if (updateError) throw updateError;
    }
    return json({
      ok: true, role, refresh_required: refreshRequired,
      role_source: role === "OWNER" ? "render_owner_id" : role === "ADMIN" ? "admin_membership" : "default_user",
      role_diagnostics: {
        owner_id_configured: OWNER_ID_CONFIGURED,
        telegram_id_linked: !!telegramId,
        telegram_id_source: telegramIdSource,
        owner_id_match: role === "OWNER",
      },
      permissions: { admin: role === "OWNER" || role === "ADMIN", owner: role === "OWNER" },
      user: {
        id: user.id, telegram_id: telegramId || null,
        username: user.app_metadata?.telegram_username || user.user_metadata?.telegram_username || null,
        display_name: user.user_metadata?.display_name || user.user_metadata?.name || null,
      },
    }, 200, { "cache-control": "no-store", "vary": "authorization" });
  } catch (error) {
    console.error("[render /api/me]", error instanceof Error ? error.message : "unknown error");
    return json({ error: "Unable to resolve account role" }, 500, { "cache-control": "no-store" });
  }
}

function html(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch] || ch));
}

async function parseRequestJson(req: Request, context: string) {
  try {
    return await req.json();
  } catch (error) {
    const failure = error as any;
    console.warn("[render request json]", context, {
      name: error instanceof Error ? error.name : "UnknownError",
      code: typeof failure?.code === "string" ? failure.code : undefined,
    });
    return null;
  }
}

function logTelegramFailure(context: string, error: unknown) {
  const failure = error as any;
  console.warn("[render telegram]", context, {
    name: error instanceof Error ? error.name : "UnknownError",
    code: typeof failure?.code === "string" ? failure.code : undefined,
  });
}

async function tg(method: string, payload: Record<string, unknown> = {}) {
  const response = await fetch(TG_API + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000),
  });
  const result = await response.json().catch((error) => { logTelegramFailure(method + "ResponseJson", error); return null; });
  if (!response.ok || result?.ok !== true) {
    throw new Error(String(result?.description || "Telegram API request failed"));
  }
  return result.result;
}

async function sendMessage(chatId: number | string, text: string, keyboard?: unknown[][]) {
  return await tg("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
}

function miniUrl(assetId?: string, collectibleId?: string) {
  if (!MINI_APP_URL) return null;
  try {
    const url = new URL(MINI_APP_URL);
    if (assetId) url.searchParams.set("nft", assetId);
    if (collectibleId) url.searchParams.set("collectible", collectibleId);
    return url.toString();
  } catch {
    return null;
  }
}

function homeKeyboard(isOwner = false) {
  const rows: unknown[][] = [
    [
      { text: "🎁 Мои NFT", callback_data: "my_nfts" },
      { text: "💳 Баланс", callback_data: "balance" },
    ],
    [
      { text: "🛍 Маркет", callback_data: "market" },
      { text: "📋 Мои ордера", callback_data: "orders" },
    ],
    [
      { text: "🎉 Получить 100", callback_data: "reward" },
      { text: "📚 Каталог", callback_data: "catalog" },
    ],
  ];
  const app = miniUrl();
  if (app) rows.push([{ text: "Открыть Mini App", web_app: { url: app } }]);
  if (isOwner) rows.push([{ text: "👑 Панель владельца", callback_data: "owner:panel" }]);
  rows.push([{ text: "ℹ️ Помощь", callback_data: "help" }]);
  return rows;
}

async function findAuthUserByEmail(email: string): Promise<any | null> {
  const target = email.toLowerCase();
  const pageSize = 1000;
  const maxPages = 1000;
  for (let page = 1; page <= maxPages; page++) {
    const { data, error } = await getAdminClient().auth.admin.listUsers({ page, perPage: pageSize });
    if (error) throw error;
    const users = Array.isArray(data?.users) ? data.users : [];
    const match = users.find((user: any) => String(user.email || "").toLowerCase() === target);
    if (match) return match;
    if (users.length < pageSize) return null;
  }
  throw new Error("Auth user recovery exceeded the pagination safety limit");
}

async function ensureUser(from: any) {
  const telegramId = normalizeTelegramUserId(from?.id);
  if (!telegramId) throw new Error("Invalid Telegram user");
  const firstName = String(from.first_name || "Пользователь").trim().slice(0, 64) || "Пользователь";
  const lastName = String(from.last_name || "").trim().slice(0, 64);
  const username = typeof from.username === "string" && /^[A-Za-z0-9_]{5,32}$/.test(from.username)
    ? from.username
    : null;
  const displayName = (firstName + (lastName ? " " + lastName : "")).slice(0, 128);
  const syntheticEmail = "tg_" + telegramId + "@telegram.vexa.invalid";
  const fallbackHandle = ("tg" + telegramId).slice(0, 24);

  const { data: linked, error: linkedError } = await admin
    .from("market_telegram_accounts")
    .select("user_id")
    .eq("telegram_id", telegramId)
    .maybeSingle();
  if (linkedError) throw linkedError;

  let authUser: any = null;
  if (linked?.user_id) {
    const { data, error } = await admin.auth.admin.getUserById(linked.user_id);
    if (error) throw error;
    authUser = data.user;
  }

  if (!authUser) {
    const { data: allowlistedId, error: allowError } = await admin.rpc(
      "market_resolve_admin_telegram",
      { p_telegram_id: telegramId },
    );
    if (allowError) throw allowError;
    if (allowlistedId) {
      const { data, error } = await admin.auth.admin.getUserById(allowlistedId);
      if (error) throw error;
      authUser = data.user;
    }
  }

  if (!authUser) {
    authUser = await findAuthUserByEmail(syntheticEmail);
  }

  if (!authUser) {
    const { data, error } = await admin.auth.admin.createUser({
      email: syntheticEmail,
      email_confirm: true,
      user_metadata: {
        username: fallbackHandle,
        display_name: displayName,
        name: displayName,
        telegram_username: username,
      },
      app_metadata: {
        provider: "email",
        providers: ["email"],
        telegram_id: telegramId,
        telegram_username: username,
        telegram_first_name: firstName,
        telegram_last_name: lastName,
      },
    });
    if (error) {
      authUser = await findAuthUserByEmail(syntheticEmail);
      if (!authUser) throw error;
    } else {
      authUser = data.user;
    }
  } else {
    const { data, error } = await admin.auth.admin.updateUserById(authUser.id, {
      user_metadata: {
        ...(authUser.user_metadata || {}),
        username: authUser.user_metadata?.username || fallbackHandle,
        display_name: displayName,
        name: displayName,
        telegram_username: username,
      },
      app_metadata: {
        ...(authUser.app_metadata || {}),
        telegram_id: telegramId,
        telegram_username: username,
        telegram_first_name: firstName,
        telegram_last_name: lastName,
      },
    });
    if (error) throw error;
    authUser = data.user;
  }

  const { data: oldProfile, error: profileLookupError } = await admin
    .from("market_profiles").select("handle").eq("id", authUser.id).maybeSingle();
  if (profileLookupError) throw profileLookupError;

  let handle = oldProfile?.handle || fallbackHandle;
  if (username && username.length <= 24) {
    const { data: owner, error } = await admin
      .from("market_profiles").select("id").eq("handle", username).maybeSingle();
    if (error) throw error;
    if (!owner || owner.id === authUser.id) handle = username;
  }

  const profilePatch: Record<string, unknown> = {
    id: authUser.id,
    handle,
    display_name: displayName,
  };
  if (typeof from.photo_url === "string" && from.photo_url.startsWith("https://t.me/")) {
    profilePatch.avatar_url = from.photo_url;
  }
  const { error: profileError } = await admin.from("market_profiles")
    .upsert(profilePatch, { onConflict: "id" });
  if (profileError) throw profileError;

  const { error: walletError } = await admin.from("market_wallets").upsert({
    user_id: authUser.id,
    balance: 0,
    reserved_balance: 0,
    currency_code: "DEMO",
  }, { onConflict: "user_id", ignoreDuplicates: true });
  if (walletError) throw walletError;

  const { error: mappingError } = await admin.from("market_telegram_accounts").upsert({
    telegram_id: telegramId,
    user_id: authUser.id,
    telegram_username: username,
    first_name: firstName,
    last_name: lastName || null,
    photo_url: null,
    updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_id" });
  if (mappingError) throw mappingError;

  return {
    id: authUser.id,
    telegramId,
    firstName,
    displayName,
    username,
    isOwner: resolveVexaRole({ telegramId, ownerId: OWNER_ID, ownerIdConfigured: OWNER_ID_CONFIGURED }) === "OWNER",
  };
}

async function sendHome(chatId: number, user: any) {
  const commands: Array<{ command: string; description: string }> = [
    { command: "start", description: "Главное меню" },
    { command: "balance", description: "Мой баланс" },
    { command: "nft", description: "Мои NFT" },
    { command: "market", description: "Маркетплейс" },
    { command: "orders", description: "Мои ордера" },
    { command: "bonus", description: "Бонус за подписку" },
    { command: "id", description: "Мой Telegram ID" },
    { command: "help", description: "Помощь" },
  ];
  if (user.isOwner) commands.push({ command: "owner", description: "Панель владельца" });
  await tg("setMyCommands", {
    scope: { type: "chat", chat_id: chatId },
    commands,
  }).catch((error) => { logTelegramFailure("setMyCommands", error); return null; });

  const greeting = "Привет, <b>" + html(user.firstName) + "</b>!\n\n" +
    "Добро пожаловать в <b>NFT 𝙺𝚑𝚊𝚖𝚘𝚒</b>.\n" +
    "Управляй балансом, NFT и ордерами прямо здесь — Mini App открывать необязательно." +
    (user.isOwner ? "\n\n👑 <b>Распознан владелец бота.</b>" : "");
  const logo = MINI_APP_URL ? new URL("KH.JPEG", MINI_APP_URL).toString() : "";
  if (logo) {
    try {
      await tg("sendPhoto", {
        chat_id: chatId,
        photo: logo,
        caption: greeting,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: homeKeyboard(user.isOwner) },
      });
      return;
    } catch (error) {
      console.warn("[khamoi bot logo fallback]", error);
    }
  }
  await sendMessage(chatId, greeting, homeKeyboard(user.isOwner));
}

async function showBalance(chatId: number, user: any) {
  const { data, error } = await admin.from("market_wallets")
    .select("balance,reserved_balance,currency_code")
    .eq("user_id", user.id)
    .maybeSingle();
  if (error) throw error;
  const balance = Number(data?.balance || 0);
  const reserved = Number(data?.reserved_balance || 0);
  await sendMessage(chatId,
    "<b>💳 Твой баланс</b>\n\n" +
    "Доступно: <b>" + balance.toLocaleString("ru-RU") + " " + html(data?.currency_code || "DEMO") + "</b>\n" +
    "В ордерах: <b>" + reserved.toLocaleString("ru-RU") + " " + html(data?.currency_code || "DEMO") + "</b>\n\n" +
    "<i>Это внутренний баланс платформы DEMO, не реальные рубли и не средства для вывода.</i>",
    [[{ text: "↻ Обновить", callback_data: "balance" }, { text: "← Меню", callback_data: "home" }]]);
}

async function showMyNFTs(chatId: number, user: any) {
  const { data: collectibles, error } = await admin.from("market_collectibles")
    .select("id,serial_number,asset_id,minted_at")
    .eq("owner_id", user.id)
    .order("minted_at", { ascending: false })
    .limit(40);
  if (error) throw error;
  if (!collectibles?.length) {
    await sendMessage(chatId, "<b>🎁 Мои NFT</b>\n\nЗдесь пока пусто. Когда получишь первый NFT, он появится в этом разделе.",
      [[{ text: "🛍 Открыть маркет", callback_data: "market" }, { text: "← Меню", callback_data: "home" }]]);
    return;
  }
  const ids = [...new Set(collectibles.map((x: any) => x.asset_id))];
  const { data: assets, error: assetsError } = await admin.from("market_assets")
    .select("id,name,rarity,image_url")
    .in("id", ids);
  if (assetsError) throw assetsError;
  const byId = new Map((assets || []).map((a: any) => [a.id, a]));
  const keyboard: any[][] = [];
  for (const item of collectibles) {
    const asset: any = byId.get(item.asset_id) || {};
    const label = String(asset.name || "NFT").slice(0, 28) + " #" + item.serial_number;
    const row: any[] = [];
    const url = miniUrl(item.asset_id, item.id);
    if (url) row.push({ text: "🔎 " + label, web_app: { url } });
    row.push({ text: "Продать", callback_data: "sell:" + item.id });
    keyboard.push(row);
  }
  keyboard.push([{ text: "📋 Мои ордера", callback_data: "orders" }, { text: "← Меню", callback_data: "home" }]);
  await sendMessage(chatId, "<b>🎁 Твои NFT</b>\nВыбери подарок: открыть его, выставить на продажу или вернуться к меню.", keyboard);
}

async function showCatalog(chatId: number) {
  const { data, error } = await admin.from("market_assets")
    .select("id,name,rarity,initial_price")
    .eq("status", "published")
    .order("published_at", { ascending: false })
    .limit(25);
  if (error) throw error;
  if (!data?.length) {
    await sendMessage(chatId, "Каталог пока пуст. Новые NFT появятся здесь после публикации.",
      [[{ text: "← Меню", callback_data: "home" }]]);
    return;
  }
  const keyboard = data.map((asset: any) => {
    const url = miniUrl(asset.id);
    return [url
      ? { text: "🎁 " + String(asset.name).slice(0, 42), web_app: { url } }
      : { text: "🎁 " + String(asset.name).slice(0, 42), callback_data: "catalog" }];
  });
  keyboard.push([{ text: "🛍 Лоты на рынке", callback_data: "market" }, { text: "← Меню", callback_data: "home" }]);
  await sendMessage(chatId, "<b>📚 Каталог NFT</b>\nОпубликованные подарки платформы:", keyboard);
}

async function showMarket(chatId: number, user: any) {
  const { data: orders, error } = await admin.from("market_orders")
    .select("id,collectible_id,asset_id,price,user_id")
    .eq("side", "sell")
    .eq("status", "open")
    .neq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(25);
  if (error) throw error;
  if (!orders?.length) {
    await sendMessage(chatId, "<b>🛍 Маркет</b>\n\nСейчас нет открытых лотов на продажу.",
      [[{ text: "🎁 Мои NFT", callback_data: "my_nfts" }, { text: "← Меню", callback_data: "home" }]]);
    return;
  }
  const assetIds = [...new Set(orders.map((x: any) => x.asset_id))];
  const { data: assets, error: assetsError } = await admin.from("market_assets")
    .select("id,name,rarity")
    .in("id", assetIds);
  if (assetsError) throw assetsError;
  const byId = new Map((assets || []).map((a: any) => [a.id, a]));
  const keyboard = orders.map((order: any) => {
    const asset: any = byId.get(order.asset_id) || {};
    return [{
      text: "Купить · " + String(asset.name || "NFT").slice(0, 22) + " · " +
        Number(order.price).toLocaleString("ru-RU") + " DEMO",
      callback_data: "buy:" + order.id,
    }];
  });
  keyboard.push([{ text: "↻ Обновить", callback_data: "market" }, { text: "← Меню", callback_data: "home" }]);
  await sendMessage(chatId, "<b>🛍 Открытые лоты</b>\nНажми «Купить», чтобы разместить встречный ордер. Покупка исполнится при совпадении условий.",
    keyboard);
}

async function showOrders(chatId: number, user: any) {
  const { data, error } = await admin.from("market_orders")
    .select("id,asset_id,collectible_id,side,price,created_at")
    .eq("user_id", user.id)
    .eq("status", "open")
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) throw error;
  if (!data?.length) {
    await sendMessage(chatId, "<b>📋 Мои ордера</b>\n\nОткрытых ордеров пока нет.",
      [[{ text: "🛍 Маркет", callback_data: "market" }, { text: "← Меню", callback_data: "home" }]]);
    return;
  }
  const ids = [...new Set(data.map((x: any) => x.asset_id))];
  const { data: assets, error: assetsError } = await admin.from("market_assets").select("id,name").in("id", ids);
  if (assetsError) throw assetsError;
  const byId = new Map((assets || []).map((a: any) => [a.id, a]));
  const keyboard = data.map((order: any) => {
    const asset: any = byId.get(order.asset_id) || {};
    return [{
      text: "Отменить · " + (order.side === "buy" ? "покупка" : "продажа") + " · " +
        String(asset.name || "NFT").slice(0, 18) + " · " + Number(order.price).toLocaleString("ru-RU"),
      callback_data: "cancel:" + order.id,
    }];
  });
  keyboard.push([{ text: "← Меню", callback_data: "home" }]);
  await sendMessage(chatId, "<b>📋 Твои открытые ордера</b>\nНажми на ордер, чтобы отменить его и освободить зарезервированный баланс.",
    keyboard);
}

async function countRows(table: string, filter?: { column: string; value: string }): Promise<number | null> {
  let query = admin.from(table).select("*", { count: "exact", head: true });
  if (filter) query = query.eq(filter.column, filter.value);
  const { count, error } = await query;
  if (error) {
    console.warn("[khamoi owner stats]", table, error);
    return null;
  }
  return Number(count || 0);
}

function ownerOnly(user: any) {
  return OWNER_ID_CONFIGURED && user?.isOwner === true &&
    String(user.telegramId) === OWNER_ID;
}

async function showOwnerPanel(chatId: number, user: any) {
  if (!ownerOnly(user)) {
    await sendMessage(chatId, "⛔ Эта панель доступна только владельцу бота.");
    return;
  }
  await sendMessage(chatId,
    "<b>👑 Панель владельца NFT 𝙺𝚑𝚊𝚖𝚘𝚒</b>\n\n" +
    "Статус: <b>OWNER — подтверждён</b>\n" +
    "Имя: <b>" + html(user.displayName || user.firstName) + "</b>\n" +
    "Telegram ID: <code>" + html(user.telegramId) + "</code>\n\n" +
    "Здесь доступны системная проверка и сводная статистика платформы.",
    [
      [
        { text: "📊 Статистика", callback_data: "owner:stats" },
        { text: "🩺 Состояние бота", callback_data: "owner:health" },
      ],
      [{ text: "↻ Обновить панель", callback_data: "owner:panel" }],
      [{ text: "← Главное меню", callback_data: "home" }],
    ]);
}

async function showOwnerStats(chatId: number, user: any) {
  if (!ownerOnly(user)) {
    await sendMessage(chatId, "⛔ Недостаточно прав.");
    return;
  }
  const [profiles, wallets, assets, collectibles, openOrders, telegramLinks] = await Promise.all([
    countRows("market_profiles"),
    countRows("market_wallets"),
    countRows("market_assets"),
    countRows("market_collectibles"),
    countRows("market_orders", { column: "status", value: "open" }),
    countRows("market_telegram_accounts"),
  ]);
  const fmt = (value: number | null) => value === null ? "недоступно" : value.toLocaleString("ru-RU");
  await sendMessage(chatId,
    "<b>📊 Статистика платформы</b>\n\n" +
    "Профили пользователей: <b>" + fmt(profiles) + "</b>\n" +
    "Кошельки: <b>" + fmt(wallets) + "</b>\n" +
    "NFT в каталоге: <b>" + fmt(assets) + "</b>\n" +
    "NFT у пользователей: <b>" + fmt(collectibles) + "</b>\n" +
    "Открытые ордера: <b>" + fmt(openOrders) + "</b>\n" +
    "Связанные Telegram-аккаунты: <b>" + fmt(telegramLinks) + "</b>",
    [
      [{ text: "↻ Обновить", callback_data: "owner:stats" }],
      [{ text: "← Панель владельца", callback_data: "owner:panel" }],
    ]);
}

async function showOwnerHealth(chatId: number, user: any) {
  if (!ownerOnly(user)) {
    await sendMessage(chatId, "⛔ Недостаточно прав.");
    return;
  }
  const webhook = BOT_TOKEN ? await tg("getWebhookInfo").catch((error) => { logTelegramFailure("getWebhookInfo", error); return null; }) : null;
  const botInfo = BOT_TOKEN ? await tg("getMe").catch((error) => { logTelegramFailure("getMe", error); return null; }) : null;
  const expectedWebhook = TELEGRAM_WEBHOOK_URL;
  const webhookUrl = String(webhook?.url || "");
  const webhookState = !webhook
    ? "не удалось получить"
    : !expectedWebhook
      ? "адрес Render не настроен"
      : webhookUrl === expectedWebhook
        ? "подключён к Render"
      : webhookUrl
        ? "установлен другой адрес"
        : "не установлен";
  const lines = [
    "Telegram Bot Token: " + (BOT_TOKEN ? "✅" : "❌"),
    "Webhook Secret: " + (WEBHOOK_SECRET ? "✅" : "❌"),
    "OWNER_ID: " + (OWNER_ID_CONFIGURED ? "✅" : "❌"),
    "Supabase service key: " + (SERVICE_KEY ? "✅" : "❌"),
    "Render webhook URL: " + (TELEGRAM_WEBHOOK_URL ? "✅" : "❌"),
    "Mini App URL: " + (MINI_APP_URL ? "✅" : "❌"),
  ];
  const pending = webhook ? Number(webhook.pending_update_count || 0) : null;
  const lastError = webhook?.last_error_message
    ? "\nПоследняя ошибка Telegram: <code>" + html(String(webhook.last_error_message).slice(0, 250)) + "</code>"
    : "";
  await sendMessage(chatId,
    "<b>🩺 Состояние бота</b>\n\n" +
    lines.join("\n") + "\n\n" +
    "Webhook: <b>" + html(webhookState) + "</b>\n" +
    "Ожидающие обновления: <b>" + (pending === null ? "—" : String(pending)) + "</b>\n" +
    "Бот: <b>" + html(botInfo?.username ? "@" + botInfo.username : "не удалось определить") + "</b>" +
    lastError,
    [
      [{ text: "↻ Проверить снова", callback_data: "owner:health" }],
      [{ text: "← Панель владельца", callback_data: "owner:panel" }],
    ]);
}

async function membership(telegramId: string) {
  const response = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/getChatMember", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: "@khamoi", user_id: Number(telegramId) }),
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json().catch((error) => { logTelegramFailure("getChatMemberResponseJson", error); return null; });
  if (!response.ok || result?.ok !== true) {
    const description = String(result?.description || "Не удалось проверить подписку");
    if (/user not found|participant_id_invalid|USER_ID_INVALID/i.test(description)) return false;
    throw new Error(description);
  }
  const member = result.result || {};
  return member.status === "creator" || member.status === "administrator" ||
    member.status === "member" || (member.status === "restricted" && member.is_member === true);
}

async function claimReward(chatId: number, user: any) {
  const subscribed = await membership(user.telegramId);
  if (!subscribed) {
    await sendMessage(chatId,
      "<b>🎉 Бонус 100 DEMO</b>\n\nПодпишись на канал @khamoi, затем нажми «Проверить и получить».",
      [
        [{ text: "Подписаться на @khamoi", url: "https://t.me/khamoi" }],
        [{ text: "Проверить и получить", callback_data: "reward" }],
        [{ text: "← Меню", callback_data: "home" }],
      ]);
    return;
  }

  const { data, error } = await admin.rpc("market_claim_khamoi_subscription_reward", {
    p_user_id: user.id,
    p_telegram_id: user.telegramId,
  });
  if (error) throw error;
  if (data?.awarded) {
    await sendMessage(chatId,
      "<b>✅ Бонус начислен</b>\n\nНа твой внутренний баланс добавлено <b>100 DEMO</b>.\nБаланс: <b>" +
      Number(data.balance || 0).toLocaleString("ru-RU") + " DEMO</b>.",
      [[{ text: "💳 Мой баланс", callback_data: "balance" }, { text: "← Меню", callback_data: "home" }]]);
  } else {
    await sendMessage(chatId, "Этот бонус уже был получен ранее. Повторно начислить его нельзя.",
      [[{ text: "💳 Мой баланс", callback_data: "balance" }, { text: "← Меню", callback_data: "home" }]]);
  }
}

async function tradingAllowed(user: any, action: "buy" | "sell") {
  const { data: access, error: accessError } = await admin.rpc("market_user_access_status", { p_actor_id: user.id });
  if (accessError) throw accessError;
  if (action === "buy" && access?.can_trade !== true) throw new Error("Торговля недоступна для аккаунта");
  if (action === "sell" && access?.can_list !== true) throw new Error("Выставление NFT недоступно для аккаунта");
  const { data: market, error: marketError } = await admin.rpc("market_get_market_status");
  if (marketError) throw marketError;
  if (market?.trading_enabled !== true) throw new Error("Торговля временно приостановлена");
}

async function beginSell(chatId: number, user: any, collectibleId: string) {
  const { data: collectible, error } = await admin.from("market_collectibles")
    .select("id,owner_id,asset_id").eq("id", collectibleId).maybeSingle();
  if (error) throw error;
  if (!collectible || collectible.owner_id !== user.id) throw new Error("Этот NFT тебе не принадлежит");
  await tradingAllowed(user, "sell");
  await admin.from("market_telegram_bot_sessions").upsert({
    telegram_id: user.telegramId,
    user_id: user.id,
    state: "awaiting_sell_price",
    payload: { collectible_id: collectibleId },
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_id" });
  await sendMessage(chatId,
    "Отправь одним сообщением цену продажи в DEMO (целое положительное число).\nНапример: <b>250</b>\n\nДля отмены отправь /cancel.");
}

async function completeSell(chatId: number, user: any, rawPrice: string) {
  const { data: session, error } = await admin.from("market_telegram_bot_sessions")
    .select("state,payload,expires_at")
    .eq("telegram_id", user.telegramId)
    .maybeSingle();
  if (error) throw error;
  if (!session || session.state !== "awaiting_sell_price" ||
      !session.expires_at || new Date(session.expires_at).getTime() < Date.now()) {
    await admin.from("market_telegram_bot_sessions").delete().eq("telegram_id", user.telegramId);
    return false;
  }
  const price = Number(rawPrice.trim().replace(/\s/g, ""));
  if (!Number.isSafeInteger(price) || price <= 0 || price > 9000000000000000) {
    await sendMessage(chatId, "Цена должна быть целым числом больше нуля. Попробуй ещё раз или отправь /cancel.");
    return true;
  }
  const collectibleId = String(session.payload?.collectible_id || "");
  await tradingAllowed(user, "sell");
  const { data, error: orderError } = await admin.rpc("market_submit_order_v2", {
    p_actor_id: user.id,
    p_collectible_id: collectibleId,
    p_side: "sell",
    p_price: price,
    p_idempotency_key: crypto.randomUUID(),
    p_scope: "collectible",
  });
  if (orderError) throw orderError;
  await admin.from("market_telegram_bot_sessions").delete().eq("telegram_id", user.telegramId);
  await sendMessage(chatId, "<b>✅ Ордер продажи создан</b>\nЦена: <b>" + price.toLocaleString("ru-RU") +
    " DEMO</b>\nПосмотреть или отменить его можно в разделе «Мои ордера».",
    [[{ text: "📋 Мои ордера", callback_data: "orders" }, { text: "← Меню", callback_data: "home" }]]);
  return true;
}

async function buyOrder(chatId: number, user: any, orderId: string) {
  const { data: order, error } = await admin.from("market_orders")
    .select("id,collectible_id,price,side,status")
    .eq("id", orderId).maybeSingle();
  if (error) throw error;
  if (!order || order.side !== "sell" || order.status !== "open") throw new Error("Лот уже недоступен");
  await tradingAllowed(user, "buy");
  const { data, error: buyError } = await admin.rpc("market_submit_order_v2", {
    p_actor_id: user.id,
    p_collectible_id: order.collectible_id,
    p_side: "buy",
    p_price: Number(order.price),
    p_idempotency_key: crypto.randomUUID(),
    p_scope: "collectible",
  });
  if (buyError) throw buyError;
  const status = data?.status || "open";
  await sendMessage(chatId,
    status === "filled"
      ? "✅ Сделка исполнена. NFT уже в твоей коллекции."
      : "✅ Ордер покупки размещён. Он исполнится, когда найдётся встречная заявка.",
    [[{ text: "🎁 Мои NFT", callback_data: "my_nfts" }, { text: "📋 Мои ордера", callback_data: "orders" }]]);
}

async function handleCallback(query: any, user: any) {
  const chatId = query?.message?.chat?.id;
  if (!chatId) return;
  const data = String(query.data || "");
  await tg("answerCallbackQuery", { callback_query_id: query.id }).catch((error) => { logTelegramFailure("answerCallbackQuery", error); return null; });

  if (data.startsWith("owner:")) {
    if (!ownerOnly(user)) return await sendMessage(chatId, "⛔ Эта команда доступна только владельцу бота.");
    if (data === "owner:panel") return await showOwnerPanel(chatId, user);
    if (data === "owner:stats") return await showOwnerStats(chatId, user);
    if (data === "owner:health") return await showOwnerHealth(chatId, user);
    return;
  }

  if (data === "home") return await sendHome(chatId, user);
  if (data === "balance") return await showBalance(chatId, user);
  if (data === "my_nfts") return await showMyNFTs(chatId, user);
  if (data === "catalog") return await showCatalog(chatId);
  if (data === "market") return await showMarket(chatId, user);
  if (data === "orders") return await showOrders(chatId, user);
  if (data === "reward") return await claimReward(chatId, user);
  if (data === "help") return await sendMessage(chatId,
    "<b>Помощь NFT 𝙺𝚑𝚊𝚖𝚘𝚒</b>\n\n" +
    "/start — главное меню\n/balance — баланс\n/nft — мои NFT\n/market — открытые лоты\n/orders — мои ордера\n/bonus — бонус за канал\n\n" +
    "Кнопки позволяют смотреть коллекцию, создавать ордера продажи, покупать NFT и отменять собственные открытые ордера без Mini App.",
    [[{ text: "← Меню", callback_data: "home" }]]);

  if (data.startsWith("sell:")) return await beginSell(chatId, user, data.slice(5));
  if (data.startsWith("buy:")) return await buyOrder(chatId, user, data.slice(4));
  if (data.startsWith("cancel:")) {
    const orderId = data.slice(7);
    const { data: result, error } = await admin.rpc("market_cancel_order", {
      p_actor_id: user.id,
      p_order_id: orderId,
    });
    if (error) throw error;
    return await sendMessage(chatId, "✅ Ордер отменён. Если в нём резервировался баланс, средства освобождены.",
      [[{ text: "📋 Мои ордера", callback_data: "orders" }, { text: "← Меню", callback_data: "home" }]]);
  }
}

async function processMessage(message: any, user: any) {
  const chat = message.chat;
  if (!chat || chat.type !== "private") return;
  const chatId = chat.id;
  const text = String(message.text || "").trim();
  const command = (text.split(/\s+/, 1)[0] || "").split("@")[0].toLowerCase();

  if (command === "/id") {
    return await sendMessage(chatId,
      "Твой Telegram ID: <code>" + html(user.telegramId) + "</code>\n" +
      "Для владельца в Render используется переменная <code>OWNER_ID</code>.");
  }
  if (command === "/owner" || command === "/admin") {
    if (!ownerOnly(user)) {
      return await sendMessage(chatId, "⛔ Доступ закрыт. Эта команда доступна только владельцу бота.");
    }
    return await showOwnerPanel(chatId, user);
  }

  if (text.startsWith("/cancel")) {
    await admin.from("market_telegram_bot_sessions").delete().eq("telegram_id", user.telegramId);
    return await sendMessage(chatId, "Действие отменено.", [[{ text: "← Меню", callback_data: "home" }]]);
  }

  if (text.startsWith("/start") || text.startsWith("/menu")) return await sendHome(chatId, user);
  if (text.startsWith("/balance")) return await showBalance(chatId, user);
  if (text.startsWith("/nft")) return await showMyNFTs(chatId, user);
  if (text.startsWith("/market")) return await showMarket(chatId, user);
  if (text.startsWith("/orders")) return await showOrders(chatId, user);
  if (text.startsWith("/bonus")) return await claimReward(chatId, user);
  if (text.startsWith("/help")) {
    return await sendMessage(chatId,
      "<b>NFT 𝙺𝚑𝚊𝚖𝚘𝚒</b>\nУправляй NFT, балансом и ордерами кнопками в главном меню. Mini App не обязателен.",
      homeKeyboard());
  }

  const handled = await completeSell(chatId, user, text);
  if (!handled) await sendMessage(chatId, "Выбери действие в меню ниже. Для команд используй /help.", homeKeyboard());
}

async function handleRequest(req: Request) {
  const pathname = new URL(req.url).pathname;
  if (pathname === "/health" && (req.method === "GET" || req.method === "HEAD")) {
    return json({
      ok: true, service: "VEXA Render API + Telegram Bot",
      secrets_ready: {
        telegram_bot_token: !!BOT_TOKEN, telegram_webhook_secret: !!WEBHOOK_SECRET,
        telegram_webhook_secret_valid: WEBHOOK_SECRET_VALID,
        telegram_webhook_url_valid: TELEGRAM_WEBHOOK_URL_VALID,
        supabase_service_key: !!SERVICE_KEY, mini_app_url: !!MINI_APP_URL,
        telegram_login_client_id_configured: /^\d+$/.test(TELEGRAM_LOGIN_CLIENT_ID),
        owner_id_configured: OWNER_ID_CONFIGURED, owner_id_source: OWNER_ID_SOURCE,
        render_webhook_url_configured: !!TELEGRAM_WEBHOOK_URL,
        telegram_webhook_state: webhookRegistrationState,
        telegram_webhook_checked_at: webhookLastCheckedAt,
        telegram_webhook_error_code: webhookLastErrorCode
      }
    }, 200, { "cache-control": "no-store" });
  }
  if (pathname === "/api/me") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return await handleMe(req);
  }
  if (pathname === "/api/config") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return json({
      telegram_login_client_id: /^\d+$/.test(TELEGRAM_LOGIN_CLIENT_ID) ? TELEGRAM_LOGIN_CLIENT_ID : null,
    }, 200, { "cache-control": "no-store" });
  }
  if (pathname === "/api/auth/telegram/nonce") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    return await handleTelegramNonce();
  }
  if (pathname === "/api/auth/telegram-oidc") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    return await handleTelegramOidcAuth(req);
  }
  if (pathname === "/api/auth/telegram") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    return await handleTelegramAuth(req);
  }
  if (pathname === "/api/reward") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    return await handleRewardApi(req);
  }
  if (pathname === "/api/bootstrap") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return await handleBootstrap(req);
  }
  if (pathname === "/api/market") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    return await handleMarketApi(req);
  }
  if (pathname !== "/telegram/webhook") {
    if (req.method === "GET" || req.method === "HEAD") return await serveStatic(pathname, req.method);
    return json({ error: "Not found" }, 404);
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!BOT_TOKEN || !WEBHOOK_SECRET_VALID || !SUPABASE_URL || !SERVICE_KEY) {
    return json({ error: "Bot secrets are not configured or TELEGRAM_WEBHOOK_SECRET is invalid. Check TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Render" }, 503);
  }
  getAdminClient();
  const body = await parseRequestJson(req, "telegramWebhook");
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid JSON payload" }, 400);

  // Protected setup action. It can register the Render webhook manually if needed.
  if (body?.setup_webhook === true) {
    if (req.headers.get("x-setup-secret") !== WEBHOOK_SECRET) return json({ error: "Unauthorized setup request" }, 401);
    if (!TELEGRAM_WEBHOOK_URL_VALID) return json({ error: "A valid HTTPS Render webhook URL is not configured" }, 503);
    const webhookUrl = TELEGRAM_WEBHOOK_URL;
    const result = await tg("setWebhook", {
      url: webhookUrl,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
    });
    const webhook = await tg("getWebhookInfo");
    const verified = result === true && webhook?.url === webhookUrl;
    webhookRegistrationState = verified ? "registered" : "failed";
    webhookLastCheckedAt = new Date().toISOString();
    webhookLastErrorCode = verified ? null : "WEBHOOK_URL_MISMATCH";
    return json({ ok: verified, webhook_set: result === true, webhook_verified: verified });
  }

  if (!WEBHOOK_SECRET_VALID || req.headers.get("x-telegram-bot-api-secret-token") !== WEBHOOK_SECRET) {
    return json({ error: "Unauthorized webhook" }, 401);
  }

  const updateId = Number(body?.update_id);
  if (!Number.isSafeInteger(updateId) || updateId < 0) return json({ ok: true, ignored: true });

  const { error: dedupeError } = await admin.from("market_telegram_bot_updates")
    .insert({ update_id: updateId });
  if (dedupeError?.code === "23505") return json({ ok: true, duplicate: true });
  if (dedupeError) {
    console.error("[khamoi bot deduplication]", dedupeError);
    return json({ error: "Could not register update" }, 500);
  }

  try {
    const from = body?.message?.from || body?.callback_query?.from;
    if (!from || body?.message?.chat?.type && body.message.chat.type !== "private") return json({ ok: true });
    const user = await ensureUser(from);
    if (body?.callback_query) {
      await handleCallback(body.callback_query, user);
    } else if (body?.message) {
      await processMessage(body.message, user);
    }
    return json({ ok: true });
  } catch (error) {
    const failure = error as any;
    console.error("[khamoi bot update]", {
      name: error instanceof Error ? error.name : "UnknownError",
      code: typeof failure?.code === "string" ? failure.code : undefined,
    });
    // The update is acknowledged after deduplication to avoid replaying a trade
    // that may already have reached the database. Do not expose internal errors.
    const chatId = body?.message?.chat?.id || body?.callback_query?.message?.chat?.id;
    if (chatId) {
      await sendMessage(chatId, "Не удалось выполнить действие из-за технической ошибки. Попробуй ещё раз позже.")
        .catch((sendError) => { logTelegramFailure("sendFailureNotice", sendError); return null; });
    }
    return json({ ok: true, handled_with_error: true });
  }
}

async function registerWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET_VALID || !SUPABASE_URL || !SERVICE_KEY || !TELEGRAM_WEBHOOK_URL_VALID) {
    webhookRegistrationState = "skipped";
    webhookLastCheckedAt = new Date().toISOString();
    webhookLastErrorCode = "MISSING_OR_INVALID_CONFIGURATION";
    console.warn("[render] Webhook auto-registration skipped: check TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and RENDER_EXTERNAL_URL");
    return;
  }
  webhookRegistrationState = "pending";
  webhookLastErrorCode = null;
  try {
    await tg("setWebhook", {
      url: TELEGRAM_WEBHOOK_URL,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
    });
    const webhook = await tg("getWebhookInfo");
    if (webhook?.url !== TELEGRAM_WEBHOOK_URL) {
      const error = new Error("Telegram did not confirm the expected webhook URL");
      (error as any).code = "WEBHOOK_URL_MISMATCH";
      throw error;
    }
    webhookRegistrationState = "registered";
    webhookLastCheckedAt = new Date().toISOString();
    webhookLastErrorCode = null;
    console.log("[render] Telegram webhook verified:", {
      url: TELEGRAM_WEBHOOK_URL,
      pending_update_count: Number(webhook.pending_update_count || 0),
      has_last_error: !!webhook.last_error_message,
    });
  } catch (error) {
    webhookRegistrationState = "failed";
    webhookLastCheckedAt = new Date().toISOString();
    webhookLastErrorCode = String((error as any)?.code || "TELEGRAM_WEBHOOK_REGISTRATION_FAILED").slice(0, 64);
    console.error("[render] Could not register Telegram webhook:", {
      code: webhookLastErrorCode,
      name: error instanceof Error ? error.name : "UnknownError",
    });
  }
}

const PORT = Number(process.env.PORT || 10000);
const server = createServer(async (incoming, outgoing) => {
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of incoming) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += data.length;
      if (totalBytes > 1024 * 1024) {
        outgoing.writeHead(413, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ error: "Payload too large" }));
        return;
      }
      chunks.push(data);
    }

    const method = incoming.method || "GET";
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(", "));
    }

    const forwardedProto = headers.get("x-forwarded-proto") || "https";
    const host = headers.get("host") || "localhost";
    const requestUrl = forwardedProto + "://" + host + (incoming.url || "/");
    const request = new Request(requestUrl, {
      method,
      headers,
      ...(method !== "GET" && method !== "HEAD"
        ? { body: Buffer.concat(chunks).toString("utf8") }
        : {}),
    });

    const response = await handleRequest(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error("[render http]", error);
    if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ error: "Internal server error" }));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : PORT;
  console.log("[render] VEXA Telegram webhook server listening on port", boundPort);
  void registerWebhook();
});
