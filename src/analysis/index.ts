/**
 * Token analysis & scoring — Phase 4 (Zeus).
 * MemeSwarm-style 10-layer research, transparent 0–100 rubric.
 * Every layer shows its points and the reason for them, so the score
 * can be checked, not just trusted.
 *
 * Layers (max points): 1 Liquidity depth 15 · 2 Volume 24h 15 ·
 * 3 Buy/sell pressure 10 · 4 Activity 10 · 5 Momentum 10 · 6 Age 5 ·
 * 7 Holder distribution 10 · 8 Liquidity stability 10 ·
 * 9 Security 10 · 10 Market structure 5. Total = 100.
 *
 * Security warnings are SEPARATE from the score and can cap it:
 * mint/freeze authority active caps the score at 60 and forces a
 * HIGH RISK verdict — a high score never overrides a serious warning.
 * Missing data is UNKNOWN / 0 points for that factor, never a pass.
 * Never claims liquidity is locked or burned — no provider gives that
 * evidence. The score is analytical only, NOT a prediction of profit.
 */
import { isPlausibleSolanaMint } from "../security/index.js";
import type { MarketDataProvider, PairInfo } from "../providers/dexscreener.js";
import { chainLabel } from "../scanner/filters.js";
import {
  computeHolderStats,
  tokenProgramName,
  type MintInfo,
  type RpcProvider,
} from "../providers/rpc.js";
import { DIVIDER, fmtChange, fmtPrice, fmtSolAmount, fmtUsdShort, scoreStars, shortMint, usdToSol } from "../utils/format.js";

/** One of the 10 research layers. Points + detail explain the score. */
export interface ScoreFactor {
  layer: number;
  name: string;
  maxPoints: number;
  points: number;
  detail: string;
}

export type ScoreVerdict = "STRONG" | "WATCH" | "WEAK" | "HIGH RISK";

export interface TokenScore {
  score: number; // 0–100
  reasons: string[];
  warnings: string[];
  factors: ScoreFactor[];
  verdict: ScoreVerdict;
}

export interface TokenPreview {
  mintAddress: string;
  /** DexScreener chainId slug. "solana" for pasted mints and Solana scans. */
  chainId: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  liquidityUsd: number | null;
  volumeUsd24h: number | null;
  volumeUsdH1: number | null;
  volumeUsdH6: number | null;
  buys24h: number;
  sells24h: number;
  buysH1: number;
  sellsH1: number;
  buysH6: number;
  sellsH6: number;
  txns24h: number;
  buyRatioPct: number | null;
  priceChangeH1: number | null;
  priceChangeH6: number | null;
  priceChangeH24: number | null;
  dexId: string | null;
  pairAddress: string | null;
  ageMinutes: number | null;
  marketAvailable: boolean;
  onChainAvailable: boolean;
  mintAuthority: string | null | "UNKNOWN";
  freezeAuthority: string | null | "UNKNOWN";
  supply: number | null;
  top10SharePct: number | null;
  /** Phase 4: share of supply in the single largest token account. */
  largestHolderSharePct: number | null;
  /** Phase 4: owning program id (SPL Token / Token-2022 / other). */
  tokenProgram: string | "UNKNOWN";
  /** Phase 4: always null — Solana RPC has no holder-count endpoint. */
  holderCount: number | null;
  /** Research (TTF / Phanes / Rick): the wallet that deployed / created
   * the token. Always null for now — DexScreener pair info carries no
   * deployer field, so the value is UNKNOWN, never guessed. A future
   * provider that supplies it can fill this in. */
  deployer?: string | null;
  /** Top 5 token accounts with their share of supply. Accounts ≠ holders. */
  largestAccounts: { address: string; amountUi: number; sharePct: number | null }[];
  /** 24h volume ÷ liquidity — how much churn the depth has to absorb. */
  liquidityVsVolumeRatio: number | null;
  /** FDV ÷ MCAP — >2× means heavy future dilution / unlocks. */
  fdvToMcapRatio: number | null;
  score: TokenScore;
  verdict: ScoreVerdict;
  fetchedAt: string;
  /** Live-only SOL price in USD at preview time (null = rate unavailable).
   * Attached by the service layer, not by buildTokenPreview — the analysis
   * stays provider-free for scoring. Display only, never used for math. */
  solPriceUsd?: number | null;
}

function usd(n: number): string {
  return `$${Math.round(n).toLocaleString()}`;
}

function factor(layer: number, name: string, maxPoints: number, points: number, detail: string): ScoreFactor {
  return { layer, name, maxPoints, points, detail };
}

/** Layer 1 — Liquidity depth (15). */
function liquidityFactor(liq: number | null): ScoreFactor {
  if (liq === null || liq <= 0) return factor(1, "Liquidity depth", 15, 0, "no data");
  if (liq >= 100_000) return factor(1, "Liquidity depth", 15, 15, `${usd(liq)} — deep`);
  if (liq >= 50_000) return factor(1, "Liquidity depth", 15, 12, `${usd(liq)}`);
  if (liq >= 25_000) return factor(1, "Liquidity depth", 15, 9, `${usd(liq)} — thin`);
  if (liq >= 8_000) return factor(1, "Liquidity depth", 15, 6, `${usd(liq)} — thin`);
  return factor(1, "Liquidity depth", 15, 3, `${usd(liq)} — very thin`);
}

/** Layer 2 — Volume 24h (15). */
function volumeFactor(vol: number | null): ScoreFactor {
  if (vol === null || vol <= 0) return factor(2, "Volume 24h", 15, 0, "no data");
  if (vol >= 1_000_000) return factor(2, "Volume 24h", 15, 15, usd(vol));
  if (vol >= 250_000) return factor(2, "Volume 24h", 15, 12, usd(vol));
  if (vol >= 100_000) return factor(2, "Volume 24h", 15, 9, usd(vol));
  if (vol >= 40_000) return factor(2, "Volume 24h", 15, 6, usd(vol));
  return factor(2, "Volume 24h", 15, 3, `${usd(vol)} — low`);
}

/** Layer 3 — Buy / sell pressure, 24h (10). */
function buyPressureFactor(buyRatio: number | null): ScoreFactor {
  if (buyRatio === null) return factor(3, "Buy / sell pressure", 10, 0, "no transactions recorded");
  const r = buyRatio.toFixed(0);
  if (buyRatio >= 60) return factor(3, "Buy / sell pressure", 10, 10, `${r}% buys`);
  if (buyRatio >= 55) return factor(3, "Buy / sell pressure", 10, 8, `${r}% buys`);
  if (buyRatio >= 50) return factor(3, "Buy / sell pressure", 10, 6, `${r}% buys`);
  if (buyRatio >= 45) return factor(3, "Buy / sell pressure", 10, 4, `${r}% buys`);
  return factor(3, "Buy / sell pressure", 10, 2, `${r}% buys — sell-heavy`);
}

/** Layer 4 — Activity: total transactions in 24h (10). */
function activityFactor(totalTx: number, buys: number, sells: number): ScoreFactor {
  if (totalTx <= 0) return factor(4, "Activity", 10, 0, "no transactions recorded");
  const detail = `${totalTx.toLocaleString()} txns in 24h (${buys.toLocaleString()} buys • ${sells.toLocaleString()} sells)`;
  if (totalTx >= 1000) return factor(4, "Activity", 10, 10, detail);
  if (totalTx >= 500) return factor(4, "Activity", 10, 8, detail);
  if (totalTx >= 100) return factor(4, "Activity", 10, 6, detail);
  if (totalTx >= 20) return factor(4, "Activity", 10, 4, detail);
  return factor(4, "Activity", 10, 2, detail);
}

function signedPct(v: number | null): string {
  if (v === null) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

/** Layer 5 — Momentum: 24h move first, 1h move adjusts it (10). */
function momentumFactor(ch1: number | null, ch6: number | null, ch24: number | null): ScoreFactor {
  const detail = `24h ${signedPct(ch24)} • 6h ${signedPct(ch6)} • 1h ${signedPct(ch1)}`;
  let points: number;
  if (ch24 === null) {
    points = 5;
  } else if (ch24 >= 50) {
    points = 10;
  } else if (ch24 >= 20) {
    points = 8;
  } else if (ch24 >= 0) {
    points = 6;
  } else if (ch24 >= -20) {
    points = 4;
  } else {
    points = 2;
  }
  if (ch1 !== null) {
    if (ch1 >= 5) points = Math.min(10, points + 1);
    else if (ch1 <= -5) points = Math.max(0, points - 1);
  }
  return factor(5, "Momentum", 10, points, detail);
}

/** Layer 6 — Age (5). Very new = higher risk; 1–7 days scores best. */
function ageFactor(ageMin: number | null): ScoreFactor {
  if (ageMin === null) return factor(6, "Age", 5, 2, "unknown");
  if (ageMin < 60) return factor(6, "Age", 5, 1, `${Math.max(1, Math.round(ageMin))} min — very new, higher risk`);
  if (ageMin < 360) return factor(6, "Age", 5, 2, `${(ageMin / 60).toFixed(1)}h — very new`);
  if (ageMin < 1440) return factor(6, "Age", 5, 3, `${(ageMin / 60).toFixed(1)}h`);
  if (ageMin <= 10080) return factor(6, "Age", 5, 5, `${(ageMin / 1440).toFixed(1)} days`);
  if (ageMin <= 43200) return factor(6, "Age", 5, 4, `${(ageMin / 1440).toFixed(0)} days`);
  return factor(6, "Age", 5, 3, `${(ageMin / 1440).toFixed(0)} days`);
}

/** Layer 7 — Holder distribution (10). Accounts ≠ unique holders, so
 * top-10 / largest-holder shares are a lower bound on concentration. */
function holderFactor(top10: number | null, largest: number | null): ScoreFactor {
  if (top10 === null) {
    return factor(7, "Holder distribution", 10, 3, "unknown — top-10 share unavailable");
  }
  let points: number;
  if (top10 <= 20) points = 10;
  else if (top10 <= 30) points = 8;
  else if (top10 <= 40) points = 5;
  else points = 2;
  let detail = `Top-10 holders: ${top10.toFixed(1)}% of supply`;
  if (largest !== null) {
    detail += ` • largest holder ${largest.toFixed(1)}%`;
    if (largest > 20) points = Math.min(points, 2);
  }
  return factor(7, "Holder distribution", 10, points, detail);
}

/** Layer 8 — Liquidity stability (10): can the depth absorb the churn?
 * Judged by 24h volume ÷ liquidity, with an absolute floor — thin
 * liquidity is unstable whatever the ratio says. This is NOT a
 * locked/burned check: no provider gives that evidence. */
function liquidityStabilityFactor(liq: number | null, vol: number | null): ScoreFactor {
  if (liq === null || liq <= 0) return factor(8, "Liquidity stability", 10, 0, "no data");
  if (liq < 8000) return factor(8, "Liquidity stability", 10, 2, `${usd(liq)} — too thin to judge stability`);
  if (vol === null || vol <= 0) {
    const points = liq >= 100_000 ? 8 : liq >= 50_000 ? 6 : 4;
    return factor(8, "Liquidity stability", 10, points, `${usd(liq)} depth, volume unknown`);
  }
  const ratio = vol / liq;
  const detail = `24h vol is ${ratio.toFixed(1)}× liquidity`;
  if (ratio <= 5) return factor(8, "Liquidity stability", 10, 10, `${detail} — depth holds up`);
  if (ratio <= 15) return factor(8, "Liquidity stability", 10, 8, detail);
  if (ratio <= 30) return factor(8, "Liquidity stability", 10, 6, detail);
  if (ratio <= 60) return factor(8, "Liquidity stability", 10, 4, `${detail} — thin vs churn`);
  return factor(8, "Liquidity stability", 10, 3, `${detail} — thin vs churn`);
}

/** Layer 9 — Security: mint / freeze authority (10). Warnings stay
 * separate — this factor only scores what could be verified. */
function securityFactor(
  mintAuth: string | null | "UNKNOWN" | undefined,
  freezeAuth: string | null | "UNKNOWN" | undefined,
  mintPresent: boolean,
): ScoreFactor {
  if (!mintPresent || mintAuth === "UNKNOWN" || freezeAuth === "UNKNOWN") {
    return factor(9, "Security", 10, 3, "mint/freeze authority could not be verified");
  }
  if (mintAuth === null && freezeAuth === null) {
    return factor(9, "Security", 10, 10, "no mint authority, no freeze authority");
  }
  return factor(9, "Security", 10, 4, "mint and/or freeze authority active");
}

/** Layer 10 — Market structure (5): mcap in the scanner's range and
 * FDV close to MCAP (a big FDV gap means future dilution / unlocks). */
function marketStructureFactor(mcap: number | null, fdv: number | null): ScoreFactor {
  if (mcap === null || mcap <= 0) return factor(10, "Market structure", 5, 0, "no data");
  const ratio = fdv !== null && fdv > 0 ? fdv / mcap : null;
  const ratioText = ratio !== null ? ` • FDV ${ratio.toFixed(1)}× MCAP` : "";
  if (mcap < 50_000) return factor(10, "Market structure", 5, 2, `MCAP ${usd(mcap)} — below scanner range (micro-cap)${ratioText}`);
  if (mcap > 5_000_000) return factor(10, "Market structure", 5, 3, `MCAP ${usd(mcap)} — above scanner range${ratioText}`);
  if (ratio !== null && ratio > 2) {
    return factor(10, "Market structure", 5, 3, `MCAP ${usd(mcap)} in range • FDV ${ratio.toFixed(1)}× MCAP — dilution risk`);
  }
  return factor(10, "Market structure", 5, 5, `MCAP ${usd(mcap)} in range${ratioText}`);
}

export function scoreToken(pair: PairInfo | null, mint: MintInfo | null): TokenScore {
  if (!pair || pair.priceUsd <= 0) {
    return {
      score: 0,
      reasons: ["No market data found for this mint on DexScreener (0 pts)."],
      warnings: ["No market data — cannot verify price, liquidity or volume. Do not trade on this preview."],
      factors: [],
      verdict: "HIGH RISK",
    };
  }

  const totalTx = pair.buys24h + pair.sells24h;
  const buyRatio = totalTx > 0 ? (pair.buys24h / totalTx) * 100 : null;
  const ageMin = pair.pairCreatedAt
    ? Math.max(0, (Date.now() - pair.pairCreatedAt) / 60_000)
    : null;
  const top10 = mint?.top10SharePct ?? null;
  const largest = mint?.largestHolderSharePct ?? null;
  const mintAuth = mint?.mintAuthority;
  const freezeAuth = mint?.freezeAuthority;
  const fdvRatio =
    pair.marketCapUsd > 0 && pair.fdvUsd > 0 ? pair.fdvUsd / pair.marketCapUsd : null;
  const volLiqRatio =
    pair.liquidityUsd > 0 && pair.volumeUsd24h > 0
      ? pair.volumeUsd24h / pair.liquidityUsd
      : null;

  const factors: ScoreFactor[] = [
    liquidityFactor(pair.liquidityUsd),
    volumeFactor(pair.volumeUsd24h),
    buyPressureFactor(buyRatio),
    activityFactor(totalTx, pair.buys24h, pair.sells24h),
    momentumFactor(pair.priceChangeH1, pair.priceChangeH6, pair.priceChangeH24),
    ageFactor(ageMin),
    holderFactor(top10, largest),
    liquidityStabilityFactor(pair.liquidityUsd, pair.volumeUsd24h),
    securityFactor(mintAuth, freezeAuth, mint !== null),
    marketStructureFactor(pair.marketCapUsd, pair.fdvUsd),
  ];
  const reasons = factors.map(
    (f) => `${f.name}: ${f.detail} (${f.points}/${f.maxPoints} pts)`,
  );
  let score = factors.reduce((sum, f) => sum + f.points, 0);

  // Warnings are SEPARATE from the score — a high score never hides one.
  const warnings: string[] = [];
  if (mintAuth && mintAuth !== "UNKNOWN") warnings.push("Mint authority is ACTIVE — new tokens can be minted.");
  if (freezeAuth && freezeAuth !== "UNKNOWN") warnings.push("Freeze authority is ACTIVE — accounts can be frozen.");
  if (!mint || mintAuth === "UNKNOWN" || freezeAuth === "UNKNOWN") {
    warnings.push("Mint/freeze authority UNKNOWN — could not verify on-chain. Treat as unverified, not safe.");
  }
  const programName = tokenProgramName(mint?.tokenProgram ?? "UNKNOWN");
  if (mint && programName === "Unrecognised program") {
    warnings.push("Unrecognised token program — not SPL Token or Token-2022. Treat as unverified.");
  }
  if (pair.liquidityUsd < 8000) warnings.push("Liquidity under $8,000 — very thin, high slippage risk.");
  if (pair.volumeUsd24h < 40_000) warnings.push("Volume 24h under $40,000 — low activity.");
  if (top10 !== null && top10 > 50) {
    warnings.push(`Top-10 holders own ${top10.toFixed(1)}% — highly concentrated.`);
  } else if (top10 !== null && top10 > 30) {
    warnings.push(`Top-10 holders own ${top10.toFixed(1)}% — concentration risk.`);
  }
  if (largest !== null && largest > 10) {
    warnings.push(`Largest holder owns ${largest.toFixed(1)}% of supply — single-wallet risk.`);
  }
  if (buyRatio !== null && buyRatio < 45) warnings.push("Sell pressure dominates buy pressure in the last 24h.");
  if (fdvRatio !== null && fdvRatio > 2) {
    warnings.push(`FDV is ${fdvRatio.toFixed(1)}× MCAP — heavy future dilution / unlock risk.`);
  }
  if (volLiqRatio !== null && volLiqRatio > 50) {
    warnings.push(`24h volume is ${volLiqRatio.toFixed(1)}× liquidity — thin depth vs churn.`);
  }
  if (pair.priceChangeH1 !== null && pair.priceChangeH1 <= -20) {
    warnings.push(`Price fell ${pair.priceChangeH1.toFixed(1)}% in the last hour.`);
  }

  // A serious security warning caps the score — it never gets overridden.
  const authorityActive =
    (typeof mintAuth === "string" && mintAuth !== "UNKNOWN") ||
    (typeof freezeAuth === "string" && freezeAuth !== "UNKNOWN");
  if (authorityActive) score = Math.min(score, 60);

  const capped = Math.max(0, Math.min(100, Math.round(score)));
  let verdict: ScoreVerdict;
  if (authorityActive) {
    verdict = "HIGH RISK";
  } else if (capped >= 80) {
    verdict = "STRONG";
  } else if (capped >= 60) {
    verdict = "WATCH";
  } else if (capped >= 40) {
    verdict = "WEAK";
  } else {
    verdict = "HIGH RISK";
  }
  // Extreme concentration caps the verdict even when the score is decent.
  if (!authorityActive && top10 !== null && top10 > 50 && (verdict === "STRONG" || verdict === "WATCH")) {
    verdict = "WEAK";
  }

  return { score: capped, reasons, warnings, factors, verdict };
}

/** Build a full token preview. Never throws for missing market/on-chain data.
 * `chainId` defaults to Solana. For other chains the market pair is fetched
 * on that chain and the Solana RPC checks are skipped — those fields stay
 * UNKNOWN with a note (see formatPreviewText). Paper trading is
 * Solana-only, so a non-Solana preview is scan-only. */
export async function buildTokenPreview(
  mintAddress: string,
  market: MarketDataProvider,
  rpc: RpcProvider | null,
  chainId = "solana",
): Promise<TokenPreview> {
  const mint = mintAddress.trim();
  const isSolana = chainId === "solana";
  if (isSolana) {
    if (!isPlausibleSolanaMint(mint)) {
      throw new Error("Invalid Solana mint address. Check the address and try again.");
    }
  } else if (!/^[0-9A-Za-z:_\-]{10,64}$/.test(mint)) {
    throw new Error("Invalid token address for this chain. Check the address and try again.");
  }
  // Market data and the Solana RPC checks are independent — fetch in
  // parallel so a tap does not wait on two slow providers in a row.
  const pairPromise: Promise<PairInfo | null> = (async () => {
    try {
      if (!isSolana && market.getPairByMintOnChain) {
        return await market.getPairByMintOnChain(chainId, mint);
      }
      if (!isSolana) return null; // no chain-aware fetch available
      return await market.getPairByMint(mint);
    } catch {
      return null; // market unavailable — preview shows UNKNOWN, score 0
    }
  })();
  const mintInfoPromise: Promise<MintInfo | null> = (async () => {
    if (!isSolana || !rpc) return null;
    try {
      return await rpc.getMintInfo(mint);
    } catch {
      return null;
    }
  })();
  const [pair, mintInfo] = await Promise.all([pairPromise, mintInfoPromise]);
  const score = scoreToken(pair, mintInfo);
  const totalTx = (pair?.buys24h ?? 0) + (pair?.sells24h ?? 0);
  const topAccounts =
    mintInfo && mintInfo.supply
      ? computeHolderStats(mintInfo.largestAccounts, mintInfo.supply).topAccounts
      : mintInfo
        ? mintInfo.largestAccounts.slice(0, 5).map((a) => ({ ...a, sharePct: null }))
        : [];
  return {
    mintAddress: mint,
    chainId,
    symbol: pair?.symbol ?? "UNKNOWN",
    name: pair?.name ?? "UNKNOWN",
    priceUsd: pair && pair.priceUsd > 0 ? pair.priceUsd : null,
    marketCapUsd: pair?.marketCapUsd ?? null,
    fdvUsd: pair?.fdvUsd ?? null,
    liquidityUsd: pair?.liquidityUsd ?? null,
    volumeUsd24h: pair?.volumeUsd24h ?? null,
    volumeUsdH1: pair?.volumeUsdH1 ?? null,
    volumeUsdH6: pair?.volumeUsdH6 ?? null,
    buys24h: pair?.buys24h ?? 0,
    sells24h: pair?.sells24h ?? 0,
    buysH1: pair?.buysH1 ?? 0,
    sellsH1: pair?.sellsH1 ?? 0,
    buysH6: pair?.buysH6 ?? 0,
    sellsH6: pair?.sellsH6 ?? 0,
    txns24h: totalTx,
    buyRatioPct: totalTx > 0 ? ((pair?.buys24h ?? 0) / totalTx) * 100 : null,
    priceChangeH1: pair?.priceChangeH1 ?? null,
    priceChangeH6: pair?.priceChangeH6 ?? null,
    priceChangeH24: pair?.priceChangeH24 ?? null,
    dexId: pair?.dexId ?? null,
    pairAddress: pair?.pairAddress ?? null,
    ageMinutes: pair?.pairCreatedAt
      ? Math.max(0, (Date.now() - pair.pairCreatedAt) / 60_000)
      : null,
    marketAvailable: pair !== null,
    onChainAvailable: mintInfo?.verified === true,
    // NB: null means "verified — no authority exists" (good), NOT unknown.
    // ?? would wrongly turn that null into "UNKNOWN", so check presence.
    mintAuthority: mintInfo ? mintInfo.mintAuthority : "UNKNOWN",
    freezeAuthority: mintInfo ? mintInfo.freezeAuthority : "UNKNOWN",
    supply: mintInfo?.supply ?? null,
    top10SharePct: mintInfo?.top10SharePct ?? null,
    largestHolderSharePct: mintInfo?.largestHolderSharePct ?? null,
    tokenProgram: mintInfo?.tokenProgram ?? "UNKNOWN",
    holderCount: mintInfo?.holderCount ?? null,
    deployer: null, // DexScreener pair info has no deployer — UNKNOWN, never guessed
    largestAccounts: topAccounts,
    liquidityVsVolumeRatio:
      pair && pair.liquidityUsd > 0 && pair.volumeUsd24h > 0
        ? pair.volumeUsd24h / pair.liquidityUsd
        : null,
    fdvToMcapRatio:
      pair && pair.marketCapUsd > 0 && pair.fdvUsd > 0
        ? pair.fdvUsd / pair.marketCapUsd
        : null,
    score,
    verdict: score.verdict,
    fetchedAt: new Date().toISOString(),
  };
}

export function formatUsd(v: number | null): string {
  return fmtUsdShort(v);
}

function formatAge(ageMinutes: number | null): string {
  if (ageMinutes === null) return "—";
  if (ageMinutes < 60) return `${Math.round(ageMinutes)} min`;
  if (ageMinutes < 1440) return `${(ageMinutes / 60).toFixed(1)}h`;
  return `${(ageMinutes / 1440).toFixed(1)} days`;
}

/** DexScreener chart link for a pair (Phanes / Rick chart shortcut).
 * Null when no pair was found — no link is invented. */
export function chartUrl(p: Pick<TokenPreview, "chainId" | "pairAddress">): string | null {
  if (!p.pairAddress) return null;
  return `https://dexscreener.com/${p.chainId}/${p.pairAddress}`;
}

/**
 * Quick scan (Rick /z): price, market, score + verdict, top warnings and
 * a chart link — no 10-layer factor list, no holder list, no security
 * detail. The full scan has all of that. Same data, same honesty.
 */
export function formatQuickPreviewText(p: TokenPreview): string {
  const rate = p.solPriceUsd ?? null;
  const isSolana = p.chainId === "solana";
  const verdictIcon =
    p.verdict === "STRONG" ? "💪" : p.verdict === "WATCH" ? "👀" : p.verdict === "WEAK" ? "⚠️" : "🚨";
  const priceSol = p.priceUsd !== null ? usdToSol(p.priceUsd, rate) : null;
  const priceLine =
    p.priceUsd === null
      ? `Price:      —`
      : !isSolana
        ? `Price:      ${fmtPrice(p.priceUsd)}`
        : rate === null
          ? `Price:      ${fmtPrice(p.priceUsd)}  (SOL UNKNOWN)`
          : `Price:      ${fmtPrice(p.priceUsd)}  (≈${fmtSolAmount(priceSol)})`;
  const chart = chartUrl(p);
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🪙 ${p.name}  (${p.symbol})  —  QUICK SCAN`,
    DIVIDER,
    ``,
    priceLine,
    `Chain:      ${chainLabel(p.chainId)}`,
    `MCAP:       ${formatUsd(p.marketCapUsd)}`,
    `FDV:        ${formatUsd(p.fdvUsd)}`,
    `Liquidity:  ${formatUsd(p.liquidityUsd)}`,
    `24h Vol:    ${formatUsd(p.volumeUsd24h)}`,
    ``,
    `1h:  ${fmtChange(p.priceChangeH1)}`,
    `6h:  ${fmtChange(p.priceChangeH6)}`,
    `24h: ${fmtChange(p.priceChangeH24)}`,
    ``,
    `Buys:  ${p.buys24h}  •  Sells: ${p.sells24h}${p.buyRatioPct !== null ? `  •  ${p.buyRatioPct.toFixed(0)}% buys` : ""}`,
    `DEX:  ${p.dexId ?? "—"}  •  Age: ${formatAge(p.ageMinutes)}`,
    `Mint: ${shortMint(p.mintAddress)}`,
    ``,
    DIVIDER,
    ``,
    `⭐ SCORE: ${p.score.score}/100  ${scoreStars(p.score.score)}  —  ${p.verdict} ${verdictIcon}`,
    ``,
  ];
  if (p.score.warnings.length > 0) {
    lines.push(`⚠️ WARNINGS`, ``, ...p.score.warnings.slice(0, 3).map((w) => `• ${w}`), ``);
    if (p.score.warnings.length > 3) lines.push(`(+${p.score.warnings.length - 3} more in the full scan)`, ``);
  } else {
    lines.push(`No warnings on this scan.`, ``);
  }
  lines.push(
    DIVIDER,
    ``,
    chart ? `📊 Chart: ${chart}` : `📊 Chart: — (no pair found)`,
    ``,
    `Tap "Full scan" below for the 10-layer breakdown,`,
    `security detail and holder list.`,
    ``,
    `Score is analytical only, NOT a promise of profit.`,
    `Simulated paper trade only. No real transaction will be sent.`,
  );
  return lines.join("\n");
}

/**
 * Token preview card. `opts.chartPreviews` (default ON) controls the
 * momentum/activity block — when the Chart Previews toggle is OFF the
 * block is omitted entirely.
 */
export function formatPreviewText(p: TokenPreview, opts?: { chartPreviews?: boolean }): string {
  const age = formatAge(p.ageMinutes);
  const programName = tokenProgramName(p.tokenProgram);
  const programLine =
    p.tokenProgram === "UNKNOWN"
      ? "UNKNOWN ⚠️"
      : programName === "Unrecognised program"
        ? `${p.tokenProgram} ⚠️ — unrecognised`
        : `${programName} ✅`;
  const verdictIcon =
    p.verdict === "STRONG" ? "💪" : p.verdict === "WATCH" ? "👀" : p.verdict === "WEAK" ? "⚠️" : "🚨";
  // Price in both currencies for Solana. The SOL side comes from the LIVE
  // rate only — when it is unavailable the SOL side is UNKNOWN, never a
  // guessed rate. Non-Solana tokens show USD only — no SOL conversion is
  // invented for them.
  const rate = p.solPriceUsd ?? null;
  const isSolana = p.chainId === "solana";
  const priceSol = p.priceUsd !== null ? usdToSol(p.priceUsd, rate) : null;
  const priceLine =
    p.priceUsd === null
      ? `Price:      —`
      : !isSolana
        ? `Price:      ${fmtPrice(p.priceUsd)}`
        : rate === null
          ? `Price:      ${fmtPrice(p.priceUsd)}  (SOL UNKNOWN)`
          : `Price:      ${fmtPrice(p.priceUsd)}  (≈${fmtSolAmount(priceSol)})`;
  const solRateLine =
    !isSolana
      ? ``
      : rate !== null && rate > 0
        ? `SOL:        $${rate.toFixed(2)}  (live)`
        : `SOL:        UNKNOWN — live SOL price unavailable`;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🪙 ${p.name}  (${p.symbol})`,
    DIVIDER,
    ``,
    `📈 MARKET`,
    ``,
    priceLine,
    ...(solRateLine ? [solRateLine] : []),
    `Chain:      ${chainLabel(p.chainId)}`,
    `MCAP:       ${formatUsd(p.marketCapUsd)}`,
    `FDV:        ${formatUsd(p.fdvUsd)}${p.fdvToMcapRatio !== null ? `  (${p.fdvToMcapRatio.toFixed(1)}× MCAP)` : ""}`,
    `Liquidity:  ${formatUsd(p.liquidityUsd)}`,
    `24h Vol:    ${formatUsd(p.volumeUsd24h)}`,
    ``,
    `1h:  ${fmtChange(p.priceChangeH1)}`,
    `6h:  ${fmtChange(p.priceChangeH6)}`,
    `24h: ${fmtChange(p.priceChangeH24)}`,
    ``,
    `Buys:  ${p.buys24h}  •  Sells: ${p.sells24h}${p.buyRatioPct !== null ? `  •  ${p.buyRatioPct.toFixed(0)}% buys` : ""}`,
    `DEX:  ${p.dexId ?? "—"}  •  Age: ${age}`,
    `Mint: ${shortMint(p.mintAddress)}`,
    ``,
  ];
  // Chart Previews toggle — when OFF, the momentum/activity block is omitted.
  if (opts?.chartPreviews !== false) {
    lines.push(
      DIVIDER,
      ``,
      `📊 MOMENTUM & ACTIVITY`,
      ``,
      `1h:  ${fmtChange(p.priceChangeH1)}  •  Vol ${formatUsd(p.volumeUsdH1)}  •  ${p.buysH1 + p.sellsH1} txns`,
      `6h:  ${fmtChange(p.priceChangeH6)}  •  Vol ${formatUsd(p.volumeUsdH6)}  •  ${p.buysH6 + p.sellsH6} txns`,
      `24h: ${fmtChange(p.priceChangeH24)}  •  Vol ${formatUsd(p.volumeUsd24h)}  •  ${p.txns24h.toLocaleString()} txns`,
      ``,
      `Liquidity vs volume: ${p.liquidityVsVolumeRatio !== null ? `24h vol is ${p.liquidityVsVolumeRatio.toFixed(1)}× liquidity` : "UNKNOWN"}`,
      ``,
    );
  }
  lines.push(
    DIVIDER,
    ``,
    `🔒 SECURITY`,
    ``,
    ...(isSolana
      ? []
      : [
          `On-chain checks (mint / freeze authority, supply,`,
          `holders) are Solana-only for now — UNKNOWN here.`,
          ``,
        ]),
    `Token program: ${programLine}`,
    `Mint authority:   ${p.mintAuthority === null ? "None ✅" : p.mintAuthority === "UNKNOWN" ? "UNKNOWN ⚠️" : `${p.mintAuthority} ⚠️`}`,
    `Freeze authority: ${p.freezeAuthority === null ? "None ✅" : p.freezeAuthority === "UNKNOWN" ? "UNKNOWN ⚠️" : `${p.freezeAuthority} ⚠️`}`,
    `Supply: ${p.supply !== null ? Math.round(p.supply).toLocaleString() : "UNKNOWN"}`,
    `Largest holder:  ${p.largestHolderSharePct !== null ? `${p.largestHolderSharePct.toFixed(1)}%` : "UNKNOWN"}`,
    `Top-10 holders:  ${p.top10SharePct !== null ? `${p.top10SharePct.toFixed(1)}%` : "UNKNOWN"}`,
    `Holder count: UNKNOWN — no RPC endpoint; needs an indexer`,
    ``,
    `Token accounts are not necessarily unique holders.`,
    ``,
  );
  if (p.largestAccounts.length > 0) {
    lines.push(
      `Top holders:`,
      ...p.largestAccounts.map(
        (a) => `• ${shortMint(a.address)} — ${a.sharePct !== null ? `${a.sharePct.toFixed(1)}%` : "—"}`,
      ),
      ``,
    );
  }
  lines.push(
    DIVIDER,
    ``,
    `⭐ SCORE: ${p.score.score}/100  ${scoreStars(p.score.score)}  —  ${p.verdict} ${verdictIcon}`,
    ``,
  );
  if (p.score.factors.length > 0) {
    lines.push(`Why this score:`, ``);
    for (const f of p.score.factors) {
      lines.push(`${f.layer}. ${f.name}: ${f.detail} (${f.points}/${f.maxPoints} pts)`);
    }
  } else {
    lines.push(...p.score.reasons.map((r) => `• ${r}`));
  }
  if (p.score.warnings.length > 0) {
    lines.push(``, DIVIDER, ``, `⚠️ WARNINGS`, ``, ...p.score.warnings.map((w) => `• ${w}`));
  }
  if (!p.marketAvailable) lines.push(``, `⚠️ Market data unavailable — price / liquidity shown as —.`);
  if (!p.onChainAvailable) lines.push(`⚠️ On-chain verification unavailable — authorities shown as UNKNOWN.`);
  // Research (TTF / Phanes / Rick): deployer, honeypot/tax, fresh-wallet
  // and early-buyer signals. Only what the data supports is shown — the
  // rest is UNKNOWN with the reason, never invented.
  const chart = chartUrl(p);
  lines.push(
    ``,
    DIVIDER,
    ``,
    `🔬 RESEARCH`,
    ``,
    `Deployer: ${p.deployer ?? "UNKNOWN — DexScreener does not publish the deployer for this pair."}`,
    ...(isSolana
      ? [`Buy/sell tax: none on Solana — token taxes are an EVM-chain concept.`]
      : [
          `Buy/sell tax & honeypot: UNKNOWN — DexScreener's public API`,
          `does not provide honeypot data. Do not assume it is safe.`,
        ]),
    `Fresh wallets / early buyers / linked wallets: UNKNOWN —`,
    `Zeus has no holder-indexer data for these yet.`,
    ``,
    chart ? `📊 Chart: ${chart}` : `📊 Chart: — (no pair found)`,
  );
  lines.push(
    ``,
    DIVIDER,
    ``,
    ...(isSolana
      ? []
      : [
          `📋 SCAN-ONLY — Paper trading is Solana-only for now.`,
          `This ${chainLabel(p.chainId)} token cannot be bought in Zeus yet.`,
          ``,
        ]),
    `Score is analytical only, NOT a promise of profit.`,
    `Simulated paper trade only. No real transaction will be sent.`,
  );
  return lines.join("\n");
}
