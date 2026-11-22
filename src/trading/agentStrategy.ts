/**
 * Auto Trading Agent — setup selection (pure logic, no Telegram, no DB).
 *
 * A scanned token is a "setup" only when ALL of these hold:
 * - Solana (Paper trading is Solana-only);
 * - full-preview verdict STRONG and score >= the agent's minimum;
 * - NO critical warnings: mint authority active, freeze authority
 *   active, top-10 holders > 50%, or a HIGH RISK verdict — any one
 *   blocks, and the reason says which;
 * - not already held (no open paper position for the mint);
 * - not traded by the agent in the last 24h.
 *
 * Among the setups the highest score wins; ties break on deeper
 * liquidity. Every candidate gets a decision with a reason, so the
 * activity log can always answer "why didn't it buy?".
 */
import type { TokenPreview } from "../analysis/index.js";

/** Top-10 holder share above this blocks a setup (Phase 4 rule). */
export const AGENT_MAX_TOP10_SHARE_PCT = 50;

export interface SetupDecision {
  preview: TokenPreview;
  /** True when the token may be bought. */
  ok: boolean;
  /** Human reason, always present — for the activity log. */
  reason: string;
}

export interface PickSetupInput {
  previews: TokenPreview[];
  minScore: number;
  heldMints: ReadonlySet<string>;
  recentlyTradedMints: ReadonlySet<string>;
}

export interface PickSetupResult {
  pick: TokenPreview | null;
  decisions: SetupDecision[];
}

/**
 * The single blocking reason for a preview, or null when it passes the
 * safety checks (score is checked separately by the caller via minScore,
 * because the score gate is a setting, not a safety rule).
 */
export function criticalBlockReason(preview: TokenPreview): string | null {
  if (preview.chainId !== "solana") {
    return "not Solana — Paper trading is Solana-only";
  }
  if (preview.mintAuthority && preview.mintAuthority !== "UNKNOWN") {
    return "mint authority still active";
  }
  if (preview.mintAuthority === "UNKNOWN") {
    return "mint authority could not be verified — never assumed safe";
  }
  if (preview.freezeAuthority && preview.freezeAuthority !== "UNKNOWN") {
    return "freeze authority still active";
  }
  if (preview.freezeAuthority === "UNKNOWN") {
    return "freeze authority could not be verified — never assumed safe";
  }
  if (preview.top10SharePct !== null && preview.top10SharePct > AGENT_MAX_TOP10_SHARE_PCT) {
    return `top-10 holders own ${Math.round(preview.top10SharePct)}% — too concentrated`;
  }
  if (preview.verdict === "HIGH RISK") {
    return "verdict HIGH RISK";
  }
  return null;
}

export function decideSetup(
  preview: TokenPreview,
  input: Omit<PickSetupInput, "previews">,
): SetupDecision {
  const block = criticalBlockReason(preview);
  if (block) return { preview, ok: false, reason: block };
  if (input.heldMints.has(preview.mintAddress)) {
    return { preview, ok: false, reason: "already held — open position exists" };
  }
  if (input.recentlyTradedMints.has(preview.mintAddress)) {
    return { preview, ok: false, reason: "traded by the agent in the last 24h" };
  }
  if (preview.score.score < input.minScore) {
    return {
      preview,
      ok: false,
      reason: `score ${preview.score.score} below minimum ${input.minScore}`,
    };
  }
  if (preview.verdict !== "STRONG") {
    return { preview, ok: false, reason: `verdict ${preview.verdict} — only STRONG setups are traded` };
  }
  if (preview.priceUsd === null || preview.priceUsd <= 0) {
    return { preview, ok: false, reason: "no live price — cannot buy without one" };
  }
  return {
    preview,
    ok: true,
    reason: `score ${preview.score.score}, ${preview.verdict} — strongest setup`,
  };
}

/** Rank the candidates and pick the single best setup, if any. */
export function pickSetup(input: PickSetupInput): PickSetupResult {
  const decisions = input.previews.map((p) => decideSetup(p, input));
  const ok = decisions.filter((d) => d.ok);
  ok.sort((a, b) => {
    const scoreDiff = b.preview.score.score - a.preview.score.score;
    if (scoreDiff !== 0) return scoreDiff;
    const liqA = a.preview.liquidityUsd ?? 0;
    const liqB = b.preview.liquidityUsd ?? 0;
    return liqB - liqA;
  });
  const best = ok[0];
  return { pick: best ? best.preview : null, decisions };
}
