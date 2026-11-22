/**
 * Security helpers — Phase 1 stubs.
 * Never trust Telegram input. Validate before any DB or provider call.
 */

/** Very loose Solana mint check: base58, 32–44 chars. Full on-chain validation is Phase 4. */
export function isPlausibleSolanaMint(address: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address.trim());
}

/** Developer Mode must be checked on the backend, not just by hiding a button. */
export function isDeveloperUser(_telegramId: string): boolean {
  // Phase 1: no developers configured. Enforced in Phase 1 completion.
  return false;
}
