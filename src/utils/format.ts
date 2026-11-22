/** Shared display formatting for Zeus Terminal — Trojan / Maestro / Photon style.
 * Pure functions only, no I/O, so every screen renders the same way.
 * Compact numbers, clear sections, one block per item, generous blank lines.
 */

export const DIVIDER = "━━━━━━━━━━━━━━━━━━";
export const THIN_DIVIDER = "──────────────────";

/** $226.5K / $2.63M / $842 — short, aligned, never a wall of digits. */
export function fmtUsdShort(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  if (abs >= 1) return `${sign}$${abs.toFixed(0)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

/** $0.000227 / $0.0123 / $1.2345 — adaptive precision for meme prices. */
export function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return "—";
  if (v >= 1) return `$${v.toFixed(4)}`;
  if (v >= 0.01) return `$${v.toFixed(4)}`;
  if (v >= 0.0001) return `$${v.toFixed(6)}`;
  return `$${v.toPrecision(3)}`;
}

/** +12.4% with 🟢, -8.1% with 🔴, flat with ⚪. */
export function fmtChange(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const icon = v > 0 ? "🟢" : v < 0 ? "🔴" : "⚪";
  const sign = v > 0 ? "+" : "";
  return `${icon} ${sign}${v.toFixed(1)}%`;
}

/** +$12.34 / -$4.56 with colour icon. */
export function fmtPnlUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const icon = v > 0 ? "🟢" : v < 0 ? "🔴" : "⚪";
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  return `${icon} ${sign}$${Math.abs(v).toFixed(2)}`;
}

/** ⭐⭐⭐⭐⭐ for 90+, ⭐⭐⭐⭐ for 70+, etc. — at a glance, not a number wall. */
export function scoreStars(score: number): string {
  const filled = Math.max(0, Math.min(5, Math.round(score / 20)));
  return "⭐".repeat(filled) + "☆".repeat(5 - filled);
}

export function fmtAge(ageHours: number | null | undefined): string {
  if (ageHours === null || ageHours === undefined) return "—";
  if (ageHours < 1) return `${Math.max(1, Math.round(ageHours * 60))}m`;
  if (ageHours < 24) return `${ageHours.toFixed(1)}h`;
  return `${(ageHours / 24).toFixed(1)}d`;
}

export function shortMint(mint: string): string {
  return mint.length > 12 ? `${mint.slice(0, 6)}…${mint.slice(-4)}` : mint;
}

// --- Dual-currency (SOL ↔ USDT) display ---------------------------------
// The SOL/USD rate is LIVE-ONLY: null means "unknown". Never invent a rate,
// never use a hardcoded SOL price for display. Every dual formatter below
// renders UNKNOWN for the converted side when the rate is null.

/** SOL → USDT at the live rate, or null when the rate is unknown. */
export function solToUsd(sol: number | null | undefined, solPriceUsd: number | null | undefined): number | null {
  if (sol === null || sol === undefined || !Number.isFinite(sol)) return null;
  if (solPriceUsd === null || solPriceUsd === undefined || !Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return null;
  return sol * solPriceUsd;
}

/** USDT → SOL at the live rate, or null when the rate is unknown. */
export function usdToSol(usd: number | null | undefined, solPriceUsd: number | null | undefined): number | null {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return null;
  if (solPriceUsd === null || solPriceUsd === undefined || !Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return null;
  return usd / solPriceUsd;
}

/** $1,234.56 — exact dollars and cents, grouped, never shortened. */
export function fmtUsdExact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 1.2345 SOL / 0.00000151 SOL — adaptive precision, no digit wall. */
export function fmtSolAmount(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v === 0) return "0 SOL";
  const abs = Math.abs(v);
  if (abs >= 0.01) return `${v.toFixed(4)} SOL`;
  if (abs >= 0.0001) return `${v.toFixed(6)} SOL`;
  return `${v.toPrecision(3)} SOL`;
}

/** Token quantity with grouping: 149,000 or 0.0001 — no trailing-zero wall. */
export function fmtQty(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

/** "$150.00 (≈1.0000 SOL)" — or "$150.00 (SOL UNKNOWN)" when the rate is missing. */
export function fmtUsdWithSol(usd: number | null | undefined, solPriceUsd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—";
  const sol = usdToSol(usd, solPriceUsd);
  if (sol === null) return `${fmtUsdExact(usd)} (SOL UNKNOWN)`;
  return `${fmtUsdExact(usd)} (≈${fmtSolAmount(sol)})`;
}

/** "1.0000 SOL (≈$150.00)" — or "1.0000 SOL (USDT UNKNOWN)" when the rate is missing. */
export function fmtSolWithUsd(sol: number | null | undefined, solPriceUsd: number | null | undefined): string {
  if (sol === null || sol === undefined || !Number.isFinite(sol)) return "—";
  const usd = solToUsd(sol, solPriceUsd);
  if (usd === null) return `${fmtSolAmount(sol)} (USDT UNKNOWN)`;
  return `${fmtSolAmount(sol)} (≈${fmtUsdExact(usd)})`;
}

/** "🟢 +$12.50 (≈+0.0833 SOL)" — PnL in USDT and SOL, or "(SOL UNKNOWN)". */
export function fmtPnlDual(usd: number | null | undefined, solPriceUsd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—";
  const sol = usdToSol(usd, solPriceUsd);
  if (sol === null) return `${fmtPnlUsd(usd)} (SOL UNKNOWN)`;
  const sign = sol > 0 ? "+" : sol < 0 ? "-" : "";
  return `${fmtPnlUsd(usd)} (≈${sign}${fmtSolAmount(Math.abs(sol))})`;
}
