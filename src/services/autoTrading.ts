/**
 * Auto Trading Agent — Paper autopilot (Clawd-style "Activate agent").
 *
 * When the owner activates it, the agent runs a cycle every 5 minutes:
 * scan Solana New Pairs + Trending with the user's own filters and
 * thresholds, build the FULL 10-layer preview of the top candidates,
 * and buy the single strongest setup in PAPER (simulated) — never live.
 * There is no live route for arbitrary tokens on devnet (the only
 * verified live pool is SOL/devUSDC), so live auto-trading is not
 * attempted at all. Mainnet auto-trading needs a separate approval
 * plus a code change.
 *
 * Safety, all enforced here:
 * - Owner-only (service layer). No secrets in screens or logs.
 * - Only STRONG setups (score >= min-score setting) with no critical
 *   warnings (mint/freeze authority, top-10 > 50%, HIGH RISK verdict).
 * - One buy per cycle, 5-minute cooldown, max trades/day setting,
 *   no re-buy of the same mint within 24h, no buying what is held.
 * - Phase 6 paper account limits are enforced inside
 *   PaperTradingEngine.buy (max position $500, max open 5, max
 *   exposure 80%, daily loss $100, slippage/fee caps).
 * - The user's stop loss / take profit are attached to every agent
 *   position; exits run through the existing Phase 6 risk checker
 *   (Auto Sell ON executes the simulated sell, OFF notifies only).
 * - Deactivating stops all agent trading instantly. Three consecutive
 *   failures auto-pause the agent and notify the owner.
 * - Every decision is logged to agent_activity with its reason.
 */
import { randomUUID } from "node:crypto";
import { buildTokenPreview, type TokenPreview } from "../analysis/index.js";
import type { ZeusDatabase } from "../db/index.js";
import type { MarketDataProvider } from "../providers/dexscreener.js";
import type { RpcProvider } from "../providers/rpc.js";
import type { ScannerService } from "../scanner/index.js";
import type { PaperTradingEngine } from "../trading/paperEngine.js";
import { pickSetup } from "../trading/agentStrategy.js";
import { logger } from "../utils/logger.js";
import { DIVIDER, fmtPrice, fmtQty, fmtSolAmount, fmtUsdExact } from "../utils/format.js";

export const AGENT_CYCLE_MS = 120_000; // 2 minutes — scalping needs fresh scans
export const AGENT_COOLDOWN_MS = 60_000; // 1 minute between agent buys
export const AGENT_MAX_FAILURES_BEFORE_PAUSE = 3;
export const AGENT_PREVIEW_CANDIDATES = 5;

export const AGENT_DEFAULTS = {
  buyAmountSol: 0.05,
  maxTradesPerDay: 10,
  minScore: 80,
  stopLossPct: 8,
  takeProfitPct: 15,
  trailingStopPct: 5,
} as const;

export interface AgentSettings {
  telegramId: string;
  enabled: boolean;
  buyAmountSol: number;
  maxTradesPerDay: number;
  minScore: number;
  stopLossPct: number;
  takeProfitPct: number;
  /** Trailing stop on agent positions (locks gains, exits fast). 0 = off. */
  trailingStopPct: number;
  paused: boolean;
  consecutiveFailures: number;
  lastScanAt: string | null;
  cyclesRun: number;
  tradesToday: number;
  tradesTodayDate: string | null;
  lastSummaryDate: string | null;
}

export interface AgentActivityRow {
  id: number;
  action: string;
  mint: string | null;
  symbol: string | null;
  reason: string;
  tradeId: number | null;
  positionId: number | null;
  pnlUsd: number | null;
  createdAt: string;
}

export interface AgentStats {
  tradesToday: number;
  realisedPnlUsd: number;
  agentBuys: number;
  openAgentPositions: number;
}

export interface AgentStatus {
  settings: AgentSettings;
  stats: AgentStats;
  recent: AgentActivityRow[];
}

export type AgentNotifyFn = (telegramId: string, text: string) => void | Promise<void>;

export interface AgentServiceDeps {
  db: ZeusDatabase;
  scanner: ScannerService;
  market: MarketDataProvider;
  rpc: RpcProvider | null;
  engine: PaperTradingEngine;
  ownerTelegramId: string;
  solPriceFallbackUsd: number;
}

type DbRow = Record<string, unknown>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const todayStr = (d = new Date()): string => d.toISOString().slice(0, 10);

function isLimitError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /limit|maximum|insufficient|balance|exposure|already have|open positions/i.test(m);
}

export class AgentService {
  private db: ZeusDatabase;
  private scanner: ScannerService;
  private market: MarketDataProvider;
  private rpc: RpcProvider | null;
  private engine: PaperTradingEngine;
  private ownerTelegramId: string;
  private solPriceFallbackUsd: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: AgentServiceDeps) {
    this.db = deps.db;
    this.scanner = deps.scanner;
    this.market = deps.market;
    this.rpc = deps.rpc;
    this.engine = deps.engine;
    this.ownerTelegramId = deps.ownerTelegramId;
    this.solPriceFallbackUsd = deps.solPriceFallbackUsd;
  }

  /** Owner-only — the agent is a single-owner feature. */
  private assertOwner(telegramId: string): void {
    if (telegramId !== this.ownerTelegramId) {
      throw new Error("The Auto Trading agent is owner-only.");
    }
  }

  getSettings(telegramId: string): AgentSettings {
    this.assertOwner(telegramId);
    const row = this.db
      .prepare("SELECT * FROM agent_settings WHERE telegram_id = ?")
      .get(telegramId) as DbRow | undefined;
    if (!row) {
      this.db
        .prepare(
          `INSERT INTO agent_settings
           (telegram_id, enabled, buy_amount_sol, max_trades_per_day, min_score,
            stop_loss_pct, take_profit_pct, trailing_stop_pct, paused, consecutive_failures, cycles_run,
            trades_today, trades_today_date)
           VALUES (?, 0, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL)`,
        )
        .run(
          telegramId,
          AGENT_DEFAULTS.buyAmountSol,
          AGENT_DEFAULTS.maxTradesPerDay,
          AGENT_DEFAULTS.minScore,
          AGENT_DEFAULTS.stopLossPct,
          AGENT_DEFAULTS.takeProfitPct,
          AGENT_DEFAULTS.trailingStopPct,
        );
      return this.getSettings(telegramId);
    }
    return {
      telegramId: String(row.telegram_id),
      enabled: row.enabled === 1,
      buyAmountSol: Number(row.buy_amount_sol),
      maxTradesPerDay: Number(row.max_trades_per_day),
      minScore: Number(row.min_score),
      stopLossPct: Number(row.stop_loss_pct),
      takeProfitPct: Number(row.take_profit_pct),
      trailingStopPct:
        row.trailing_stop_pct === null || row.trailing_stop_pct === undefined
          ? AGENT_DEFAULTS.trailingStopPct
          : Number(row.trailing_stop_pct),
      paused: row.paused === 1,
      consecutiveFailures: Number(row.consecutive_failures),
      lastScanAt: (row.last_scan_at as string | null) ?? null,
      cyclesRun: Number(row.cycles_run),
      tradesToday: Number(row.trades_today),
      tradesTodayDate: (row.trades_today_date as string | null) ?? null,
      lastSummaryDate: (row.last_summary_date as string | null) ?? null,
    };
  }

  setEnabled(telegramId: string, on: boolean): AgentSettings {
    this.assertOwner(telegramId);
    const s = this.getSettings(telegramId);
    this.db
      .prepare(
        `UPDATE agent_settings SET enabled = ?, paused = 0, consecutive_failures = 0,
         updated_at = datetime('now') WHERE telegram_id = ?`,
      )
      .run(on ? 1 : 0, telegramId);
    this.logActivity(telegramId, on ? "resume" : "pause", null, null, on ? "Agent activated by owner" : "Agent deactivated by owner");
    return { ...s, enabled: on, paused: false, consecutiveFailures: 0 };
  }

  updateSettings(
    telegramId: string,
    patch: Partial<Pick<AgentSettings, "buyAmountSol" | "maxTradesPerDay" | "minScore" | "stopLossPct" | "takeProfitPct" | "trailingStopPct">>,
  ): AgentSettings {
    this.assertOwner(telegramId);
    const s = this.getSettings(telegramId);
    const next = { ...s, ...patch };
    if (!(next.buyAmountSol >= 0.01 && next.buyAmountSol <= 1)) {
      throw new Error("Agent buy amount must be between 0.01 and 1 SOL.");
    }
    if (!(Number.isInteger(next.maxTradesPerDay) && next.maxTradesPerDay >= 0 && next.maxTradesPerDay <= 50)) {
      throw new Error("Max agent trades per day must be 0 (unlimited) or between 1 and 50.");
    }
    if (!(Number.isInteger(next.minScore) && next.minScore >= 60 && next.minScore <= 100)) {
      throw new Error("Agent minimum score must be between 60 and 100.");
    }
    if (!(next.stopLossPct >= 5 && next.stopLossPct <= 90)) {
      throw new Error("Agent stop loss must be between 5% and 90%.");
    }
    if (!(next.takeProfitPct >= 5 && next.takeProfitPct <= 500)) {
      throw new Error("Agent take profit must be between 5% and 500%.");
    }
    if (!(next.trailingStopPct >= 0 && next.trailingStopPct <= 50)) {
      throw new Error("Agent trailing stop must be 0 (off) or between 1% and 50%.");
    }
    this.db
      .prepare(
        `UPDATE agent_settings SET buy_amount_sol = ?, max_trades_per_day = ?, min_score = ?,
         stop_loss_pct = ?, take_profit_pct = ?, trailing_stop_pct = ?, updated_at = datetime('now') WHERE telegram_id = ?`,
      )
      .run(next.buyAmountSol, next.maxTradesPerDay, next.minScore, next.stopLossPct, next.takeProfitPct, next.trailingStopPct, telegramId);
    return next;
  }

  logActivity(
    telegramId: string,
    action: AgentActivityRow["action"],
    mint: string | null,
    symbol: string | null,
    reason: string,
    extra: { tradeId?: number | null; positionId?: number | null; pnlUsd?: number | null } = {},
  ): void {
    this.db
      .prepare(
        `INSERT INTO agent_activity (telegram_id, action, mint, symbol, reason, trade_id, position_id, pnl_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        telegramId,
        action,
        mint,
        symbol,
        reason,
        extra.tradeId ?? null,
        extra.positionId ?? null,
        extra.pnlUsd ?? null,
      );
    // Keep the log bounded — newest 500 rows per owner.
    this.db
      .prepare(
        `DELETE FROM agent_activity WHERE telegram_id = ? AND id NOT IN
         (SELECT id FROM agent_activity WHERE telegram_id = ? ORDER BY id DESC LIMIT 500)`,
      )
      .run(telegramId, telegramId);
  }

  recentActivity(telegramId: string, limit = 10): AgentActivityRow[] {
    this.assertOwner(telegramId);
    const rows = this.db
      .prepare(
        `SELECT id, action, mint, symbol, reason, trade_id, position_id, pnl_usd, created_at
         FROM agent_activity WHERE telegram_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(telegramId, limit) as DbRow[];
    return rows.map((r) => ({
      id: Number(r.id),
      action: String(r.action),
      mint: (r.mint as string | null) ?? null,
      symbol: (r.symbol as string | null) ?? null,
      reason: String(r.reason),
      tradeId: (r.trade_id as number | null) ?? null,
      positionId: (r.position_id as number | null) ?? null,
      pnlUsd: (r.pnl_usd as number | null) ?? null,
      createdAt: String(r.created_at),
    }));
  }

  /** Realised PnL of agent positions + counts, from the paper ledger. */
  agentStats(telegramId: string): AgentStats {
    this.assertOwner(telegramId);
    const userId = this.engine.ensureUser(telegramId);
    const s = this.getSettings(telegramId);
    const pnlRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(realised_pnl_usd), 0) AS pnl, COUNT(*) AS n FROM trades
         WHERE user_id = ? AND side = 'sell' AND position_id IN
           (SELECT position_id FROM trades WHERE user_id = ? AND source = 'agent' AND side = 'buy' AND position_id IS NOT NULL)`,
      )
      .get(userId, userId) as { pnl: number; n: number };
    const buysRow = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM trades WHERE user_id = ? AND source = 'agent' AND side = 'buy'`,
      )
      .get(userId) as { n: number };
    const openRow = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM positions WHERE user_id = ? AND status = 'open' AND id IN
           (SELECT position_id FROM trades WHERE user_id = ? AND source = 'agent' AND side = 'buy' AND position_id IS NOT NULL)`,
      )
      .get(userId, userId) as { n: number };
    return {
      tradesToday: s.tradesToday,
      realisedPnlUsd: Number(pnlRow.pnl ?? 0),
      agentBuys: Number(buysRow.n ?? 0),
      openAgentPositions: Number(openRow.n ?? 0),
    };
  }

  getStatus(telegramId: string): AgentStatus {
    return {
      settings: this.getSettings(telegramId),
      stats: this.agentStats(telegramId),
      recent: this.recentActivity(telegramId, 10),
    };
  }

  private lastAgentBuyAt(telegramId: string): number | null {
    const row = this.db
      .prepare(
        `SELECT created_at FROM agent_activity WHERE telegram_id = ? AND action = 'buy'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(telegramId) as { created_at: string } | undefined;
    if (!row) return null;
    const t = Date.parse(`${row.created_at}Z`);
    return Number.isFinite(t) ? t : null;
  }

  private recentlyTradedMints(telegramId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT mint FROM agent_activity WHERE telegram_id = ? AND action = 'buy'
         AND created_at >= datetime('now', '-24 hours') AND mint IS NOT NULL`,
      )
      .all(telegramId) as { mint: string }[];
    return new Set(rows.map((r) => r.mint));
  }

  private bumpFailures(telegramId: string, onNotify?: AgentNotifyFn): void {
    const s = this.getSettings(telegramId);
    const next = s.consecutiveFailures + 1;
    const paused = next >= AGENT_MAX_FAILURES_BEFORE_PAUSE;
    this.db
      .prepare(
        `UPDATE agent_settings SET consecutive_failures = ?, paused = ?, updated_at = datetime('now')
         WHERE telegram_id = ?`,
      )
      .run(next, paused ? 1 : 0, telegramId);
    if (paused) {
      this.logActivity(telegramId, "pause", null, null, `Auto-paused after ${next} consecutive failures`);
      if (onNotify) {
        Promise.resolve(
          onNotify(
            telegramId,
            [
              `⚡ ZEUS TERMINAL`,
              `🤖 AUTO TRADING — PAUSED`,
              DIVIDER,
              ``,
              `The agent hit ${next} failures in a row and paused itself.`,
              `No agent trades will run until you re-activate it.`,
              ``,
              `Check the Agent Activity log for the reasons,`,
              `then tap Activate to resume (Paper — simulated).`,
            ].join("\n"),
          ),
        ).catch((err) => logger.warn({ err }, "Agent pause notification failed"));
      }
    }
  }

  private resetFailures(telegramId: string): void {
    this.db
      .prepare(`UPDATE agent_settings SET consecutive_failures = 0 WHERE telegram_id = ?`)
      .run(telegramId);
  }

  /** One full agent cycle. Returns a short summary for logging/tests. */
  async runCycleOnce(
    telegramId: string,
    onNotify?: AgentNotifyFn,
  ): Promise<{ ran: boolean; action: string; detail: string }> {
    this.assertOwner(telegramId);
    const settings = this.getSettings(telegramId);
    if (!settings.enabled) return { ran: false, action: "disabled", detail: "Agent is OFF." };
    if (settings.paused) return { ran: false, action: "paused", detail: "Agent is paused." };

    const today = todayStr();
    // Day rollover: send yesterday's summary once, then reset the counter.
    if (settings.tradesTodayDate && settings.tradesTodayDate !== today) {
      const y = settings.tradesTodayDate;
      const yBuys = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM agent_activity WHERE telegram_id = ? AND action = 'buy'
           AND date(created_at) = ?`,
        )
        .get(telegramId, y) as { n: number };
      const stats = this.agentStats(telegramId);
      if (onNotify && (Number(yBuys.n) > 0 || stats.openAgentPositions > 0)) {
        await onNotify(telegramId, formatAgentDailySummaryText({
          date: y,
          buys: Number(yBuys.n),
          realisedPnlUsd: stats.realisedPnlUsd,
          openAgentPositions: stats.openAgentPositions,
        }));
      }
      this.db
        .prepare(
          `UPDATE agent_settings SET trades_today = 0, trades_today_date = ?, last_summary_date = ?
           WHERE telegram_id = ?`,
        )
        .run(today, y, telegramId);
    }

    const fresh = this.getSettings(telegramId);
    // 0 = unlimited: no daily cap at all.
    if (fresh.maxTradesPerDay > 0 && fresh.tradesToday >= fresh.maxTradesPerDay) {
      return { ran: true, action: "cap", detail: `Daily cap reached (${fresh.tradesToday}/${fresh.maxTradesPerDay} agent trades).` };
    }
    const lastBuy = this.lastAgentBuyAt(telegramId);
    if (lastBuy !== null && Date.now() - lastBuy < AGENT_COOLDOWN_MS) {
      return { ran: true, action: "cooldown", detail: "Cooldown — last agent buy was under 1 minute ago." };
    }

    const userId = this.engine.ensureUser(telegramId);
    const filters = { ...this.scanner.getScanFilters(userId), chain: "solana" as const };
    let previews: TokenPreview[] = [];
    try {
      const [newPairs, trending] = await Promise.all([
        this.scanner.runScan("new", filters, { force: true, userId }),
        this.scanner.runScan("trending", filters, { force: true, userId }),
      ]);
      const seen = new Set<string>();
      const candidates = [...newPairs.results, ...trending.results]
        .filter((t) => t.passedFilters)
        .sort((a, b) => b.score - a.score)
        .filter((t) => {
          if (seen.has(t.pair.mintAddress)) return false;
          seen.add(t.pair.mintAddress);
          return true;
        })
        .slice(0, AGENT_PREVIEW_CANDIDATES);
      // Build full previews SEQUENTIALLY (not in parallel): five
      // simultaneous RPC mint checks tripped the public RPC rate limit
      // (429s) on the first live proof run. A cycle has 2 minutes.
      for (const c of candidates) {
        try {
          previews.push(await buildTokenPreview(c.pair.mintAddress, this.market, this.rpc, "solana"));
        } catch {
          // One bad candidate must not kill the cycle — the rest are
          // still checked. A preview that throws is simply not a setup.
        }
      }
      if (previews.length === 0 && candidates.length > 0) {
        throw new Error("Could not build a preview for any candidate — market data unavailable.");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Scan failed.";
      this.logActivity(telegramId, "error", null, null, `Scan failed: ${msg}`);
      this.bumpFailures(telegramId, onNotify);
      return { ran: true, action: "error", detail: msg };
    }

    // Mark the cycle as run even when nothing is bought.
    this.db
      .prepare(
        `UPDATE agent_settings SET last_scan_at = datetime('now'), cycles_run = cycles_run + 1,
         updated_at = datetime('now') WHERE telegram_id = ?`,
      )
      .run(telegramId);

    const held = new Set(
      this.engine.getOpenPositions(userId).map((p) => p.mint_address),
    );
    const { pick, decisions } = pickSetup({
      previews,
      minScore: fresh.minScore,
      heldMints: held,
      recentlyTradedMints: this.recentlyTradedMints(telegramId),
    });
    for (const d of decisions) {
      if (!d.ok) {
        this.logActivity(telegramId, "skip", d.preview.mintAddress, d.preview.symbol, d.reason);
      }
    }
    if (!pick) {
      this.logActivity(telegramId, "scan", null, null, `No setup this cycle — ${previews.length} candidate(s) checked.`);
      this.resetFailures(telegramId);
      return { ran: true, action: "no-setup", detail: `No setup this cycle (${previews.length} candidates).` };
    }

    // Balance + price guards before any buy attempt.
    const balance = this.engine.getBalance(userId);
    if (balance.sol < fresh.buyAmountSol + 0.01) {
      const reason = `Insufficient paper SOL: ${balance.sol.toFixed(2)} SOL, need ${fresh.buyAmountSol} + fees.`;
      this.logActivity(telegramId, "skip", pick.mintAddress, pick.symbol, reason);
      return { ran: true, action: "skip", detail: reason };
    }
    let solPrice = await this.market.getSolPriceUsd().catch(() => null);
    if (!solPrice || solPrice <= 0) solPrice = this.solPriceFallbackUsd;
    if (!solPrice || solPrice <= 0 || !pick.priceUsd || pick.priceUsd <= 0) {
      const reason = "No live price for the setup or SOL — skipping, never guessing a price.";
      this.logActivity(telegramId, "skip", pick.mintAddress, pick.symbol, reason);
      return { ran: true, action: "skip", detail: reason };
    }

    const idempotencyKey = `agent-${today}-${pick.mintAddress}`;
    try {
      const result = this.engine.buy({
        userId,
        mintAddress: pick.mintAddress,
        symbol: pick.symbol,
        priceUsd: pick.priceUsd,
        solPriceUsd: solPrice,
        fundingCurrency: "SOL",
        fundingAmount: fresh.buyAmountSol,
        idempotencyKey,
        // Scalping exits: tight stop, tight take profit, trailing stop
        // to lock gains fast (0 = trailing off — not passed at all).
        risk: {
          stopLossPct: fresh.stopLossPct,
          takeProfitPct: fresh.takeProfitPct,
          ...(fresh.trailingStopPct > 0 ? { trailingStopPct: fresh.trailingStopPct } : {}),
        },
        source: "agent",
      });
      this.db
        .prepare(
          `UPDATE agent_settings SET trades_today = trades_today + 1, trades_today_date = ?
           WHERE telegram_id = ?`,
        )
        .run(today, telegramId);
      this.resetFailures(telegramId);
      const reason = `score ${pick.score.score}, ${pick.verdict} — strongest setup (Paper)`;
      this.logActivity(telegramId, "buy", pick.mintAddress, pick.symbol, reason, {
        tradeId: result.tradeId,
        positionId: result.positionId,
      });
      if (onNotify) {
        await onNotify(
          telegramId,
          formatAgentBuyNotification({
            symbol: pick.symbol,
            mint: pick.mintAddress,
            score: pick.score.score,
            solAmount: fresh.buyAmountSol,
            quantity: result.quantity,
            priceUsd: result.effectivePriceUsd,
            stopLossPct: fresh.stopLossPct,
            takeProfitPct: fresh.takeProfitPct,
            trailingStopPct: fresh.trailingStopPct,
          }),
        );
      }
      return { ran: true, action: "buy", detail: `Bought ${pick.symbol} — ${reason}.` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Agent buy failed.";
      if (isLimitError(err)) {
        this.logActivity(telegramId, "skip", pick.mintAddress, pick.symbol, `Blocked by a limit: ${msg}`);
        return { ran: true, action: "skip", detail: msg };
      }
      this.logActivity(telegramId, "error", pick.mintAddress, pick.symbol, `Buy failed: ${msg}`);
      this.bumpFailures(telegramId, onNotify);
      return { ran: true, action: "error", detail: msg };
    }
  }

  startChecking(onNotify: AgentNotifyFn, intervalMs: number = AGENT_CYCLE_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runCycleOnce(this.ownerTelegramId, onNotify).catch((err) =>
        logger.error({ err }, "Agent cycle failed"),
      );
    }, intervalMs);
    this.timer.unref?.();
    logger.info({ intervalMs }, "Auto Trading agent loop started (Paper autopilot)");
  }

  stopChecking(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// --- Formatting (Trojan/Maestro/Photon card style) -----------------------

export function formatAgentMenuText(status: AgentStatus): string {
  const s = status.settings;
  const st = status.stats;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🤖 AUTO TRADING  —  Paper (simulated)`,
    DIVIDER,
    ``,
    `One agent, two ways to trade: activate it and it`,
    `scans Solana 24/7 and buys the strongest setups`,
    `on its own — or paste a contract address and let`,
    `it handle that trade. Paper only: no real money,`,
    `no live transactions.`,
    ``,
    `Status: ${s.enabled ? (s.paused ? "⏸️ PAUSED (failures)" : "🟢 ACTIVE — autopilot ON") : "🔴 OFF"}`,
    ``,
    `Buy amount: ${fmtSolAmount(s.buyAmountSol)} SOL per trade`,
    `Min score: ${s.minScore} (STRONG only)  •  Max/day: ${s.maxTradesPerDay === 0 ? "Unlimited" : s.maxTradesPerDay}`,
    `Stop loss: ${s.stopLossPct}%  •  Take profit: ${s.takeProfitPct}%  •  Trail: ${s.trailingStopPct === 0 ? "off" : `${s.trailingStopPct}%`}`,
    `Cycle: every 2 min  •  Cooldown: 1 min between buys`,
    ``,
    `Last scan: ${s.lastScanAt ? s.lastScanAt.replace("T", " ").slice(0, 19) + " UTC" : "never"}`,
    `Cycles run: ${s.cyclesRun}  •  Trades today: ${st.tradesToday}`,
    `Agent buys (all time): ${st.agentBuys}`,
    `Agent realised PnL: ${st.realisedPnlUsd >= 0 ? "+" : ""}${fmtUsdExact(st.realisedPnlUsd)}`,
    `Open agent positions: ${st.openAgentPositions}`,
    ``,
    `Live auto-trading is NOT available: the only`,
    `verified live route is the SOL/devUSDC devnet`,
    `pool, so there is no live "setup" to buy.`,
    `Mainnet auto-trading needs a separate approval.`,
  ];
  return lines.join("\n");
}

export function formatAgentActivityText(rows: AgentActivityRow[]): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🤖 AGENT ACTIVITY`,
    DIVIDER,
    ``,
  ];
  if (rows.length === 0) {
    lines.push(`No agent activity yet.`, ``, `Activate the agent and its decisions will show here.`);
    return lines.join("\n");
  }
  for (const r of rows) {
    const icon = r.action === "buy" ? "🟢 BUY" : r.action === "error" ? "⚠️ ERROR" : r.action === "pause" ? "⏸️ PAUSED" : r.action === "resume" ? "▶️ RESUMED" : r.action === "scan" ? "🔍 SCAN" : "⏭️ SKIP";
    lines.push(`${icon}  ${r.symbol ?? r.mint?.slice(0, 8) ?? ""}`);
    lines.push(`  ${r.reason}`);
    lines.push(`  ${r.createdAt}`);
    lines.push(``);
  }
  return lines.join("\n");
}

export function formatAgentBuyNotification(d: {
  symbol: string;
  mint: string;
  score: number;
  solAmount: number;
  quantity: number;
  priceUsd: number;
  stopLossPct: number;
  takeProfitPct: number;
  trailingStopPct?: number;
}): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `🤖 AGENT BOUGHT  —  Paper (simulated)`,
    DIVIDER,
    ``,
    `${d.symbol}  •  score ${d.score} (STRONG)`,
    `  ${fmtSolAmount(d.solAmount)} SOL  →  ${fmtQty(d.quantity)} ${d.symbol}`,
    `  Price: ${fmtPrice(d.priceUsd)}`,
    ``,
    `Stop loss: ${d.stopLossPct}%  •  Take profit: ${d.takeProfitPct}%${d.trailingStopPct ? `  •  Trail: ${d.trailingStopPct}%` : ""}`,
    `Exits are automatic while Auto Trading is ON —`,
    `that switch is the permission to buy AND sell.`,
    ``,
    `Paper trade — no real money moved.`,
  ].join("\n");
}

export function formatAgentDailySummaryText(d: {
  date: string;
  buys: number;
  realisedPnlUsd: number;
  openAgentPositions: number;
}): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `🤖 AGENT DAILY SUMMARY  —  ${d.date}`,
    DIVIDER,
    ``,
    `Agent buys yesterday: ${d.buys}`,
    `Agent realised PnL (all time): ${d.realisedPnlUsd >= 0 ? "+" : ""}${fmtUsdExact(d.realisedPnlUsd)}`,
    `Open agent positions: ${d.openAgentPositions}`,
    ``,
    `Paper — simulated. No real money moved.`,
  ].join("\n");
}
