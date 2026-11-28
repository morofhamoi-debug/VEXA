import assert from "node:assert/strict";
import { normalizeTelegramUserId, resolveVexaRole } from "../lib/roles.mjs";

const ownerId = "123456789012345";

assert.equal(normalizeTelegramUserId(ownerId), ownerId);
assert.equal(normalizeTelegramUserId(123456789), "123456789");
assert.equal(normalizeTelegramUserId(" 123456789 "), "123456789");
assert.equal(normalizeTelegramUserId("001234"), "");
assert.equal(normalizeTelegramUserId("0"), "");
assert.equal(normalizeTelegramUserId("-123"), "");
assert.equal(normalizeTelegramUserId("123abc"), "");
assert.equal(normalizeTelegramUserId(Number.MAX_SAFE_INTEGER + 1), "");

assert.equal(resolveVexaRole({
  telegramId: ownerId,
  ownerId,
  ownerIdConfigured: true,
  isAdmin: false,
}), "OWNER", "OWNER must be recognized without a database admin record");

assert.equal(resolveVexaRole({
  telegramId: ownerId,
  ownerId,
  ownerIdConfigured: true,
  isAdmin: true,
}), "OWNER", "OWNER must take precedence over ADMIN");

assert.equal(resolveVexaRole({
  telegramId: "999999999",
  ownerId,
  ownerIdConfigured: true,
  isAdmin: true,
}), "ADMIN", "A non-owner admin must remain ADMIN");

assert.equal(resolveVexaRole({
  telegramId: "999999999",
  ownerId,
  ownerIdConfigured: true,
  isAdmin: false,
}), "USER");

assert.equal(resolveVexaRole({
  telegramId: ownerId,
  ownerId,
  ownerIdConfigured: false,
  isAdmin: true,
}), "ADMIN", "A disabled owner configuration must not grant OWNER");

assert.equal(resolveVexaRole({
  telegramId: ownerId,
  ownerId: "",
  ownerIdConfigured: true,
  isAdmin: false,
}), "USER", "Missing owner ID must fail closed");

console.log("Role tests passed: numeric Telegram IDs, OWNER precedence, ADMIN, USER and invalid configuration.");
