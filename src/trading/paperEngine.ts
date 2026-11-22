/**
 * Paper Trading engine — Phase 2 (Zeus).
 * Virtual balances only. Simulated trades only.
 * Must NEVER execute a real blockchain transaction.
 * All balance + position writes are atomic DB transactions,
 * with idempotency_key to prevent duplicate trades from double-taps.
 */
import type { ZeusDatabase } from "../db/index.js";
import {
  checkBuyLimits,
  DEFAULT_RISK_SETTINGS,
  triggerPriceFor,
  validatePositionRiskInput,
  validateRiskSettings,
  type PositionRiskInput,
  type PositionRiskRule,
  type RiskSettings,
} from "./risk.js";
import {
  DEFAULT_TRADING_SETTINGS,
  effectiveSlippageBps,
  normalizeTradingSettingsPatch,
  type TradingSettings,
  type UiMode,
} from "./settings.js";

export const DEFAULT_PAPER_SOL = 10;
export const DEFAULT_PAPER_USDT = 1000;

export type FundingCurrency = "SOL" | "USDT";

export interface PaperBalance {
  sol: number;
  usdt: number;
}

export function defaultPaperBalance(): PaperBalance {
  return { sol: DEFAULT_PAPER_SOL, usdt: DEFAULT_PAPER_USDT };
}

export class InsufficientBalanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientBalanceError";
  }
}
export class InvalidTradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTradeError";
  }
}
export class DuplicateTradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicateTradeError";
  }
}
export class PositionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PositionNotFoundError";
  }
}

// --- Pure calculation helpers (unit-testable, no DB) ---

export function fundingToUsd(amountFunding: number, currency: FundingCurrency, solPriceUsd: number): number {
  return currency === "SOL" ? amountFunding * solPriceUsd : amountFunding;
}
export function usdToFunding(usd: number, currency: FundingCurrency, solPriceUsd: number): number {
  return currency === "SOL" ? usd / solPriceUsd : usd;
}
export function calcBuyQuantity(opts: {
  fundingAmount: number;
  currency: FundingCurrency;
  priceUsd: number;
  solPriceUsd: number;
  feeBps: number;
  slippageBps: number;
}): { quantity: number; effectivePriceUsd: number; feeFunding: number; feeUsd: number; netUsd: number } {
  const feeFunding = (opts.fundingAmount * opts.feeBps) / 10_000;
  const netFunding = opts.fundingAmount - feeFunding;
  const netUsd = fundingToUsd(netFunding, opts.currency, opts.solPriceUsd);
  const effectivePriceUsd = opts.priceUsd * (1 + opts.slippageBps / 10_000);
  const quantity = effectivePriceUsd > 0 ? netUsd / effectivePriceUsd : 0;
  return {
    quantity,
    effectivePriceUsd,
    feeFunding,
    feeUsd: fundingToUsd(feeFunding, opts.currency, opts.solPriceUsd),
    netUsd,
  };
}
export function calcSellProceeds(opts: {
  quantity: number;
  priceUsd: number;
  currency: FundingCurrency;
  solPriceUsd: number;
  feeBps: number;
  slippageBps: number;
}): { effectivePriceUsd: number; grossUsd: number; feeUsd: number; netUsd: number; proceedsFunding: number; feeFunding: number } {
  const effectivePriceUsd = opts.priceUsd * (1 - opts.slippageBps / 10_000);
  const grossUsd = opts.quantity * effectivePriceUsd;
  const feeUsd = (grossUsd * opts.feeBps) / 10_000;
  const netUsd = grossUsd - feeUsd;
  return {
    effectivePriceUsd,
    grossUsd,
    feeUsd,
    netUsd,
    proceedsFunding: usdToFunding(netUsd, opts.currency, opts.solPriceUsd),
    feeFunding: usdToFunding(feeUsd, opts.currency, opts.solPriceUsd),
  };
}
export function calcRealisedPnlUsd(args: { quantity: number; entryPriceUsd: number; exitPriceUsd: number; feeUsd: number }): number {
  return args.quantity * (args.exitPriceUsd - args.entryPriceUsd) - args.feeUsd;
}
export function calcUnrealisedPnlUsd(args: { quantity: number; entryPriceUsd: number; currentPriceUsd: number }): number {
  return args.quantity * (args.currentPriceUsd - args.entryPriceUsd);
}

// --- Row types ---

export interface PositionRow {
  id: number;
  user_id: number;
  mint_address: string;
  symbol: string | null;
  quantity: number;
  avg_entry_price: number;
  funding_currency: FundingCurrency;
  status: "open" | "closed";
  realised_pnl_usd: number;
  created_at: string;
  updated_at: string;
}
export interface TradeRow {
  id: number;
  user_id: number;
  position_id: number | null;
  mint_address: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  amount: number;
  fee: number;
  funding_currency: FundingCurrency;
  status: string;
  idempotency_key: string;
  realised_pnl_usd: number;
  usd_value: number | null;
  created_at: string;
}
export interface BuyInput {
  userId: number;
  mintAddress: string;
  symbol: string;
  priceUsd: number;
  solPriceUsd: number;
  fundingCurrency: FundingCurrency;
  fundingAmount: number;
  idempotencyKey: string;
  feeBps?: number;
  slippageBps?: number;
  /** Phase 6 — optional risk rules attached to the resulting position. */
  risk?: PositionRiskInput;
  /** Auto Trading Agent — 'agent' marks trades the agent made so its
   * PnL can be tallied honestly. Defaults to 'manual'. */
  source?: "manual" | "agent";
}
export interface BuyResult {
  tradeId: number;
  positionId: number;
  quantity: number;
  effectivePriceUsd: number;
  feeFunding: number;
  feeUsd: number;
  usdValue: number;
  fundingAmount: number;
  fundingCurrency: FundingCurrency;
  remainingBalance: PaperBalance;
  positionQuantity: number;
  avgEntryPriceUsd: number;
  duplicate: boolean;
}
export interface SellInput {
  userId: number;
  positionId: number;
  /** Exact token quantity to sell. If omitted, fractionPct is used. */
  quantity?: number;
  /** 0 < fractionPct <= 100 — sell that % of the position. */
  fractionPct?: number;
  priceUsd: number;
  solPriceUsd: number;
  idempotencyKey: string;
  feeBps?: number;
  slippageBps?: number;
}
export interface SellResult {
  tradeId: number;
  positionId: number;
  quantitySold: number;
  effectivePriceUsd: number;
  proceedsFunding: number;
  feeFunding: number;
  feeUsd: number;
  realisedPnlUsd: number;
  remainingQuantity: number;
  closed: boolean;
  remainingBalance: PaperBalance;
  duplicate: boolean;
}
export interface PositionView extends PositionRow {
  currentPriceUsd: number | null;
  currentValueUsd: number | null;
  unrealisedPnlUsd: number | null;
  pnlPct: number | null;
}
export interface PortfolioView {
  balance: PaperBalance;
  solPriceUsd: number;
  cashUsd: number;
  positions: PositionView[];
  positionsValueUsd: number;
  totalValueUsd: number;
  unrealisedPnlUsd: number;
  realisedPnlUsd: number;
}

export interface PaperEngineOptions {
  defaultSol?: number;
  defaultUsdt?: number;
  feeBps?: number;
  slippageBps?: number;
}

export class PaperTradingEngine {
  private db: ZeusDatabase;
  private defaultSol: number;
  private defaultUsdt: number;
  private feeBps: number;
  private slippageBps: number;

  constructor(db: ZeusDatabase, opts: PaperEngineOptions = {}) {
    this.db = db;
    this.defaultSol = opts.defaultSol ?? DEFAULT_PAPER_SOL;
    this.defaultUsdt = opts.defaultUsdt ?? DEFAULT_PAPER_USDT;
    this.feeBps = opts.feeBps ?? 30;
    this.slippageBps = opts.slippageBps ?? 50;
  }

  /** Get or create a user by Telegram id, with default paper balances. Returns internal user id. */
  ensureUser(telegramId: string, username?: string | null, firstName?: string | null): number {
    const run = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT id FROM users WHERE telegram_id = ?")
        .get(telegramId) as { id: number } | undefined;
      if (existing) return existing.id;
      const info = this.db
        .prepare("INSERT INTO users (telegram_id, username, first_name, mode) VALUES (?, ?, ?, 'paper')")
        .run(telegramId, username ?? null, firstName ?? null);
      const userId = Number(info.lastInsertRowid);
      this.db
        .prepare("INSERT INTO paper_balances (user_id, sol_balance, usdt_balance) VALUES (?, ?, ?)")
        .run(userId, this.defaultSol, this.defaultUsdt);
      return userId;
    });
    return run();
  }

  /** Developer Mode flag for a user (Phase 4). No row yet = Standard (false). */
  getDeveloperMode(telegramId: string): boolean {
    const row = this.db
      .prepare("SELECT developer_mode FROM users WHERE telegram_id = ?")
      .get(telegramId) as { developer_mode: number } | undefined;
    return row ? row.developer_mode === 1 : false;
  }

  /** Persist a Developer Mode change. Caller must check ownership first —
   * the engine stores whatever it is told; authorization lives in the service. */
  setDeveloperMode(telegramId: string, enabled: boolean): void {
    this.ensureUser(telegramId);
    this.db
      .prepare("UPDATE users SET developer_mode = ?, updated_at = datetime('now') WHERE telegram_id = ?")
      .run(enabled ? 1 : 0, telegramId);
  }

  // --- Trojan-style Trading Settings -------------------------------------

  private tradingSettingsFromRow(row: Record<string, unknown>): TradingSettings {
    return {
      speed: row.speed as TradingSettings["speed"],
      priority_fee_sol: Number(row.priority_fee_sol),
      tip_sol: Number(row.tip_sol),
      default_buy_amount_sol: Number(row.default_buy_amount_sol),
      buy_slippage_bps: Number(row.buy_slippage_bps),
      sell_slippage_bps: Number(row.sell_slippage_bps),
      confirm_trades: Number(row.confirm_trades) === 1,
      pnl_cards: Number(row.pnl_cards) === 1,
      chart_previews: Number(row.chart_previews) === 1,
      sell_protection: Number(row.sell_protection) === 1,
      mev_protect: Number(row.mev_protect) === 1,
      auto_buy: Number(row.auto_buy) === 1,
      auto_sell: Number(row.auto_sell) === 1,
      ui_mode: row.ui_mode as UiMode,
    };
  }

  /** Per-user trading settings. No row yet = defaults (upserted on first read). */
  getTradingSettings(userId: number): TradingSettings {
    const row = this.db.prepare("SELECT * FROM trading_settings WHERE user_id = ?").get(userId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      const d = DEFAULT_TRADING_SETTINGS;
      this.db
        .prepare(
          `INSERT INTO trading_settings
           (user_id, speed, priority_fee_sol, tip_sol, default_buy_amount_sol,
            buy_slippage_bps, sell_slippage_bps, confirm_trades, pnl_cards,
            chart_previews, sell_protection, mev_protect, auto_buy, auto_sell, ui_mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          d.speed,
          d.priority_fee_sol,
          d.tip_sol,
          d.default_buy_amount_sol,
          d.buy_slippage_bps,
          d.sell_slippage_bps,
          d.confirm_trades ? 1 : 0,
          d.pnl_cards ? 1 : 0,
          d.chart_previews ? 1 : 0,
          d.sell_protection ? 1 : 0,
          d.mev_protect ? 1 : 0,
          d.auto_buy ? 1 : 0,
          d.auto_sell ? 1 : 0,
          d.ui_mode,
        );
      return { ...DEFAULT_TRADING_SETTINGS };
    }
    return this.tradingSettingsFromRow(row);
  }

  /** Persist validated trading settings (partial patch — only given fields
   * change). Changing speed also moves the priority fee to that speed's
   * simulated preset, unless the patch sets the fee explicitly. */
  setTradingSettings(userId: number, patch: Partial<TradingSettings>): TradingSettings {
    const normalized = normalizeTradingSettingsPatch(patch);
    this.getTradingSettings(userId); // ensure the row exists
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(normalized)) {
      if (value === undefined) continue;
      fields.push(`${key} = ?`);
      values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    }
    if (fields.length > 0) {
      this.db
        .prepare(`UPDATE trading_settings SET ${fields.join(", ")}, updated_at = datetime('now') WHERE user_id = ?`)
        .run(...values, userId);
    }
    return this.getTradingSettings(userId);
  }

  /** Simulated slippage actually used for a trade: the user's buy/sell
   * slippage setting caps the engine default. */
  effectiveSlippageBps(userId: number, side: "buy" | "sell"): number {
    return effectiveSlippageBps(this.getTradingSettings(userId), side, this.slippageBps);
  }

  // --- Phase 6 — Risk Management ---------------------------------------

  /** Per-user account limits. No row yet = defaults (upserted on first read). */
  getRiskSettings(userId: number): RiskSettings {
    const row = this.db.prepare("SELECT * FROM risk_settings WHERE user_id = ?").get(userId) as
      | (RiskSettings & { user_id: number })
      | undefined;
    if (!row) {
      const d = DEFAULT_RISK_SETTINGS;
      this.db
        .prepare(
          "INSERT INTO risk_settings (user_id, max_position_size_usd, max_open_positions, max_exposure_pct, daily_loss_limit_usd, per_trade_risk_usd, max_slippage_bps, max_fee_bps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          userId,
          d.max_position_size_usd,
          d.max_open_positions,
          d.max_exposure_pct,
          d.daily_loss_limit_usd,
          d.per_trade_risk_usd,
          d.max_slippage_bps,
          d.max_fee_bps,
        );
      return { ...DEFAULT_RISK_SETTINGS };
    }
    return {
      max_position_size_usd: row.max_position_size_usd,
      max_open_positions: row.max_open_positions,
      max_exposure_pct: row.max_exposure_pct,
      daily_loss_limit_usd: row.daily_loss_limit_usd,
      per_trade_risk_usd: row.per_trade_risk_usd,
      max_slippage_bps: row.max_slippage_bps,
      max_fee_bps: row.max_fee_bps,
    };
  }

  /** Persist validated account limits (partial patch — only given fields change). */
  setRiskSettings(userId: number, patch: Partial<RiskSettings>): RiskSettings {
    validateRiskSettings(patch);
    this.getRiskSettings(userId); // ensure the row exists
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      fields.push(`${key} = ?`);
      values.push(value);
    }
    if (fields.length > 0) {
      this.db
        .prepare(`UPDATE risk_settings SET ${fields.join(", ")}, updated_at = datetime('now') WHERE user_id = ?`)
        .run(...values, userId);
    }
    return this.getRiskSettings(userId);
  }

  /** Realised PnL (USD) from sells so far today, UTC. Negative = a loss day. */
  getRealisedPnlTodayUsd(userId: number): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(realised_pnl_usd), 0) AS total FROM trades WHERE user_id = ? AND side = 'sell' AND date(created_at) = date('now')",
      )
      .get(userId) as { total: number };
    return row.total;
  }

  /** The active (or triggered) risk rule set for one position, if any. */
  getPositionRiskRule(positionId: number): PositionRiskRule | null {
    const row = this.db
      .prepare("SELECT * FROM position_risk_rules WHERE position_id = ?")
      .get(positionId) as PositionRiskRule | undefined;
    return row ?? null;
  }

  /** Set (or replace) the risk rules for an open position. Pass null/empty
   * fields to turn a rule off; setting every rule off deletes the row.
   * Returns the stored rule, or null when all rules were cleared. */
  setPositionRiskRule(userId: number, positionId: number, input: PositionRiskInput): PositionRiskRule | null {
    validatePositionRiskInput(input);
    const pos = this.getPositionById(userId, positionId);
    if (!pos) throw new PositionNotFoundError("Position not found.");
    if (pos.status !== "open") throw new InvalidTradeError("Position is already closed.");
    const entry = pos.avg_entry_price;
    const sl = input.stopLossPct ?? null;
    const tp = input.takeProfitPct ?? null;
    const trail = input.trailingStopPct ?? null;
    const sellPct = input.takeProfitSellPct ?? 100;
    if (sl === null && tp === null && trail === null) {
      this.db.prepare("DELETE FROM position_risk_rules WHERE position_id = ?").run(positionId);
      return null;
    }
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO position_risk_rules
           (position_id, user_id, stop_loss_pct, stop_loss_price, take_profit_pct, take_profit_price,
            take_profit_sell_pct, trailing_stop_pct, trailing_high_price_usd, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
           ON CONFLICT(position_id) DO UPDATE SET
             stop_loss_pct = excluded.stop_loss_pct,
             stop_loss_price = excluded.stop_loss_price,
             take_profit_pct = excluded.take_profit_pct,
             take_profit_price = excluded.take_profit_price,
             take_profit_sell_pct = excluded.take_profit_sell_pct,
             trailing_stop_pct = excluded.trailing_stop_pct,
             trailing_high_price_usd = excluded.trailing_high_price_usd,
             status = 'active', triggered_reason = NULL, triggered_price_usd = NULL,
             triggered_at = NULL, updated_at = datetime('now')`,
        )
        .run(
          positionId,
          userId,
          sl,
          sl !== null ? triggerPriceFor(entry, sl, "down") : null,
          tp,
          tp !== null ? triggerPriceFor(entry, tp, "up") : null,
          sellPct,
          trail,
          trail !== null ? entry : null,
        );
      return this.getPositionRiskRule(positionId);
    });
    return run();
  }

  /** Mark a rule as fired (or back to active if its sell failed). */
  setRuleStatus(
    ruleId: number,
    status: "active" | "triggered" | "cancelled",
    opts?: { reason?: string; priceUsd?: number },
  ): void {
    this.db
      .prepare(
        `UPDATE position_risk_rules SET status = ?, triggered_reason = ?, triggered_price_usd = ?,
         triggered_at = CASE WHEN ? = 'triggered' THEN datetime('now') ELSE NULL END,
         updated_at = datetime('now') WHERE id = ?`,
      )
      .run(
        status,
        opts?.reason ?? null,
        opts?.priceUsd ?? null,
        status,
        ruleId,
      );
  }

  /** Ratchet a trailing stop's high-water mark up (never down). */
  updateTrailingHigh(ruleId: number, highPriceUsd: number): void {
    this.db
      .prepare(
        "UPDATE position_risk_rules SET trailing_high_price_usd = ?, updated_at = datetime('now') WHERE id = ? AND (trailing_high_price_usd IS NULL OR trailing_high_price_usd < ?)",
      )
      .run(highPriceUsd, ruleId, highPriceUsd);
  }

  /** Every open position that has an ACTIVE risk rule, with its owner. */
  getActiveRiskRules(): (PositionRiskRule & { telegram_id: string; symbol: string | null; entry_price_usd: number; mint_address: string })[] {
    return this.db
      .prepare(
        `SELECT r.*, u.telegram_id, p.symbol, p.avg_entry_price AS entry_price_usd, p.mint_address
         FROM position_risk_rules r
         JOIN positions p ON p.id = r.position_id
         JOIN users u ON u.id = r.user_id
         WHERE r.status = 'active' AND p.status = 'open'
         ORDER BY r.id ASC`,
      )
      .all() as (PositionRiskRule & { telegram_id: string; symbol: string | null; entry_price_usd: number; mint_address: string })[];
  }

  getBalance(userId: number): PaperBalance {
    const row = this.db
      .prepare("SELECT sol_balance, usdt_balance FROM paper_balances WHERE user_id = ?")
      .get(userId) as { sol_balance: number; usdt_balance: number } | undefined;
    if (!row) throw new InvalidTradeError("Paper balance not found for this user.");
    return { sol: row.sol_balance, usdt: row.usdt_balance };
  }

  resetBalance(userId: number): PaperBalance {
    this.db
      .prepare("UPDATE paper_balances SET sol_balance = ?, usdt_balance = ?, updated_at = datetime('now') WHERE user_id = ?")
      .run(this.defaultSol, this.defaultUsdt, userId);
    return this.getBalance(userId);
  }

  getOpenPositions(userId: number): PositionRow[] {
    return this.db
      .prepare("SELECT * FROM positions WHERE user_id = ? AND status = 'open' ORDER BY created_at DESC")
      .all(userId) as PositionRow[];
  }

  getPositionById(userId: number, positionId: number): PositionRow | null {
    const row = this.db
      .prepare("SELECT * FROM positions WHERE id = ? AND user_id = ?")
      .get(positionId, userId) as PositionRow | undefined;
    return row ?? null;
  }

  getTradeHistory(userId: number, limit = 20): TradeRow[] {
    return this.db
      .prepare("SELECT * FROM trades WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(userId, limit) as TradeRow[];
  }

  buy(input: BuyInput): BuyResult {
    if (!input.idempotencyKey) throw new InvalidTradeError("Missing idempotency key.");
    if (!(input.fundingAmount > 0)) throw new InvalidTradeError("Amount must be greater than 0.");
    if (!(input.priceUsd > 0)) throw new InvalidTradeError("Price must be greater than 0 — market data unavailable.");
    if (!(input.solPriceUsd > 0)) throw new InvalidTradeError("SOL price must be greater than 0.");
    const feeBps = input.feeBps ?? this.feeBps;
    const slippageBps = input.slippageBps ?? this.slippageBps;

    const run = this.db.transaction((): BuyResult => {
      // Idempotency: a repeated tap with the same key returns the original trade, no duplicate.
      const existing = this.db
        .prepare("SELECT * FROM trades WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as TradeRow | undefined;
      if (existing) {
        if (existing.side !== "buy" || existing.user_id !== input.userId) {
          throw new DuplicateTradeError("This idempotency key was already used for a different trade.");
        }
        const pos = existing.position_id
          ? (this.db.prepare("SELECT * FROM positions WHERE id = ?").get(existing.position_id) as PositionRow | undefined)
          : undefined;
        return {
          tradeId: existing.id,
          positionId: existing.position_id ?? 0,
          quantity: existing.quantity,
          effectivePriceUsd: existing.price,
          feeFunding: existing.fee,
          feeUsd: 0,
          usdValue: existing.usd_value ?? 0,
          fundingAmount: existing.amount,
          fundingCurrency: existing.funding_currency,
          remainingBalance: this.getBalance(input.userId),
          positionQuantity: pos?.quantity ?? existing.quantity,
          avgEntryPriceUsd: pos?.avg_entry_price ?? existing.price,
          duplicate: true,
        };
      }

      const balance = this.getBalance(input.userId);
      const available = input.fundingCurrency === "SOL" ? balance.sol : balance.usdt;
      if (input.fundingAmount > available) {
        throw new InsufficientBalanceError(
          `Insufficient ${input.fundingCurrency} balance. Available: ${available.toFixed(4)} ${input.fundingCurrency}, requested: ${input.fundingAmount.toFixed(4)}.`,
        );
      }

      // Phase 6 — account limits, enforced BEFORE any money moves.
      const settings = this.getRiskSettings(input.userId);
      const amountUsd = fundingToUsd(input.fundingAmount, input.fundingCurrency, input.solPriceUsd);
      const stopPct = input.risk?.stopLossPct ?? null;
      const riskUsd = stopPct !== null ? amountUsd * (stopPct / 100) : amountUsd;
      const openPositions = this.getOpenPositions(input.userId);
      const addsToExisting = openPositions.some(
        (p) => p.mint_address === input.mintAddress && p.funding_currency === input.fundingCurrency,
      );
      const positionsCostUsd = openPositions.reduce((sum, p) => sum + p.quantity * p.avg_entry_price, 0);
      const cashUsd = fundingToUsd(balance.sol, "SOL", input.solPriceUsd) + balance.usdt;
      const totalUsd = cashUsd + positionsCostUsd;
      // Fee/slippage caps apply only to EXPLICITLY requested values: the
      // engine's own configured defaults are the platform's simulated
      // costs, not a user request. Pass 0 when the caller did not ask.
      checkBuyLimits({
        settings,
        amountUsd,
        riskUsd,
        openPositionCount: openPositions.length,
        addsToExistingPosition: addsToExisting,
        exposureAfterPct: totalUsd > 0 ? ((positionsCostUsd + amountUsd) / totalUsd) * 100 : 100,
        realisedPnlTodayUsd: this.getRealisedPnlTodayUsd(input.userId),
        feeBps: input.feeBps ?? 0,
        slippageBps: input.slippageBps ?? 0,
      });

      const calc = calcBuyQuantity({
        fundingAmount: input.fundingAmount,
        currency: input.fundingCurrency,
        priceUsd: input.priceUsd,
        solPriceUsd: input.solPriceUsd,
        feeBps,
        slippageBps,
      });
      if (!(calc.quantity > 0)) throw new InvalidTradeError("Calculated quantity is zero — amount too small for this price.");

      // Debit balance.
      const newSol = input.fundingCurrency === "SOL" ? balance.sol - input.fundingAmount : balance.sol;
      const newUsdt = input.fundingCurrency === "USDT" ? balance.usdt - input.fundingAmount : balance.usdt;
      this.db
        .prepare("UPDATE paper_balances SET sol_balance = ?, usdt_balance = ?, updated_at = datetime('now') WHERE user_id = ?")
        .run(newSol, newUsdt, input.userId);

      // Upsert open position (one per user + mint + funding currency).
      const existingPos = this.db
        .prepare("SELECT * FROM positions WHERE user_id = ? AND mint_address = ? AND funding_currency = ? AND status = 'open'")
        .get(input.userId, input.mintAddress, input.fundingCurrency) as PositionRow | undefined;
      let positionId: number;
      let positionQuantity: number;
      let avgEntry: number;
      if (existingPos) {
        positionQuantity = existingPos.quantity + calc.quantity;
        avgEntry =
          (existingPos.quantity * existingPos.avg_entry_price + calc.quantity * calc.effectivePriceUsd) /
          positionQuantity;
        this.db
          .prepare("UPDATE positions SET quantity = ?, avg_entry_price = ?, updated_at = datetime('now') WHERE id = ?")
          .run(positionQuantity, avgEntry, existingPos.id);
        positionId = existingPos.id;
      } else {
        const info = this.db
          .prepare(
            "INSERT INTO positions (user_id, mint_address, symbol, quantity, avg_entry_price, funding_currency, status) VALUES (?, ?, ?, ?, ?, ?, 'open')",
          )
          .run(input.userId, input.mintAddress, input.symbol, calc.quantity, calc.effectivePriceUsd, input.fundingCurrency);
        positionId = Number(info.lastInsertRowid);
        positionQuantity = calc.quantity;
        avgEntry = calc.effectivePriceUsd;
      }

      const trade = this.db
        .prepare(
          "INSERT INTO trades (user_id, position_id, mint_address, side, quantity, price, amount, fee, funding_currency, status, idempotency_key, realised_pnl_usd, usd_value, source) VALUES (?, ?, ?, 'buy', ?, ?, ?, ?, ?, 'completed', ?, 0, ?, ?)",
        )
        .run(
          input.userId,
          positionId,
          input.mintAddress,
          calc.quantity,
          calc.effectivePriceUsd,
          input.fundingAmount,
          calc.feeFunding,
          input.fundingCurrency,
          input.idempotencyKey,
          calc.netUsd,
          input.source ?? "manual",
        );

      // Phase 6 — attach risk rules to the position, atomically with the buy.
      if (input.risk) {
        validatePositionRiskInput(input.risk);
        const sl = input.risk.stopLossPct ?? null;
        const tp = input.risk.takeProfitPct ?? null;
        const trail = input.risk.trailingStopPct ?? null;
        if (sl !== null || tp !== null || trail !== null) {
          this.db
            .prepare(
              `INSERT INTO position_risk_rules
               (position_id, user_id, stop_loss_pct, stop_loss_price, take_profit_pct, take_profit_price,
                take_profit_sell_pct, trailing_stop_pct, trailing_high_price_usd, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
               ON CONFLICT(position_id) DO UPDATE SET
                 stop_loss_pct = excluded.stop_loss_pct,
                 stop_loss_price = excluded.stop_loss_price,
                 take_profit_pct = excluded.take_profit_pct,
                 take_profit_price = excluded.take_profit_price,
                 take_profit_sell_pct = excluded.take_profit_sell_pct,
                 trailing_stop_pct = excluded.trailing_stop_pct,
                 trailing_high_price_usd = excluded.trailing_high_price_usd,
                 status = 'active', triggered_reason = NULL, triggered_price_usd = NULL,
                 triggered_at = NULL, updated_at = datetime('now')`,
            )
            .run(
              positionId,
              input.userId,
              sl,
              sl !== null ? triggerPriceFor(avgEntry, sl, "down") : null,
              tp,
              tp !== null ? triggerPriceFor(avgEntry, tp, "up") : null,
              input.risk.takeProfitSellPct ?? 100,
              trail,
              trail !== null ? avgEntry : null,
            );
        }
      }

      return {
        tradeId: Number(trade.lastInsertRowid),
        positionId,
        quantity: calc.quantity,
        effectivePriceUsd: calc.effectivePriceUsd,
        feeFunding: calc.feeFunding,
        feeUsd: calc.feeUsd,
        usdValue: calc.netUsd,
        fundingAmount: input.fundingAmount,
        fundingCurrency: input.fundingCurrency,
        remainingBalance: { sol: newSol, usdt: newUsdt },
        positionQuantity,
        avgEntryPriceUsd: avgEntry,
        duplicate: false,
      };
    });
    return run();
  }

  sell(input: SellInput): SellResult {
    if (!input.idempotencyKey) throw new InvalidTradeError("Missing idempotency key.");
    if (!(input.priceUsd > 0)) throw new InvalidTradeError("Price must be greater than 0 — market data unavailable.");
    if (!(input.solPriceUsd > 0)) throw new InvalidTradeError("SOL price must be greater than 0.");
    const feeBps = input.feeBps ?? this.feeBps;
    const slippageBps = input.slippageBps ?? this.slippageBps;

    // Phase 6 — a sell above the user's fee/slippage caps is rejected.
    // Caps apply only to explicitly requested values (see buy()).
    const sellSettings = this.getRiskSettings(input.userId);
    checkBuyLimits({
      settings: sellSettings,
      amountUsd: 0,
      riskUsd: 0,
      openPositionCount: 0,
      addsToExistingPosition: true,
      exposureAfterPct: 0,
      realisedPnlTodayUsd: 0,
      feeBps: input.feeBps ?? 0,
      slippageBps: input.slippageBps ?? 0,
    });

    const run = this.db.transaction((): SellResult => {
      const existing = this.db
        .prepare("SELECT * FROM trades WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as TradeRow | undefined;
      if (existing) {
        if (existing.side !== "sell" || existing.user_id !== input.userId) {
          throw new DuplicateTradeError("This idempotency key was already used for a different trade.");
        }
        const pos = existing.position_id
          ? (this.db.prepare("SELECT * FROM positions WHERE id = ?").get(existing.position_id) as PositionRow | undefined)
          : undefined;
        return {
          tradeId: existing.id,
          positionId: existing.position_id ?? 0,
          quantitySold: existing.quantity,
          effectivePriceUsd: existing.price,
          proceedsFunding: existing.amount,
          feeFunding: existing.fee,
          feeUsd: 0,
          realisedPnlUsd: existing.realised_pnl_usd,
          remainingQuantity: pos?.quantity ?? 0,
          closed: pos?.status === "closed",
          remainingBalance: this.getBalance(input.userId),
          duplicate: true,
        };
      }

      const pos = this.getPositionById(input.userId, input.positionId);
      if (!pos) throw new PositionNotFoundError("Position not found.");
      if (pos.status !== "open") throw new InvalidTradeError("Position is already closed.");
      if (!(pos.quantity > 0)) throw new InvalidTradeError("Position has no remaining quantity.");

      let qtyToSell: number;
      if (input.quantity !== undefined) {
        qtyToSell = input.quantity;
      } else if (input.fractionPct !== undefined) {
        if (!(input.fractionPct > 0 && input.fractionPct <= 100)) {
          throw new InvalidTradeError("Sell fraction must be between 0 and 100%.");
        }
        qtyToSell = (pos.quantity * input.fractionPct) / 100;
      } else {
        qtyToSell = pos.quantity; // sell all by default
      }
      if (!(qtyToSell > 0)) throw new InvalidTradeError("Sell quantity must be greater than 0.");
      if (qtyToSell > pos.quantity + 1e-9) {
        throw new InvalidTradeError(
          `Cannot sell ${qtyToSell} — position only holds ${pos.quantity}.`,
        );
      }
      // Clamp tiny floating-point overshoot to the full position.
      if (qtyToSell > pos.quantity) qtyToSell = pos.quantity;

      const funding = pos.funding_currency;
      const proceeds = calcSellProceeds({
        quantity: qtyToSell,
        priceUsd: input.priceUsd,
        currency: funding,
        solPriceUsd: input.solPriceUsd,
        feeBps,
        slippageBps,
      });
      const realised = calcRealisedPnlUsd({
        quantity: qtyToSell,
        entryPriceUsd: pos.avg_entry_price,
        exitPriceUsd: proceeds.effectivePriceUsd,
        feeUsd: proceeds.feeUsd,
      });

      const balance = this.getBalance(input.userId);
      const newSol = funding === "SOL" ? balance.sol + proceeds.proceedsFunding : balance.sol;
      const newUsdt = funding === "USDT" ? balance.usdt + proceeds.proceedsFunding : balance.usdt;
      this.db
        .prepare("UPDATE paper_balances SET sol_balance = ?, usdt_balance = ?, updated_at = datetime('now') WHERE user_id = ?")
        .run(newSol, newUsdt, input.userId);

      const remaining = pos.quantity - qtyToSell;
      const closed = remaining <= 1e-9;
      this.db
        .prepare(
          "UPDATE positions SET quantity = ?, realised_pnl_usd = realised_pnl_usd + ?, status = ?, updated_at = datetime('now') WHERE id = ?",
        )
        .run(closed ? 0 : remaining, realised, closed ? "closed" : "open", pos.id);

      const trade = this.db
        .prepare(
          "INSERT INTO trades (user_id, position_id, mint_address, side, quantity, price, amount, fee, funding_currency, status, idempotency_key, realised_pnl_usd, usd_value) VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, 'completed', ?, ?, ?)",
        )
        .run(
          input.userId,
          pos.id,
          pos.mint_address,
          qtyToSell,
          proceeds.effectivePriceUsd,
          proceeds.proceedsFunding,
          proceeds.feeFunding,
          funding,
          input.idempotencyKey,
          realised,
          proceeds.netUsd,
        );

      return {
        tradeId: Number(trade.lastInsertRowid),
        positionId: pos.id,
        quantitySold: qtyToSell,
        effectivePriceUsd: proceeds.effectivePriceUsd,
        proceedsFunding: proceeds.proceedsFunding,
        feeFunding: proceeds.feeFunding,
        feeUsd: proceeds.feeUsd,
        realisedPnlUsd: realised,
        remainingQuantity: closed ? 0 : remaining,
        closed,
        remainingBalance: { sol: newSol, usdt: newUsdt },
        duplicate: false,
      };
    });
    return run();
  }

  getPortfolio(
    userId: number,
    priceLookup: (mintAddress: string) => number | null,
    solPriceUsd: number,
  ): PortfolioView {
    const balance = this.getBalance(userId);
    const cashUsd = fundingToUsd(balance.sol, "SOL", solPriceUsd) + balance.usdt;
    const positions = this.getOpenPositions(userId);
    let positionsValueUsd = 0;
    let unrealised = 0;
    let realised = 0;
    const views: PositionView[] = positions.map((p) => {
      const current = priceLookup(p.mint_address);
      const currentValue = current !== null ? p.quantity * current : null;
      const unrl = current !== null ? calcUnrealisedPnlUsd({ quantity: p.quantity, entryPriceUsd: p.avg_entry_price, currentPriceUsd: current }) : null;
      if (currentValue !== null) positionsValueUsd += currentValue;
      if (unrl !== null) unrealised += unrl;
      realised += p.realised_pnl_usd;
      const cost = p.quantity * p.avg_entry_price;
      return {
        ...p,
        currentPriceUsd: current,
        currentValueUsd: currentValue,
        unrealisedPnlUsd: unrl,
        pnlPct: cost > 0 && unrl !== null ? (unrl / cost) * 100 : null,
      };
    });
    // Realised PnL from closed positions too.
    const closedRealised = this.db
      .prepare("SELECT COALESCE(SUM(realised_pnl_usd), 0) as total FROM positions WHERE user_id = ? AND status = 'closed'")
      .get(userId) as { total: number };
    realised += closedRealised.total;
    return {
      balance,
      solPriceUsd,
      cashUsd,
      positions: views,
      positionsValueUsd,
      totalValueUsd: cashUsd + positionsValueUsd,
      unrealisedPnlUsd: unrealised,
      realisedPnlUsd: realised,
    };
  }
}
