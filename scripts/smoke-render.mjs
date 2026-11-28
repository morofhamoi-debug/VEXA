import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const env = { ...process.env, PORT: "0" };
for (const key of [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "TELEGRAM_LOGIN_CLIENT_ID",
  "TELEGRAM_WEBHOOK_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SECRET_KEYS",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_ANON_KEY",
  "OWNER_ID",
  "BOT_OWNER_ID",
  "RENDER_EXTERNAL_URL",
  "MINI_APP_URL",
]) delete env[key];

const child = spawn(process.execPath, ["--experimental-strip-types", "server.ts"], {
  cwd: process.cwd(),
  env,
  stdio: ["ignore", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
let port = 0;
let exited = false;

child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  const match = stdout.match(/server listening on port\s+(\d+)/);
  if (match) port = Number(match[1]);
});
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.on("exit", () => { exited = true; });

async function waitForServer() {
  const started = Date.now();
  while (!port && !exited && Date.now() - started < 10000) {
    await delay(50);
  }
  if (!port) {
    child.kill("SIGKILL");
    throw new Error("Render server did not start. stdout: " + stdout + " stderr: " + stderr);
  }
}

async function expectStatus(path, init, expected) {
  const response = await fetch("http://127.0.0.1:" + port + path, init);
  if (response.status !== expected) {
    const body = await response.text();
    throw new Error(path + " expected HTTP " + expected + ", got " + response.status + ": " + body);
  }
  return response;
}

try {
  await waitForServer();

  const healthResponse = await expectStatus("/health", undefined, 200);
  const health = await healthResponse.json();
  if (health.ok !== true || health.secrets_ready.owner_id_configured !== false ||
      health.secrets_ready.telegram_bot_token !== false || health.secrets_ready.telegram_webhook_state !== "skipped" ||
      health.secrets_ready.telegram_webhook_error_code !== "MISSING_OR_INVALID_CONFIGURATION") {
    throw new Error("Health endpoint did not return the expected safe test configuration");
  }

  const root = await expectStatus("/", undefined, 200);
  const html = await root.text();
  if (!html.includes("<title>NFT 𝙺𝚑𝚊𝚖𝚘𝚒</title>")) {
    throw new Error("Root route did not serve the VEXA Mini App");
  }

  const config = await expectStatus("/config.js", undefined, 200);
  if (!(await config.text()).includes("SUPABASE_ANON_KEY")) {
    throw new Error("Public config.js was not served");
  }

  await expectStatus("/api/me", undefined, 401);
  await expectStatus("/api/bootstrap", undefined, 401);
  await expectStatus("/api/market", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "admin_overview" }),
  }, 401);
  await expectStatus("/api/reward", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "status" }),
  }, 401);

  await expectStatus("/api/auth/telegram/nonce", { method: "POST" }, 503);
  await expectStatus("/api/auth/telegram-oidc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id_token: "", nonce: "" }),
  }, 400);
  await expectStatus("/api/auth/telegram", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  }, 400);
  await expectStatus("/telegram/webhook", { method: "GET" }, 405);
  await expectStatus("/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ update_id: 1 }),
  }, 503);
  await expectStatus("/api/not-a-route", undefined, 404);

  console.log("Render smoke tests passed: startup, static files, health, auth gates, route validation and webhook safety.");
} finally {
  if (!child.killed) child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(2000),
  ]);
  if (!child.killed) child.kill("SIGKILL");
}
