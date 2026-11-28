import { createClient } from "npm:@supabase/supabase-js@2.95.0";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@6.2.18";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

const encoder = new TextEncoder();

async function findAuthUserByEmail(admin: any, email: string) {
  const target = email.toLowerCase();
  const pageSize = 1000;
  const maxPages = 1000;

  for (let page = 1; page <= maxPages; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: pageSize });
    if (error) throw error;
    const users = Array.isArray(data?.users) ? data.users : [];
    const found = users.find((user: any) =>
      String(user.email || "").toLowerCase() === target
    );
    if (found) return found;
    if (users.length < pageSize) return null;
  }

  throw new Error("Auth user recovery exceeded the pagination safety limit");
}

async function hmacSha256(keyBytes: Uint8Array, value: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

function hexToBytes(value: string) {
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function verifyInitData(raw: string, botToken: string) {
  if (!raw || raw.length > 16_384) throw new Error("Invalid Telegram data");
  const params = new URLSearchParams(raw);
  const values = new Map<string, string>();

  for (const [key, value] of params.entries()) {
    if (values.has(key)) throw new Error("Invalid Telegram data");
    values.set(key, value);
  }

  const receivedHash = values.get("hash") || "";
  const suppliedHash = hexToBytes(receivedHash);
  const authDate = Number(values.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);

  if (!suppliedHash || !Number.isSafeInteger(authDate) ||
      authDate > now + 60 || now - authDate > 15 * 60) {
    throw new Error("Telegram session expired. Reopen the Mini App from Telegram.");
  }

  const checkString = [...values.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  // Telegram Mini Apps: secret_key = HMAC_SHA256(key="WebAppData", message=bot_token)
  const secretKey = await hmacSha256(encoder.encode("WebAppData"), botToken);
  const expectedHash = await hmacSha256(secretKey, checkString);
  if (!constantTimeEqual(expectedHash, suppliedHash)) {
    throw new Error("Telegram signature is invalid");
  }

  const rawUser = values.get("user");
  if (!rawUser || rawUser.length > 4096) throw new Error("Telegram user data is missing");

  let telegramUser: any;
  try { telegramUser = JSON.parse(rawUser); } catch { throw new Error('Invalid Telegram data'); }
  if (!Number.isSafeInteger(telegramUser?.id) ||
      telegramUser.id <= 0 ||
      telegramUser.id > 4_503_599_627_370_495) {
    throw new Error("Telegram user ID is invalid");
  }

  const firstName = String(telegramUser.first_name || "").trim().slice(0, 64);
  const lastName = String(telegramUser.last_name || "").trim().slice(0, 64);
  if (!firstName) throw new Error("Telegram account has no first name");

  const username = typeof telegramUser.username === "string" &&
    /^[A-Za-z0-9_]{5,32}$/.test(telegramUser.username)
      ? telegramUser.username
      : null;

  let photoUrl: string | null = null;
  if (typeof telegramUser.photo_url === "string" && telegramUser.photo_url.length <= 2048) {
    try {
      const url = new URL(telegramUser.photo_url);
      if (url.protocol === "https:" && url.hostname === "t.me") photoUrl = url.toString();
    } catch {
      photoUrl = null;
    }
  }

  return {
    id: String(telegramUser.id),
    username,
    firstName,
    lastName,
    photoUrl,
    displayName: [firstName, lastName].filter(Boolean).join(" ").slice(0, 60),
    authHash: receivedHash.toLowerCase(),
    authDate,
  };
}

const TELEGRAM_OIDC_JWKS = createRemoteJWKSet(
  new URL("https://oauth.telegram.org/.well-known/jwks.json"),
);

async function sha256Hex(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifyTelegramOidc(
  idToken: string,
  nonce: string,
  clientId: string,
  admin: any,
) {
  if (!idToken || idToken.length > 16_384 || !nonce || nonce.length < 32 || nonce.length > 128) {
    throw new Error("Invalid Telegram OIDC response");
  }
  if (!/^\d+$/.test(clientId)) throw new Error("Telegram Login is not configured");

  const { payload } = await jwtVerify(idToken, TELEGRAM_OIDC_JWKS, {
    issuer: "https://oauth.telegram.org",
    audience: clientId,
    algorithms: ["RS256"],
    requiredClaims: ["iss", "aud", "exp", "iat", "sub", "nonce", "id"],
    maxTokenAge: "15m",
    clockTolerance: 5,
  });

  if (payload.nonce !== nonce) throw new Error("Telegram login nonce mismatch");
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = Number(payload.iat || 0);
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60 || now - issuedAt > 15 * 60) {
    throw new Error("Telegram login session expired");
  }

  const telegramId = Number(payload.id);
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0 ||
      telegramId > 4_503_599_627_370_495 || typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("Telegram user ID is invalid");
  }

  const nonceHash = await sha256Hex(nonce);
  const { data: nonceRecord, error: nonceError } = await admin
    .from("market_telegram_oidc_nonces")
    .delete()
    .eq("nonce_hash", nonceHash)
    .gt("expires_at", new Date().toISOString())
    .select("nonce_hash")
    .maybeSingle();
  if (nonceError) throw nonceError;
  if (!nonceRecord) throw new Error("Telegram login nonce was already used or expired");

  const authHash = await sha256Hex(idToken);
  const firstName = String(payload.given_name || payload.name || "").trim().slice(0, 64);
  const lastName = String(payload.family_name || "").trim().slice(0, 64);
  if (!firstName) throw new Error("Telegram account has no first name");
  const rawUsername = String(payload.preferred_username || "");
  const username = /^[A-Za-z0-9_]{5,32}$/.test(rawUsername) ? rawUsername : null;

  let photoUrl: string | null = null;
  if (typeof payload.picture === "string" && payload.picture.length <= 2048) {
    try {
      const picture = new URL(payload.picture);
      if (picture.protocol === "https:" &&
          (picture.hostname === "t.me" || picture.hostname.endsWith(".telesco.pe"))) {
        photoUrl = picture.toString();
      }
    } catch {
      photoUrl = null;
    }
  }

  return {
    id: String(telegramId),
    username,
    firstName,
    lastName,
    photoUrl,
    displayName: [firstName, lastName].filter(Boolean).join(" ").slice(0, 60),
    authHash,
    authDate: issuedAt,
    authExpiresAt: Number(payload.exp),
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    let serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    try {
      const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
      serviceKey = secretKeys.default || serviceKey;
    } catch {
      // Fall back to the legacy service-role environment variable when present.
    }

    if (!botToken || !supabaseUrl || !serviceKey) {
      return json({ error: "Telegram sign-in is not configured on the server yet" }, 503);
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid Telegram authentication payload" }, 400);
    }

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const telegram = typeof body.id_token === "string"
      ? await verifyTelegramOidc(
        body.id_token,
        String(body.nonce || ""),
        Deno.env.get("TELEGRAM_LOGIN_CLIENT_ID") || "",
        admin,
      )
      : await verifyInitData(typeof body.init_data === "string" ? body.init_data : "", botToken);

    // Periodically remove expired hashes and atomically claim the verified
    // Telegram proof. Mini App initData expires in 15m; OIDC lasts until exp.
    await admin.from("market_telegram_auth_nonces")
      .delete()
      .lt("expires_at", new Date(Date.now() - 60 * 60 * 1000).toISOString());

    const { error: nonceError } = await admin
      .from("market_telegram_auth_nonces")
      .insert({
        auth_hash: telegram.authHash,
        expires_at: new Date((telegram.authExpiresAt || (telegram.authDate + 15 * 60)) * 1000).toISOString(),
      });
    if (nonceError?.code === "23505") {
      return json({ error: "Telegram session was already used. Reopen the Mini App from Telegram." }, 409);
    }
    if (nonceError) throw nonceError;

    const syntheticEmail = `tg_${telegram.id}@telegram.vexa.invalid`;
    const fallbackHandle = `tg_${telegram.id}`;

    const { data: linked, error: linkedError } = await admin
      .from("market_telegram_accounts")
      .select("user_id")
      .eq("telegram_id", telegram.id)
      .maybeSingle();
    if (linkedError) throw linkedError;

    let authUser: any = null;
    if (linked?.user_id) {
      const { data, error } = await admin.auth.admin.getUserById(linked.user_id);
      if (error) throw error;
      authUser = data.user;
    }

    // The owner Telegram ID is pre-linked to the existing owner Auth account.
    // Telegram initData has already been signature-validated before this lookup.
    if (!authUser) {
      const { data: allowedAdminId, error: allowlistError } = await admin.rpc(
        "market_resolve_admin_telegram",
        { p_telegram_id: telegram.id },
      );
      if (allowlistError) throw allowlistError;
      if (allowedAdminId) {
        const { data, error } = await admin.auth.admin.getUserById(allowedAdminId);
        if (error) throw error;
        authUser = data.user;
      }
    }

    // Recover safely if an earlier request created the Auth user but failed before
    // inserting the Telegram mapping row.
    if (!authUser) {
      authUser = await findAuthUserByEmail(admin, syntheticEmail);
    }

    if (!authUser) {
      const { data, error } = await admin.auth.admin.createUser({
        email: syntheticEmail,
        email_confirm: true,
        user_metadata: {
          username: fallbackHandle,
          display_name: telegram.displayName,
          name: telegram.displayName,
          telegram_username: telegram.username,
          avatar_url: telegram.photoUrl,
        },
        app_metadata: {
          provider: "email",
          providers: ["email"],
          telegram_id: telegram.id,
          telegram_username: telegram.username,
          telegram_first_name: telegram.firstName,
          telegram_last_name: telegram.lastName,
          telegram_photo_url: telegram.photoUrl,
        },
      });
      if (error) {
        authUser = await findAuthUserByEmail(admin, syntheticEmail);
        if (!authUser) throw error;
      } else {
        authUser = data.user;
      }
    } else {
      const { data, error } = await admin.auth.admin.updateUserById(authUser.id, {
        user_metadata: {
          ...(authUser.user_metadata || {}),
          username: authUser.user_metadata?.username || fallbackHandle,
          display_name: telegram.displayName,
          name: telegram.displayName,
          telegram_username: telegram.username,
          avatar_url: telegram.photoUrl,
        },
        app_metadata: {
          ...(authUser.app_metadata || {}),
          telegram_id: telegram.id,
          telegram_username: telegram.username,
          telegram_first_name: telegram.firstName,
          telegram_last_name: telegram.lastName,
          telegram_photo_url: telegram.photoUrl,
        },
      });
      if (error) throw error;
      authUser = data.user;
    }

    const { data: existingProfile, error: existingProfileError } = await admin
      .from("market_profiles")
      .select("handle")
      .eq("id", authUser.id)
      .maybeSingle();
    if (existingProfileError) throw existingProfileError;

    let handle = existingProfile?.handle || fallbackHandle;
    // Prefer the Telegram username as the public marketplace handle when it
    // is not already owned by another account.
    if (telegram.username && telegram.username.length <= 24) {
      const { data: handleOwner, error: handleError } = await admin
        .from("market_profiles")
        .select("id")
        .eq("handle", telegram.username)
        .maybeSingle();
      if (handleError) throw handleError;
      if (!handleOwner || handleOwner.id === authUser.id) {
        handle = telegram.username;
      }
    }

    const profilePatch: Record<string, unknown> = {
      id: authUser.id,
      handle,
      display_name: telegram.displayName,
    };
    if (telegram.photoUrl) profilePatch.avatar_url = telegram.photoUrl;

    const { error: profileError } = await admin
      .from("market_profiles")
      .upsert(profilePatch, { onConflict: "id" });
    if (profileError) throw profileError;

    const { error: walletError } = await admin
      .from("market_wallets")
      .upsert({
        user_id: authUser.id,
        balance: 0,
        reserved_balance: 0,
        currency_code: "DEMO",
      }, { onConflict: "user_id", ignoreDuplicates: true });
    if (walletError) throw walletError;

    const { error: mappingError } = await admin
      .from("market_telegram_accounts")
      .upsert({
        telegram_id: telegram.id,
        user_id: authUser.id,
        telegram_username: telegram.username,
        first_name: telegram.firstName,
        last_name: telegram.lastName || null,
        photo_url: telegram.photoUrl,
        updated_at: new Date().toISOString(),
      }, { onConflict: "telegram_id" });
    if (mappingError) throw mappingError;

    // Keep an existing owner email/account when an allowlisted Telegram ID is linked.
    const sessionEmail = authUser.email || syntheticEmail;
    const { data: link, error: linkError } = await admin.auth.admin.generateLink({
      type: "magiclink",
      email: sessionEmail,
    });
    if (linkError) throw linkError;

    const tokenHash = link?.properties?.hashed_token;
    if (!tokenHash) throw new Error("Could not create a Telegram session");

    return json({
      ok: true,
      token_hash: tokenHash,
      profile: {
        telegram_id: telegram.id,
        username: telegram.username,
        first_name: telegram.firstName,
        last_name: telegram.lastName,
        photo_url: telegram.photoUrl,
        display_name: telegram.displayName,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Telegram authentication failed";
    const errorCode = String((error as any)?.code || "");
    const authFailure = [
      "Invalid Telegram data",
      "Telegram signature is invalid",
      "Telegram session expired. Reopen the Mini App from Telegram.",
      "Telegram user data is missing",
      "Telegram user ID is invalid",
      "Telegram account has no first name",
      "Invalid Telegram OIDC response",
      "Telegram Login is not configured",
      "Telegram login nonce mismatch",
      "Telegram login session expired",
      "Telegram login nonce was already used or expired",
      "Telegram login token was already used",
    ].includes(message) || /^(ERR_JWT_|ERR_JWS_|ERR_JOSE_ALG_NOT_ALLOWED|ERR_JWKS_NO_MATCHING_KEY)/.test(errorCode);
    const replayFailure = message === "Telegram session was already used. Reopen the Mini App from Telegram." ||
      message === "Telegram login token was already used";
    const safeMessage = authFailure || replayFailure ? message : "Unable to sign in with Telegram";
    return json({ error: safeMessage }, replayFailure ? 409 : authFailure ? 401 : 500);
  }
});
