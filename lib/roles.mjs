export function normalizeTelegramUserId(value) {
  const id = typeof value === "number"
    ? (Number.isSafeInteger(value) ? String(value) : "")
    : typeof value === "string" ? value.trim() : "";
  return /^[1-9][0-9]{0,15}$/.test(id) ? id : "";
}

export function resolveVexaRole({
  telegramId,
  ownerId,
  ownerIdConfigured,
  isAdmin = false,
}) {
  const verifiedTelegramId = normalizeTelegramUserId(telegramId);
  const configuredOwnerId = normalizeTelegramUserId(ownerId);

  if (ownerIdConfigured === true &&
      verifiedTelegramId &&
      configuredOwnerId &&
      verifiedTelegramId === configuredOwnerId) {
    return "OWNER";
  }
  return isAdmin === true ? "ADMIN" : "USER";
}
