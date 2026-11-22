/**
 * Phase 7 — Live Trading engine (DEVNET ONLY).
 *
 * Real on-chain swaps through the Orca devnet pool (see
 * src/providers/orca.ts). Fully separate from the paper engine: live
 * trades never touch paper balances, paper trades never touch the live
 * wallet. Every live trade needs a confirmed transaction signature
 * before it is recorded — a throw anywhere before confirmation means
 * "no trade happened".
 *
 * Gating (default-deny, checked on every trade):
 * - network must be "devnet" (any other network throws MAINNET_NOT_ENABLED);
 * - the deployment flag LIVE_DEVNET_ENABLED must be true;
 * - the owner must have enabled live trading in Telegram;
 * - the kill switch must be off.
 *
 * Limits (enforced before execution, plain-language rejections):
 * - max live position $50, max open live positions 3,
 *   max daily live spend $100, max slippage 1%.
 * USD values use the live SOL price from DexScreener (mainnet wSOL) as
 * an approximation for devnet SOL, labelled as such wherever shown.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import type { ZeusDatabase } from "../db/index.js";
import {
  DEVNET_POOL_ADDRESS,
  DEVNET_RPC_URL,
  DEVUSDC_DECIMALS,
  DEVUSDC_MINT,
  DEVUSDC_SYMBOL,
  WSOL_MINT,
  type OrcaSwapPort,
} from "../providers/orca.js";
import {
  decryptSecretKey,
  generateWalletKeypair,
  encryptSecretKey,
  keypairFromSecretKey,
  publicAddressOf,
} from "../security/wallet.js";
import type { MarketDataProvider } from "../providers/dexscreener.js";
import type { PaperTradingEngine } from "./paperEngine.js";
import {
  validatePositionRiskInput,
  type PositionRiskInput,
  type PositionRiskRule,
} from "./risk.js";
import { logger } from "../utils/logger.js";

export class LiveTradingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveTradingError";
  }
}

export class LiveNotEnabledError extends LiveTradingError {
  constructor(message: string) {
    super(message);
    this.name = "LiveNotEnabledError";
  }
}

export const MAX_LIVE_POSITION_USD = 50;
export const MAX_OPEN_LIVE_POSITIONS = 3;
export const MAX_DAILY_LIVE_SPEND_USD = 100;
export const MAX_LIVE_SLIPPAGE_BPS = 100; // 1%
export const LIVE_MIN_BUY_SOL = 0.01;
export const LIVE_FEE_RESERVE_SOL = 0.01;

export interface LiveWallet {
  telegramId: string;
  publicAddress: string;
  network: string;
  createdAt: string;
}

export interface LiveSettings {
  liveEnabled: boolean;
  killSwitch: boolean;
}

export interface LiveBalances {
  sol: number | null;
  devUsdc: number | null;
}

export interface LivePosition {
  id: number;
  userId: number;
  telegramId: string;
  mint: string;
  symbol: string | null;
  quantity: number;
  avgEntryPriceUsd: number;
  solPaidTotal: number;
  network: string;
}

export interface LiveTrade {
  id: number;
  userId: number;
  telegramId: string;
  side: "buy" | "sell";
  mint: string;
  symbol: string | null;
  quantity: number;
  solAmount: number;
  priceUsdPerToken: number | null;
  feeLamports: number | null;
  slippageBps: number | null;
  txSignature: string | null;
  status: string;
  createdAt: string;
}

export interface LiveBuyResult {
  tradeId: number;
  positionId: number;
  quantity: number;
  solSpent: number;
  priceUsdPerToken: number;
  feeLamports: number;
  txSignature: string;
  solPriceUsd: number;
  solPriceLive: boolean;
  positionQuantity: number;
  avgEntryPriceUsd: number;
  duplicate: boolean;
}

export interface LiveSellResult {
  tradeId: number;
  positionId: number;
  quantitySold: number;
  solReceived: number;
  priceUsdPerToken: number;
  feeLamports: number;
  txSignature: string;
  solPriceUsd: number;
  solPriceLive: boolean;
  realisedPnlUsd: number;
  remainingQuantity: number;
  closed: boolean;
  duplicate: boolean;
}

/** DB rows are snake_case; the public types are camelCase. These mappers
 * are the only place the conversion happens, so a raw row is never cast
 * straight to a public type. */
type DbRow = Record<string, unknown>;
function mapLiveWallet(row: DbRow): LiveWallet {
  return {
    telegramId: String(row.telegram_id),
    publicAddress: String(row.public_address),
    network: String(row.network),
    createdAt: String(row.created_at ?? ""),
  };
}
function mapLivePosition(row: DbRow): LivePosition {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    telegramId: String(row.telegram_id),
    mint: String(row.mint),
    symbol: row.symbol == null ? null : String(row.symbol),
    quantity: Number(row.quantity),
    avgEntryPriceUsd: Number(row.avg_entry_price_usd),
    solPaidTotal: Number(row.sol_paid_total),
    network: String(row.network),
  };
}
function mapLiveTrade(row: DbRow): LiveTrade {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    telegramId: String(row.telegram_id),
    side: row.side === "sell" ? "sell" : "buy",
    mint: String(row.mint),
    symbol: row.symbol == null ? null : String(row.symbol),
    quantity: Number(row.quantity),
    solAmount: Number(row.sol_amount),
    priceUsdPerToken: row.price_usd_per_token == null ? null : Number(row.price_usd_per_token),
    feeLamports: row.fee_lamports == null ? null : Number(row.fee_lamports),
    slippageBps: row.slippage_bps == null ? null : Number(row.slippage_bps),
    txSignature: row.tx_signature == null ? null : String(row.tx_signature),
    status: String(row.status),
    createdAt: String(row.created_at),
  };
}

export interface LiveEngineDeps {
  db: ZeusDatabase;
  orca: OrcaSwapPort;
  market: MarketDataProvider | null;
  paperEngine: PaperTradingEngine;
  /** Raw 32-byte AES key for the wallet secret (from .env). Optional at
   * boot — a wallet cannot be created until it is set, and ensureWallet
   * throws a clear error then. */
  encryptionKey?: Buffer;
  /** Deployment network — must be "devnet" in this build. */
  network: string;
  /** Deployment-level switch (LIVE_DEVNET_ENABLED). */
  devnetEnabled: boolean;
  /** Fallback SOL price (USD) when the live rate is unavailable. */
  solPriceFallbackUsd?: number;
  /** Devnet RPC URL (web3.js Connection for balances/airdrop). */
  devnetRpcUrl?: string;
}

interface LivePositionRiskRule extends PositionRiskRule {
  telegram_id: string;
  symbol: string | null;
  entry_price_usd: number;
  mint_address: string;
}

export class LiveEngine {
  private db: ZeusDatabase;
  private orca: OrcaSwapPort;
  private market: MarketDataProvider | null;
  private paperEngine: PaperTradingEngine;
  private encryptionKey: Buffer | undefined;
  private network: string;
  private devnetEnabled: boolean;
  private solFallback: number;
  private connection: Connection;

  constructor(deps: LiveEngineDeps) {
    this.db = deps.db;
    this.orca = deps.orca;
    this.market = deps.market;
    this.paperEngine = deps.paperEngine;
    this.encryptionKey = deps.encryptionKey;
    this.network = deps.network;
    this.devnetEnabled = deps.devnetEnabled;
    this.solFallback = deps.solPriceFallbackUsd ?? 150;
    this.connection = new Connection(deps.devnetRpcUrl ?? DEVNET_RPC_URL, "confirmed");
  }

  // --- Gating -------------------------------------------------------------

  /** True only when every gate passes: devnet network, deployment flag,
   * per-user enable, kill switch off. */
  isLiveEnabled(telegramId: string): boolean {
    if (this.network !== "devnet" || !this.devnetEnabled) return false;
    const s = this.getLiveSettings(telegramId);
    return s.liveEnabled && !s.killSwitch;
  }

  getLiveSettings(telegramId: string): LiveSettings {
    const row = this.db
      .prepare("SELECT live_enabled, kill_switch FROM live_settings WHERE telegram_id = ?")
      .get(telegramId) as { live_enabled: number; kill_switch: number } | undefined;
    return {
      liveEnabled: row ? row.live_enabled === 1 : false,
      killSwitch: row ? row.kill_switch === 1 : false,
    };
  }

  setLiveEnabled(telegramId: string, enabled: boolean): LiveSettings {
    this.paperEngine.ensureUser(telegramId);
    this.db
      .prepare(
        `INSERT INTO live_settings (telegram_id, live_enabled, kill_switch, updated_at)
         VALUES (?, ?, 0, datetime('now'))
         ON CONFLICT(telegram_id) DO UPDATE SET live_enabled = excluded.live_enabled, updated_at = datetime('now')`,
      )
      .run(telegramId, enabled ? 1 : 0);
    return this.getLiveSettings(telegramId);
  }

  setKillSwitch(telegramId: string, on: boolean): LiveSettings {
    this.paperEngine.ensureUser(telegramId);
    this.db
      .prepare(
        `INSERT INTO live_settings (telegram_id, live_enabled, kill_switch, updated_at)
         VALUES (?, 0, ?, datetime('now'))
         ON CONFLICT(telegram_id) DO UPDATE SET kill_switch = excluded.kill_switch, updated_at = datetime('now')`,
      )
      .run(telegramId, on ? 1 : 0);
    return this.getLiveSettings(telegramId);
  }

  private assertCanTrade(telegramId: string): void {
    if (this.network !== "devnet") {
      throw new LiveNotEnabledError(
        "MAINNET_NOT_ENABLED — live trading on mainnet is not enabled in this build. Devnet only.",
      );
    }
    if (!this.devnetEnabled) {
      throw new LiveNotEnabledError(
        "Live devnet trading is not enabled on this bot (LIVE_DEVNET_ENABLED=false).",
      );
    }
    const s = this.getLiveSettings(telegramId);
    if (s.killSwitch) {
      throw new LiveNotEnabledError(
        "⛔ Kill switch is ON — live trading is disabled. Turn it off in Live Trading to re-enable.",
      );
    }
    if (!s.liveEnabled) {
      throw new LiveNotEnabledError(
        "Live trading is OFF — enable it in Live Trading (owner only) before trading.",
      );
    }
  }

  // --- Wallet -------------------------------------------------------------

  /** Get or create the owner's devnet wallet. Creation generates a fresh
   * keypair and stores it AES-256-GCM encrypted. The secret is never
   * returned — only the public address leaves this method. */
  ensureWallet(telegramId: string): LiveWallet {
    const row = this.db
      .prepare("SELECT telegram_id, public_address, network, created_at FROM live_wallets WHERE telegram_id = ?")
      .get(telegramId) as DbRow | undefined;
    if (row) return mapLiveWallet(row);
    if (!this.encryptionKey) {
      throw new LiveTradingError(
        "Live wallet encryption key is not configured (LIVE_WALLET_ENCRYPTION_KEY). Set it in .env and restart.",
      );
    }
    const keypair = generateWalletKeypair();
    const enc = encryptSecretKey(keypair.secretKey, this.encryptionKey);
    const address = publicAddressOf(keypair);
    this.db
      .prepare(
        "INSERT INTO live_wallets (telegram_id, public_address, secret_key_enc, network) VALUES (?, ?, ?, 'devnet')",
      )
      .run(telegramId, address, enc);
    logger.info({ telegramId, publicAddress: address }, "Live devnet wallet created");
    return { telegramId, publicAddress: address, network: "devnet", createdAt: "" };
  }

  getWallet(telegramId: string): LiveWallet | null {
    const row = this.db
      .prepare("SELECT telegram_id, public_address, network, created_at FROM live_wallets WHERE telegram_id = ?")
      .get(telegramId) as DbRow | undefined;
    return row ? mapLiveWallet(row) : null;
  }

  /** Decrypt the wallet keypair in memory (for the duration of a call).
   * Throws if no wallet exists. */
  private loadKeypair(telegramId: string) {
    const row = this.db
      .prepare("SELECT secret_key_enc FROM live_wallets WHERE telegram_id = ?")
      .get(telegramId) as { secret_key_enc: string } | undefined;
    if (!row) {
      throw new LiveTradingError("No live wallet yet — enable Live Trading to create one.");
    }
    if (!this.encryptionKey) {
      throw new LiveTradingError(
        "Live wallet encryption key is not configured (LIVE_WALLET_ENCRYPTION_KEY). Set it in .env and restart.",
      );
    }
    return keypairFromSecretKey(decryptSecretKey(row.secret_key_enc, this.encryptionKey));
  }

  /** Fund the devnet wallet from the faucet (test SOL only, free).
   * Returns the SOL balance after funding. */
  async fundWallet(telegramId: string, solAmount = 1): Promise<number> {
    const wallet = this.ensureWallet(telegramId);
    const lamports = Math.round(solAmount * 1e9);
    try {
      const sig = await this.connection.requestAirdrop(new PublicKey(wallet.publicAddress), lamports);
      await this.connection.confirmTransaction(sig, "confirmed");
    } catch (err) {
      throw new LiveTradingError(
        `Devnet faucet failed: ${err instanceof Error ? err.message : "unknown error"}. ` +
          `The public RPC faucet (requestAirdrop) is closed — request test SOL for ${wallet.publicAddress} at https://faucet.solana.com (up to 5 SOL, 2 requests per 8h), then tap Fund again or just buy: the wallet only needs ~0.06 SOL to trade.`,
      );
    }
    const balances = await this.getBalances(telegramId);
    return balances.sol ?? 0;
  }

  /** Read-only SOL + devUSDC balances. Nulls when the RPC cannot be read. */
  async getBalances(telegramId: string): Promise<LiveBalances> {
    const wallet = this.getWallet(telegramId);
    if (!wallet) return { sol: null, devUsdc: null };
    try {
      const owner = new PublicKey(wallet.publicAddress);
      const [lamports, tokenAccounts] = await Promise.all([
        this.connection.getBalance(owner),
        this.connection.getParsedTokenAccountsByOwner(owner, {
          mint: new PublicKey(DEVUSDC_MINT),
        }),
      ]);
      let devUsdc: number | null = 0;
      for (const { account } of tokenAccounts.value) {
        const data = account.data;
        if (data && typeof data === "object" && "parsed" in data) {
          const info = (data as { parsed?: { info?: Record<string, unknown> } }).parsed?.info;
          const amt = info?.tokenAmount as { uiAmount?: number } | undefined;
          if (typeof amt?.uiAmount === "number") devUsdc = (devUsdc ?? 0) + amt.uiAmount;
        }
      }
      return { sol: lamports / 1e9, devUsdc };
    } catch {
      return { sol: null, devUsdc: null };
    }
  }

  /** Live SOL price in USD (DexScreener mainnet wSOL) as an approximation
   * for devnet SOL, with a flag so the UI can label the fallback. */
  async getSolPrice(): Promise<{ priceUsd: number; live: boolean }> {
    try {
      const live = await this.market?.getSolPriceUsd();
      if (live && live > 0) return { priceUsd: live, live: true };
    } catch {
      // fall through to fallback
    }
    return { priceUsd: this.solFallback, live: false };
  }

  // --- Quotes ---------------------------------------------------------------

  /** Fresh quote for buying devUSDC with SOL. Returns the pool price
   * (devUSDC per SOL) and the USD price per devUSDC at the live SOL rate. */
  async quoteBuy(
    telegramId: string,
    solAmount: number,
  ): Promise<{
    estimatedDevUsdc: number;
    minDevUsdc: number;
    tradeFeeSol: number;
    devUsdcPerSol: number;
    priceUsdPerDevUsdc: number;
    solPriceUsd: number;
    solPriceLive: boolean;
  }> {
    const wallet = this.getWallet(telegramId);
    if (!wallet) throw new LiveTradingError("No live wallet yet — enable Live Trading to create one.");
    if (!Number.isFinite(solAmount) || solAmount <= 0) {
      throw new LiveTradingError("Buy amount must be greater than 0 SOL.");
    }
    const lamports = BigInt(Math.round(solAmount * 1e9));
    const q = await this.orca.quote(WSOL_MINT, lamports, MAX_LIVE_SLIPPAGE_BPS);
    const { priceUsd, live } = await this.getSolPrice();
    const estimatedDevUsdc = Number(q.estimatedOutRaw) / 10 ** DEVUSDC_DECIMALS;
    const minDevUsdc = Number(q.minOutRaw) / 10 ** DEVUSDC_DECIMALS;
    return {
      estimatedDevUsdc,
      minDevUsdc,
      tradeFeeSol: Number(q.tradeFeeRaw) / 1e9,
      devUsdcPerSol: q.devUsdcPerSol,
      priceUsdPerDevUsdc: q.devUsdcPerSol > 0 ? priceUsd / q.devUsdcPerSol : 0,
      solPriceUsd: priceUsd,
      solPriceLive: live,
    };
  }

  /** Fresh quote for selling devUSDC back to SOL. */
  async quoteSell(
    telegramId: string,
    devUsdcAmount: number,
  ): Promise<{
    estimatedSol: number;
    minSol: number;
    tradeFeeDevUsdc: number;
    devUsdcPerSol: number;
    priceUsdPerDevUsdc: number;
    solPriceUsd: number;
    solPriceLive: boolean;
  }> {
    const wallet = this.getWallet(telegramId);
    if (!wallet) throw new LiveTradingError("No live wallet yet — enable Live Trading to create one.");
    if (!Number.isFinite(devUsdcAmount) || devUsdcAmount <= 0) {
      throw new LiveTradingError("Sell amount must be greater than 0 devUSDC.");
    }
    const raw = BigInt(Math.round(devUsdcAmount * 10 ** DEVUSDC_DECIMALS));
    const q = await this.orca.quote(DEVUSDC_MINT, raw, MAX_LIVE_SLIPPAGE_BPS);
    const { priceUsd, live } = await this.getSolPrice();
    const estimatedSol = Number(q.estimatedOutRaw) / 1e9;
    const minSol = Number(q.minOutRaw) / 1e9;
    return {
      estimatedSol,
      minSol,
      tradeFeeDevUsdc: Number(q.tradeFeeRaw) / 10 ** DEVUSDC_DECIMALS,
      devUsdcPerSol: q.devUsdcPerSol,
      priceUsdPerDevUsdc: q.devUsdcPerSol > 0 ? priceUsd / q.devUsdcPerSol : 0,
      solPriceUsd: priceUsd,
      solPriceLive: live,
    };
  }

  // --- Limits ---------------------------------------------------------------

  /** USD value of live buys today (UTC). */
  private dailySpendUsd(userId: number, solPriceUsd: number): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(sol_amount), 0) AS total FROM live_trades WHERE user_id = ? AND side = 'buy' AND date(created_at) = date('now')",
      )
      .get(userId) as { total: number };
    return row.total * solPriceUsd;
  }

  private checkBuyLimits(args: {
    userId: number;
    buyUsd: number;
    currentPositionUsd: number;
    openPositions: number;
    isNewPosition: boolean;
  }): void {
    if (args.currentPositionUsd + args.buyUsd > MAX_LIVE_POSITION_USD) {
      throw new LiveTradingError(
        `Live position limit: this buy would make the position $${(args.currentPositionUsd + args.buyUsd).toFixed(2)}, over the $${MAX_LIVE_POSITION_USD} live max.`,
      );
    }
    if (args.isNewPosition && args.openPositions >= MAX_OPEN_LIVE_POSITIONS) {
      throw new LiveTradingError(
        `Live position limit: you already have ${MAX_OPEN_LIVE_POSITIONS} open live positions (max).`,
      );
    }
  }

  // --- Positions / trades ---------------------------------------------------

  livePositions(telegramId: string): LivePosition[] {
    const userId = this.paperEngine.ensureUser(telegramId);
    return (
      this.db
        .prepare("SELECT * FROM live_positions WHERE user_id = ? AND quantity > 0 ORDER BY created_at DESC")
        .all(userId) as DbRow[]
    ).map(mapLivePosition);
  }

  liveTrades(telegramId: string, limit = 20): LiveTrade[] {
    const userId = this.paperEngine.ensureUser(telegramId);
    return (
      this.db
        .prepare("SELECT * FROM live_trades WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(userId, limit) as DbRow[]
    ).map(mapLiveTrade);
  }

  getLivePositionById(userId: number, positionId: number): LivePosition | null {
    const row = this.db
      .prepare("SELECT * FROM live_positions WHERE id = ? AND user_id = ?")
      .get(positionId, userId) as DbRow | undefined;
    return row ? mapLivePosition(row) : null;
  }

  // --- Buy ------------------------------------------------------------------

  async buy(args: {
    telegramId: string;
    solAmount: number;
    idempotencyKey: string;
  }): Promise<LiveBuyResult> {
    const { telegramId, solAmount, idempotencyKey } = args;
    this.assertCanTrade(telegramId);
    const userId = this.paperEngine.ensureUser(telegramId);
    if (!Number.isFinite(solAmount) || solAmount < LIVE_MIN_BUY_SOL) {
      throw new LiveTradingError(`Live buy must be at least ${LIVE_MIN_BUY_SOL} SOL (devnet test SOL).`);
    }

    // Idempotency: a duplicate confirm returns the original trade.
    const existingRow = this.db
      .prepare("SELECT * FROM live_trades WHERE idempotency_key = ?")
      .get(idempotencyKey) as DbRow | undefined;
    const existing = existingRow ? mapLiveTrade(existingRow) : undefined;
    if (existing) {
      const pos = this.getLivePositionById(userId, this.positionIdForTrade(existing));
      return {
        tradeId: existing.id,
        positionId: pos?.id ?? 0,
        quantity: existing.quantity,
        solSpent: existing.solAmount,
        priceUsdPerToken: existing.priceUsdPerToken ?? 0,
        feeLamports: existing.feeLamports ?? 0,
        txSignature: existing.txSignature ?? "",
        solPriceUsd: 0,
        solPriceLive: false,
        positionQuantity: pos?.quantity ?? 0,
        avgEntryPriceUsd: pos?.avgEntryPriceUsd ?? 0,
        duplicate: true,
      };
    }

    const wallet = this.getWallet(telegramId);
    if (!wallet) throw new LiveTradingError("No live wallet yet — enable Live Trading to create one.");
    const { priceUsd: solPriceUsd, live: solPriceLive } = await this.getSolPrice();
    const buyUsd = solAmount * solPriceUsd;

    // Balance check (with a fee reserve for the transaction itself).
    const balances = await this.getBalances(telegramId);
    if (balances.sol === null) {
      throw new LiveTradingError("Could not read the live wallet SOL balance — RPC unavailable. No trade was made.");
    }
    if (balances.sol < solAmount + LIVE_FEE_RESERVE_SOL) {
      throw new LiveTradingError(
        `Insufficient devnet SOL: wallet has ${balances.sol.toFixed(4)} SOL, need ${solAmount} SOL + ${LIVE_FEE_RESERVE_SOL} SOL for fees. Fund it from the devnet faucet first.`,
      );
    }

    // Limits.
    const positions = this.livePositions(telegramId);
    const existingPos = positions.find((p) => p.mint === DEVUSDC_MINT) ?? null;
    const quote = await this.quoteBuy(telegramId, solAmount);
    if (quote.estimatedDevUsdc <= 0 || quote.priceUsdPerDevUsdc <= 0) {
      throw new LiveTradingError("Swap quote returned no output — the devnet pool has no route for this trade.");
    }
    const currentPositionUsd = existingPos ? existingPos.quantity * quote.priceUsdPerDevUsdc : 0;
    this.checkBuyLimits({
      userId,
      buyUsd,
      currentPositionUsd,
      openPositions: positions.length,
      isNewPosition: !existingPos,
    });
    if (this.dailySpendUsd(userId, solPriceUsd) + buyUsd > MAX_DAILY_LIVE_SPEND_USD) {
      throw new LiveTradingError(
        `Daily live spend limit: $${MAX_DAILY_LIVE_SPEND_USD} per day. This buy would exceed it.`,
      );
    }

    // Execute on-chain (real transaction). Balances around the send give
    // the honest actuals: SOL spent (incl. tx fee) and devUSDC received.
    const keypair = this.loadKeypair(telegramId);
    const devUsdcBefore = balances.devUsdc ?? 0;
    const solBefore = balances.sol;
    const lamports = BigInt(Math.round(solAmount * 1e9));
    let exec;
    try {
      exec = await this.orca.executeSwap({
        secretKey: keypair.secretKey,
        inputMint: WSOL_MINT,
        inputAmountRaw: lamports,
        slippageBps: MAX_LIVE_SLIPPAGE_BPS,
      });
    } catch (err) {
      throw new LiveTradingError(
        `Live buy failed — no trade was made: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
    const balancesAfter = await this.getBalances(telegramId);
    const solSpent = solBefore - (balancesAfter.sol ?? solBefore);
    const quantity = Math.max(0, (balancesAfter.devUsdc ?? devUsdcBefore) - devUsdcBefore);
    if (quantity <= 0) {
      throw new LiveTradingError(
        `Swap confirmed (${exec.signature}) but no devUSDC arrived in the wallet — check the signature on Solscan devnet before retrying.`,
      );
    }
    const priceUsdPerToken = buyUsd / quantity;

    // Record atomically. The on-chain trade already happened; the DB
    // write is the receipt — it must not fail silently.
    const write = this.db.transaction(() => {
      const trade = this.db
        .prepare(
          `INSERT INTO live_trades
           (user_id, telegram_id, idempotency_key, side, mint, symbol, quantity, sol_amount,
            price_usd_per_token, fee_lamports, slippage_bps, tx_signature, status, network)
           VALUES (?, ?, ?, 'buy', ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'devnet')`,
        )
        .run(
          userId,
          telegramId,
          idempotencyKey,
          DEVUSDC_MINT,
          DEVUSDC_SYMBOL,
          quantity,
          solSpent,
          priceUsdPerToken,
          Number(exec.tradeFeeRaw),
          MAX_LIVE_SLIPPAGE_BPS,
          exec.signature,
        );
      const tradeId = Number(trade.lastInsertRowid);
      if (existingPos) {
        const newQty = existingPos.quantity + quantity;
        const newAvg =
          (existingPos.quantity * existingPos.avgEntryPriceUsd + quantity * priceUsdPerToken) / newQty;
        this.db
          .prepare(
            "UPDATE live_positions SET quantity = ?, avg_entry_price_usd = ?, sol_paid_total = sol_paid_total + ?, updated_at = datetime('now') WHERE id = ?",
          )
          .run(newQty, newAvg, solSpent, existingPos.id);
        return { tradeId, positionId: existingPos.id, positionQuantity: newQty, avgEntryPriceUsd: newAvg };
      }
      const pos = this.db
        .prepare(
          `INSERT INTO live_positions
           (user_id, telegram_id, mint, symbol, quantity, avg_entry_price_usd, sol_paid_total, network)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'devnet')`,
        )
        .run(userId, telegramId, DEVUSDC_MINT, DEVUSDC_SYMBOL, quantity, priceUsdPerToken, solSpent);
      return {
        tradeId,
        positionId: Number(pos.lastInsertRowid),
        positionQuantity: quantity,
        avgEntryPriceUsd: priceUsdPerToken,
      };
    });
    const recorded = write();
    logger.info(
      { telegramId, txSignature: exec.signature, solSpent, quantity },
      "Live devnet buy confirmed",
    );
    return {
      tradeId: recorded.tradeId,
      positionId: recorded.positionId,
      quantity,
      solSpent,
      priceUsdPerToken,
      feeLamports: Number(exec.tradeFeeRaw),
      txSignature: exec.signature,
      solPriceUsd,
      solPriceLive,
      positionQuantity: recorded.positionQuantity,
      avgEntryPriceUsd: recorded.avgEntryPriceUsd,
      duplicate: false,
    };
  }

  private positionIdForTrade(trade: LiveTrade): number {
    const pos = this.db
      .prepare("SELECT id FROM live_positions WHERE user_id = ? AND mint = ?")
      .get(trade.userId, trade.mint) as { id: number } | undefined;
    return pos?.id ?? 0;
  }

  // --- Sell -----------------------------------------------------------------

  async sell(args: {
    telegramId: string;
    positionId: number;
    fractionPct: number;
    idempotencyKey: string;
  }): Promise<LiveSellResult> {
    const { telegramId, positionId, fractionPct, idempotencyKey } = args;
    this.assertCanTrade(telegramId);
    const userId = this.paperEngine.ensureUser(telegramId);
    if (!Number.isFinite(fractionPct) || fractionPct <= 0 || fractionPct > 100) {
      throw new LiveTradingError("Sell % must be between 1 and 100.");
    }
    const existingRow = this.db
      .prepare("SELECT * FROM live_trades WHERE idempotency_key = ?")
      .get(idempotencyKey) as DbRow | undefined;
    const existing = existingRow ? mapLiveTrade(existingRow) : undefined;
    if (existing) {
      const pos = this.getLivePositionById(userId, positionId);
      return {
        tradeId: existing.id,
        positionId,
        quantitySold: existing.quantity,
        solReceived: existing.solAmount,
        priceUsdPerToken: existing.priceUsdPerToken ?? 0,
        feeLamports: existing.feeLamports ?? 0,
        txSignature: existing.txSignature ?? "",
        solPriceUsd: 0,
        solPriceLive: false,
        realisedPnlUsd: 0,
        remainingQuantity: pos?.quantity ?? 0,
        closed: !pos,
        duplicate: true,
      };
    }

    const position = this.getLivePositionById(userId, positionId);
    if (!position || position.quantity <= 0) {
      throw new LiveTradingError("Live position not found — it may already be closed.");
    }
    const qtyToSell = (position.quantity * fractionPct) / 100;
    if (qtyToSell < 0.001) {
      throw new LiveTradingError("Sell amount is too small (under 0.001 devUSDC).");
    }
    const balances = await this.getBalances(telegramId);
    // 1e-9 tolerance: the wallet can hold exactly the position amount
    // and float noise must not block the sell.
    if (balances.devUsdc === null || balances.devUsdc + 1e-9 < qtyToSell) {
      throw new LiveTradingError(
        `Insufficient devUSDC in the wallet (${balances.devUsdc ?? "UNKNOWN"}) for a ${qtyToSell.toFixed(4)} devUSDC sell.`,
      );
    }
    const { priceUsd: solPriceUsd, live: solPriceLive } = await this.getSolPrice();
    const quote = await this.quoteSell(telegramId, qtyToSell);
    if (quote.estimatedSol <= 0 || quote.priceUsdPerDevUsdc <= 0) {
      throw new LiveTradingError("Swap quote returned no output — the devnet pool has no route for this trade.");
    }

    const keypair = this.loadKeypair(telegramId);
    const solBefore = balances.sol ?? 0;
    const devUsdcBefore = balances.devUsdc ?? 0;
    const raw = BigInt(Math.round(qtyToSell * 10 ** DEVUSDC_DECIMALS));
    let exec;
    try {
      exec = await this.orca.executeSwap({
        secretKey: keypair.secretKey,
        inputMint: DEVUSDC_MINT,
        inputAmountRaw: raw,
        slippageBps: MAX_LIVE_SLIPPAGE_BPS,
      });
    } catch (err) {
      throw new LiveTradingError(
        `Live sell failed — no trade was made: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
    const balancesAfter = await this.getBalances(telegramId);
    const solReceived = Math.max(0, (balancesAfter.sol ?? solBefore) - solBefore);
    const quantitySold = Math.max(0, devUsdcBefore - (balancesAfter.devUsdc ?? devUsdcBefore));
    if (quantitySold <= 0) {
      throw new LiveTradingError(
        `Swap confirmed (${exec.signature}) but no devUSDC left the wallet — check the signature on Solscan devnet before retrying.`,
      );
    }
    const exitPriceUsd = (solReceived * solPriceUsd) / quantitySold;
    const realisedPnlUsd = quantitySold * (exitPriceUsd - position.avgEntryPriceUsd);

    const write = this.db.transaction(() => {
      const trade = this.db
        .prepare(
          `INSERT INTO live_trades
           (user_id, telegram_id, idempotency_key, side, mint, symbol, quantity, sol_amount,
            price_usd_per_token, fee_lamports, slippage_bps, tx_signature, status, network)
           VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'devnet')`,
        )
        .run(
          userId,
          telegramId,
          idempotencyKey,
          DEVUSDC_MINT,
          DEVUSDC_SYMBOL,
          quantitySold,
          solReceived,
          exitPriceUsd,
          Number(exec.tradeFeeRaw),
          MAX_LIVE_SLIPPAGE_BPS,
          exec.signature,
        );
      const remaining = position.quantity - quantitySold;
      if (remaining <= 1e-9) {
        this.db.prepare("DELETE FROM live_positions WHERE id = ?").run(positionId);
        return {
          tradeId: Number(trade.lastInsertRowid),
          remainingQuantity: 0,
          closed: true,
        };
      }
      this.db
        .prepare("UPDATE live_positions SET quantity = ?, updated_at = datetime('now') WHERE id = ?")
        .run(remaining, positionId);
      return { tradeId: Number(trade.lastInsertRowid), remainingQuantity: remaining, closed: false };
    });
    const recorded = write();
    logger.info(
      { telegramId, txSignature: exec.signature, solReceived, quantitySold },
      "Live devnet sell confirmed",
    );
    return {
      tradeId: recorded.tradeId,
      positionId,
      quantitySold,
      solReceived,
      priceUsdPerToken: exitPriceUsd,
      feeLamports: Number(exec.tradeFeeRaw),
      txSignature: exec.signature,
      solPriceUsd,
      solPriceLive,
      realisedPnlUsd,
      remainingQuantity: recorded.remainingQuantity,
      closed: recorded.closed,
      duplicate: false,
    };
  }

  // --- Live position risk rules (Phase 6 rules, applied to live) -----------

  getLivePositionRule(positionId: number): PositionRiskRule | null {
    return (
      (this.db.prepare("SELECT * FROM live_position_risk_rules WHERE position_id = ?").get(positionId) as
        | PositionRiskRule
        | undefined) ?? null
    );
  }

  setLivePositionRule(
    userId: number,
    positionId: number,
    input: PositionRiskInput,
  ): PositionRiskRule | null {
    const pos = this.getLivePositionById(userId, positionId);
    if (!pos) return null;
    validatePositionRiskInput(input);
    const stopPrice =
      input.stopLossPct !== null && input.stopLossPct !== undefined
        ? pos.avgEntryPriceUsd * (1 - input.stopLossPct / 100)
        : null;
    const tpPrice =
      input.takeProfitPct !== null && input.takeProfitPct !== undefined
        ? pos.avgEntryPriceUsd * (1 + input.takeProfitPct / 100)
        : null;
    const existing = this.getLivePositionRule(positionId);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO live_position_risk_rules
           (position_id, user_id, stop_loss_pct, stop_loss_price, take_profit_pct, take_profit_price,
            take_profit_sell_pct, trailing_stop_pct, trailing_high_price_usd, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        )
        .run(
          positionId,
          userId,
          input.stopLossPct ?? null,
          stopPrice,
          input.takeProfitPct ?? null,
          tpPrice,
          input.takeProfitSellPct ?? 100,
          input.trailingStopPct ?? null,
          input.trailingStopPct !== null && input.trailingStopPct !== undefined
            ? pos.avgEntryPriceUsd
            : null,
        );
    } else {
      this.db
        .prepare(
          `UPDATE live_position_risk_rules SET
             stop_loss_pct = ?, stop_loss_price = ?, take_profit_pct = ?, take_profit_price = ?,
             take_profit_sell_pct = ?, trailing_stop_pct = ?,
             trailing_high_price_usd = CASE WHEN ? IS NOT NULL THEN ? ELSE trailing_high_price_usd END,
             status = 'active', triggered_reason = NULL, triggered_price_usd = NULL, triggered_at = NULL,
             updated_at = datetime('now') WHERE id = ?`,
        )
        .run(
          input.stopLossPct ?? null,
          stopPrice,
          input.takeProfitPct ?? null,
          tpPrice,
          input.takeProfitSellPct ?? 100,
          input.trailingStopPct ?? null,
          input.trailingStopPct ?? null,
          pos.avgEntryPriceUsd,
          existing.id,
        );
    }
    return this.getLivePositionRule(positionId);
  }

  setLiveRuleStatus(
    ruleId: number,
    status: "active" | "triggered" | "cancelled",
    opts: { reason?: string; priceUsd?: number } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE live_position_risk_rules SET status = ?, triggered_reason = ?, triggered_price_usd = ?,
         triggered_at = CASE WHEN ? = 'triggered' THEN datetime('now') ELSE triggered_at END,
         updated_at = datetime('now') WHERE id = ?`,
      )
      .run(status, opts.reason ?? null, opts.priceUsd ?? null, status, ruleId);
  }

  updateLiveTrailingHigh(ruleId: number, highPriceUsd: number): void {
    this.db
      .prepare("UPDATE live_position_risk_rules SET trailing_high_price_usd = ?, updated_at = datetime('now') WHERE id = ?")
      .run(highPriceUsd, ruleId);
  }

  /** Active live risk rules with their position + owner, for the 60s checker. */
  getActiveLiveRiskRules(): (LivePositionRiskRule & { telegram_id: string })[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, p.telegram_id, p.symbol, p.avg_entry_price_usd AS entry_price_usd, p.mint AS mint_address
         FROM live_position_risk_rules r
         JOIN live_positions p ON p.id = r.position_id
         WHERE r.status = 'active' AND p.quantity > 0`,
      )
      .all() as (LivePositionRiskRule & { telegram_id: string })[];
    return rows;
  }

  /** Current USD price per devUSDC from a fresh pool quote. Null when the
   * quote fails — the checker skips, never guesses. */
  async currentDevUsdcPriceUsd(telegramId: string): Promise<number | null> {
    try {
      const q = await this.quoteBuy(telegramId, 0.01);
      return q.priceUsdPerDevUsdc > 0 ? q.priceUsdPerDevUsdc : null;
    } catch {
      return null;
    }
  }
}
