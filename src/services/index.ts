/**
 * Business-logic services — shared by the Telegram bot and the future Mini App.
 * Telegram handlers call services; services call providers and the database.
 * Phase 2: token preview + paper trading orchestration.
 */
import type { ZeusDatabase } from "../db/index.js";
import { PaperTradingEngine } from "../trading/paperEngine.js";
import type { FundingCurrency, PaperBalance } from "../trading/paperEngine.js";
import { buildTokenPreview, type TokenPreview } from "../analysis/index.js";
import type { MarketDataProvider } from "../providers/dexscreener.js";
import type { RpcProvider } from "../providers/rpc.js";
import { isOwner } from "../developer/index.js";
import { formatPnlCard } from "./settings.js";
import type { TradingSettings, UiMode } from "../trading/settings.js";
import {
  DIVIDER,
  fmtPnlDual,
  fmtPrice,
  fmtQty,
  fmtSolAmount,
  fmtSolWithUsd,
  fmtUsdExact,
  fmtUsdWithSol,
  usdToSol,
} from "../utils/format.js";

export interface TradingDeps {
  db: ZeusDatabase;
  market: MarketDataProvider;
  rpc: RpcProvider | null;
  solPriceFallbackUsd: number;
}

export class PaperTradingService {
  private engine: PaperTradingEngine;
  private market: MarketDataProvider;
  private rpc: RpcProvider | null;
  private solFallback: number;

  constructor(deps: TradingDeps) {
    this.engine = new PaperTradingEngine(deps.db);
    this.market = deps.market;
    this.rpc = deps.rpc;
    this.solFallback = deps.solPriceFallbackUsd;
  }

  get engineInstance(): PaperTradingEngine {
    return this.engine;
  }

  /** Phase 4 Developer Mode — read the persisted per-user flag. */
  isDeveloperMode(telegramId: string): boolean {
    return this.engine.getDeveloperMode(telegramId);
  }

  /** Phase 4 Developer Mode — toggle, owner-only. A non-owner is denied
   * and the stored mode is left untouched. */
  setDeveloperMode(
    telegramId: string,
    enabled: boolean,
    ownerTelegramId: string,
  ): { allowed: boolean; enabled: boolean } {
    if (!isOwner(telegramId, ownerTelegramId)) {
      return { allowed: false, enabled: this.engine.getDeveloperMode(telegramId) };
    }
    this.engine.setDeveloperMode(telegramId, enabled);
    return { allowed: true, enabled };
  }

  /** Trojan-style Trading Settings — read the persisted per-user settings. */
  getTradingSettings(telegramId: string): TradingSettings {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.getTradingSettings(userId);
  }

  /** Persist validated trading settings (partial patch). */
  setTradingSettings(telegramId: string, patch: Partial<TradingSettings>): TradingSettings {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.setTradingSettings(userId, patch);
  }

  /** Simple vs Advanced menu mode for a user (default Simple). */
  getUiMode(telegramId: string): UiMode {
    return this.getTradingSettings(telegramId).ui_mode;
  }

  setUiMode(telegramId: string, mode: UiMode): UiMode {
    return this.setTradingSettings(telegramId, { ui_mode: mode }).ui_mode;
  }

  /** Simulated slippage actually used for a trade of this side. */
  effectiveSlippageBps(telegramId: string, side: "buy" | "sell"): number {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.effectiveSlippageBps(userId, side);
  }

  /** Live SOL price if available, otherwise the labelled fallback. */
  async getSolPrice(): Promise<{ priceUsd: number; live: boolean }> {
    try {
      const live = await this.market.getSolPriceUsd();
      if (live && live > 0) return { priceUsd: live, live: true };
    } catch {
      // fall through to fallback
    }
    return { priceUsd: this.solFallback, live: false };
  }

  /** LIVE-ONLY SOL price in USD, or null when the provider is unavailable.
   * Display only — no fallback, no hardcoded rate. Callers render the
   * converted side as UNKNOWN when this is null. Trading math still uses
   * getSolPrice() (labelled fallback) so a paper trade can be priced. */
  async getSolPriceLive(): Promise<number | null> {
    try {
      const live = await this.market.getSolPriceUsd();
      return live && live > 0 ? live : null;
    } catch {
      return null;
    }
  }

  async preview(mintAddress: string, chainId = "solana"): Promise<TokenPreview> {
    const [preview, solLive] = await Promise.all([
      buildTokenPreview(mintAddress, this.market, this.rpc, chainId),
      this.getSolPriceLive(),
    ]);
    preview.solPriceUsd = solLive;
    return preview;
  }

  /** Buy at the live preview price. Returns the engine result. Throws on invalid/insufficient/unavailable. */
  async buyForTelegram(args: {
    telegramId: string;
    username?: string | null;
    firstName?: string | null;
    mintAddress: string;
    /** Chain the preview was built on — non-Solana is rejected below. */
    chainId?: string;
    fundingCurrency: FundingCurrency;
    fundingAmount: number;
    idempotencyKey: string;
  }) {
    const preview = await this.preview(args.mintAddress, args.chainId ?? "solana");
    if (preview.chainId !== "solana") {
      throw new Error(
        `Paper trading is Solana-only for now — this ${preview.chainId} token is scan-only. You can watch it in the Scanner, but you cannot buy it in Zeus yet.`,
      );
    }
    if (preview.priceUsd === null) {
      throw new Error("Market data unavailable for this token — cannot price a paper trade. Try again later.");
    }
    const sol = await this.getSolPrice();
    const userId = this.engine.ensureUser(args.telegramId, args.username, args.firstName);
    const result = this.engine.buy({
      userId,
      mintAddress: preview.mintAddress,
      symbol: preview.symbol,
      priceUsd: preview.priceUsd,
      solPriceUsd: sol.priceUsd,
      fundingCurrency: args.fundingCurrency,
      fundingAmount: args.fundingAmount,
      idempotencyKey: args.idempotencyKey,
      // The user's buy-slippage setting caps the simulated slippage.
      // Passing it explicitly also lets the Phase 6 max-slippage cap
      // apply on top, as before.
      slippageBps: this.engine.effectiveSlippageBps(userId, "buy"),
    });
    return { preview, sol, solLive: preview.solPriceUsd ?? null, result };
  }

  async sellPositionForTelegram(args: {
    telegramId: string;
    positionId: number;
    fractionPct?: number;
    quantity?: number;
    idempotencyKey: string;
  }) {
    const userId = this.engine.ensureUser(args.telegramId);
    const pos = this.engine.getPositionById(userId, args.positionId);
    if (!pos) throw new Error("Position not found.");
    const preview = await this.preview(pos.mint_address);
    if (preview.priceUsd === null) {
      throw new Error("Market data unavailable for this token — cannot price a paper sale. Try again later.");
    }
    const sol = await this.getSolPrice();
    const result = this.engine.sell({
      userId,
      positionId: args.positionId,
      fractionPct: args.fractionPct,
      quantity: args.quantity,
      priceUsd: preview.priceUsd,
      solPriceUsd: sol.priceUsd,
      idempotencyKey: args.idempotencyKey,
      // The user's sell-slippage setting caps the simulated slippage.
      slippageBps: this.engine.effectiveSlippageBps(userId, "sell"),
    });
    return { preview, sol, solLive: preview.solPriceUsd ?? null, position: pos, result };
  }

  async portfolioForTelegram(telegramId: string) {
    const userId = this.engine.ensureUser(telegramId);
    const sol = await this.getSolPrice();
    // Fetch current prices for open positions in parallel (each fetch is
    // cached 30s by the provider) — the old sequential loop made every
    // Portfolio tap wait on every position in turn.
    const positions = this.engine.getOpenPositions(userId);
    const prices = new Map<string, number>();
    const settled = await Promise.allSettled(
      positions.map(async (p) => {
        const pair = await this.market.getPairByMint(p.mint_address);
        return { mint: p.mint_address, price: pair && pair.priceUsd > 0 ? pair.priceUsd : null };
      }),
    );
    for (const s of settled) {
      if (s.status === "fulfilled" && s.value.price !== null) {
        prices.set(s.value.mint, s.value.price);
      }
      // A failed price stays unknown — portfolio shows UNKNOWN for it.
    }
    const portfolio = this.engine.getPortfolio(userId, (mint) => prices.get(mint) ?? null, sol.priceUsd);
    const solLivePriceUsd = await this.getSolPriceLive();
    return { portfolio, sol, solLivePriceUsd };
  }

  historyForTelegram(telegramId: string, limit = 20) {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.getTradeHistory(userId, limit);
  }

  positionsForTelegram(telegramId: string) {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.getOpenPositions(userId);
  }

  /** Open positions with live current prices + live-only SOL rate, so the
   * positions screen can show value in USDT and SOL. Prices that cannot
   * be fetched stay null (shown as —), the SOL rate stays null (UNKNOWN). */
  async positionsViewForTelegram(telegramId: string) {
    const userId = this.engine.ensureUser(telegramId);
    const positions = this.engine.getOpenPositions(userId);
    const prices = new Map<string, number | null>();
    for (const p of positions) {
      try {
        const pair = await this.market.getPairByMint(p.mint_address);
        prices.set(p.mint_address, pair && pair.priceUsd > 0 ? pair.priceUsd : null);
      } catch {
        prices.set(p.mint_address, null);
      }
    }
    return { positions, prices, solLivePriceUsd: await this.getSolPriceLive() };
  }

  balanceForTelegram(telegramId: string) {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.getBalance(userId);
  }
}

export interface BuyReceiptData {
  symbol: string;
  quantity: number;
  effectivePriceUsd: number;
  fundingAmount: number;
  fundingCurrency: FundingCurrency;
  feeFunding: number;
  feeUsd: number;
  /** Net USD value received (after fee) — the amount of the buy in USDT. */
  usdValue: number;
  positionQuantity: number;
  avgEntryPriceUsd: number;
  remainingBalance: PaperBalance;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solLivePriceUsd: number | null;
  duplicate?: boolean;
}

/** Paper buy receipt — cost, fee and resulting holding in BOTH SOL and USDT,
 * whichever currency funded the buy. */
export function formatBuyReceiptText(d: BuyReceiptData): string {
  const rate = d.solLivePriceUsd;
  const costSol = d.fundingCurrency === "SOL" ? d.fundingAmount : usdToSol(d.fundingAmount, rate);
  const costLine =
    d.fundingCurrency === "SOL"
      ? `Cost:   ${fmtSolWithUsd(d.fundingAmount, rate)}`
      : `Cost:   ${fmtUsdExact(d.fundingAmount)}${costSol === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(costSol)})`}`;
  const feeLine =
    d.fundingCurrency === "SOL"
      ? `Fee:    ${fmtSolWithUsd(d.feeFunding, rate)}`
      : `Fee:    ${fmtUsdExact(d.feeUsd)}${costSol === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(d.feeUsd, rate))})`}`;
  const holdingValueUsd = d.positionQuantity * d.avgEntryPriceUsd;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `✅ PAPER BUY COMPLETE${d.duplicate ? "  •  already processed" : ""}`,
    DIVIDER,
    ``,
    `Bought: ${fmtQty(d.quantity)} ${d.symbol}`,
    `Price:  ${fmtPrice(d.effectivePriceUsd)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(d.effectivePriceUsd, rate))})`}`,
    ``,
    costLine,
    feeLine,
    `Value received: ${fmtUsdWithSol(d.usdValue, rate)}`,
    ``,
    `Holding: ${fmtQty(d.positionQuantity)} ${d.symbol}`,
    `         ${fmtUsdWithSol(holdingValueUsd, rate)}`,
    `Avg entry: ${fmtPrice(d.avgEntryPriceUsd)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(d.avgEntryPriceUsd, rate))})`}`,
    ``,
    `Balance: ${fmtSolWithUsd(d.remainingBalance.sol, rate)}`,
    `         ${fmtUsdExact(d.remainingBalance.usdt)} USDT${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(d.remainingBalance.usdt, rate))})`}`,
    rate !== null ? `SOL: $${rate.toFixed(2)} (live)` : `SOL: UNKNOWN — live SOL price unavailable`,
    ``,
    `No real transaction was sent.`,
  ];
  return lines.join("\n");
}

export interface SellReceiptData {
  symbol: string;
  quantitySold: number;
  effectivePriceUsd: number;
  proceedsFunding: number;
  fundingCurrency: FundingCurrency;
  feeFunding: number;
  feeUsd: number;
  realisedPnlUsd: number;
  remainingQuantity: number;
  closed: boolean;
  remainingBalance: PaperBalance;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solLivePriceUsd: number | null;
  duplicate?: boolean;
  /** Average entry price — needed for the PnL Card (entry vs exit). */
  entryPriceUsd?: number | null;
  /** PnL Cards toggle. When false the card block is omitted. Defaults to ON. */
  pnlCard?: boolean;
}

/** Paper sell receipt — proceeds, fee and realised PnL in BOTH SOL and USDT. */
export function formatSellReceiptText(d: SellReceiptData): string {
  const rate = d.solLivePriceUsd;
  const remainingValueUsd = d.remainingQuantity * d.effectivePriceUsd;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `✅ PAPER SELL COMPLETE${d.duplicate ? "  •  already processed" : ""}`,
    DIVIDER,
    ``,
    `Sold: ${fmtQty(d.quantitySold)} ${d.symbol}`,
    `Price: ${fmtPrice(d.effectivePriceUsd)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(d.effectivePriceUsd, rate))})`}`,
    ``,
    d.fundingCurrency === "SOL"
      ? `Received: ${fmtSolWithUsd(d.proceedsFunding, rate)}`
      : `Received: ${fmtUsdExact(d.proceedsFunding)}${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(d.proceedsFunding, rate))})`}`,
    d.fundingCurrency === "SOL"
      ? `Fee:      ${fmtSolWithUsd(d.feeFunding, rate)}`
      : `Fee:      ${fmtUsdExact(d.feeUsd)}${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(d.feeUsd, rate))})`}`,
    `Realised PnL: ${fmtPnlDual(d.realisedPnlUsd, rate)}`,
    ``,
    d.closed
      ? `Position closed.`
      : `Remaining: ${fmtQty(d.remainingQuantity)} ${d.symbol}  (${fmtUsdWithSol(remainingValueUsd, rate)})`,
    `Balance: ${fmtSolWithUsd(d.remainingBalance.sol, rate)}`,
    `         ${fmtUsdExact(d.remainingBalance.usdt)} USDT${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(d.remainingBalance.usdt, rate))})`}`,
    rate !== null ? `SOL: $${rate.toFixed(2)} (live)` : `SOL: UNKNOWN — live SOL price unavailable`,
    ``,
    `No real transaction was sent.`,
  ];
  // PnL Card — only when the toggle is ON and the entry price is known.
  if (
    d.pnlCard !== false &&
    d.entryPriceUsd !== null &&
    d.entryPriceUsd !== undefined &&
    Number.isFinite(d.entryPriceUsd) &&
    d.entryPriceUsd > 0
  ) {
    const costUsd = d.entryPriceUsd * d.quantitySold;
    const pnlPct = costUsd > 0 ? (d.realisedPnlUsd / costUsd) * 100 : null;
    lines.push(
      ``,
      DIVIDER,
      ``,
      formatPnlCard({
        symbol: d.symbol,
        entryPriceUsd: d.entryPriceUsd,
        exitPriceUsd: d.effectivePriceUsd,
        exitLabel: "Exit",
        pnlUsd: d.realisedPnlUsd,
        pnlPct,
        solLivePriceUsd: rate,
      }),
    );
  }
  return lines.join("\n");
}

export function formatPortfolioText(
  p: Awaited<ReturnType<PaperTradingService["portfolioForTelegram"]>>,
  /** PnL Cards toggle. When false the PnL Card block is omitted from each
   * position. Defaults to ON. */
  opts?: { pnlCards?: boolean },
): string {
  const pnlCards = opts?.pnlCards !== false;
  const { portfolio, sol } = p;
  // Live-only rate for display. The engine's cashUsd/totalValueUsd were
  // computed with the labelled fallback, so they are NOT shown when the
  // live rate is missing — the SOL-derived USD side is UNKNOWN instead.
  const rate =
    (p as { solLivePriceUsd?: number | null }).solLivePriceUsd ?? (sol.live ? sol.priceUsd : null);
  const cashUsdLive = rate !== null ? portfolio.balance.sol * rate + portfolio.balance.usdt : null;
  const totalUsdLive = cashUsdLive !== null ? cashUsdLive + portfolio.positionsValueUsd : null;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `💼 PORTFOLIO  —  Paper Trading`,
    DIVIDER,
    ``,
    `Cash:           ${fmtSolWithUsd(portfolio.balance.sol, rate)}`,
    `                ${fmtUsdExact(portfolio.balance.usdt)} USDT${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(portfolio.balance.usdt, rate))})`}`,
    rate !== null
      ? `Cash value:     ${fmtUsdWithSol(cashUsdLive, rate)}  (SOL $${rate.toFixed(2)} — live)`
      : `Cash value:     UNKNOWN in USDT — SOL price unavailable (USDT cash: ${fmtUsdExact(portfolio.balance.usdt)})`,
    ``,
    `Positions:      ${fmtUsdWithSol(portfolio.positionsValueUsd, rate)}`,
    totalUsdLive !== null
      ? `Total value:    ${fmtUsdWithSol(totalUsdLive, rate)}`
      : `Total value:    UNKNOWN — SOL price unavailable (positions ${fmtUsdExact(portfolio.positionsValueUsd)} + USDT cash ${fmtUsdExact(portfolio.balance.usdt)})`,
    ``,
    `Unrealised PnL: ${fmtPnlDual(portfolio.unrealisedPnlUsd, rate)}`,
    `Realised PnL:   ${fmtPnlDual(portfolio.realisedPnlUsd, rate)}`,
    ``,
  ];
  if (portfolio.positions.length === 0) {
    lines.push(DIVIDER, ``, `No open positions yet.`, ``, `Use Buy to open a paper position.`);
  } else {
    for (const pos of portfolio.positions) {
      const valueUsd = pos.currentValueUsd;
      lines.push(
        DIVIDER,
        ``,
        `${pos.symbol ?? pos.mint_address.slice(0, 8)}`,
        ``,
        `Qty:   ${fmtQty(pos.quantity)}`,
        `Entry: ${fmtPrice(pos.avg_entry_price)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(pos.avg_entry_price, rate))})`}  •  Now: ${pos.currentPriceUsd !== null ? fmtPrice(pos.currentPriceUsd) : "—"}${pos.currentPriceUsd !== null && rate !== null ? `  (≈${fmtSolAmount(usdToSol(pos.currentPriceUsd, rate))})` : pos.currentPriceUsd !== null ? "  (SOL UNKNOWN)" : ""}`,
        `Value: ${valueUsd !== null ? fmtUsdWithSol(valueUsd, rate) : "—"}`,
        `PnL:   ${fmtPnlDual(pos.unrealisedPnlUsd, rate)}${pos.pnlPct !== null ? `  (${pos.pnlPct >= 0 ? "+" : ""}${pos.pnlPct.toFixed(1)}%)` : ""}`,
        ``,
      );
      // PnL Card — entry vs current price, PnL in SOL and USDT, PnL %.
      if (pnlCards && pos.currentPriceUsd !== null && pos.unrealisedPnlUsd !== null) {
        lines.push(
          formatPnlCard({
            symbol: pos.symbol ?? pos.mint_address.slice(0, 8),
            entryPriceUsd: pos.avg_entry_price,
            exitPriceUsd: pos.currentPriceUsd,
            exitLabel: "Now",
            pnlUsd: pos.unrealisedPnlUsd,
            pnlPct: pos.pnlPct,
            solLivePriceUsd: rate,
          }),
          ``,
        );
      }
    }
  }
  lines.push(DIVIDER, ``, `Simulated only — no real money, no real transactions.`);
  return lines.join("\n");
}

export interface PositionsView {
  positions: Awaited<ReturnType<PaperTradingService["positionsForTelegram"]>>;
  /** Live current price per mint (null = unavailable, shown as —). */
  prices?: Map<string, number | null>;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solPriceUsd?: number | null;
}

export function formatPositionsText(
  positions: Awaited<ReturnType<PaperTradingService["positionsForTelegram"]>>,
  view?: PositionsView,
): string {
  const rate = view?.solPriceUsd ?? null;
  const lines = [`⚡ ZEUS TERMINAL`, `📂 OPEN POSITIONS  —  Paper`, DIVIDER, ``];
  if (positions.length === 0) {
    lines.push(`No open positions yet.`, ``, `Use Buy to open a paper position.`);
  } else {
    for (const pos of positions) {
      const now = view?.prices?.get(pos.mint_address) ?? null;
      const valueUsd = now !== null ? pos.quantity * now : null;
      lines.push(
        `${pos.symbol ?? pos.mint_address.slice(0, 8)}`,
        ``,
        `Qty:   ${fmtQty(pos.quantity)}`,
        `Entry: ${fmtPrice(pos.avg_entry_price)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(pos.avg_entry_price, rate))})`}  (${pos.funding_currency})`,
        `Now:   ${now !== null ? fmtPrice(now) : "—"}${now !== null && rate !== null ? `  (≈${fmtSolAmount(usdToSol(now, rate))})` : now !== null ? "  (SOL UNKNOWN)" : ""}`,
        `Value: ${valueUsd !== null ? fmtUsdWithSol(valueUsd, rate) : "—"}`,
        ``,
        DIVIDER,
        ``,
      );
    }
    lines.push(`Tap a position below to sell it.`);
  }
  return lines.join("\n");
}

export function formatHistoryText(
  trades: Awaited<ReturnType<PaperTradingService["historyForTelegram"]>>,
  /** Live-only SOL rate for the "other currency" equivalents (labelled as
   * at the current rate). Null → the converted side is UNKNOWN. */
  solPriceUsd?: number | null,
): string {
  const rate = solPriceUsd ?? null;
  const lines = [`⚡ ZEUS TERMINAL`, `📜 TRADE HISTORY  —  Paper`, DIVIDER, ``];
  if (trades.length === 0) {
    lines.push(`No trades yet.`, ``, `Use Buy to make your first paper trade.`);
  } else {
    for (const t of trades) {
      const amountLine =
        t.funding_currency === "SOL"
          ? `Amount: ${fmtSolWithUsd(t.amount, rate)}  •  Fee: ${fmtSolWithUsd(t.fee, rate)}`
          : `Amount: ${fmtUsdExact(t.amount)}${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(t.amount, rate))})`}  •  Fee: ${fmtUsdExact(t.fee)}${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(t.fee, rate))})`}`;
      lines.push(
        `${t.side.toUpperCase()}  ${fmtQty(t.quantity)}  @ ${fmtPrice(t.price)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(t.price, rate))})`}`,
        ``,
        amountLine + (t.side === "sell" ? `  •  PnL: ${fmtPnlDual(t.realised_pnl_usd, rate)}` : ""),
        ``,
        DIVIDER,
        ``,
      );
    }
    lines.push(
      `Latest ${trades.length} trades.`,
      rate !== null ? `SOL: $${rate.toFixed(2)} (live) — equivalents at the current SOL price.` : `SOL: UNKNOWN — equivalents unavailable.`,
    );
  }
  return lines.join("\n");
}
