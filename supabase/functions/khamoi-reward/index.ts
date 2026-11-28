import { createClient } from "npm:@supabase/supabase-js@2.95.0";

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

async function hmac(keyBytes: Uint8Array, value: string) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

function hexBytes(value: string) {
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function safeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function verifyInitData(raw: string, token: string) {
  if (!raw || raw.length > 16_384) throw new Error("Telegram data missing");
  const values = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(raw).entries()) {
    if (values.has(k)) throw new Error("Invalid Telegram data");
    values.set(k, v);
  }

  const supplied = hexBytes(values.get("hash") || "");
  const authDate = Number(values.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!supplied || !Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > 15 * 60) {
    throw new Error("Telegram session expired. Reopen the Mini App.");
  }

  const checkString = [...values.entries()]
    .filter(([k]) => k !== "hash")
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => k + "=" + v)
    .join("\n");

  const secretKey = await hmac(encoder.encode("WebAppData"), token);
  const expected = await hmac(secretKey, checkString);
  if (!safeEqual(expected, supplied)) throw new Error("Telegram signature is invalid");

  let user: any;
  try { user = JSON.parse(values.get("user") || "null"); } catch { throw new Error("Invalid Telegram user data"); }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0) throw new Error("Telegram user is invalid");
  return { id: String(user.id), authDate };
}

async function getMembership(token: string, telegramId: string) {
  const url = "https://api.telegram.org/bot" + token + "/getChatMember";
  const result = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: "@khamoi", user_id: Number(telegramId) }),
    signal: AbortSignal.timeout(8000),
  });
  const payload = await result.json().catch(() => null);
  if (!result.ok || payload?.ok !== true) {
    const description = String(payload?.description || "Telegram membership check failed");
    if (/user not found|participant_id_invalid|USER_ID_INVALID/i.test(description)) {
      return { subscribed: false, status: "left" };
    }
    throw new Error(description);
  }
  const member = payload.result || {};
  const subscribed =
    member.status === "creator" ||
    member.status === "administrator" ||
    member.status === "member" ||
    (member.status === "restricted" && member.is_member === true);
  return { subscribed, status: String(member.status || "left") };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    let serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    try {
      const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
      serviceKey = secretKeys.default || serviceKey;
    } catch {
      // Keep the explicit service-role variable as a fallback.
    }
    const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN") || "";
    if (!supabaseUrl || !serviceKey || !botToken) throw new Error("Server secrets are not configured: check TELEGRAM_BOT_TOKEN and Supabase service key");

    // Telegram initData is the authentication credential for this endpoint.
    // The Edge Function gateway JWT check is disabled; Telegram's HMAC signature,
    // auth_date freshness and the server-side Telegram-to-account mapping are
    // validated below before any account data or reward is accessed.
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json().catch(() => ({}));
    const action = body?.action === "claim" ? "claim" : "status";
    const telegram = await verifyInitData(String(body?.init_data || ""), botToken);

    const { data: linked, error: linkedError } = await admin
      .from("market_telegram_accounts")
      .select("user_id")
      .eq("telegram_id", telegram.id)
      .maybeSingle();
    if (linkedError) throw linkedError;
    if (!linked?.user_id) return json({ error: "Telegram account is not linked. Reopen the Mini App from its Telegram bot." }, 403);
    const authUserId = linked.user_id;

    const membership = await getMembership(botToken, telegram.id);
    const { data: previousClaim, error: claimLookupError } = await admin
      .from("market_khamoi_reward_claims")
      .select("id,amount,created_at")
      .eq("telegram_id", telegram.id)
      .maybeSingle();
    if (claimLookupError) throw claimLookupError;

    if (!membership.subscribed) {
      return json({ ok: true, subscribed: false, status: membership.status, claimed: !!previousClaim, awarded: false });
    }
    if (previousClaim) {
      return json({ ok: true, subscribed: true, status: membership.status, claimed: true, awarded: false });
    }
    if (action !== "claim") {
      return json({ ok: true, subscribed: true, status: membership.status, claimed: false, awarded: false });
    }

    const { data: result, error: rewardError } = await admin.rpc("market_claim_khamoi_subscription_reward", {
      p_user_id: authUserId,
      p_telegram_id: telegram.id,
    });
    if (rewardError) throw rewardError;
    const { data: confirmedClaim, error: confirmedClaimError } = await admin
      .from("market_khamoi_reward_claims")
      .select("id,amount")
      .eq("telegram_id", telegram.id)
      .eq("user_id", authUserId)
      .maybeSingle();
    if (confirmedClaimError) throw confirmedClaimError;
    return json({
      ok: true,
      subscribed: true,
      status: membership.status,
      claimed: !!confirmedClaim,
      awarded: result?.awarded === true,
      amount: Number(confirmedClaim?.amount ?? result?.amount ?? 0),
      currency: result?.currency || "DEMO",
      balance: result?.balance ?? null,
    });
  } catch (error) {
    const failure = error as any;
    const message = error instanceof Error ? error.message : "Request failed";
    const authenticationFailure = /signature|Telegram session|Telegram data|Telegram user/.test(message);
    const linkFailure = message === "Telegram account is not linked";
    console.error("[khamoi-reward]", {
      name: error instanceof Error ? error.name : "UnknownError",
      code: typeof failure?.code === "string" ? failure.code : undefined,
      status: Number.isSafeInteger(failure?.status) ? failure.status : undefined,
    });
    if (authenticationFailure) return json({ error: message }, 401);
    if (linkFailure) return json({ error: message }, 403);
    return json({ error: "Не удалось проверить подписку или начислить награду. Попробуй позже." }, 500);
  }
});
