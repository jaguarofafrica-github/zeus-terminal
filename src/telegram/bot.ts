import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard } from "grammy";
import { MAIN_MENU_TEXT, mainMenuKeyboard, mainMenuTextFor, navKeyboard, withNav } from "./mainMenu.js";
import {
  formatBalanceText,
  formatPaperWalletText,
  formatStatusText,
  formatTradingSettingsText,
  toggleLabel,
} from "../services/settings.js";
import {
  BUY_AMOUNT_PRESETS_SOL,
  SPEED_LABEL,
  TOGGLE_FIELDS,
  type TradingSettings,
  type TradingSettingsToggle,
  type TradeSpeed,
  type UiMode,
} from "../trading/settings.js";
import {
  DEFAULT_OWNER_TELEGRAM_ID,
  formatDeveloperText,
  isOwner,
  type Diagnostics,
} from "../developer/index.js";
import { formatPreviewText, formatQuickPreviewText, type TokenPreview } from "../analysis/index.js";
import {
  formatAlertSetupText,
  formatAlertsText,
  formatAthBoardText,
  formatFavoritesText,
  formatRecentScansText,
  formatResearchHubText,
  formatSameTickerText,
  formatSearchResultsText,
  formatWalletPortfolioText,
  ResearchService,
  type AlertKind,
  type AthTimeframe,
} from "../services/research.js";
import type { PairInfo } from "../providers/dexscreener.js";
import {
  formatBuyReceiptText,
  formatHistoryText,
  formatPortfolioText,
  formatPositionsText,
  formatSellReceiptText,
  type PaperTradingService,
} from "../services/index.js";
import {
  formatWalletDetailText,
  formatWalletListText,
  walletDisplayName,
  WalletTrackingService,
} from "../services/wallets.js";
import {
  formatPositionRiskText,
  formatRiskSettingsText,
  riskFieldLabel,
  riskFieldValueLabel,
  RiskService,
} from "../services/risk.js";
import {
  formatLiveBuyConfirmText,
  formatLiveBuyReceiptText,
  formatLiveHistoryText,
  formatLiveMenuText,
  formatLivePortfolioText,
  formatLivePositionsText,
  formatLiveSellReceiptText,
  LiveService,
} from "../services/live.js";
import {
  AgentService,
  formatAgentActivityText,
  formatAgentMenuText,
} from "../services/autoTrading.js";
import { DEVUSDC_MINT } from "../providers/orca.js";
import type { LiveBuyResult } from "../trading/liveEngine.js";
import type { RiskSettings } from "../trading/risk.js";
import { isValidSolanaAddress } from "../providers/wallets.js";
import {
  ScannerService,
  formatScanFiltersText,
  formatScanText,
  paginate,
  type ScanKind,
  type ScannerConfig,
} from "../scanner/index.js";
import {
  DEFAULT_SCAN_FILTERS,
  SCAN_CHAINS,
  SCAN_TIMEFRAMES,
  chainLabel,
  formatScanFiltersLine,
  formatThresholdsSummary,
  sourcesForChain,
  type ScanFilters,
  type ScanThresholds,
} from "../scanner/filters.js";
import { isPlausibleSolanaMint } from "../security/index.js";
import { calcBuyQuantity, type FundingCurrency } from "../trading/paperEngine.js";
import { logger } from "../utils/logger.js";
import { DIVIDER, fmtPrice, fmtQty, fmtSolAmount, fmtUsdExact, shortMint, usdToSol } from "../utils/format.js";

/**
 * Telegram bot — UI layer only. No business logic here.
 * Handlers call PaperTradingService; the service calls providers + DB.
 * Every buy/sell has a confirmation screen and an idempotency key,
 * so double-taps cannot create duplicate trades.
 */

export interface BotDeps {
  service: PaperTradingService;
  scanner?: ScannerService;
  /** Research service — TTF / Phanes / Rick features (optional; the
   * Research hub shows a toast without it). */
  research?: ResearchService;
  /** Phase 5 — Wallet Tracking service (optional; menu shows a toast without it). */
  walletService?: WalletTrackingService;
  /** Phase 6 — Risk Management service (optional; settings show a toast without it). */
  riskService?: RiskService;
  /** Phase 7 — Live Trading service, devnet only (optional; the Live
   * menu shows a toast without it). */
  live?: LiveService;
  /** Auto Trading Agent service — Paper autopilot (optional; the Agent
   * menu shows a toast without it). */
  agent?: AgentService;
  /** Phase 8 — Mini App public URL (optional; /miniapp explains when
   * it is not set — the app needs public hosting first). */
  miniAppUrl?: string;
  /** Phase 8 — mint a Mini App login code for a Telegram id (wired in
   * index.ts from the DB; the app exchanges it for a session token). */
  miniAppLogin?: (telegramId: string) => string;
  /** Owner Telegram id for Developer Mode (default: product owner). */
  ownerTelegramId?: string;
  /** Diagnostics collector, wired in index.ts (has market/rpc/db access). */
  diagnostics?: () => Promise<Diagnostics>;
}

interface BuySession {
  step: "awaiting_mint" | "awaiting_funding" | "awaiting_amount" | "awaiting_confirm";
  mint?: string;
  preview?: TokenPreview;
  funding?: FundingCurrency;
  amount?: number;
  idempotencyKey: string;
  createdAt: number;
}

const sessions = new Map<string, BuySession>();
const SESSION_TTL_MS = 10 * 60_000;

/** Persistent Telegram menu (the Menu button) — registered on startup
 * with setMyCommands in index.ts. */
export const BOT_COMMANDS = [
  { command: "start", description: "Show the main menu" },
  { command: "help", description: "How Zeus works" },
  { command: "status", description: "Bot status — Paper ON, Live OFF" },
  { command: "wallet", description: "Your paper wallet balances" },
  { command: "balance", description: "Paper balances" },
  { command: "positions", description: "Open paper positions" },
  { command: "history", description: "Trade history" },
  { command: "settings", description: "Trading Settings" },
  { command: "search", description: "Search tokens by name or symbol" },
  { command: "live", description: "Live Trading (devnet test SOL, owner only)" },
  { command: "agent", description: "Auto Trading agent (Paper autopilot, owner only)" },
  { command: "miniapp", description: "Open the Zeus Mini App in Telegram" },
];

/** Phase 5 — wallet add flow: paste address, then an optional label. */
interface WalletAddSession {
  step: "awaiting_address" | "awaiting_label";
  address?: string;
}
const walletAddSessions = new Map<string, WalletAddSession>();

/** Auto Trading Agent — "Buy by Contract": paste a mint, get the full
 * preview, then buy in Paper (any Solana token) or Live devnet
 * (devUSDC only). */
interface ContractSession {
  step: "awaiting_contract";
}
const contractSessions = new Map<string, ContractSession>();

/** Auto Trading Agent — custom max trades/day: type a number (0–50). */
interface AgentEditSession {
  field: "maxtrades";
}
const agentEditSessions = new Map<string, AgentEditSession>();

/** Trojan settings numeric edit: tap a row, then type a value (or a preset).
 * Only number input is consumed; anything else drops the session and is
 * handled normally, so a pasted mint address is never trapped here. */
type SettingsEditField = "priority_fee" | "tip" | "buy_slippage" | "sell_slippage" | "buy_amount";
interface SettingsEditSession {
  field: SettingsEditField;
}
const settingsEditSessions = new Map<string, SettingsEditSession>();

/** Scanner thresholds numeric edit: tap a row, then type a value (or a
 * preset). Same guard as Trading Settings — only number input is
 * consumed; anything else drops the session and is handled normally, so
 * a pasted mint address is never trapped here. Max age / top-10 can also
 * be turned OFF with a button (their "off" state is not a number). */
type ScanThresholdField =
  | "min_liquidity"
  | "min_mcap"
  | "max_mcap"
  | "min_volume"
  | "min_buys"
  | "max_age"
  | "max_top10";
interface ScanThresholdEditSession {
  field: ScanThresholdField;
}
const scanThresholdEditSessions = new Map<string, ScanThresholdEditSession>();

/** Research — quick vs full preview depth per user (Rick /z vs /x).
 * Default is the full scan; Quick is a tap away on every preview. */
const previewDepth = new Map<string, "quick" | "full">();
/** Research — multi-token search: users waiting to type a query. */
const searchSessions = new Set<string>();
/** Research — last search results per user (index-keyed buttons). */
const searchResults = new Map<string, { query: string; results: PairInfo[] }>();
/** Research — last same-ticker results per user. */
const sameTickerResults = new Map<string, { symbol: string; chain: string; mint: string; results: PairInfo[] }>();
/** Research — alert setup: user typed a custom target price. */
interface AlertPriceSession {
  chain: string;
  mint: string;
  symbol: string;
  kind: "price_above" | "price_below";
}
const alertPriceSessions = new Map<string, AlertPriceSession>();
/** Research — wallet portfolio check: user waiting to paste an address. */
const walletCheckSessions = new Set<string>();

/** Phase 7 — Live buy flow: pick an amount, see the quote, confirm.
 * Only number input is consumed while awaiting a custom amount; anything
 * else drops the session (same guard as the other text flows). */
interface LiveBuySession {
  step: "awaiting_amount" | "awaiting_confirm";
  amountSol?: number;
  quote?: {
    estimatedDevUsdc: number;
    minDevUsdc: number;
    tradeFeeSol: number;
    devUsdcPerSol: number;
    priceUsdPerDevUsdc: number;
    solPriceUsd: number;
    solPriceLive: boolean;
  };
  idempotencyKey: string;
  createdAt: number;
}
const liveBuySessions = new Map<string, LiveBuySession>();

/** Phase 7 — Live sell: position + % chosen, waiting for the confirm tap. */
interface LiveSellSession {
  positionId: number;
  pct: number;
  idempotencyKey: string;
  createdAt: number;
}
const liveSellSessions = new Map<string, LiveSellSession>();

/** A text flow starting cancels any other pending text input, so a typed
 * value can never be eaten by a stale session from another screen. */
function clearTextSessions(tid: string): void {
  walletAddSessions.delete(tid);
  contractSessions.delete(tid);
  agentEditSessions.delete(tid);
  settingsEditSessions.delete(tid);
  scanThresholdEditSessions.delete(tid);
  searchSessions.delete(tid);
  alertPriceSessions.delete(tid);
  walletCheckSessions.delete(tid);
  liveBuySessions.delete(tid);
}

function getSession(telegramId: string): BuySession | undefined {
  const s = sessions.get(telegramId);
  if (!s) return undefined;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) {
    sessions.delete(telegramId);
    return undefined;
  }
  return s;
}
function newSession(telegramId: string): BuySession {
  const s: BuySession = { step: "awaiting_mint", idempotencyKey: randomUUID(), createdAt: Date.now() };
  sessions.set(telegramId, s);
  return s;
}

/** Cycle a setting to the next preset value (agent settings rows). */
function cyclePreset<T>(current: T, presets: readonly T[]): T {
  const i = presets.indexOf(current);
  return presets[(i + 1) % presets.length] ?? presets[0]!;
}

/** Per-user navigation stack. Top = current screen. Back pops to the
 * previous screen; Main Menu always resets to "main". Screen ids are
 * the same strings the callback handler already uses, plus
 * "preview:<chain>:<mint>", "scanner:<kind>:<page>" and "scan:filters:<kind>". */
const navStacks = new Map<string, string[]>();
function pushNav(tid: string, screen: string): void {
  const stack = navStacks.get(tid) ?? ["main"];
  if (stack[stack.length - 1] !== screen) {
    stack.push(screen);
    if (stack.length > 10) stack.shift();
  }
  navStacks.set(tid, stack);
}
function popNav(tid: string): string {
  const stack = navStacks.get(tid) ?? ["main"];
  if (stack.length > 1) stack.pop();
  const parent = stack[stack.length - 1] ?? "main";
  navStacks.set(tid, stack);
  return parent;
}
/** Current screen without popping — Refresh re-renders this one. */
function peekNav(tid: string): string {
  const stack = navStacks.get(tid) ?? ["main"];
  return stack[stack.length - 1] ?? "main";
}
function resetNav(tid: string): void {
  navStacks.set(tid, ["main"]);
}

const HELP_TEXT = [
  "⚡ ZEUS TERMINAL",
  "❓ HELP",
  "━━━━━━━━━━━━━━━━━━",
  "",
  "/start — show the main menu",
  "/help — show this help",
  "/status — bot status (Paper ON, Live OFF)",
  "/balance — paper balances",
  "/positions — open positions",
  "/history — trade history",
  "/settings — Trading Settings",
  "/wallet — paper wallet",
  "",
  "🛒 Buy: tap Buy, paste a Solana mint address,",
  "pick SOL or USDT, pick an amount, confirm.",
  "Your default buy amount lives in Trading Settings.",
  "",
  "💰 Sell: tap Sell, pick a position,",
  "pick 25% / 50% / 100%. Selling over 75% needs",
  "an extra tap while Sell Protection is ON.",
  "",
  "🔎 Scanner: Token Scanner / New Pairs / Trending",
  "list tokens from DexScreener that pass",
  "your filters. Tap a token to preview it —",
  "a scan never buys anything. Pick the chain",
  "(Solana, BSC, Ethereum, Base, Arbitrum, TON),",
  "the timeframe (past 1h / 6h / 24h) and the DEX",
  "source (Pump.fun, PumpSwap, Raydium…) before",
  "you scan. Lists page through 5 at a time,",
  "best 10-layer score first, with a count line",
  "so you see how many passed. Paper trading",
  "stays Solana-only — other chains are scan-only.",
  "",
  "🔄 Refresh: re-renders the screen you are on",
  "with fresh data — it never jumps back to the menu.",
  "",
  "💼 Portfolio / Open Positions / Trade History",
  "show your paper trading. PnL Cards add a compact",
  "PnL block per position and on sell receipts.",
  "",
  "👛 Wallet Tracker: add Solana wallets to watch.",
  "Zeus reports their buys/sells (polling every 5 min,",
  "not real-time). Tracking only — never trades.",
  "",
  "⚙️ Trading Settings: speed (Fast / Turbo / Eco),",
  "simulated priority fee and tip, default buy",
  "amount, buy/sell slippage, and toggles — Confirm",
  "Trades, PnL Cards, Chart Previews, Sell Protection,",
  "MEV Protect (simulated), Auto Buy, Auto Sell.",
  "Risk limits live under 🛡️ Risk limits.",
  "",
  "📱 Mode: Simple shows Buy, Sell, Token Scanner,",
  "Portfolio, Trading Settings and Help. Advanced",
  "shows the full menu. Switch below or in",
  "Trading Settings.",
  "",
  "🛡️ Risk rules: set stop loss, take profit (incl.",
  "partial) and trailing stop on a position. Checked",
  "every 60s on the live price — simulated paper",
  "sells, NOT guaranteed fills. With Auto Sell OFF,",
  "a triggered rule only notifies you.",
  "",
  "🔬 Research (TTF / Phanes / Rick): Search token by",
  "name or symbol, Favorites with live prices, Recent",
  "scans, ATH Board, Token alerts (price / % move /",
  "new ATH, checked every 60s, fire once), Wallet",
  "portfolio (read-only, Solana), Same-ticker look-",
  "alikes, and Quick vs Full scan on every preview.",
  "Research only — nothing here buys or sells.",
  "",
  "🛠️ Developer Mode: owner-only toggle —",
  "shows bot health and diagnostics.",
  "",
  "🔴 Live Trading (devnet, owner only): real",
  "on-chain swaps on Solana devnet with",
  "worthless test SOL — SOL / devUSDC only.",
  "Mainnet is OFF. Enable it in the Live menu,",
  "fund the wallet from the devnet faucet,",
  "then buy with a confirmation screen. Every",
  "receipt has the transaction signature and a",
  "Solscan devnet link. The kill switch stops",
  "new live trades instantly. Risk rules work",
  "on live positions too — with Auto Sell ON a",
  "triggered rule sells for real on devnet.",
  "",
  "Paper Trading first. Live Trading is disabled.",
].join("\n");

/** Basis points → percent without trailing zeros: 50 → "0.5", 100 → "1". */
function trimPct(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, "");
}
function amountKeyboard(funding: FundingCurrency, defaultBuySol = 0.5): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (funding === "SOL") {
    // The six presets from Trading Settings; the user's default is marked ✅.
    BUY_AMOUNT_PRESETS_SOL.forEach((v, i) => {
      kb.text(`${v} SOL${v === defaultBuySol ? " ✅" : ""}`, `buy:amt:${v}`);
      if (i % 3 === 2) kb.row();
    });
  } else {
    kb.text("10 USDT", "buy:amt:10").text("50 USDT", "buy:amt:50").text("100 USDT", "buy:amt:100").row();
  }
  kb.text("Custom amount — type a number", "buy:amt:custom").row().text("❌ Cancel", "buy:cancel");
  return withNav(kb);
}
function confirmKeyboard(): InlineKeyboard {
  return withNav(
    new InlineKeyboard().text("✅ Confirm paper buy", "buy:confirm").text("❌ Cancel", "buy:cancel").row(),
  );
}

export function createBot(token: string, deps?: BotDeps): Bot {
  // grammY defaults to node-fetch, which ignores HTTP_PROXY and cannot reach
  // api.telegram.org from this VM. Use the global Node fetch instead, which
  // respects NODE_USE_ENV_PROXY and the egress proxy, so the hsurr: surrogate
  // token is swapped for the real BotFather token.
  // grammY also passes node-fetch-only options (agent, compress, duplex) and
  // an abort-controller signal that global fetch rejects, so strip those.
  const proxyFetch = async (url: string | URL, init?: RequestInit & Record<string, unknown>) => {
    const { agent, compress, duplex, signal, ...rest } = (init ?? {}) as Record<string, unknown>;
    void agent;
    void compress;
    void duplex;
    void signal;
    return globalThis.fetch(url, rest as RequestInit);
  };
  const bot = new Bot(token, { client: { fetch: proxyFetch as typeof fetch } });
  const service = deps?.service;
  const scanner = deps?.scanner;
  const research = deps?.research;
  const walletService = deps?.walletService;
  const riskService = deps?.riskService;
  const live = deps?.live;
  const agent = deps?.agent;
  const miniAppUrl = deps?.miniAppUrl ?? "";
  const miniAppLogin = deps?.miniAppLogin;
  const ownerTelegramId = deps?.ownerTelegramId ?? DEFAULT_OWNER_TELEGRAM_ID;

  /** Main menu text for this user — Developer badge when mode is ON,
   * plus the Simple/Advanced mode line. The owner also sees the live
   * devnet status line (everyone else sees the plain menu). */
  function menuText(tid: string): string {
    let text = service
      ? mainMenuTextFor(service.isDeveloperMode(tid), service.getUiMode(tid))
      : MAIN_MENU_TEXT;
    if (live && isOwner(tid, ownerTelegramId)) {
      const s = live.engineInstance.getLiveSettings(tid);
      const liveLine = s.killSwitch
        ? "🔴 Live (devnet): ⛔ KILL SWITCH ON"
        : s.liveEnabled
          ? "🔴 Live (devnet): 🟢 ENABLED"
          : "🔴 Live (devnet): OFF";
      text = text.replace(
        "🔴 Live Trading: OFF — Live Trading is DISABLED",
        `🔴 Live Trading: OFF — Live Trading is DISABLED\n${liveLine}`,
      );
    }
    if (agent && isOwner(tid, ownerTelegramId)) {
      const a = agent.getSettings(tid);
      const agentLine = a.enabled
        ? a.paused
          ? "🤖 Auto Trading: ⏸️ PAUSED"
          : "🤖 Auto Trading: 🟢 ACTIVE (Paper)"
        : "🤖 Auto Trading: OFF";
      text = `${text}\n${agentLine}`;
    }
    return text;
  }

  /** Main menu keyboard for this user's mode (Simple = 6 buttons only).
   * The owner gets a Live Trading row in Advanced mode. */
  function menuKeyboard(tid: string): InlineKeyboard {
    const kb = mainMenuKeyboard(service ? service.getUiMode(tid) : "advanced");
    if (live && isOwner(tid, ownerTelegramId) && service?.getUiMode(tid) === "advanced") {
      kb.row().text("🔴 Live Trading (devnet)", "menu:live");
    }
    if (agent && isOwner(tid, ownerTelegramId) && service?.getUiMode(tid) === "advanced") {
      kb.row().text("🤖 Auto Trading", "menu:agent");
    }
    return kb;
  }

  /** Help text + keyboard for this user — includes the mode switch row. */
  function helpTextFor(tid: string): string {
    const mode = service ? service.getUiMode(tid) : "simple";
    return `${HELP_TEXT}\n\n📱 Mode: ${mode === "simple" ? "Simple" : "Advanced"} — tap below to switch.`;
  }
  function helpKeyboard(tid: string): InlineKeyboard {
    const mode = service ? service.getUiMode(tid) : "simple";
    const kb = new InlineKeyboard().text(
      mode === "simple" ? "🖥️ Switch to Advanced Mode" : "📱 Switch to Simple Mode",
      "help:mode",
    );
    return withNav(kb);
  }

  /** Token preview text for this user — honours their Chart Previews
   * toggle and their Quick / Full scan depth (Rick /z vs /x). */
  function previewTextFor(tid: string, preview: TokenPreview): string {
    const chartPreviews = service ? service.getTradingSettings(tid).chart_previews : true;
    if ((previewDepth.get(tid) ?? "full") === "quick") return formatQuickPreviewText(preview);
    return formatPreviewText(preview, { chartPreviews });
  }

  /** Record a first-seen / ATH datapoint for a previewed or scanned
   * token — the ATH board and new-ATH alerts read this back. */
  function recordSeen(tid: string, preview: TokenPreview): void {
    if (!research) return;
    try {
      research.recordSeen(
        tid,
        preview.chainId,
        preview.mintAddress,
        preview.symbol,
        preview.fdvUsd,
        preview.priceUsd,
      );
    } catch {
      // ATH tracking is best-effort — never break a preview over it.
    }
  }

  /** Token preview keyboard: research actions first, then Buy (Solana
   * only), then Back / Main Menu / Refresh. Non-Solana tokens are
   * scan-only, so they get no Buy buttons at all. */
  function previewKeyboard(tid: string, preview: TokenPreview): InlineKeyboard {
    const isFav = research ? research.isFavorite(tid, preview.chainId, preview.mintAddress) : false;
    const depth = previewDepth.get(tid) ?? "full";
    const kb = new InlineKeyboard()
      .text(isFav ? "⭐ Favorited — tap to remove" : "⭐ Favorite", "fav:toggle")
      .text("🔔 Set alert", "prev:alert")
      .row()
      .text("🔀 Same ticker", "prev:same")
      .text(depth === "quick" ? "📄 Full scan" : "⚡ Quick scan", depth === "quick" ? "prevdepth:full" : "prevdepth:quick")
      .row();
    if (preview.chainId === "solana") {
      kb.text("Buy with SOL", "buy:fund:SOL").text("Buy with USDT", "buy:fund:USDT").row();
    }
    // devUSDC is the only token with a verified live route (devnet pool),
    // so its preview also offers the live buy — owner only.
    if (preview.chainId === "solana" && preview.mintAddress === DEVUSDC_MINT && isOwner(tid, ownerTelegramId)) {
      kb.text("🔴 Buy (Live devnet)", "live:buy").row();
    }
    kb.text("❌ Cancel", "buy:cancel");
    return withNav(kb);
  }

  /** Preview keyboard for a token whose Buy buttons must be hidden
   * (non-Solana, scan-only) — previewKeyboard already handles that. */
  function fundingKeyboard(tradeable = true): InlineKeyboard {
    if (!tradeable) return navKeyboard();
    return withNav(
      new InlineKeyboard()
        .text("Buy with SOL", "buy:fund:SOL")
        .text("Buy with USDT", "buy:fund:USDT")
        .row()
        .text("❌ Cancel", "buy:cancel"),
    );
  }

  /** Open positions keyboard: Sell + Risk per position, then Back / Main Menu. */
  function positionsKeyboard(
    view: Awaited<ReturnType<PaperTradingService["positionsViewForTelegram"]>>,
  ): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (const pos of view.positions) {
      kb.text(`Sell ${pos.symbol ?? pos.mint_address.slice(0, 6)}`, `sell:pick:${pos.id}`)
        .text(`🛡️ Risk`, `risk:pos:${pos.id}`)
        .row();
    }
    return withNav(kb);
  }

  /** Developer screen: owner-only toggle + health diagnostics (when ON).
   * Non-owners get a polite denial — the toggle is never rendered for them. */
  async function renderDeveloperScreen(ctx: EditCtx, tid: string): Promise<void> {
    if (!service) {
      await ctx.editMessageText("Developer Mode is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const owner = isOwner(tid, ownerTelegramId);
    const enabled = service.isDeveloperMode(tid);
    let diagnostics: Diagnostics | undefined;
    if (owner && enabled && deps?.diagnostics) {
      try {
        diagnostics = await deps.diagnostics();
      } catch {
        diagnostics = undefined;
      }
    }
    const kb = new InlineKeyboard();
    if (owner) {
      kb.text(
        enabled ? "🟢 Turn Developer Mode OFF" : "🛠️ Turn Developer Mode ON",
        "dev:toggle",
      ).row();
    }
    withNav(kb);
    await ctx.editMessageText(formatDeveloperText({ enabled, owner, diagnostics }), {
      reply_markup: kb,
    });
  }

  /** This user's saved scan filters (chain / timeframe / source). */
  function scanFiltersFor(tid: string): ScanFilters {
    if (!scanner || !service) return { ...DEFAULT_SCAN_FILTERS };
    return scanner.getScanFilters(service.engineInstance.ensureUser(tid));
  }

  /** Scan filter screen keyboard — every row shows the current value. */
  function scanFiltersKeyboard(filters: ScanFilters, kind: ScanKind): InlineKeyboard {
    const kb = new InlineKeyboard();
    kb.text("⛓️ Chain:", "scanf:noop").row();
    SCAN_CHAINS.forEach((c, i) => {
      kb.text(`${c.label}${filters.chain === c.id ? " ✅" : ""}`, `scanf:chain:${kind}:${c.id}`);
      if (i % 3 === 2) kb.row();
    });
    kb.text("⏱️ Timeframe:", "scanf:noop").row();
    for (const t of SCAN_TIMEFRAMES) {
      kb.text(`${t.label}${filters.timeframe === t.id ? " ✅" : ""}`, `scanf:tf:${kind}:${t.id}`);
    }
    kb.row();
    kb.text("🔀 Source:", "scanf:noop").row();
    const sources = sourcesForChain(filters.chain);
    sources.forEach((s, i) => {
      kb.text(`${s.label}${filters.dexSource === s.id ? " ✅" : ""}`, `scanf:dex:${kind}:${s.id}`);
      if (i % 3 === 2) kb.row();
    });
    kb.text("🔎 Scan", `scanf:go:${kind}`).row();
    kb.text("🔧 Scanner Settings", "menu:scanner-settings").row();
    return withNav(kb);
  }

  /** The scan filter screen: chain / timeframe / source, then Scan. */
  async function renderScanFilters(ctx: EditCtx, tid: string, kind: ScanKind): Promise<void> {
    if (!scanner || !service) {
      await ctx.editMessageText("Scanner is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const filters = scanFiltersFor(tid);
    const thresholds = scanner.getThresholds(service.engineInstance.ensureUser(tid));
    await ctx.editMessageText(formatScanFiltersText(filters, kind, thresholds), {
      reply_markup: scanFiltersKeyboard(filters, kind),
    });
  }

  /** Scanner Settings screen text — every row shows its current value. */
  function scannerSettingsText(t: ScanThresholds, f: ScanFilters, c: ScannerConfig): string {
    return [
      "⚡ ZEUS TERMINAL",
      "⚙️ SCANNER SETTINGS",
      "━━━━━━━━━━━━━━━━━━",
      "",
      `💧 Min liquidity: $${t.minLiquidityUsd.toLocaleString()}`,
      `📊 Market cap: $${t.minMarketCapUsd.toLocaleString()} – $${t.maxMarketCapUsd.toLocaleString()}`,
      `📈 Min volume: $${t.minVolumeUsd.toLocaleString()} (per window)`,
      `🛒 Min buys: ${t.minBuys} (per window)`,
      `⏳ Max age: ${t.maxAgeHours === null ? "Off" : `${t.maxAgeHours}h`}`,
      `👥 Max top-10 holders: ${t.maxTop10SharePct === null ? "Off" : `${t.maxTop10SharePct}%`}`,
      ``,
      `Volume and buys apply to your chosen window —`,
      `the 1h window scales them down (÷40 volume,`,
      `÷2 buys). Max age and top-10 are off by`,
      `default; set them to filter harder.`,
      ``,
      `New = pair created within ${c.maxAgeHours}h`,
      `Trending = 24h vol ≥ $${c.highVolumeUsd24h.toLocaleString()}`,
      `  and +${c.trendingPriceChangeH1Pct}% in 1h`,
      `Buy pressure = buys ≥ ${c.minBuyPressurePct}%`,
      ``,
      `Scan filters: ${formatScanFiltersLine(f)}`,
      `Thresholds: ${formatThresholdsSummary(t, f.timeframe)}`,
      ``,
      `Tap a row below to change it.`,
    ].join("\n");
  }

  /** Scanner Settings keyboard — one tap-to-edit row per threshold. */
  function scannerSettingsKeyboard(t: ScanThresholds): InlineKeyboard {
    const money = (n: number): string => `$${n.toLocaleString()}`;
    const kb = new InlineKeyboard();
    kb.text(`💧 Min liquidity: ${money(t.minLiquidityUsd)}`, "scanset:edit:min_liquidity").row();
    kb.text(`📊 MC min: ${money(t.minMarketCapUsd)}`, "scanset:edit:min_mcap").row();
    kb.text(`📊 MC max: ${money(t.maxMarketCapUsd)}`, "scanset:edit:max_mcap").row();
    kb.text(`📈 Min volume: ${money(t.minVolumeUsd)}`, "scanset:edit:min_volume").row();
    kb.text(`🛒 Min buys: ${t.minBuys}`, "scanset:edit:min_buys").row();
    kb.text(
      `⏳ Max age: ${t.maxAgeHours === null ? "Off" : `${t.maxAgeHours}h`}`,
      "scanset:edit:max_age",
    ).row();
    kb.text(
      `👥 Max top-10: ${t.maxTop10SharePct === null ? "Off" : `${t.maxTop10SharePct}%`}`,
      "scanset:edit:max_top10",
    ).row();
    kb.text("↩️ Reset to defaults", "scanset:reset").row();
    kb.text("⚙️ Change scan filters", "scan:filter:all");
    withNav(kb);
    return kb;
  }

  /** Scanner Settings screen — editable thresholds plus the saved scan filters. */
  async function renderScannerSettings(ctx: EditCtx, tid: string): Promise<void> {
    if (!scanner || !service) {
      await ctx.editMessageText("Scanner is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const userId = service.engineInstance.ensureUser(tid);
    const t = scanner.getThresholds(userId);
    const f = scanFiltersFor(tid);
    await ctx.editMessageText(scannerSettingsText(t, f, scanner.getConfig(userId)), {
      reply_markup: scannerSettingsKeyboard(t),
    });
  }

  /** One threshold, its prompt, and its presets for the edit screen. */
  function scanThresholdFieldInfo(
    field: ScanThresholdField,
    t: ScanThresholds,
  ): { title: string; current: string; hint: string; presets: number[]; offable: boolean } {
    switch (field) {
      case "min_liquidity":
        return { title: "MIN LIQUIDITY", current: `$${t.minLiquidityUsd.toLocaleString()}`, hint: "Type a value in USD (0 or more), or tap a preset:", presets: [1000, 8000, 25000, 100000, 500000], offable: false };
      case "min_mcap":
        return { title: "MIN MARKET CAP", current: `$${t.minMarketCapUsd.toLocaleString()}`, hint: "Type a value in USD (0 or more), or tap a preset:", presets: [0, 10000, 50000, 100000, 500000], offable: false };
      case "max_mcap":
        return { title: "MAX MARKET CAP", current: `$${t.maxMarketCapUsd.toLocaleString()}`, hint: "Type a value in USD (0 or more), or tap a preset:", presets: [100000, 1000000, 5000000, 20000000, 100000000], offable: false };
      case "min_volume":
        return { title: "MIN VOLUME  —  per window", current: `$${t.minVolumeUsd.toLocaleString()}`, hint: "Type a value in USD (0 or more), or tap a preset. Applies to your chosen window:", presets: [0, 1000, 10000, 40000, 100000, 500000], offable: false };
      case "min_buys":
        return { title: "MIN BUYS  —  per window", current: `${t.minBuys}`, hint: "Type a whole number (0 or more), or tap a preset. Applies to your chosen window:", presets: [0, 5, 10, 25, 50, 100], offable: false };
      case "max_age":
        return { title: "MAX TOKEN AGE", current: t.maxAgeHours === null ? "Off" : `${t.maxAgeHours}h`, hint: "Type a number of hours (more than 0), tap a preset, or turn it off:", presets: [1, 6, 24, 72, 168], offable: true };
      case "max_top10":
        return { title: "MAX TOP-10 HOLDER SHARE", current: t.maxTop10SharePct === null ? "Off" : `${t.maxTop10SharePct}%`, hint: "Type a percent (0 – 100), tap a preset, or turn it off. Solana only — needs on-chain holder data:", presets: [20, 30, 40, 50, 70], offable: true };
    }
  }

  /** Threshold edit prompt — presets, or type a number. */
  async function renderScanThresholdEdit(ctx: EditCtx, tid: string, field: ScanThresholdField): Promise<void> {
    if (!scanner || !service) {
      await ctx.editMessageText("Scanner is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const t = scanner.getThresholds(service.engineInstance.ensureUser(tid));
    const info = scanThresholdFieldInfo(field, t);
    const kb = new InlineKeyboard();
    const suffix = field === "max_top10" ? "%" : field === "max_age" ? "h" : "";
    for (const v of info.presets) {
      kb.text(`${v.toLocaleString()}${suffix}`, `scanset:val:${field}:${v}`).row();
    }
    if (info.offable) kb.text("❌ Turn OFF", `scanset:off:${field}`).row();
    withNav(kb);
    scanThresholdEditSessions.set(tid, { field });
    await ctx.editMessageText(
      [
        "⚡ ZEUS TERMINAL",
        `⚙️ ${info.title}`,
        "━━━━━━━━━━━━━━━━━━",
        "",
        `Current: ${info.current}`,
        ``,
        info.hint,
      ].join("\n"),
      { reply_markup: kb },
    );
  }

  /** Map an edit field + typed number to a threshold patch. */
  function scanThresholdPatch(field: ScanThresholdField, value: number): Partial<ScanThresholds> {
    switch (field) {
      case "min_liquidity":
        return { minLiquidityUsd: value };
      case "min_mcap":
        return { minMarketCapUsd: value };
      case "max_mcap":
        return { maxMarketCapUsd: value };
      case "min_volume":
        return { minVolumeUsd: value };
      case "min_buys":
        return { minBuys: value };
      case "max_age":
        return { maxAgeHours: value };
      case "max_top10":
        return { maxTop10SharePct: value };
    }
  }

  /**
   * Run a scan and show one page (5 tokens). Page turns reuse the cached
   * result set — runScan returns the cached set without re-fetching.
   * `force` bypasses the result cache (Refresh / tapping Scan).
   */
  async function runScanAndShow(
    ctx: { editMessageText: (t: string, o?: object) => Promise<unknown> },
    kind: ScanKind,
    tid: string,
    page = 1,
    force = false,
  ) {
    if (!scanner || !service) {
      await ctx.editMessageText("Scanner is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const filters = scanFiltersFor(tid);
    const userId = service.engineInstance.ensureUser(tid);
    // A fresh cached set renders at once — no "Scanning…" flash on page
    // turns or Refresh. A cold scan shows the scanning state first.
    const cached = !force ? scanner.peekCached(kind, filters, userId) : null;
    if (!cached) {
      await ctx.editMessageText(
        `🔎 Scanning ${chainLabel(filters.chain)} tokens…\n\n${formatScanFiltersLine(filters)}\n\nDexScreener — a few seconds.`,
        { reply_markup: navKeyboard() },
      );
    }
    try {
      const result = cached ?? (await scanner.runScan(kind, filters, { force, userId }));
      // ATH tracking: every token in the result set gets a first-seen
      // datapoint (best-effort — never breaks the list).
      if (research) {
        for (const r of result.results) {
          try {
            research.recordSeen(tid, r.pair.chainId, r.pair.mintAddress, r.pair.symbol, r.pair.fdvUsd, r.pair.priceUsd);
          } catch {
            // ignore — ATH tracking must not break a scan
          }
        }
      }
      const pageInfo = paginate(result.results, page);
      const kb = new InlineKeyboard();
      for (const r of pageInfo.items) {
        kb.text(`🔍 ${r.pair.symbol}`, `scan:pick:${r.pair.chainId}:${r.pair.mintAddress}`).row();
      }
      if (pageInfo.totalPages > 1) {
        if (pageInfo.page > 1) kb.text("⬅️ Prev", `scan:page:${kind}:${pageInfo.page - 1}`);
        if (pageInfo.page < pageInfo.totalPages) kb.text("Next ➡️", `scan:page:${kind}:${pageInfo.page + 1}`);
        kb.row();
      }
      kb.text("🔍 Search token", "menu:search").text("⚙️ Change filters", `scan:filter:${kind}`).row();
      withNav(kb);
      await ctx.editMessageText(formatScanText(result, scanner.getConfig(userId), { page: pageInfo.page }), {
        reply_markup: kb,
      });
    } catch (err) {
      await ctx.editMessageText(
        `⚡ ZEUS TERMINAL\n🔎 TOKEN SCANNER\n━━━━━━━━━━━━━━━━━━\n\nScanner failed — no tokens listed:\n${err instanceof Error ? err.message : "unknown error"}\n\nTry again in a minute.`,
        { reply_markup: navKeyboard() },
      );
    }
  }

  type EditCtx = {
    editMessageText: (t: string, o?: object) => Promise<unknown>;
  };

  /** Phase 5 — Wallet Tracker list screen (owner-only). */
  async function renderWalletList(ctx: EditCtx, tid: string): Promise<void> {
    if (!walletService) {
      await ctx.editMessageText("Wallet Tracker is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    if (!isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "👛 WALLET TRACKER", "━━━━━━━━━━━━━━━━━━", "", "Wallet Tracker is owner-only for now."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const wallets = walletService.listWallets(tid);
    const kb = new InlineKeyboard();
    for (const w of wallets) {
      kb.text(`👛 ${walletDisplayName(w)}`, `wallet:view:${w.id}`).row();
    }
    kb.text("➕ Add wallet", "wallet:add");
    withNav(kb);
    await ctx.editMessageText(formatWalletListText(wallets), { reply_markup: kb });
  }

  /** Phase 6 — one tracked wallet: stats + recent activity. */
  async function renderWalletDetail(ctx: EditCtx, tid: string, walletId: number): Promise<void> {
    if (!walletService || !service) return;
    const detail = walletService.getWalletDetail(tid, walletId);
    if (!detail) {
      await renderWalletList(ctx, tid);
      return;
    }
    const rate = await service.getSolPriceLive();
    const kb = new InlineKeyboard()
      .text(detail.wallet.notify_on ? "🔔 Alerts: ON" : "🔕 Alerts: OFF", `wallet:notify:${walletId}`)
      .text("🗑️ Remove", `wallet:remove:${walletId}`)
      .row();
    withNav(kb);
    await ctx.editMessageText(formatWalletDetailText(detail, rate), { reply_markup: kb });
  }

  /** Phase 6 — Trading Settings (risk limits) screen. */
  async function renderRiskSettings(ctx: EditCtx, tid: string): Promise<void> {
    if (!riskService || !service) {
      await ctx.editMessageText("Trading Settings are not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const settings = riskService.getRiskSettings(tid);
    const rate = await service.getSolPriceLive();
    const kb = new InlineKeyboard();
    const fields: (keyof RiskSettings)[] = [
      "max_position_size_usd",
      "max_open_positions",
      "max_exposure_pct",
      "daily_loss_limit_usd",
      "per_trade_risk_usd",
      "max_slippage_bps",
      "max_fee_bps",
    ];
    for (const f of fields) {
      kb.text(`${riskFieldLabel(f)}: ${riskFieldValueLabel(f, settings[f])}`, `risk:field:${f}`).row();
    }
    withNav(kb);
    await ctx.editMessageText(formatRiskSettingsText(settings, rate), { reply_markup: kb });
  }

  /** Phase 6 — one setting: preset buttons to pick a new value. */
  const RISK_FIELD_PRESETS: Record<keyof RiskSettings, number[]> = {
    max_position_size_usd: [100, 250, 500, 1000, 0],
    max_open_positions: [1, 3, 5, 10, 0],
    max_exposure_pct: [50, 80, 100],
    daily_loss_limit_usd: [25, 50, 100, 250, 0],
    per_trade_risk_usd: [25, 50, 100, 250, 0],
    max_slippage_bps: [50, 100, 200, 500],
    max_fee_bps: [30, 50, 100],
  };

  async function renderRiskField(ctx: EditCtx, tid: string, field: keyof RiskSettings): Promise<void> {
    if (!riskService) {
      await ctx.editMessageText("Trading Settings are not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const settings = riskService.getRiskSettings(tid);
    const kb = new InlineKeyboard();
    for (const v of RISK_FIELD_PRESETS[field]) {
      kb.text(
        `${riskFieldValueLabel(field, v)}${settings[field] === v ? " ✅" : ""}`,
        `risk:set:${field}:${v}`,
      ).row();
    }
    withNav(kb);
    await ctx.editMessageText(
      [
        "⚡ ZEUS TERMINAL",
        `⚙️ ${riskFieldLabel(field).toUpperCase()}`,
        "━━━━━━━━━━━━━━━━━━",
        "",
        `Current: ${riskFieldValueLabel(field, settings[field])}`,
        ``,
        field === "max_position_size_usd" || field === "per_trade_risk_usd" || field === "daily_loss_limit_usd"
          ? "0 = OFF (unlimited)."
          : field === "max_open_positions"
            ? "0 = OFF (unlimited)."
            : "Pick a new value:",
      ].join("\n"),
      { reply_markup: kb },
    );
  }

  /** Trojan-style Trading Settings keyboard — every row shows its value. */
  function tradingSettingsKeyboard(s: TradingSettings): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (const speed of ["fast", "turbo", "eco"] as const) {
      kb.text(`${SPEED_LABEL[speed]}${s.speed === speed ? " ✅" : ""}`, `set:speed:${speed}`);
    }
    kb.row();
    kb.text(`Priority fee: ${s.priority_fee_sol} SOL (simulated)`, "set:edit:priority_fee").row();
    kb.text(`Tip: ${s.tip_sol} SOL (simulated)`, "set:edit:tip").row();
    kb.text(`Default buy: ${s.default_buy_amount_sol} SOL`, "set:edit:buy_amount").row();
    kb.text(`Buy slippage: ${trimPct(s.buy_slippage_bps)}%`, "set:edit:buy_slippage").row();
    kb.text(`Sell slippage: ${trimPct(s.sell_slippage_bps)}%`, "set:edit:sell_slippage").row();
    for (const field of TOGGLE_FIELDS) {
      kb.text(`${toggleLabel(field)}: ${s[field] ? "ON ✅" : "OFF"}`, `set:toggle:${field}`).row();
    }
    kb.text(`📱 Mode: ${s.ui_mode === "simple" ? "Simple" : "Advanced"} — tap to switch`, "set:mode").row();
    kb.text("🛡️ Risk limits", "menu:risk-settings").row();
    return withNav(kb);
  }

  /** Trojan-style Trading Settings screen (speed, fees, presets, toggles, mode). */
  async function renderTradingSettings(ctx: EditCtx, tid: string): Promise<void> {
    if (!service) {
      await ctx.editMessageText("Trading Settings are not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const s = service.getTradingSettings(tid);
    const rate = await service.getSolPriceLive();
    await ctx.editMessageText(formatTradingSettingsText(s, rate), { reply_markup: tradingSettingsKeyboard(s) });
  }

  /** One setting: preset buttons to pick a new value (or type a custom one). */
  async function renderSettingsEdit(ctx: EditCtx, tid: string, field: SettingsEditField): Promise<void> {
    if (!service) {
      await ctx.editMessageText("Trading Settings are not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const s = service.getTradingSettings(tid);
    const kb = new InlineKeyboard();
    let title = "";
    let current = "";
    let hint = "";
    if (field === "priority_fee") {
      title = "PRIORITY FEE  —  simulated";
      current = `${s.priority_fee_sol} SOL`;
      hint = "Type a value in SOL (0 – 0.1), or tap a preset:";
      for (const v of [0.0005, 0.0015, 0.003, 0.005]) {
        kb.text(`${v} SOL${s.priority_fee_sol === v ? " ✅" : ""}`, `set:val:priority_fee:${v}`).row();
      }
      settingsEditSessions.set(tid, { field });
    } else if (field === "tip") {
      title = "TIP  —  simulated";
      current = `${s.tip_sol} SOL`;
      hint = "Type a value in SOL (0 – 0.1), or tap a preset:";
      for (const v of [0, 0.0005, 0.0015, 0.003]) {
        kb.text(`${v} SOL${s.tip_sol === v ? " ✅" : ""}`, `set:val:tip:${v}`).row();
      }
      settingsEditSessions.set(tid, { field });
    } else if (field === "buy_amount") {
      title = "DEFAULT BUY AMOUNT";
      current = `${s.default_buy_amount_sol} SOL`;
      hint = "Tap a preset — this is the default in the Buy flow:";
      for (const v of BUY_AMOUNT_PRESETS_SOL) {
        kb.text(`${v} SOL${s.default_buy_amount_sol === v ? " ✅" : ""}`, `set:val:buy_amount:${v}`).row();
      }
    } else {
      const isBuy = field === "buy_slippage";
      title = isBuy ? "BUY SLIPPAGE" : "SELL SLIPPAGE";
      const bps = isBuy ? s.buy_slippage_bps : s.sell_slippage_bps;
      current = `${trimPct(bps)}%`;
      hint = "Type a percent (0 – 5), e.g. 0.5, or tap a preset:";
      for (const v of [0.1, 0.25, 0.5, 1, 2]) {
        kb.text(`${v}%${bps === Math.round(v * 100) ? " ✅" : ""}`, `set:val:${field}:${v}`).row();
      }
      settingsEditSessions.set(tid, { field });
    }
    withNav(kb);
    await ctx.editMessageText(
      [
        "⚡ ZEUS TERMINAL",
        `⚙️ ${title}`,
        "━━━━━━━━━━━━━━━━━━",
        "",
        `Current: ${current}`,
        ``,
        hint,
        ``,
        field === "buy_amount"
          ? ""
          : "The paper engine never charges priority fees or tips — simulated only.",
      ].join("\n"),
      { reply_markup: kb },
    );
  }

  /** Phase 6 — stop loss / take profit / trailing stop for one position. */
  async function renderPositionRisk(ctx: EditCtx, tid: string, positionId: number): Promise<void> {
    if (!riskService || !service) {
      await ctx.editMessageText("Risk rules are not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const userId = service.engineInstance.ensureUser(tid);
    const pos = service.engineInstance.getPositionById(userId, positionId);
    if (!pos) {
      await ctx.editMessageText("Position not found.", { reply_markup: navKeyboard() });
      return;
    }
    const rule = riskService.getPositionRule(tid, positionId);
    const kb = new InlineKeyboard();
    kb.text("Stop loss:", "risk:noop").row();
    for (const v of [10, 20, 30]) {
      kb.text(`${v}%${rule?.stop_loss_pct === v ? " ✅" : ""}`, `risk:pos:${positionId}:sl:${v}`);
    }
    kb.text(`OFF${rule?.stop_loss_pct === null || rule?.stop_loss_pct === undefined ? " ✅" : ""}`, `risk:pos:${positionId}:sl:off`).row();
    kb.text("Take profit:", "risk:noop").row();
    for (const v of [25, 50, 100]) {
      kb.text(`${v}%${rule?.take_profit_pct === v ? " ✅" : ""}`, `risk:pos:${positionId}:tp:${v}`);
    }
    kb.text(`OFF${rule?.take_profit_pct === null || rule?.take_profit_pct === undefined ? " ✅" : ""}`, `risk:pos:${positionId}:tp:off`).row();
    kb.text("TP sells:", "risk:noop").row();
    for (const v of [25, 50, 100]) {
      kb.text(`${v}%${(rule?.take_profit_sell_pct ?? 100) === v ? " ✅" : ""}`, `risk:pos:${positionId}:tpsell:${v}`);
    }
    kb.row();
    kb.text("Trailing stop:", "risk:noop").row();
    for (const v of [10, 20]) {
      kb.text(`${v}%${rule?.trailing_stop_pct === v ? " ✅" : ""}`, `risk:pos:${positionId}:trail:${v}`);
    }
    kb.text(`OFF${rule?.trailing_stop_pct === null || rule?.trailing_stop_pct === undefined ? " ✅" : ""}`, `risk:pos:${positionId}:trail:off`).row();
    withNav(kb);
    await ctx.editMessageText(
      formatPositionRiskText(pos.symbol ?? pos.mint_address.slice(0, 8), pos.avg_entry_price, rule),
      { reply_markup: kb },
    );
  }

  /** Research hub — the TTF / Phanes / Rick tools in one place. */
  function researchHubKeyboard(): InlineKeyboard {
    return withNav(
      new InlineKeyboard()
        .text("🔍 Search token", "research:search")
        .text("⭐ Favorites", "research:favorites")
        .row()
        .text("🕐 Recent scans", "research:recent")
        .text("🏆 ATH Board", "research:ath")
        .row()
        .text("🔔 Token alerts", "research:alerts")
        .text("👛 Wallet portfolio", "research:wallet-check")
        .row()
        .text("📋 Buy by Contract", "agent:contract")
        .row(),
    );
  }

  async function renderResearchHub(ctx: EditCtx, tid: string): Promise<void> {
    if (!research) {
      await ctx.editMessageText("Research is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    await ctx.editMessageText(formatResearchHubText(), { reply_markup: researchHubKeyboard() });
  }

  async function renderFavorites(ctx: EditCtx, tid: string): Promise<void> {
    if (!research) {
      await ctx.editMessageText("Research is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const favs = await research.listFavoritesWithPrices(tid);
    const kb = new InlineKeyboard();
    for (const f of favs) {
      kb.text(`🔍 ${f.symbol ?? shortMint(f.mintAddress)}`, `fav:view:${f.id}`)
        .text("🗑️", `fav:remove:${f.id}`)
        .row();
    }
    withNav(kb);
    await ctx.editMessageText(formatFavoritesText(favs), { reply_markup: kb });
  }

  async function renderRecentScans(ctx: EditCtx, tid: string): Promise<void> {
    if (!research) {
      await ctx.editMessageText("Research is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const rows = research.recentScans(10);
    const kb = new InlineKeyboard();
    for (const r of rows) {
      kb.text(`🔍 ${r.symbol ?? shortMint(r.mintAddress)}`, `recent:${r.id}`).row();
    }
    withNav(kb);
    await ctx.editMessageText(formatRecentScansText(rows), { reply_markup: kb });
  }

  async function renderAthBoard(ctx: EditCtx, tid: string, timeframe: AthTimeframe): Promise<void> {
    if (!research) {
      await ctx.editMessageText("Research is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const rows = research.athBoard(tid, timeframe);
    const kb = new InlineKeyboard();
    for (const tf of ["24h", "7d", "all"] as const) {
      kb.text(`${tf === "24h" ? "Past 24h" : tf === "7d" ? "Past 7d" : "All time"}${timeframe === tf ? " ✅" : ""}`, `ath:tf:${tf}`);
    }
    kb.row();
    withNav(kb);
    await ctx.editMessageText(formatAthBoardText(rows, timeframe), { reply_markup: kb });
  }

  async function renderAlerts(ctx: EditCtx, tid: string): Promise<void> {
    if (!research) {
      await ctx.editMessageText("Research is not configured yet.", { reply_markup: navKeyboard() });
      return;
    }
    const alerts = research.listAlerts(tid);
    const kb = new InlineKeyboard();
    for (const a of alerts) {
      if (a.status === "active") {
        kb.text(`❌ Cancel ${a.symbol ?? shortMint(a.mintAddress)}`, `alert:cancel:${a.id}`).row();
      }
    }
    withNav(kb);
    await ctx.editMessageText(formatAlertsText(alerts), { reply_markup: kb });
  }

  /** Multi-token search results (Rick /ds) — from the in-memory store. */
  async function renderSearchResults(ctx: EditCtx, tid: string): Promise<void> {
    const stored = searchResults.get(tid);
    if (!stored) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔍 SEARCH", "━━━━━━━━━━━━━━━━━━", "", "No search yet — tap 🔍 Search token and type a name, symbol or address."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const kb = new InlineKeyboard();
    stored.results.forEach((p, i) => {
      kb.text(`🔍 ${p.symbol} (${p.chainId})`, `search:pick:${i}`).row();
    });
    withNav(kb);
    await ctx.editMessageText(formatSearchResultsText(stored.query, stored.results), { reply_markup: kb });
  }

  /** Same-ticker lookalikes (Rick /pvp) — from the in-memory store. */
  async function renderSameTicker(ctx: EditCtx, tid: string): Promise<void> {
    const stored = sameTickerResults.get(tid);
    if (!stored) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔀 SAME TICKER", "━━━━━━━━━━━━━━━━━━", "", "Open a token preview first, then tap 🔀 Same ticker."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const kb = new InlineKeyboard();
    stored.results.forEach((p, i) => {
      kb.text(`🔍 ${p.symbol} (${p.chainId})`, `same:pick:${i}`).row();
    });
    withNav(kb);
    await ctx.editMessageText(formatSameTickerText(stored.symbol, stored.results, stored.chain), { reply_markup: kb });
  }

  /** Alert setup for the token in the current buy session. */
  async function renderAlertSetup(ctx: EditCtx, tid: string): Promise<void> {
    const s = getSession(tid);
    if (!s?.preview) {
      await ctx.editMessageText("Open a token preview first, then tap 🔔 Set alert.", { reply_markup: navKeyboard() });
      return;
    }
    const kb = withNav(
      new InlineKeyboard()
        .text("📈 +20% move", "alert:set:pct:20")
        .text("📉 −20% move", "alert:set:pct:-20")
        .row()
        .text("🎯 Price above… (type)", "alert:set:above")
        .text("🎯 Price below… (type)", "alert:set:below")
        .row()
        .text("🏆 New all-time high", "alert:set:ath")
        .row(),
    );
    await ctx.editMessageText(formatAlertSetupText(s.preview.symbol, s.preview.priceUsd), { reply_markup: kb });
  }

  /** Wallet portfolio prompt — the address comes as typed text. */
  async function renderWalletCheckPrompt(ctx: EditCtx, tid: string): Promise<void> {
    clearTextSessions(tid);
    walletCheckSessions.add(tid);
    await ctx.editMessageText(
      [
        "⚡ ZEUS TERMINAL",
        "👛 WALLET PORTFOLIO  —  read-only",
        "━━━━━━━━━━━━━━━━━━",
        "",
        "Paste a Solana wallet address to see its",
        "token holdings (SOL + tokens, valued live).",
        "",
        "Solana only — other chains are not supported",
        "for this view yet.",
        "",
        "No private keys — Zeus only reads public",
        "on-chain data. Never paste a private key.",
      ].join("\n"),
      { reply_markup: navKeyboard() },
    );
  }

  /** Phase 7 — Live Trading menu (owner only). Non-owners get a polite
   * denial — the toggle and wallet are never rendered for them. */
  async function renderLiveMenu(ctx: EditCtx, tid: string): Promise<void> {
    if (!live) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔴 LIVE TRADING", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is not configured yet."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    if (!isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔴 LIVE TRADING", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only.", "", "Paper Trading works the same for you."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const engine = live.engineInstance;
    const settings = engine.getLiveSettings(tid);
    const wallet = engine.getWallet(tid);
    const balances = wallet ? await engine.getBalances(tid) : { sol: null, devUsdc: null };
    const solPrice = await engine.getSolPrice();
    const kb = new InlineKeyboard();
    if (!settings.liveEnabled) {
      kb.text("🟢 Enable Live Trading (devnet)", "live:toggle").row();
    } else {
      kb.text("🛒 Buy devUSDC (LIVE)", "live:buy").text("💰 Sell (LIVE)", "live:positions").row();
      kb.text("🔴 Disable Live Trading", "live:toggle").row();
    }
    kb.text("💧 Fund wallet (devnet faucet)", "live:fund").row();
    kb.text("📋 Buy by Contract", "agent:contract").row();
    kb.text("💼 Live Portfolio", "live:portfolio").text("📂 Live Positions", "live:positions").row();
    kb.text("📜 Live History", "live:history").row();
    if (settings.liveEnabled) {
      kb.text(settings.killSwitch ? "✅ Kill switch is ON — tap to lift" : "⛔ Kill switch — disable live trading", "live:kill").row();
    }
    withNav(kb);
    await ctx.editMessageText(
      formatLiveMenuText({
        enabled: settings.liveEnabled,
        killSwitch: settings.killSwitch,
        wallet,
        solBalance: balances.sol,
        devUsdcBalance: balances.devUsdc,
        solPriceUsd: solPrice.live ? solPrice.priceUsd : null,
      }),
      { reply_markup: kb },
    );
  }

  /** Auto Trading Agent menu (owner only). Non-owners get a polite
   * denial — the toggle is never rendered for them. The agent trades
   * in Paper only; live auto-trading does not exist in this build. */
  async function agentMenuContent(tid: string): Promise<{ text: string; kb: InlineKeyboard }> {
    if (!agent) {
      return {
        text: ["⚡ ZEUS TERMINAL", "🤖 AUTO TRADING", "━━━━━━━━━━━━━━━━━━", "", "Auto Trading is not configured yet."].join("\n"),
        kb: navKeyboard(),
      };
    }
    if (!isOwner(tid, ownerTelegramId)) {
      return {
        text: ["⚡ ZEUS TERMINAL", "🤖 AUTO TRADING", "━━━━━━━━━━━━━━━━━━", "", "Auto Trading is owner-only.", "", "Paper Trading works the same for you."].join("\n"),
        kb: navKeyboard(),
      };
    }
    const status = agent.getStatus(tid);
    const kb = new InlineKeyboard();
    kb.text(
      status.settings.enabled ? "🔴 Deactivate Auto Trading" : "🟢 Activate Auto Trading",
      "agent:toggle",
    ).row();
    kb.text("📋 Buy by Contract", "agent:contract").row();
    kb.text("⚙️ Agent Settings", "agent:settings").text("📜 Activity Log", "agent:activity").row();
    withNav(kb);
    return { text: formatAgentMenuText(status), kb };
  }

  async function renderAgentMenu(ctx: EditCtx, tid: string): Promise<void> {
    const { text, kb } = await agentMenuContent(tid);
    await ctx.editMessageText(text, { reply_markup: kb });
  }

  /** Agent settings — tap a row to cycle to the next preset. */
  async function renderAgentSettings(ctx: EditCtx, tid: string): Promise<void> {
    if (!agent || !isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🤖 AGENT SETTINGS", "━━━━━━━━━━━━━━━━━━", "", "Auto Trading is owner-only."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const s = agent.getSettings(tid);
    const maxLabel = s.maxTradesPerDay === 0 ? "Unlimited" : String(s.maxTradesPerDay);
    const kb = new InlineKeyboard()
      .text(`Buy amount: ${fmtSolAmount(s.buyAmountSol)} SOL — tap to change`, "agent:set:amount").row()
      .text(`Max trades/day: ${maxLabel} — tap to change`, "agent:set:maxtrades").row()
      .text(`✏️ Custom max trades/day — type a number`, "agent:custom:maxtrades").row()
      .text(`Min score: ${s.minScore} — tap to change`, "agent:set:minscore").row()
      .text(`Stop loss: ${s.stopLossPct}% — tap to change`, "agent:set:sl").row()
      .text(`Take profit: ${s.takeProfitPct}% — tap to change`, "agent:set:tp").row()
      .text(`Trailing stop: ${s.trailingStopPct === 0 ? "off" : `${s.trailingStopPct}%`} — tap to change`, "agent:set:trail").row();
    withNav(kb);
    await ctx.editMessageText(
      [
        `⚡ ZEUS TERMINAL`,
        `🤖 AGENT SETTINGS  —  Paper (simulated)`,
        DIVIDER,
        ``,
        `Tap a row to cycle to the next value.`,
        `Custom: type any number 0–50 (0 = unlimited).`,
        ``,
        `Buy amount: ${fmtSolAmount(s.buyAmountSol)} SOL per trade`,
        `Max trades/day: ${maxLabel}`,
        `Min score: ${s.minScore} (STRONG only)`,
        `Stop loss: ${s.stopLossPct}%  •  Take profit: ${s.takeProfitPct}%  •  Trail: ${s.trailingStopPct === 0 ? "off" : `${s.trailingStopPct}%`}`,
        `Cycle: every 2 min  •  Cooldown: 1 min between buys`,
        ``,
        `Risk rules are attached to every agent position.`,
        `Exits are automatic while Auto Trading is ON —`,
        `that switch is the permission to buy AND sell.`,
        `Turn Auto Trading off and exits follow the`,
        `Auto Sell switch instead.`,
      ].join("\n"),
      { reply_markup: kb },
    );
  }

  /** Agent activity log — every decision with its reason. */
  async function renderAgentActivity(ctx: EditCtx, tid: string): Promise<void> {
    if (!agent || !isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🤖 AGENT ACTIVITY", "━━━━━━━━━━━━━━━━━━", "", "Auto Trading is owner-only."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    await ctx.editMessageText(formatAgentActivityText(agent.recentActivity(tid, 10)), {
      reply_markup: withNav(new InlineKeyboard()),
    });
  }

  /** Phase 7 — Live positions (owner only), with Sell + Risk per position. */
  async function renderLivePositions(ctx: EditCtx, tid: string): Promise<void> {
    if (!live || !isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔴 LIVE POSITIONS", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const engine = live.engineInstance;
    const positions = engine.livePositions(tid);
    const current = positions.length > 0 ? await engine.currentDevUsdcPriceUsd(tid) : null;
    const { priceUsd } = await engine.getSolPrice();
    const kb = new InlineKeyboard();
    for (const p of positions) {
      kb.text(`💰 Sell ${p.symbol ?? "devUSDC"}`, `live:sell:pick:${p.id}`)
        .text(`🛡️ Risk`, `live:risk:${p.id}`)
        .row();
    }
    withNav(kb);
    await ctx.editMessageText(formatLivePositionsText(positions, current, priceUsd), { reply_markup: kb });
  }

  /** Phase 7 — Live trade history (owner only). */
  async function renderLiveHistory(ctx: EditCtx, tid: string): Promise<void> {
    if (!live || !isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔴 LIVE HISTORY", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const engine = live.engineInstance;
    const trades = engine.liveTrades(tid, 20);
    const { priceUsd, live: priceLive } = await engine.getSolPrice();
    await ctx.editMessageText(formatLiveHistoryText(trades, priceLive ? priceUsd : null), {
      reply_markup: navKeyboard(),
    });
  }

  /** Phase 7 — Live portfolio (owner only). */
  async function renderLivePortfolio(ctx: EditCtx, tid: string): Promise<void> {
    if (!live || !isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔴 LIVE PORTFOLIO", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const engine = live.engineInstance;
    const positions = engine.livePositions(tid);
    const balances = await engine.getBalances(tid);
    const current = positions.length > 0 ? await engine.currentDevUsdcPriceUsd(tid) : null;
    const { priceUsd, live: priceLive } = await engine.getSolPrice();
    await ctx.editMessageText(
      formatLivePortfolioText({
        positions,
        currentPriceUsd: current,
        solBalance: balances.sol,
        devUsdcBalance: balances.devUsdc,
        solPriceUsd: priceLive ? priceUsd : null,
      }),
      { reply_markup: navKeyboard() },
    );
  }

  /** Phase 7 — Risk rules for one live position (owner only). Preset
   * buttons only: stop loss 10/20/30%, take profit 25/50/100% (sells
   * 100%), trailing stop 10/20%, or clear. Checked every 60s; with
   * Auto Sell ON a triggered rule sells for REAL on devnet. */
  async function renderLiveRisk(ctx: EditCtx, tid: string, positionId: number): Promise<void> {
    if (!live || !isOwner(tid, ownerTelegramId)) {
      await ctx.editMessageText(
        ["⚡ ZEUS TERMINAL", "🔴 LIVE RISK", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only."].join("\n"),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    const engine = live.engineInstance;
    const userId = service?.engineInstance.ensureUser(tid) ?? 0;
    const pos = engine.getLivePositionById(userId, positionId);
    if (!pos) {
      await ctx.editMessageText("Live position not found — it may already be closed.", {
        reply_markup: navKeyboard(),
      });
      return;
    }
    const rule = engine.getLivePositionRule(positionId);
    const lines = [
      `⚡ ZEUS TERMINAL`,
      `🛡️ LIVE RISK RULES  —  ${pos.symbol ?? "devUSDC"}`,
      `━━━━━━━━━━━━━━━━━━`,
      ``,
      `Entry: ${fmtPrice(pos.avgEntryPriceUsd)} per devUSDC`,
      `Qty: ${fmtQty(pos.quantity)}`,
      ``,
      `Stop loss: ${rule?.stop_loss_pct != null ? `${rule.stop_loss_pct}%` : "OFF"}`,
      `Take profit: ${rule?.take_profit_pct != null ? `${rule.take_profit_pct}%` : "OFF"}`,
      `Trailing stop: ${rule?.trailing_stop_pct != null ? `${rule.trailing_stop_pct}%` : "OFF"}`,
      ``,
      `Checked every 60s on the pool price. With`,
      `Auto Sell ON a triggered rule sells for`,
      `REAL on devnet — not a guaranteed fill.`,
      `With Auto Sell OFF it only notifies you.`,
      ``,
      rule?.status === "triggered" ? `⚠️ This rule already fired (${rule.triggered_reason ?? "triggered"}). Set new rules to re-arm.` : `Tap below to set a rule.`,
    ];
    const kb = new InlineKeyboard()
      .text("🛑 SL 10%", `live:risk:set:${positionId}:sl:10`)
      .text("🛑 SL 20%", `live:risk:set:${positionId}:sl:20`)
      .text("🛑 SL 30%", `live:risk:set:${positionId}:sl:30`)
      .row()
      .text("🎯 TP 25%", `live:risk:set:${positionId}:tp:25`)
      .text("🎯 TP 50%", `live:risk:set:${positionId}:tp:50`)
      .text("🎯 TP 100%", `live:risk:set:${positionId}:tp:100`)
      .row()
      .text("📈 Trail 10%", `live:risk:set:${positionId}:trail:10`)
      .text("📈 Trail 20%", `live:risk:set:${positionId}:trail:20`)
      .row()
      .text("🧹 Clear rules", `live:risk:clear:${positionId}`);
    withNav(kb);
    await ctx.editMessageText(lines.join("\n"), { reply_markup: kb });
  }

  /** Phase 7 — Live buy amount screen (owner only). */
  function liveBuyAmountKeyboard(): InlineKeyboard {
    return withNav(
      new InlineKeyboard()
        .text("0.05 SOL", "live:buy:amt:0.05")
        .text("0.1 SOL", "live:buy:amt:0.1")
        .text("0.25 SOL", "live:buy:amt:0.25")
        .row()
        .text("Custom amount — type a number", "live:buy:amt:custom")
        .row()
        .text("❌ Cancel", "live:buy:cancel"),
    );
  }

  /** Phase 7 — Execute a confirmed live buy and show the receipt. */
  async function executeLiveBuy(
    ctx: { editMessageText: (t: string, o?: object) => Promise<unknown> },
    tid: string,
    s: LiveBuySession,
  ): Promise<void> {
    if (!live || !s.amountSol) return;
    try {
      const result = await live.engineInstance.buy({
        telegramId: tid,
        solAmount: s.amountSol,
        idempotencyKey: s.idempotencyKey,
      });
      liveBuySessions.delete(tid);
      resetNav(tid);
      await ctx.editMessageText(formatLiveBuyReceiptText(result), {
        reply_markup: withNav(new InlineKeyboard().text("📂 Live Positions", "live:positions").row()),
      });
    } catch (err) {
      await ctx.editMessageText(
        `❌ Live buy failed — no trade was made:\n${err instanceof Error ? err.message : "unknown error"}`,
        { reply_markup: navKeyboard() },
      );
    }
  }

  /** Phase 7 — Execute a live sell and show the receipt. */
  async function executeLiveSell(
    ctx: { editMessageText: (t: string, o?: object) => Promise<unknown> },
    tid: string,
    positionId: number,
    pct: number,
  ): Promise<void> {
    if (!live) return;
    try {
      const result = await live.engineInstance.sell({
        telegramId: tid,
        positionId,
        fractionPct: pct,
        idempotencyKey: randomUUID(),
      });
      await ctx.editMessageText(formatLiveSellReceiptText(result), { reply_markup: navKeyboard() });
    } catch (err) {
      await ctx.editMessageText(
        `❌ Live sell failed — no trade was made:\n${err instanceof Error ? err.message : "unknown error"}`,
        { reply_markup: navKeyboard() },
      );
    }
  }

  /** Re-render a screen from the nav stack. Used by ⬅️ Back and 🔄 Refresh.
   * `forceRefresh` bypasses the scanner result cache (Refresh re-fetches
   * the feed); other screens re-render from their provider caches. */
  async function renderScreen(
    ctx: EditCtx,
    tid: string,
    screen: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<void> {
    if (screen === "main") {
      await ctx.editMessageText(menuText(tid), { reply_markup: menuKeyboard(tid) });
      return;
    }
    if (screen === "developer") {
      await renderDeveloperScreen(ctx, tid);
      return;
    }
    if (screen.startsWith("scanner:")) {
      const parts = screen.split(":");
      const kind = (parts[1] === "new" ? "new" : parts[1] === "trending" ? "trending" : "all") as ScanKind;
      const page = Number(parts[2] ?? 1) || 1;
      await runScanAndShow(ctx, kind, tid, page, opts.forceRefresh ?? false);
      return;
    }
    if (screen.startsWith("scan:filters:")) {
      const kind = (screen.slice("scan:filters:".length) === "new"
        ? "new"
        : screen.slice("scan:filters:".length) === "trending"
          ? "trending"
          : "all") as ScanKind;
      await renderScanFilters(ctx, tid, kind);
      return;
    }
    if (screen === "portfolio") {
      if (!service) return;
      const p = await service.portfolioForTelegram(tid);
      await ctx.editMessageText(
        formatPortfolioText(p, { pnlCards: service.getTradingSettings(tid).pnl_cards }),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    if (screen === "positions") {
      if (!service) return;
      const view = await service.positionsViewForTelegram(tid);
      await ctx.editMessageText(formatPositionsText(view.positions, view), {
        reply_markup: positionsKeyboard(view),
      });
      return;
    }
    if (screen === "status") {
      if (!service) return;
      const balance = service.balanceForTelegram(tid);
      const rate = await service.getSolPriceLive();
      await ctx.editMessageText(
        formatStatusText({
          developerMode: service.isDeveloperMode(tid),
          uiMode: service.getUiMode(tid),
          balance,
          solLivePriceUsd: rate,
        }),
        { reply_markup: navKeyboard() },
      );
      return;
    }
    if (screen === "balance") {
      if (!service) return;
      const balance = service.balanceForTelegram(tid);
      const rate = await service.getSolPriceLive();
      await ctx.editMessageText(formatBalanceText(balance, rate), { reply_markup: navKeyboard() });
      return;
    }
    if (screen === "paper-wallet") {
      if (!service) return;
      const balance = service.balanceForTelegram(tid);
      const rate = await service.getSolPriceLive();
      await ctx.editMessageText(formatPaperWalletText(balance, rate), { reply_markup: navKeyboard() });
      return;
    }
    if (screen === "history") {
      if (!service) return;
      const trades = service.historyForTelegram(tid, 20);
      const rate = await service.getSolPriceLive();
      await ctx.editMessageText(formatHistoryText(trades, rate), { reply_markup: navKeyboard() });
      return;
    }
    // --- Phase 7 — Live Trading (devnet, owner only) ---
    if (screen === "live") {
      await renderLiveMenu(ctx, tid);
      return;
    }
    // --- Auto Trading Agent (Paper autopilot, owner only) ---
    if (screen === "agent") {
      await renderAgentMenu(ctx, tid);
      return;
    }
    if (screen === "agent:settings") {
      await renderAgentSettings(ctx, tid);
      return;
    }
    if (screen === "agent:activity") {
      await renderAgentActivity(ctx, tid);
      return;
    }
    if (screen === "live:positions") {
      await renderLivePositions(ctx, tid);
      return;
    }
    if (screen === "live:history") {
      await renderLiveHistory(ctx, tid);
      return;
    }
    if (screen === "live:portfolio") {
      await renderLivePortfolio(ctx, tid);
      return;
    }
    if (screen.startsWith("live:risk:")) {
      const positionId = Number(screen.slice("live:risk:".length)) || 0;
      await renderLiveRisk(ctx, tid, positionId);
      return;
    }
    if (screen === "live:buy") {
      if (!live || !isOwner(tid, ownerTelegramId)) {
        await ctx.editMessageText(
          ["⚡ ZEUS TERMINAL", "🔴 LIVE BUY", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only."].join("\n"),
          { reply_markup: navKeyboard() },
        );
        return;
      }
      clearTextSessions(tid);
      liveBuySessions.set(tid, { step: "awaiting_amount", idempotencyKey: randomUUID(), createdAt: Date.now() });
      await ctx.editMessageText(
        [
          "⚡ ZEUS TERMINAL",
          "🔴 LIVE BUY  —  Devnet",
          "━━━━━━━━━━━━━━━━━━",
          "",
          "🔴 LIVE — REAL TRANSACTIONS (devnet test SOL, no real value)",
          "",
          "Buy devUSDC with SOL through the Orca",
          "devnet pool. Pick an amount:",
        ].join("\n"),
        { reply_markup: liveBuyAmountKeyboard() },
      );
      return;
    }
    if (screen === "scanner-settings") {
      await renderScannerSettings(ctx, tid);
      return;
    }
    if (screen === "buy") {
      newSession(tid);
      await ctx.editMessageText(
        [
          "⚡ ZEUS TERMINAL",
          "🛒 BUY  —  Paper Trading",
          "━━━━━━━━━━━━━━━━━━",
          "",
          "Paste a Solana mint address:",
        ].join("\n"),
        { reply_markup: withNav(new InlineKeyboard().text("❌ Cancel", "buy:cancel")) },
      );
      return;
    }
    if (screen === "buy:fund" || screen === "buy:confirm") {
      const s = getSession(tid);
      if (!s?.preview) {
        await ctx.editMessageText(menuText(tid), { reply_markup: menuKeyboard(tid) });
        return;
      }
      if (screen === "buy:fund") {
        s.step = "awaiting_funding";
        await ctx.editMessageText(previewTextFor(tid, s.preview), { reply_markup: previewKeyboard(tid, s.preview) });
        return;
      }
      if (!s.funding || !s.amount) {
        s.step = "awaiting_amount";
        await ctx.editMessageText(
          [`⚡ ZEUS TERMINAL`, `🛒 BUY ${s.preview.symbol}`, "━━━━━━━━━━━━━━━━━━", "", `Buy with ${s.funding ?? "SOL"}.`, ``, "Pick an amount (simulated):"].join("\n"),
          {
            reply_markup: amountKeyboard(
              s.funding ?? "SOL",
              service?.getTradingSettings(tid).default_buy_amount_sol ?? 0.5,
            ),
          },
        );
        return;
      }
      s.step = "awaiting_confirm";
      await ctx.editMessageText(
        await formatBuyConfirmText(tid, s.preview, s.funding, s.amount),
        { reply_markup: confirmKeyboard() },
      );
      return;
    }
    if (screen === "wallets") {
      await renderWalletList(ctx, tid);
      return;
    }
    if (screen === "settings") {
      await renderTradingSettings(ctx, tid);
      return;
    }
    if (screen === "settings:risk") {
      await renderRiskSettings(ctx, tid);
      return;
    }
    if (screen.startsWith("settings:edit:")) {
      const field = screen.slice("settings:edit:".length) as SettingsEditField;
      await renderSettingsEdit(ctx, tid, field);
      return;
    }
    if (screen.startsWith("scanset:edit:")) {
      const field = screen.slice("scanset:edit:".length) as ScanThresholdField;
      await renderScanThresholdEdit(ctx, tid, field);
      return;
    }
    if (screen.startsWith("risk:field:")) {
      const field = screen.slice("risk:field:".length) as keyof RiskSettings;
      await renderRiskField(ctx, tid, field);
      return;
    }
    if (screen.startsWith("risk:pos:")) {
      const id = Number(screen.slice("risk:pos:".length));
      if (Number.isFinite(id)) {
        await renderPositionRisk(ctx, tid, id);
        return;
      }
    }
    if (screen.startsWith("wallet:")) {
      const id = Number(screen.slice("wallet:".length));
      if (Number.isFinite(id)) {
        await renderWalletDetail(ctx, tid, id);
        return;
      }
    }
    if (screen === "help") {
      await ctx.editMessageText(helpTextFor(tid), { reply_markup: helpKeyboard(tid) });
      return;
    }
    if (screen === "research") {
      await renderResearchHub(ctx, tid);
      return;
    }
    if (screen === "favorites") {
      await renderFavorites(ctx, tid);
      return;
    }
    if (screen === "recent") {
      await renderRecentScans(ctx, tid);
      return;
    }
    if (screen.startsWith("ath:")) {
      const tf = (screen.slice("ath:".length) === "24h" ? "24h" : screen.slice("ath:".length) === "7d" ? "7d" : "all") as AthTimeframe;
      await renderAthBoard(ctx, tid, tf);
      return;
    }
    if (screen === "alerts") {
      await renderAlerts(ctx, tid);
      return;
    }
    if (screen === "search") {
      if (opts.forceRefresh && searchResults.get(tid) && research) {
        // Refresh re-runs the stored query with fresh data.
        const stored = searchResults.get(tid);
        if (stored) {
          try {
            const results = await research.searchTokens(stored.query);
            searchResults.set(tid, { query: stored.query, results });
          } catch {
            // Keep the old results on screen if the re-search fails.
          }
        }
      }
      await renderSearchResults(ctx, tid);
      return;
    }
    if (screen === "same-ticker") {
      await renderSameTicker(ctx, tid);
      return;
    }
    if (screen === "wallet-check") {
      await renderWalletCheckPrompt(ctx, tid);
      return;
    }
    if (screen === "alert:setup") {
      await renderAlertSetup(ctx, tid);
      return;
    }
    if (screen.startsWith("preview:")) {
      if (!service) return;
      // "preview:<chain>:<mint>" — the legacy "preview:<mint>" form is
      // still accepted and means Solana.
      const rest = screen.slice("preview:".length);
      const parts = rest.split(":");
      const chain = parts.length >= 2 ? parts[0] : "solana";
      const mint = parts.length >= 2 ? parts.slice(1).join(":") : rest;
      try {
        const preview = await service.preview(mint, chain);
        recordSeen(tid, preview);
        const s = newSession(tid);
        s.preview = preview;
        s.mint = preview.mintAddress;
        s.step = "awaiting_funding";
        await ctx.editMessageText(previewTextFor(tid, preview), {
          reply_markup: previewKeyboard(tid, preview),
        });
      } catch (err) {
        await ctx.editMessageText(
          `Could not preview that token: ${err instanceof Error ? err.message : "unknown error"}`,
          { reply_markup: navKeyboard() },
        );
      }
      return;
    }
    await ctx.editMessageText(menuText(tid), { reply_markup: menuKeyboard(tid) });
  }

  async function showPreview(
    ctx: { reply: (t: string, o?: object) => Promise<unknown> },
    session: BuySession,
    preview: TokenPreview,
    tid: string,
  ) {
    session.preview = preview;
    session.mint = preview.mintAddress;
    session.step = "awaiting_funding";
    recordSeen(tid, preview);
    await ctx.reply(previewTextFor(tid, preview), {
      parse_mode: "Markdown",
      reply_markup: previewKeyboard(tid, preview),
    } as never);
  }

  /** The token in the current buy session — or, if the session expired,
   * the token on the current preview screen (re-fetched, provider cache
   * applies). Research buttons (Favorite / Alert / Same ticker) use this
   * so they work even after a session timeout. */
  async function sessionPreviewOrFetch(tid: string): Promise<TokenPreview | null> {
    const s = getSession(tid);
    if (s?.preview) return s.preview;
    if (!service) return null;
    const current = peekNav(tid);
    if (!current.startsWith("preview:")) return null;
    const rest = current.slice("preview:".length);
    const parts = rest.split(":");
    const chain = parts.length >= 2 ? parts[0] : "solana";
    const mint = parts.length >= 2 ? parts.slice(1).join(":") : rest;
    try {
      const preview = await service.preview(mint, chain);
      const ns = newSession(tid);
      ns.preview = preview;
      ns.mint = preview.mintAddress;
      ns.step = "awaiting_funding";
      return preview;
    } catch {
      return null;
    }
  }

  /** Confirm screen — amount, price and estimated fill in BOTH SOL and USDT.
   * The quantity/fee estimate uses the same math as the engine (30 bps fee,
   * and the user's buy-slippage setting capping the 50 bps default); the
   * "other currency" equivalents use the LIVE SOL rate from the preview, or
   * UNKNOWN when it is missing. Priority fee + tip are shown as simulated
   * display values — the paper engine never charges them. */
  async function formatBuyConfirmText(
    tid: string,
    preview: TokenPreview,
    funding: FundingCurrency,
    amount: number,
  ): Promise<string> {
    const rate = preview.solPriceUsd ?? null;
    const slippageBps = service ? service.effectiveSlippageBps(tid, "buy") : 50;
    const settings = service ? service.getTradingSettings(tid) : null;
    const amountLine =
      funding === "SOL"
        ? `Amount: ${amount.toFixed(4)} SOL${rate === null ? "  (USDT UNKNOWN)" : `  (≈${fmtUsdExact(amount * rate)})`}`
        : `Amount: ${fmtUsdExact(amount)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(amount / rate)})`}`;
    const priceLine =
      preview.priceUsd !== null
        ? `Price:  ${fmtPrice(preview.priceUsd)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(preview.priceUsd, rate))})`}`
        : `Price:  —`;
    const lines = [
      "⚡ ZEUS TERMINAL",
      "✅ CONFIRM PAPER BUY",
      "━━━━━━━━━━━━━━━━━━",
      "",
      `${preview.symbol}`,
      `Mint: ${preview.mintAddress}`,
      ``,
      amountLine,
      priceLine,
    ];
    if (preview.priceUsd !== null && service) {
      const sol = await service.getSolPrice();
      const calc = calcBuyQuantity({
        fundingAmount: amount,
        currency: funding,
        priceUsd: preview.priceUsd,
        solPriceUsd: sol.priceUsd,
        feeBps: 30,
        slippageBps,
      });
      const feeLine =
        funding === "SOL"
          ? `Fee (est.): ${calc.feeFunding.toFixed(4)} SOL${rate === null ? "  (USDT UNKNOWN)" : `  (≈${fmtUsdExact(calc.feeUsd)})`}`
          : `Fee (est.): ${fmtUsdExact(calc.feeUsd)}${rate === null ? "  (SOL UNKNOWN)" : `  (≈${fmtSolAmount(usdToSol(calc.feeUsd, rate))})`}`;
      lines.push(
        ``,
        `You get (est.): ${fmtQty(calc.quantity)} ${preview.symbol}`,
        feeLine,
      );
    }
    const tail: string[] = [
      ``,
      `Slippage (simulated): ${trimPct(slippageBps)}%  •  Speed: ${settings ? SPEED_LABEL[settings.speed] : "Fast"}`,
    ];
    if (settings) {
      tail.push(
        `Priority fee (simulated): ${settings.priority_fee_sol} SOL  •  Tip (simulated): ${settings.tip_sol} SOL — display only, not charged by the paper engine.`,
      );
    }
    tail.push(`Fee + slippage are simulated (see receipt).`, "This will NOT send a real transaction.");
    lines.push(...tail);
    return lines.join("\n");
  }

  /** Execute a paper buy from a confirmed (or confirm-skipped) session and
   * show the receipt. Used by both the confirm button and the
   * Confirm-Trades-OFF fast path. */
  async function executeBuy(
    ctx: {
      editMessageText: (t: string, o?: object) => Promise<unknown>;
      from?: { username?: string | null; first_name?: string | null };
    },
    tid: string,
    s: BuySession,
  ): Promise<void> {
    if (!service || !s.preview || !s.funding || !s.amount) return;
    try {
      const { result, solLive } = await service.buyForTelegram({
        telegramId: tid,
        username: ctx.from?.username,
        firstName: ctx.from?.first_name,
        mintAddress: s.preview.mintAddress,
        chainId: s.preview.chainId,
        fundingCurrency: s.funding,
        fundingAmount: s.amount,
        idempotencyKey: s.idempotencyKey,
      });
      sessions.delete(tid);
      resetNav(tid);
      const riskKb = withNav(
        new InlineKeyboard()
          .text("🛡️ Set stop loss / take profit", `risk:pos:${result.positionId}`)
          .row(),
      );
      await ctx.editMessageText(
        formatBuyReceiptText({
          symbol: s.preview.symbol,
          quantity: result.quantity,
          effectivePriceUsd: result.effectivePriceUsd,
          fundingAmount: result.fundingAmount,
          fundingCurrency: result.fundingCurrency,
          feeFunding: result.feeFunding,
          feeUsd: result.feeUsd,
          usdValue: result.usdValue,
          positionQuantity: result.positionQuantity,
          avgEntryPriceUsd: result.avgEntryPriceUsd,
          remainingBalance: result.remainingBalance,
          solLivePriceUsd: solLive,
          duplicate: result.duplicate,
        }),
        { reply_markup: riskKb },
      );
    } catch (err) {
      await ctx.editMessageText(
        `❌ Paper buy failed — no trade was made:\n${err instanceof Error ? err.message : "unknown error"}`,
        { reply_markup: navKeyboard() },
      );
    }
  }

  /** Execute a paper sell and show the receipt (with PnL Card when ON). */
  async function executeSell(
    ctx: { editMessageText: (t: string, o?: object) => Promise<unknown> },
    tid: string,
    positionId: number,
    pct: number,
  ): Promise<void> {
    if (!service) return;
    try {
      const { result, position, solLive } = await service.sellPositionForTelegram({
        telegramId: tid,
        positionId,
        fractionPct: pct,
        idempotencyKey: randomUUID(),
      });
      const settings = service.getTradingSettings(tid);
      await ctx.editMessageText(
        formatSellReceiptText({
          symbol: position.symbol ?? "",
          quantitySold: result.quantitySold,
          effectivePriceUsd: result.effectivePriceUsd,
          proceedsFunding: result.proceedsFunding,
          fundingCurrency: position.funding_currency,
          feeFunding: result.feeFunding,
          feeUsd: result.feeUsd,
          realisedPnlUsd: result.realisedPnlUsd,
          remainingQuantity: result.remainingQuantity,
          closed: result.closed,
          remainingBalance: result.remainingBalance,
          solLivePriceUsd: solLive,
          duplicate: result.duplicate,
          entryPriceUsd: position.avg_entry_price,
          pnlCard: settings.pnl_cards,
        }),
        { reply_markup: navKeyboard() },
      );
    } catch (err) {
      await ctx.editMessageText(
        `❌ Paper sell failed — no trade was made:\n${err instanceof Error ? err.message : "unknown error"}`,
        { reply_markup: navKeyboard() },
      );
    }
  }

  bot.command("start", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    resetNav(tid);
    if (service && tid) {
      try {
        service.balanceForTelegram(tid);
      } catch (err) {
        logger.warn({ err }, "Could not ensure paper balance on /start");
      }
    }
    await ctx.reply(menuText(tid), { reply_markup: menuKeyboard(tid) });
  });

  bot.command("help", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    pushNav(tid, "help");
    await ctx.reply(helpTextFor(tid), { reply_markup: helpKeyboard(tid) });
  });

  bot.command("status", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    pushNav(tid, "status");
    if (!service) return ctx.reply("Paper Trading is not configured yet.");
    const balance = service.balanceForTelegram(tid);
    const rate = await service.getSolPriceLive();
    await ctx.reply(
      formatStatusText({
        developerMode: service.isDeveloperMode(tid),
        uiMode: service.getUiMode(tid),
        balance,
        solLivePriceUsd: rate,
      }),
      { reply_markup: navKeyboard() },
    );
  });

  bot.command("balance", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    pushNav(tid, "balance");
    if (!service) return ctx.reply("Paper Trading is not configured yet.");
    const balance = service.balanceForTelegram(tid);
    const rate = await service.getSolPriceLive();
    await ctx.reply(formatBalanceText(balance, rate), { reply_markup: navKeyboard() });
  });

  bot.command("positions", async (ctx) => {
    if (!service) return ctx.reply("Paper Trading is not configured yet.");
    try {
      const tid = String(ctx.from?.id ?? "");
      pushNav(tid, "positions");
      const view = await service.positionsViewForTelegram(tid);
      await ctx.reply(formatPositionsText(view.positions, view), { reply_markup: positionsKeyboard(view) });
    } catch (err) {
      await ctx.reply(`Could not load your positions: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  });

  bot.command("history", async (ctx) => {
    if (!service) return ctx.reply("Paper Trading is not configured yet.");
    try {
      const tid = String(ctx.from?.id ?? "");
      pushNav(tid, "history");
      const trades = service.historyForTelegram(tid, 20);
      const rate = await service.getSolPriceLive();
      await ctx.reply(formatHistoryText(trades, rate), { reply_markup: navKeyboard() });
    } catch (err) {
      await ctx.reply(`Could not load your trade history: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  });

  bot.command("settings", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    pushNav(tid, "settings");
    await renderTradingSettings({ editMessageText: (t, o) => ctx.reply(t, o) }, tid);
  });

  bot.command("wallet", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    pushNav(tid, "paper-wallet");
    if (!service) return ctx.reply("Paper Trading is not configured yet.");
    const balance = service.balanceForTelegram(tid);
    const rate = await service.getSolPriceLive();
    await ctx.reply(formatPaperWalletText(balance, rate), { reply_markup: navKeyboard() });
  });

  bot.command("portfolio", async (ctx) => {
    if (!service) return ctx.reply("Paper Trading is not configured yet.");
    try {
      const tid = String(ctx.from?.id ?? "");
      pushNav(tid, "portfolio");
      const data = await service.portfolioForTelegram(tid);
      await ctx.reply(
        formatPortfolioText(data, { pnlCards: service.getTradingSettings(tid).pnl_cards }),
        { reply_markup: navKeyboard() },
      );
    } catch (err) {
      await ctx.reply(`Could not load your portfolio: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  });

  /** Research — multi-token search (Rick /ds) as a command. */
  bot.command("search", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    if (!research) return ctx.reply("Research is not configured yet.");
    clearTextSessions(tid);
    searchSessions.add(tid);
    pushNav(tid, "search");
    await ctx.reply(
      [
        "⚡ ZEUS TERMINAL",
        "🔍 SEARCH TOKEN",
        "━━━━━━━━━━━━━━━━━━",
        "",
        "Type a name, a ticker (e.g. DOGE) or a token",
        "address — Zeus lists every match DexScreener",
        "finds, best liquidity first.",
      ].join("\n"),
      { reply_markup: navKeyboard() },
    );
  });

  // Phase 7 — /live opens the Live Trading menu (owner only; everyone
  // else gets a polite denial from the menu itself).
  bot.command("live", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    if (!live) return ctx.reply("Live Trading is not configured yet.");
    pushNav(tid, "live");
    const engine = live.engineInstance;
    const settings = engine.getLiveSettings(tid);
    const wallet = engine.getWallet(tid);
    const balances = wallet ? await engine.getBalances(tid) : { sol: null, devUsdc: null };
    const solPrice = await engine.getSolPrice();
    const kb = new InlineKeyboard();
    if (!settings.liveEnabled) {
      kb.text("🟢 Enable Live Trading (devnet)", "live:toggle").row();
    } else {
      kb.text("🛒 Buy devUSDC (LIVE)", "live:buy").text("💰 Sell (LIVE)", "live:positions").row();
      kb.text("🔴 Disable Live Trading", "live:toggle").row();
    }
    kb.text("💧 Fund wallet (devnet faucet)", "live:fund").row();
    kb.text("📋 Buy by Contract", "agent:contract").row();
    kb.text("💼 Live Portfolio", "live:portfolio").text("📂 Live Positions", "live:positions").row();
    kb.text("📜 Live History", "live:history").row();
    if (settings.liveEnabled) {
      kb.text(settings.killSwitch ? "✅ Kill switch is ON — tap to lift" : "⛔ Kill switch — disable live trading", "live:kill").row();
    }
    withNav(kb);
    await ctx.reply(
      isOwner(tid, ownerTelegramId)
        ? formatLiveMenuText({
            enabled: settings.liveEnabled,
            killSwitch: settings.killSwitch,
            wallet,
            solBalance: balances.sol,
            devUsdcBalance: balances.devUsdc,
            solPriceUsd: solPrice.live ? solPrice.priceUsd : null,
          })
        : ["⚡ ZEUS TERMINAL", "🔴 LIVE TRADING", "━━━━━━━━━━━━━━━━━━", "", "Live Trading is owner-only.", "", "Paper Trading works the same for you."].join("\n"),
      { reply_markup: kb },
    );
  });

  bot.command("agent", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    pushNav(tid, "agent");
    const { text, kb } = await agentMenuContent(tid);
    await ctx.reply(text, { reply_markup: kb });
  });

  // Phase 8 — Mini App. The app needs a public HTTPS URL (hosting);
  // until that is set up the command says so plainly instead of
  // sending a dead button. When the URL is set, the bot mints a
  // single-use login code (10 min) and sends the app link with it —
  // the app exchanges the code for a session token, because the bot
  // holds a credential surrogate, not the real token, so the server
  // cannot validate Telegram initData signatures itself.
  bot.command("miniapp", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    if (!miniAppUrl) {
      await ctx.reply(
        [
          `⚡ ZEUS TERMINAL`,
          `📱 MINI APP — not hosted yet`,
          `━━━━━━━━━━━━━━━━━━`,
          ``,
          `The Mini App is built, but it needs a public web address`,
          `to open inside Telegram. That comes with the production`,
          `move (Phase 9).`,
          ``,
          `Everything in the app is already here in chat —`,
          `Portfolio, Scanner, Agent and Live all work from the menu.`,
        ].join("\n"),
      );
      return;
    }
    if (!isOwner(tid, ownerTelegramId) || !miniAppLogin) {
      await ctx.reply("The Mini App is owner-only.");
      return;
    }
    const code = miniAppLogin(tid);
    await ctx.reply(
      "⚡ ZEUS TERMINAL\n📱 MINI APP\n━━━━━━━━━━━━━━━━━━\n\nTap below to open Zeus on the big screen — Portfolio, Scanner, Agent and Live, same account, same rules.\n\nThis login link works once and expires in 10 minutes.",
      {
        reply_markup: new InlineKeyboard().webApp(
          "⚡ Open Zeus Mini App",
          `${miniAppUrl}/?auth=${code}`,
        ),
      },
    );
  });

  // Phase 8 — the app's "Log in" button (opened from the static menu
  // button, which carries no login code) sends its request here via
  // Telegram.WebApp.sendData. The bot answers with a fresh login link.
  bot.on("message:web_app_data", async (ctx) => {
    const tid = String(ctx.from?.id ?? "");
    let action = "";
    try {
      action = JSON.parse(ctx.message?.web_app_data?.data ?? "{}").action ?? "";
    } catch {
      action = "";
    }
    if (action !== "miniapp-login") return;
    if (!miniAppUrl || !isOwner(tid, ownerTelegramId) || !miniAppLogin) {
      await ctx.reply("The Mini App is owner-only.");
      return;
    }
    const code = miniAppLogin(tid);
    await ctx.reply(
      "⚡ ZEUS TERMINAL\n📱 MINI APP — login link\n━━━━━━━━━━━━━━━━━━\n\nTap below to open Zeus (login link works once, 10 minutes).",
      {
        reply_markup: new InlineKeyboard().webApp(
          "⚡ Open Zeus Mini App",
          `${miniAppUrl}/?auth=${code}`,
        ),
      },
    );
  });

  // Plain text: mint address or custom amount.
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    const tid = String(ctx.from?.id ?? "");
    if (text.startsWith("/")) return; // commands handled above
    if (!service) return ctx.reply("Paper Trading is not configured yet.");

    // Phase 5 — wallet add flow takes priority over mint handling: a wallet
    // address and a mint address look identical (both Base58).
    const wSession = walletAddSessions.get(tid);
    if (wSession && walletService) {
      if (wSession.step === "awaiting_address") {
        if (!isValidSolanaAddress(text)) {
          await ctx.reply("That doesn't look like a Solana wallet address. Paste a Base58 wallet address, or tap Back.");
          return;
        }
        wSession.address = text.trim();
        wSession.step = "awaiting_label";
        await ctx.reply(
          "Got it. Now type a short label for this wallet (e.g. Whale 1), or tap Skip.",
          { reply_markup: new InlineKeyboard().text("Skip label", "wallet:label:skip") },
        );
        return;
      }
      // awaiting_label — any text is the label.
      const address = wSession.address;
      walletAddSessions.delete(tid);
      if (!address) {
        await ctx.reply("Add a wallet first — tap 👛 Wallet Tracker, then ➕ Add wallet.");
        return;
      }
      try {
        const wallet = walletService.addWallet(tid, address, text);
        pushNav(tid, `wallet:${wallet.id}`);
        const detail = walletService.getWalletDetail(tid, wallet.id);
        const rate = await service.getSolPriceLive();
        const kb = new InlineKeyboard()
          .text("🔔 Alerts: ON", `wallet:notify:${wallet.id}`)
          .text("🗑️ Remove", `wallet:remove:${wallet.id}`)
          .row();
        withNav(kb);
        await ctx.reply(
          detail ? formatWalletDetailText(detail, rate) : `Wallet ${walletDisplayName(wallet)} added.`,
          { reply_markup: kb },
        );
      } catch (err) {
        await ctx.reply(
          `Could not add that wallet: ${err instanceof Error ? err.message : "unknown error"}`,
          { reply_markup: navKeyboard() },
        );
      }
      return;
    }

    // Auto Trading Agent — custom max trades/day: a typed number.
    const aEdit = agentEditSessions.get(tid);
    if (aEdit && agent) {
      const num = Number(text);
      if (!Number.isInteger(num) || num < 0 || num > 50) {
        await ctx.reply("That isn't a valid number. Type a whole number from 0 (unlimited) to 50, or tap Back.", { reply_markup: navKeyboard() });
        return;
      }
      agentEditSessions.delete(tid);
      try {
        agent.updateSettings(tid, { maxTradesPerDay: num });
        await ctx.reply(
          `Max agent trades per day: ${num === 0 ? "Unlimited — the agent will not stop at a daily count." : `${num} trades per day.`}`,
          { reply_markup: navKeyboard() },
        );
      } catch (err) {
        await ctx.reply(`${err instanceof Error ? err.message : "That value is not valid."}\n\nType another value, or tap Back.`, { reply_markup: navKeyboard() });
        agentEditSessions.set(tid, aEdit);
      }
      return;
    }

    // Auto Trading Agent — "Buy by Contract": the pasted address is a
    // token mint. Same preview flow as a pasted mint, but the preview
    // also offers the Live devnet buy when the mint is devUSDC (the
    // preview keyboard adds that button for devUSDC).
    const cSession = contractSessions.get(tid);
    if (cSession) {
      contractSessions.delete(tid);
      if (!isPlausibleSolanaMint(text)) {
        await ctx.reply("That doesn't look like a Solana contract address. Paste a Base58 mint address, or tap Back.", { reply_markup: navKeyboard() });
        return;
      }
      try {
        await ctx.reply("🔍 Checking token…");
        const preview = await service.preview(text);
        const s = newSession(tid);
        pushNav(tid, `preview:${preview.chainId}:${preview.mintAddress}`);
        await showPreview(ctx, s, preview, tid);
        if (preview.mintAddress !== DEVUSDC_MINT) {
          await ctx.reply(
            "Live devnet trading for this token isn't available — only devUSDC has a verified devnet pool. Paper buy is ready above (simulated).",
          );
        }
      } catch (err) {
        await ctx.reply(
          `Could not preview that token: ${err instanceof Error ? err.message : "unknown error"}\n\nCheck the contract address and try again.`,
          { reply_markup: navKeyboard() },
        );
      }
      return;
    }

    // Trojan settings numeric edit: a number typed while an edit screen is
    // open is a new setting value. Anything else drops the edit session and
    // is handled normally below (a pasted mint is never trapped here).
    const editSession = settingsEditSessions.get(tid);
    if (editSession && service) {
      const num = Number(text);
      if (Number.isFinite(num)) {
        try {
          let patch: Partial<TradingSettings>;
          if (editSession.field === "priority_fee") patch = { priority_fee_sol: num };
          else if (editSession.field === "tip") patch = { tip_sol: num };
          else if (editSession.field === "buy_slippage") patch = { buy_slippage_bps: Math.round(num * 100) };
          else if (editSession.field === "sell_slippage") patch = { sell_slippage_bps: Math.round(num * 100) };
          else patch = { default_buy_amount_sol: num };
          const s = service.setTradingSettings(tid, patch);
          settingsEditSessions.delete(tid);
          pushNav(tid, "settings");
          const rate = await service.getSolPriceLive();
          await ctx.reply(formatTradingSettingsText(s, rate), { reply_markup: tradingSettingsKeyboard(s) });
        } catch (err) {
          await ctx.reply(
            `${err instanceof Error ? err.message : "That value is not valid."}\n\nType another value, or tap Back.`,
          );
        }
        return;
      }
      settingsEditSessions.delete(tid);
    }

    // Scanner thresholds numeric edit: a number typed while an edit
    // screen is open is a new threshold value. Anything else drops the
    // edit session and is handled normally below (a pasted mint is never
    // trapped here). An invalid value keeps the session so the user can
    // retry; Back / another screen cancels it.
    const scanEditSession = scanThresholdEditSessions.get(tid);
    if (scanEditSession && scanner && service) {
      const num = Number(text);
      if (Number.isFinite(num)) {
        try {
          if (scanEditSession.field === "min_buys" && !Number.isInteger(num)) {
            throw new Error("Min buys must be a whole number, e.g. 10.");
          }
          const userId = service.engineInstance.ensureUser(tid);
          scanner.setThresholds(userId, scanThresholdPatch(scanEditSession.field, num));
          scanThresholdEditSessions.delete(tid);
          pushNav(tid, "scanner-settings");
          const t = scanner.getThresholds(userId);
          await ctx.reply(scannerSettingsText(t, scanFiltersFor(tid), scanner.getConfig(userId)), {
            reply_markup: scannerSettingsKeyboard(t),
          });
        } catch (err) {
          await ctx.reply(
            `${err instanceof Error ? err.message : "That value is not valid."}\n\nType another value, or tap Back.`,
          );
        }
        return;
      }
      scanThresholdEditSessions.delete(tid);
    }

    // Phase 7 — Live buy custom amount: a number typed while the live
    // buy screen is open is the SOL amount. Anything else drops the
    // session and is handled normally below (a pasted mint is never
    // trapped here). An invalid value keeps the session for a retry.
    const liveBuySession = liveBuySessions.get(tid);
    if (liveBuySession && liveBuySession.step === "awaiting_amount" && live) {
      const num = Number(text);
      if (Number.isFinite(num)) {
        if (num < 0.01 || num > 10) {
          await ctx.reply("Live buy amount must be between 0.01 and 10 SOL.\n\nType another value, or tap Back.");
          return;
        }
        try {
          const quote = await live.engineInstance.quoteBuy(tid, num);
          const wallet = live.engineInstance.getWallet(tid);
          liveBuySession.step = "awaiting_confirm";
          liveBuySession.amountSol = num;
          liveBuySession.quote = quote;
          const kb = withNav(
            new InlineKeyboard().text("✅ Confirm LIVE buy", "live:buy:confirm").text("❌ Cancel", "live:buy:cancel").row(),
          );
          await ctx.reply(
            formatLiveBuyConfirmText({ ...quote, solAmount: num, walletAddress: wallet?.publicAddress ?? "—" }),
            { reply_markup: kb },
          );
        } catch (err) {
          await ctx.reply(
            `❌ Could not quote the live buy:\n${err instanceof Error ? err.message : "unknown error"}\n\nType another value, or tap Back.`,
          );
        }
        return;
      }
      liveBuySessions.delete(tid);
    }

    // Research — multi-token search (Rick /ds): a name, symbol or address.
    // A pasted Solana mint still falls through to the normal mint flow.
    if (searchSessions.has(tid) && research) {
      if (isPlausibleSolanaMint(text)) {
        searchSessions.delete(tid);
        // fall through to the mint handler below
      } else {
        searchSessions.delete(tid);
        try {
          const results = await research.searchTokens(text);
          searchResults.set(tid, { query: text, results });
          pushNav(tid, "search");
          const kb = new InlineKeyboard();
          results.forEach((p, i) => {
            kb.text(`🔍 ${p.symbol} (${p.chainId})`, `search:pick:${i}`).row();
          });
          withNav(kb);
          await ctx.reply(formatSearchResultsText(text, results), { reply_markup: kb });
        } catch (err) {
          await ctx.reply(
            `Search failed: ${err instanceof Error ? err.message : "unknown error"}`,
            { reply_markup: navKeyboard() },
          );
        }
        return;
      }
    }

    // Research — alert setup: a custom target price typed after tapping
    // "Price above…" / "Price below…" on a preview.
    const alertPriceSession = alertPriceSessions.get(tid);
    if (alertPriceSession && research) {
      const target = Number(text);
      if (!Number.isFinite(target) || target <= 0) {
        await ctx.reply("That is not a valid price. Type a number greater than 0, e.g. 0.0025, or tap Back.");
        return;
      }
      alertPriceSessions.delete(tid);
      try {
        research.createAlert(tid, {
          chainId: alertPriceSession.chain,
          mintAddress: alertPriceSession.mint,
          symbol: alertPriceSession.symbol,
          kind: alertPriceSession.kind,
          targetPriceUsd: target,
        });
        pushNav(tid, "alerts");
        const alerts = research.listAlerts(tid);
        const kb = new InlineKeyboard();
        for (const a of alerts) {
          if (a.status === "active") {
            kb.text(`❌ Cancel ${a.symbol ?? shortMint(a.mintAddress)}`, `alert:cancel:${a.id}`).row();
          }
        }
        withNav(kb);
        await ctx.reply(
          `🔔 Alert set: ${alertPriceSession.symbol} ${alertPriceSession.kind === "price_above" ? "≥" : "≤"} ${fmtPrice(target)}.\n\nIt fires once and notifies you here. It never buys or sells.`,
          { reply_markup: kb },
        );
      } catch (err) {
        await ctx.reply(
          `Could not set that alert: ${err instanceof Error ? err.message : "unknown error"}`,
          { reply_markup: navKeyboard() },
        );
      }
      return;
    }

    // Research — wallet portfolio view: a pasted Solana wallet address.
    if (walletCheckSessions.has(tid) && research) {
      walletCheckSessions.delete(tid);
      try {
        const portfolio = await research.getWalletPortfolio(text);
        pushNav(tid, "wallet-check");
        await ctx.reply(formatWalletPortfolioText(portfolio), { reply_markup: navKeyboard() });
      } catch (err) {
        await ctx.reply(
          `Could not read that wallet: ${err instanceof Error ? err.message : "unknown error"}\n\nPaste a Solana wallet address, or tap Back.`,
          { reply_markup: navKeyboard() },
        );
      }
      return;
    }

    const session = getSession(tid);

    // Custom amount entry.
    if (session?.step === "awaiting_amount") {
      const amount = Number(text);
      if (!Number.isFinite(amount) || amount <= 0) {
        await ctx.reply("That is not a valid amount. Type a number greater than 0, e.g. 0.25 or 25.");
        return;
      }
      session.amount = amount;
      session.step = "awaiting_confirm";
      pushNav(tid, "buy:confirm");
      const p = session.preview;
      if (!p || !session.funding) {
        await ctx.reply("Session expired — tap Buy and start again.", { reply_markup: menuKeyboard(tid) });
        return;
      }
      // Confirm Trades OFF → buy straight away, no confirm screen.
      if (!service.getTradingSettings(tid).confirm_trades) {
        await executeBuy(
          { editMessageText: (t, o) => ctx.reply(t, o), from: ctx.from },
          tid,
          session,
        );
        return;
      }
      await ctx.reply(
        await formatBuyConfirmText(tid, p, session.funding, amount),
        { reply_markup: confirmKeyboard() },
      );
      return;
    }

    // Mint address — either we were waiting for one, or the user just pasted one.
    if (isPlausibleSolanaMint(text)) {
      const s = session ?? newSession(tid);
      s.step = "awaiting_mint";
      try {
        await ctx.reply("🔍 Checking token…");
        const preview = await service.preview(text);
        pushNav(tid, `preview:${preview.chainId}:${preview.mintAddress}`);
        await showPreview(ctx, s, preview, tid);
      } catch (err) {
        sessions.delete(tid);
        await ctx.reply(
          `Could not preview that token: ${err instanceof Error ? err.message : "unknown error"}\n\nCheck the mint address and try again.`,
          { reply_markup: navKeyboard() },
        );
      }
      return;
    }

    if (session) {
      await ctx.reply("Send a Solana mint address (a long Base58 address), or tap Cancel on the menu.");
      return;
    }
    // No session and not a mint: point back to the menu.
    await ctx.reply("Tap Buy and paste a Solana mint address, or use /start for the main menu.", {
      reply_markup: menuKeyboard(tid),
    });
  });

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const tid = String(ctx.from?.id ?? "");
    // Answer FIRST, before any network, RPC or DB work, so the Telegram
    // loading spinner stops instantly — taps used to wait seconds on a
    // provider fetch before the answer went out. A callback query can
    // only be answered once, so every later answer in this handler goes
    // through `ack` (a no-op); the re-rendered screen is the feedback.
    const startedAt = Date.now();
    await ctx.answerCallbackQuery().catch(() => {});
    const ack = async (_opts?: { text?: string }) => {};
    try {
      // --- Back / Main Menu / Refresh ---
      if (data === "nav:back") {
        clearTextSessions(tid);
        const parent = popNav(tid);
        await renderScreen(ctx, tid, parent);
        await ack();
        return;
      }
      if (data === "nav:refresh") {
        clearTextSessions(tid);
        // Re-render the screen the user is on, with fresh data — never
        // jump back to the main menu. Scanner screens re-fetch the feed.
        await renderScreen(ctx, tid, peekNav(tid), { forceRefresh: true });
        await ack();
        return;
      }
      // --- Main menu ---
      if (data === "menu:main" || data === "menu:help") {
        clearTextSessions(tid);
        resetNav(tid);
        if (data === "menu:help") pushNav(tid, "help");
        await ctx.editMessageText(data === "menu:help" ? helpTextFor(tid) : menuText(tid), {
          reply_markup: data === "menu:help" ? helpKeyboard(tid) : menuKeyboard(tid),
        });
        await ack();
        return;
      }
      if (data === "help:mode") {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const next: UiMode = service.getUiMode(tid) === "simple" ? "advanced" : "simple";
        service.setUiMode(tid, next);
        await ack({
          text: `Mode: ${next === "simple" ? "Simple" : "Advanced"}`,
        });
        await ctx.editMessageText(helpTextFor(tid), { reply_markup: helpKeyboard(tid) });
        return;
      }
      if (data === "menu:buy") {
        settingsEditSessions.delete(tid);
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        pushNav(tid, "buy");
        newSession(tid);
        await ctx.editMessageText(
          ["⚡ ZEUS TERMINAL", "🛒 BUY  —  Paper Trading", "━━━━━━━━━━━━━━━━━━", "", "Paste a Solana mint address:"].join(
            "\n",
          ),
          { reply_markup: withNav(new InlineKeyboard().text("❌ Cancel", "buy:cancel")) },
        );
        await ack();
        return;
      }
      if (data === "menu:portfolio") {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        pushNav(tid, "portfolio");
        const p = await service.portfolioForTelegram(tid);
        await ctx.editMessageText(
          formatPortfolioText(p, { pnlCards: service.getTradingSettings(tid).pnl_cards }),
          { reply_markup: navKeyboard() },
        );
        await ack();
        return;
      }
      if (data === "menu:positions" || data === "menu:sell") {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        pushNav(tid, "positions");
        const view = await service.positionsViewForTelegram(tid);
        await ctx.editMessageText(formatPositionsText(view.positions, view), {
          reply_markup: positionsKeyboard(view),
        });
        await ack();
        return;
      }
      if (data === "menu:history") {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        pushNav(tid, "history");
        const trades = service.historyForTelegram(tid, 20);
        const rate = await service.getSolPriceLive();
        await ctx.editMessageText(formatHistoryText(trades, rate), { reply_markup: navKeyboard() });
        await ack();
        return;
      }
      if (data === "menu:scanner") {
        await ack();
        pushNav(tid, "scan:filters:all");
        await renderScanFilters(ctx, tid, "all");
        return;
      }
      if (data === "menu:new-pairs") {
        await ack();
        pushNav(tid, "scan:filters:new");
        await renderScanFilters(ctx, tid, "new");
        return;
      }
      if (data === "menu:trending") {
        await ack();
        pushNav(tid, "scan:filters:trending");
        await renderScanFilters(ctx, tid, "trending");
        return;
      }
      // --- Research hub (TTF / Phanes / Rick) ---
      if (data === "menu:research") {
        pushNav(tid, "research");
        await ack();
        await renderResearchHub(ctx, tid);
        return;
      }
      if (data === "menu:search" || data === "research:search") {
        if (!research) return ack({ text: "Research is not configured yet." });
        clearTextSessions(tid);
        searchSessions.add(tid);
        pushNav(tid, "search");
        await ctx.editMessageText(
          [
            "⚡ ZEUS TERMINAL",
            "🔍 SEARCH TOKEN",
            "━━━━━━━━━━━━━━━━━━",
            "",
            "Type a name, a ticker (e.g. DOGE) or a token",
            "address — Zeus lists every match DexScreener",
            "finds, best liquidity first.",
          ].join("\n"),
          { reply_markup: navKeyboard() },
        );
        await ack();
        return;
      }
      if (data === "research:favorites") {
        pushNav(tid, "favorites");
        await ack();
        await renderFavorites(ctx, tid);
        return;
      }
      if (data === "research:recent") {
        pushNav(tid, "recent");
        await ack();
        await renderRecentScans(ctx, tid);
        return;
      }
      if (data === "research:ath") {
        pushNav(tid, "ath:all");
        await ack();
        await renderAthBoard(ctx, tid, "all");
        return;
      }
      if (data === "research:alerts") {
        pushNav(tid, "alerts");
        await ack();
        await renderAlerts(ctx, tid);
        return;
      }
      if (data === "research:wallet-check") {
        pushNav(tid, "wallet-check");
        await ack();
        await renderWalletCheckPrompt(ctx, tid);
        return;
      }
      if (data.startsWith("ath:tf:")) {
        const tf = (data.slice("ath:tf:".length) === "24h" ? "24h" : data.slice("ath:tf:".length) === "7d" ? "7d" : "all") as AthTimeframe;
        pushNav(tid, `ath:${tf}`);
        await ack();
        await renderAthBoard(ctx, tid, tf);
        return;
      }
      if (data === "fav:toggle") {
        if (!research) return ack({ text: "Research is not configured yet." });
        const preview = await sessionPreviewOrFetch(tid);
        if (!preview) return ack({ text: "Open a token preview first." });
        const nowFav = research.toggleFavorite(tid, preview.chainId, preview.mintAddress, preview.symbol, preview.name);
        await ack({ text: nowFav ? "⭐ Added to Favorites." : "Removed from Favorites." });
        await renderScreen(ctx, tid, peekNav(tid));
        return;
      }
      if (data.startsWith("fav:view:")) {
        if (!research || !service) return ack({ text: "Research is not configured yet." });
        const id = Number(data.split(":")[2]);
        const fav = research.listFavorites(tid).find((f) => f.id === id);
        if (!fav) return ack({ text: "Favorite not found." });
        pushNav(tid, `preview:${fav.chainId}:${fav.mintAddress}`);
        await ack();
        await renderScreen(ctx, tid, peekNav(tid));
        return;
      }
      if (data.startsWith("fav:remove:")) {
        if (!research) return ack({ text: "Research is not configured yet." });
        const id = Number(data.split(":")[2]);
        research.removeFavoriteById(tid, id);
        await ack({ text: "Removed from Favorites." });
        await renderFavorites(ctx, tid);
        return;
      }
      if (data.startsWith("recent:")) {
        if (!research) return ack({ text: "Research is not configured yet." });
        const id = Number(data.split(":")[1]);
        const row = research.getRecentScanById(id);
        if (!row) return ack({ text: "Scan not found." });
        pushNav(tid, `preview:${row.chainId}:${row.mintAddress}`);
        await ack();
        await renderScreen(ctx, tid, peekNav(tid));
        return;
      }
      if (data.startsWith("search:pick:")) {
        const idx = Number(data.split(":")[2]);
        const stored = searchResults.get(tid);
        const pick = stored?.results[idx];
        if (!pick) return ack({ text: "Search result not found — search again." });
        pushNav(tid, `preview:${pick.chainId}:${pick.mintAddress}`);
        await ack();
        await renderScreen(ctx, tid, peekNav(tid));
        return;
      }
      if (data.startsWith("same:pick:")) {
        const idx = Number(data.split(":")[2]);
        const stored = sameTickerResults.get(tid);
        const pick = stored?.results[idx];
        if (!pick) return ack({ text: "Token not found — open the preview again." });
        pushNav(tid, `preview:${pick.chainId}:${pick.mintAddress}`);
        await ack();
        await renderScreen(ctx, tid, peekNav(tid));
        return;
      }
      if (data === "prev:alert") {
        pushNav(tid, "alert:setup");
        await ack();
        await renderAlertSetup(ctx, tid);
        return;
      }
      if (data === "prev:same") {
        if (!research) return ack({ text: "Research is not configured yet." });
        const preview = await sessionPreviewOrFetch(tid);
        if (!preview) return ack({ text: "Open a token preview first." });
        try {
          const results = await research.sameTicker(preview.symbol, preview.chainId, preview.mintAddress);
          sameTickerResults.set(tid, { symbol: preview.symbol, chain: preview.chainId, mint: preview.mintAddress, results });
          pushNav(tid, "same-ticker");
          await ack();
          await renderSameTicker(ctx, tid);
        } catch (err) {
          await ack({ text: err instanceof Error ? err.message : "Could not search same-ticker tokens." });
        }
        return;
      }
      if (data === "prevdepth:quick" || data === "prevdepth:full") {
        previewDepth.set(tid, data === "prevdepth:quick" ? "quick" : "full");
        await ack({ text: data === "prevdepth:quick" ? "Quick scan" : "Full scan" });
        await renderScreen(ctx, tid, peekNav(tid));
        return;
      }
      if (data.startsWith("alert:set:")) {
        if (!research) return ack({ text: "Research is not configured yet." });
        const kind = data.slice("alert:set:".length);
        const preview = await sessionPreviewOrFetch(tid);
        if (!preview) return ack({ text: "Open a token preview first." });
        if (kind === "above" || kind === "below") {
          clearTextSessions(tid);
          alertPriceSessions.set(tid, {
            chain: preview.chainId,
            mint: preview.mintAddress,
            symbol: preview.symbol,
            kind: kind as "price_above" | "price_below",
          });
          await ctx.editMessageText(
            [
              "⚡ ZEUS TERMINAL",
              `🔔 SET ALERT  —  ${preview.symbol}`,
              "━━━━━━━━━━━━━━━━━━",
              "",
              `Current price: ${preview.priceUsd !== null ? fmtPrice(preview.priceUsd) : "—"}`,
              ``,
              `Type the target price in USD (e.g. 0.0025) for`,
              `a "${kind === "above" ? "price above" : "price below"}" alert.`,
            ].join("\n"),
            { reply_markup: navKeyboard() },
          );
          await ack();
          return;
        }
        try {
          if (kind === "pct:20" || kind === "pct:-20") {
            const pct = 20;
            const base = preview.priceUsd;
            if (base === null || base <= 0) throw new Error("No current price to measure the move from.");
            research.createAlert(tid, {
              chainId: preview.chainId,
              mintAddress: preview.mintAddress,
              symbol: preview.symbol,
              kind: "pct_move",
              basePriceUsd: base,
              pct,
            });
            await ack({ text: `Alert set: ${kind === "pct:20" ? "+20%" : "−20%"} move.` });
          } else if (kind === "ath") {
            const base = preview.priceUsd;
            if (base === null || base <= 0) throw new Error("No current price to compare the ATH against.");
            research.createAlert(tid, {
              chainId: preview.chainId,
              mintAddress: preview.mintAddress,
              symbol: preview.symbol,
              kind: "ath",
              basePriceUsd: base,
            });
            await ack({ text: "Alert set: new all-time high." });
          } else {
            return ack({ text: "Unknown alert type." });
          }
        } catch (err) {
          await ack({ text: err instanceof Error ? err.message : "Could not set that alert." });
          return;
        }
        pushNav(tid, "alerts");
        await renderAlerts(ctx, tid);
        return;
      }
      if (data.startsWith("alert:cancel:")) {
        if (!research) return ack({ text: "Research is not configured yet." });
        const id = Number(data.split(":")[2]);
        const cancelled = research.cancelAlert(tid, id);
        await ack({ text: cancelled ? "Alert cancelled." : "Alert not found." });
        await renderAlerts(ctx, tid);
        return;
      }
      // --- Scan filters + pagination ---
      if (data.startsWith("scan:filter:")) {
        const kind = (data.slice("scan:filter:".length) === "new"
          ? "new"
          : data.slice("scan:filter:".length) === "trending"
            ? "trending"
            : "all") as ScanKind;
        pushNav(tid, `scan:filters:${kind}`);
        await renderScanFilters(ctx, tid, kind);
        return;
      }
      if (data.startsWith("scan:page:")) {
        const parts = data.split(":");
        const kind = (parts[2] === "new" ? "new" : parts[2] === "trending" ? "trending" : "all") as ScanKind;
        const page = Number(parts[3]) || 1;
        pushNav(tid, `scanner:${kind}:${page}`);
        // Page turns reuse the cached result set — no re-fetch.
        await runScanAndShow(ctx, kind, tid, page, false);
        return;
      }
      if (data === "scanf:noop") return;
      if (data.startsWith("scanf:chain:")) {
        if (!scanner || !service) return;
        const parts = data.split(":");
        const kind = (parts[2] === "new" ? "new" : parts[2] === "trending" ? "trending" : "all") as ScanKind;
        try {
          scanner.setScanFilters(service.engineInstance.ensureUser(tid), { chain: parts[3] as never });
        } catch (err) {
          await ctx.editMessageText(
            `${err instanceof Error ? err.message : "Could not save that filter."}`,
            { reply_markup: navKeyboard() },
          );
          return;
        }
        pushNav(tid, `scan:filters:${kind}`);
        await renderScanFilters(ctx, tid, kind);
        return;
      }
      if (data.startsWith("scanf:tf:")) {
        if (!scanner || !service) return;
        const parts = data.split(":");
        const kind = (parts[2] === "new" ? "new" : parts[2] === "trending" ? "trending" : "all") as ScanKind;
        scanner.setScanFilters(service.engineInstance.ensureUser(tid), { timeframe: parts[3] as never });
        pushNav(tid, `scan:filters:${kind}`);
        await renderScanFilters(ctx, tid, kind);
        return;
      }
      if (data.startsWith("scanf:dex:")) {
        if (!scanner || !service) return;
        const parts = data.split(":");
        const kind = (parts[2] === "new" ? "new" : parts[2] === "trending" ? "trending" : "all") as ScanKind;
        scanner.setScanFilters(service.engineInstance.ensureUser(tid), { dexSource: parts[3] });
        pushNav(tid, `scan:filters:${kind}`);
        await renderScanFilters(ctx, tid, kind);
        return;
      }
      if (data.startsWith("scanf:go:")) {
        const kind = (data.slice("scanf:go:".length) === "new"
          ? "new"
          : data.slice("scanf:go:".length) === "trending"
            ? "trending"
            : "all") as ScanKind;
        pushNav(tid, `scanner:${kind}:1`);
        await runScanAndShow(ctx, kind, tid, 1, true);
        return;
      }
      if (data === "menu:wallets") {
        await ack();
        pushNav(tid, "wallets");
        await renderWalletList(ctx, tid);
        return;
      }
      // --- Phase 5 Wallet Tracker ---
      if (data === "wallet:add") {
        if (!walletService) return ack({ text: "Wallet Tracker is not configured yet." });
        if (!isOwner(tid, ownerTelegramId)) {
          return ack({ text: "Wallet Tracker is owner-only for now." });
        }
        clearTextSessions(tid);
        walletAddSessions.set(tid, { step: "awaiting_address" });
        await ctx.editMessageText(
          ["⚡ ZEUS TERMINAL", "👛 ADD WALLET  —  Tracking only", "━━━━━━━━━━━━━━━━━━", "", "Paste a Solana wallet address:", "", "No private keys — Zeus only watches public on-chain activity."].join("\n"),
          { reply_markup: navKeyboard() },
        );
        await ack();
        return;
      }
      if (data.startsWith("wallet:view:")) {
        const id = Number(data.split(":")[2]);
        pushNav(tid, `wallet:${id}`);
        await renderWalletDetail(ctx, tid, id);
        await ack();
        return;
      }
      if (data.startsWith("wallet:notify:")) {
        if (!walletService) return ack({ text: "Wallet Tracker is not configured yet." });
        const id = Number(data.split(":")[2]);
        const w = walletService.getWallet(tid, id);
        if (!w) return ack({ text: "Wallet not found." });
        walletService.setNotify(tid, id, !w.notify_on);
        await ack({ text: w.notify_on ? "Alerts OFF" : "Alerts ON" });
        await renderWalletDetail(ctx, tid, id);
        return;
      }
      if (data.startsWith("wallet:remove:confirm:")) {
        if (!walletService) return ack({ text: "Wallet Tracker is not configured yet." });
        const id = Number(data.split(":")[3]);
        const removed = walletService.removeWallet(tid, id);
        await ack({ text: removed ? "Wallet removed." : "Wallet not found." });
        pushNav(tid, "wallets");
        await renderWalletList(ctx, tid);
        return;
      }
      if (data.startsWith("wallet:remove:")) {
        const id = Number(data.split(":")[2]);
        const w = walletService?.getWallet(tid, id);
        if (!w) return ack({ text: "Wallet not found." });
        const kb = withNav(
          new InlineKeyboard()
            .text("🗑️ Yes, remove it", `wallet:remove:confirm:${id}`)
            .text("❌ Keep it", `wallet:view:${id}`)
            .row(),
        );
        await ctx.editMessageText(
          ["⚡ ZEUS TERMINAL", "👛 REMOVE WALLET", "━━━━━━━━━━━━━━━━━━", "", `${walletDisplayName(w)}`, `${w.address}`, "", "Stop tracking this wallet? Its stored activity is deleted too."].join("\n"),
          { reply_markup: kb },
        );
        await ack();
        return;
      }
      if (data === "wallet:label:skip") {
        const ws = walletAddSessions.get(tid);
        walletAddSessions.delete(tid);
        if (!ws?.address || !walletService) {
          await ack({ text: "Add a wallet first." });
          return;
        }
        try {
          const wallet = walletService.addWallet(tid, ws.address, null);
          await ack({ text: "Wallet added." });
          pushNav(tid, `wallet:${wallet.id}`);
          await renderWalletDetail(ctx, tid, wallet.id);
        } catch (err) {
          await ack({
            text: err instanceof Error ? err.message : "Could not add that wallet.",
          });
          await renderWalletList(ctx, tid);
        }
        return;
      }
      if (data === "menu:scanner-settings") {
        if (!scanner) return ack({ text: "Scanner is not configured yet." });
        pushNav(tid, "scanner-settings");
        await renderScannerSettings(ctx, tid);
        await ack();
        return;
      }
      // --- Scanner thresholds (customizable research filters) ---
      if (data.startsWith("scanset:edit:")) {
        if (!scanner || !service) return ack({ text: "Scanner is not configured yet." });
        const field = data.slice("scanset:edit:".length) as ScanThresholdField;
        pushNav(tid, `scanset:edit:${field}`);
        clearTextSessions(tid);
        await ack();
        await renderScanThresholdEdit(ctx, tid, field);
        return;
      }
      if (data.startsWith("scanset:val:")) {
        if (!scanner || !service) return ack({ text: "Scanner is not configured yet." });
        const [, , field, raw] = data.split(":");
        const value = Number(raw);
        try {
          const userId = service.engineInstance.ensureUser(tid);
          scanner.setThresholds(userId, scanThresholdPatch(field as ScanThresholdField, value));
          scanThresholdEditSessions.delete(tid);
          await ack({ text: "Saved." });
        } catch (err) {
          await ack({
            text: err instanceof Error ? err.message : "Could not save that threshold.",
          });
        }
        await renderScannerSettings(ctx, tid);
        return;
      }
      if (data.startsWith("scanset:off:")) {
        if (!scanner || !service) return ack({ text: "Scanner is not configured yet." });
        const field = data.slice("scanset:off:".length) as ScanThresholdField;
        try {
          const userId = service.engineInstance.ensureUser(tid);
          const patch: Partial<ScanThresholds> =
            field === "max_age" ? { maxAgeHours: null } : { maxTop10SharePct: null };
          scanner.setThresholds(userId, patch);
          scanThresholdEditSessions.delete(tid);
          await ack({ text: "Turned off." });
        } catch (err) {
          await ack({
            text: err instanceof Error ? err.message : "Could not save that threshold.",
          });
        }
        await renderScannerSettings(ctx, tid);
        return;
      }
      if (data === "scanset:reset") {
        if (!scanner || !service) return ack({ text: "Scanner is not configured yet." });
        const userId = service.engineInstance.ensureUser(tid);
        scanner.resetThresholds(userId);
        scanThresholdEditSessions.delete(tid);
        await ack({ text: "Thresholds reset to defaults." });
        await renderScannerSettings(ctx, tid);
        return;
      }
      if (data === "menu:settings") {
        pushNav(tid, "settings");
        await ack();
        await renderTradingSettings(ctx, tid);
        return;
      }
      if (data === "menu:risk-settings") {
        pushNav(tid, "settings:risk");
        await ack();
        await renderRiskSettings(ctx, tid);
        return;
      }
      // --- Trojan Trading Settings ---
      if (data.startsWith("set:speed:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const speed = data.split(":")[2] as TradeSpeed;
        try {
          const s = service.setTradingSettings(tid, { speed });
          await ack({
            text: `Speed: ${SPEED_LABEL[speed]} — simulated priority fee ${s.priority_fee_sol} SOL`,
          });
        } catch (err) {
          await ack({
            text: err instanceof Error ? err.message : "Could not save that setting.",
          });
        }
        await renderTradingSettings(ctx, tid);
        return;
      }
      if (data.startsWith("set:toggle:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const field = data.split(":")[2] as TradingSettingsToggle;
        const current = service.getTradingSettings(tid)[field];
        const s = service.setTradingSettings(tid, { [field]: !current } as Partial<TradingSettings>);
        await ack({ text: `${toggleLabel(field)} ${s[field] ? "ON" : "OFF"}` });
        await renderTradingSettings(ctx, tid);
        return;
      }
      if (data === "set:mode") {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const next: UiMode = service.getUiMode(tid) === "simple" ? "advanced" : "simple";
        service.setUiMode(tid, next);
        await ack({
          text: `Mode: ${next === "simple" ? "Simple" : "Advanced"} — main menu updated`,
        });
        await renderTradingSettings(ctx, tid);
        return;
      }
      if (data.startsWith("set:edit:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const field = data.split(":")[2] as SettingsEditField;
        pushNav(tid, `settings:edit:${field}`);
        clearTextSessions(tid);
        await ack();
        await renderSettingsEdit(ctx, tid, field);
        return;
      }
      if (data.startsWith("set:val:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const [, , field, raw] = data.split(":");
        const value = Number(raw);
        try {
          if (field === "buy_amount") service.setTradingSettings(tid, { default_buy_amount_sol: value });
          else if (field === "priority_fee") service.setTradingSettings(tid, { priority_fee_sol: value });
          else if (field === "tip") service.setTradingSettings(tid, { tip_sol: value });
          else if (field === "buy_slippage") service.setTradingSettings(tid, { buy_slippage_bps: Math.round(value * 100) });
          else if (field === "sell_slippage") service.setTradingSettings(tid, { sell_slippage_bps: Math.round(value * 100) });
          else return ack({ text: "Unknown setting." });
          settingsEditSessions.delete(tid);
          await ack({ text: "Saved." });
        } catch (err) {
          await ack({
            text: err instanceof Error ? err.message : "Could not save that setting.",
          });
        }
        await renderTradingSettings(ctx, tid);
        return;
      }
      // --- Developer Mode (Phase 4): real owner-only toggle + diagnostics ---
      if (data === "menu:developer") {
        pushNav(tid, "developer");
        await ack();
        await renderDeveloperScreen(ctx, tid);
        return;
      }
      if (data === "dev:toggle") {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const res = service.setDeveloperMode(tid, !service.isDeveloperMode(tid), ownerTelegramId);
        if (!res.allowed) {
          await ack({ text: "Developer Mode is owner-only." });
          return;
        }
        await ack({
          text: res.enabled ? "Developer Mode ON" : "Developer Mode OFF",
        });
        await renderDeveloperScreen(ctx, tid);
        return;
      }
      // --- Phase 7 Live Trading (devnet, owner only) ---
      if (data === "menu:live") {
        pushNav(tid, "live");
        await ack();
        await renderLiveMenu(ctx, tid);
        return;
      }
      // --- Auto Trading Agent (Paper autopilot, owner only) ---
      if (data === "menu:agent") {
        pushNav(tid, "agent");
        await ack();
        await renderAgentMenu(ctx, tid);
        return;
      }
      if (data === "agent:toggle") {
        if (!agent || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Auto Trading is owner-only." });
          return;
        }
        const now = !agent.getSettings(tid).enabled;
        agent.setEnabled(tid, now);
        await ack({ text: now ? "Auto Trading ON — Paper autopilot" : "Auto Trading OFF" });
        pushNav(tid, "agent");
        await renderAgentMenu(ctx, tid);
        return;
      }
      if (data === "agent:settings") {
        pushNav(tid, "agent:settings");
        await ack();
        await renderAgentSettings(ctx, tid);
        return;
      }
      if (data === "agent:activity") {
        pushNav(tid, "agent:activity");
        await ack();
        await renderAgentActivity(ctx, tid);
        return;
      }
      if (data.startsWith("agent:set:")) {
        if (!agent || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Auto Trading is owner-only." });
          return;
        }
        const field = data.slice("agent:set:".length);
        const s = agent.getSettings(tid);
        try {
          if (field === "amount") agent.updateSettings(tid, { buyAmountSol: cyclePreset(s.buyAmountSol, [0.05, 0.1, 0.25, 0.5]) });
          else if (field === "maxtrades") agent.updateSettings(tid, { maxTradesPerDay: cyclePreset(s.maxTradesPerDay, [5, 10, 20, 0]) });
          else if (field === "minscore") agent.updateSettings(tid, { minScore: cyclePreset(s.minScore, [70, 80, 90]) });
          else if (field === "sl") agent.updateSettings(tid, { stopLossPct: cyclePreset(s.stopLossPct, [5, 8, 10, 15]) });
          else if (field === "tp") agent.updateSettings(tid, { takeProfitPct: cyclePreset(s.takeProfitPct, [10, 15, 25, 50]) });
          else if (field === "trail") agent.updateSettings(tid, { trailingStopPct: cyclePreset(s.trailingStopPct, [0, 3, 5, 8]) });
        } catch (err) {
          await ack({ text: err instanceof Error ? err.message : "That value is not valid." });
          return;
        }
        pushNav(tid, "agent:settings");
        await renderAgentSettings(ctx, tid);
        return;
      }
      if (data === "agent:custom:maxtrades") {
        if (!agent || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Auto Trading is owner-only." });
          return;
        }
        clearTextSessions(tid);
        agentEditSessions.set(tid, { field: "maxtrades" });
        await ack();
        await ctx.reply(
          ["⚡ ZEUS TERMINAL", "🤖 MAX TRADES / DAY", "━━━━━━━━━━━━━━━━━━", "", "Type the max number of agent trades per day (1–50),", "or 0 for unlimited.", "", "Current: " + (agent.getSettings(tid).maxTradesPerDay === 0 ? "Unlimited" : agent.getSettings(tid).maxTradesPerDay) + "."].join("\n"),
          { reply_markup: navKeyboard() },
        );
        return;
      }
      if (data === "agent:contract") {
        clearTextSessions(tid);
        contractSessions.set(tid, { step: "awaiting_contract" });
        await ack();
        await ctx.reply(
          ["⚡ ZEUS TERMINAL", "📋 BUY BY CONTRACT", "━━━━━━━━━━━━━━━━━━", "", "Paste a Solana contract address (mint).", "", "The agent will analyse it: Paper buy for any token,", "Live devnet buy only for devUSDC (the only", "verified devnet pool)."].join("\n"),
          { reply_markup: withNav(new InlineKeyboard().text("❌ Cancel", "buy:cancel")) },
        );
        return;
      }
      if (data === "live:toggle") {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        const engine = live.engineInstance;
        const currently = engine.getLiveSettings(tid).liveEnabled;
        if (!currently) {
          // Enabling creates the devnet wallet (fresh keypair, encrypted)
          // and tries the faucet. A faucet failure does not block the
          // enable — the owner can tap Fund to retry.
          engine.ensureWallet(tid);
          engine.setLiveEnabled(tid, true);
          try {
            await engine.fundWallet(tid, 1);
          } catch {
            // Faucet is best-effort; the menu shows the balance (0 SOL)
            // and the Fund button retries.
          }
        } else {
          engine.setLiveEnabled(tid, false);
        }
        pushNav(tid, "live");
        await renderLiveMenu(ctx, tid);
        return;
      }
      if (data === "live:kill") {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        const engine = live.engineInstance;
        const s = engine.getLiveSettings(tid);
        engine.setKillSwitch(tid, !s.killSwitch);
        pushNav(tid, "live");
        await renderLiveMenu(ctx, tid);
        return;
      }
      if (data === "live:fund") {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        try {
          await live.engineInstance.fundWallet(tid, 1);
          pushNav(tid, "live");
          await renderLiveMenu(ctx, tid);
        } catch (err) {
          await ctx.editMessageText(
            `❌ Devnet faucet failed:\n${err instanceof Error ? err.message : "unknown error"}\n\nYou can fund the wallet address manually from any Solana devnet faucet.`,
            { reply_markup: navKeyboard() },
          );
        }
        return;
      }
      if (data === "live:portfolio") {
        pushNav(tid, "live:portfolio");
        await ack();
        await renderLivePortfolio(ctx, tid);
        return;
      }
      if (data === "live:positions") {
        pushNav(tid, "live:positions");
        await ack();
        await renderLivePositions(ctx, tid);
        return;
      }
      if (data === "live:history") {
        pushNav(tid, "live:history");
        await ack();
        await renderLiveHistory(ctx, tid);
        return;
      }
      if (data === "live:buy") {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        pushNav(tid, "live:buy");
        await ack();
        await renderScreen(ctx, tid, "live:buy");
        return;
      }
      if (data.startsWith("live:buy:amt:")) {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        const v = data.slice("live:buy:amt:".length);
        if (v === "custom") {
          const s = liveBuySessions.get(tid);
          if (s) s.step = "awaiting_amount";
          await ctx.editMessageText(
            ["⚡ ZEUS TERMINAL", "🔴 LIVE BUY  —  Devnet", "━━━━━━━━━━━━━━━━━━", "", "Type the SOL amount to spend (devnet test SOL), e.g. 0.05.", "", "Minimum 0.01 SOL. The $50 position limit still applies."].join("\n"),
            { reply_markup: navKeyboard() },
          );
          return;
        }
        const amount = Number(v);
        if (!Number.isFinite(amount) || amount <= 0) {
          await ack({ text: "That amount is not valid." });
          return;
        }
        try {
          const quote = await live.engineInstance.quoteBuy(tid, amount);
          const wallet = live.engineInstance.getWallet(tid);
          liveBuySessions.set(tid, {
            step: "awaiting_confirm",
            amountSol: amount,
            quote,
            idempotencyKey: randomUUID(),
            createdAt: Date.now(),
          });
          const kb = withNav(
            new InlineKeyboard().text("✅ Confirm LIVE buy", "live:buy:confirm").text("❌ Cancel", "live:buy:cancel").row(),
          );
          await ctx.editMessageText(
            formatLiveBuyConfirmText({ ...quote, solAmount: amount, walletAddress: wallet?.publicAddress ?? "—" }),
            { reply_markup: kb },
          );
        } catch (err) {
          await ctx.editMessageText(
            `❌ Could not quote the live buy:\n${err instanceof Error ? err.message : "unknown error"}`,
            { reply_markup: navKeyboard() },
          );
        }
        return;
      }
      if (data === "live:buy:confirm") {
        const s = liveBuySessions.get(tid);
        if (!s || s.step !== "awaiting_confirm" || !s.amountSol) {
          await ack({ text: "No live buy to confirm — start again from Live Trading." });
          return;
        }
        await executeLiveBuy(ctx, tid, s);
        return;
      }
      if (data === "live:buy:cancel") {
        liveBuySessions.delete(tid);
        pushNav(tid, "live");
        await renderLiveMenu(ctx, tid);
        return;
      }
      if (data.startsWith("live:sell:pick:")) {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        const positionId = Number(data.slice("live:sell:pick:".length)) || 0;
        const kb = withNav(
          new InlineKeyboard()
            .text("Sell 25%", `live:sell:qty:${positionId}:25`)
            .text("Sell 50%", `live:sell:qty:${positionId}:50`)
            .text("Sell 100%", `live:sell:qty:${positionId}:100`)
            .row(),
        );
        await ctx.editMessageText(
          ["⚡ ZEUS TERMINAL", "🔴 LIVE SELL  —  Devnet", "━━━━━━━━━━━━━━━━━━", "", "🔴 LIVE — REAL TRANSACTIONS (devnet test SOL, no real value)", "", "How much of the position do you want to sell?", "", "You will see the quote and confirm before anything is sent."].join("\n"),
          { reply_markup: kb },
        );
        return;
      }
      if (data.startsWith("live:sell:qty:")) {
        if (!live || !isOwner(tid, ownerTelegramId)) {
          await ack({ text: "Live Trading is owner-only." });
          return;
        }
        const parts = data.slice("live:sell:qty:".length).split(":");
        const positionId = Number(parts[0]) || 0;
        const pct = Number(parts[1]) || 0;
        try {
          const userId = service?.engineInstance.ensureUser(tid) ?? 0;
          const pos = live.engineInstance.getLivePositionById(userId, positionId);
          if (!pos) {
            await ctx.editMessageText("Live position not found — it may already be closed.", {
              reply_markup: navKeyboard(),
            });
            return;
          }
          const qty = (pos.quantity * pct) / 100;
          const quote = await live.engineInstance.quoteSell(tid, qty);
          const { priceUsd, live: priceLive } = await live.engineInstance.getSolPrice();
          liveSellSessions.set(tid, { positionId, pct, idempotencyKey: randomUUID(), createdAt: Date.now() });
          const kb = withNav(
            new InlineKeyboard().text("✅ Confirm LIVE sell", `live:sell:do:${positionId}:${pct}`).text("❌ Cancel", "live:positions").row(),
          );
          await ctx.editMessageText(
            [
              `⚡ ZEUS TERMINAL`,
              `🔴 LIVE SELL — CONFIRM  —  Devnet`,
              `━━━━━━━━━━━━━━━━━━`,
              ``,
              `🔴 LIVE — REAL TRANSACTIONS (devnet test SOL, no real value)`,
              ``,
              `Sell ${fmtQty(qty)} devUSDC (${pct}% of position)`,
              `Expected back: ~${fmtSolAmount(quote.estimatedSol)} SOL  (~${fmtUsdExact(quote.estimatedSol * priceUsd)}${priceLive ? "" : " — SOL price is a fallback"})`,
              `Minimum back:  ${fmtSolAmount(quote.minSol)} SOL (1% slippage)`,
              `Pool fee:      ${fmtQty(quote.tradeFeeDevUsdc)} devUSDC`,
              ``,
              `This sends a REAL on-chain transaction.`,
              `Confirm only if the numbers above are right.`,
            ].join("\n"),
            { reply_markup: kb },
          );
        } catch (err) {
          await ctx.editMessageText(
            `❌ Could not quote the live sell:\n${err instanceof Error ? err.message : "unknown error"}`,
            { reply_markup: navKeyboard() },
          );
        }
        return;
      }
      if (data.startsWith("live:sell:do:")) {
        const parts = data.slice("live:sell:do:".length).split(":");
        const positionId = Number(parts[0]) || 0;
        const pct = Number(parts[1]) || 0;
        liveSellSessions.delete(tid);
        await executeLiveSell(ctx, tid, positionId, pct);
        return;
      }
      if (data.startsWith("live:risk:")) {
        const rest = data.slice("live:risk:".length);
        if (rest.startsWith("set:")) {
          if (!live || !isOwner(tid, ownerTelegramId)) {
            await ack({ text: "Live Trading is owner-only." });
            return;
          }
          const parts = rest.slice("set:".length).split(":");
          const positionId = Number(parts[0]) || 0;
          const kind = parts[1];
          const pct = Number(parts[2]) || 0;
          const userId = service?.engineInstance.ensureUser(tid) ?? 0;
          const existing = live.engineInstance.getLivePositionRule(positionId);
          const input = {
            stopLossPct: kind === "sl" ? pct : (existing?.stop_loss_pct ?? null),
            takeProfitPct: kind === "tp" ? pct : (existing?.take_profit_pct ?? null),
            takeProfitSellPct: existing?.take_profit_sell_pct ?? 100,
            trailingStopPct: kind === "trail" ? pct : (existing?.trailing_stop_pct ?? null),
          };
          live.engineInstance.setLivePositionRule(userId, positionId, input);
          pushNav(tid, `live:risk:${positionId}`);
          await renderLiveRisk(ctx, tid, positionId);
          return;
        }
        if (rest.startsWith("clear:")) {
          if (!live || !isOwner(tid, ownerTelegramId)) {
            await ack({ text: "Live Trading is owner-only." });
            return;
          }
          const positionId = Number(rest.slice("clear:".length)) || 0;
          const userId = service?.engineInstance.ensureUser(tid) ?? 0;
          live.engineInstance.setLivePositionRule(userId, positionId, {
            stopLossPct: null,
            takeProfitPct: null,
            takeProfitSellPct: 100,
            trailingStopPct: null,
          });
          pushNav(tid, `live:risk:${positionId}`);
          await renderLiveRisk(ctx, tid, positionId);
          return;
        }
        const positionId = Number(rest) || 0;
        pushNav(tid, `live:risk:${positionId}`);
        await ack();
        await renderLiveRisk(ctx, tid, positionId);
        return;
      }
      // --- Phase 6 Risk Management ---
      if (data === "risk:noop") {
        await ack();
        return;
      }
      if (data.startsWith("risk:field:")) {
        if (!riskService) return ack({ text: "Trading Settings are not configured yet." });
        const field = data.slice("risk:field:".length) as keyof RiskSettings;
        pushNav(tid, `risk:field:${field}`);
        await ack();
        await renderRiskField(ctx, tid, field);
        return;
      }
      if (data.startsWith("risk:set:")) {
        if (!riskService) return ack({ text: "Trading Settings are not configured yet." });
        const [, , fieldRaw, valueRaw] = data.split(":");
        const field = fieldRaw as keyof RiskSettings;
        const value = Number(valueRaw);
        try {
          riskService.setRiskSettings(tid, { [field]: value } as Partial<RiskSettings>);
          await ack({ text: `${riskFieldLabel(field)} set to ${riskFieldValueLabel(field, value)}` });
        } catch (err) {
          await ack({ text: err instanceof Error ? err.message : "Could not save that setting." });
        }
        await renderRiskSettings(ctx, tid);
        return;
      }
      if (data.startsWith("risk:pos:")) {
        if (!riskService) return ack({ text: "Risk rules are not configured yet." });
        const parts = data.split(":");
        const posId = Number(parts[2]);
        if (!Number.isFinite(posId)) return ack({ text: "Position not found." });
        // risk:pos:<id> — open the screen. risk:pos:<id>:<kind>:<value> — set a rule.
        if (parts.length === 3) {
          pushNav(tid, `risk:pos:${posId}`);
          await ack();
          await renderPositionRisk(ctx, tid, posId);
          return;
        }
        const kind = parts[3];
        const raw = parts[4];
        try {
          const current = riskService.getPositionRule(tid, posId);
          const value = raw === "off" ? null : Number(raw);
          const input = {
            stopLossPct: current?.stop_loss_pct ?? null,
            takeProfitPct: current?.take_profit_pct ?? null,
            takeProfitSellPct: current?.take_profit_sell_pct ?? 100,
            trailingStopPct: current?.trailing_stop_pct ?? null,
          };
          if (kind === "sl") input.stopLossPct = value;
          else if (kind === "tp") input.takeProfitPct = value;
          else if (kind === "tpsell") input.takeProfitSellPct = value ?? 100;
          else if (kind === "trail") input.trailingStopPct = value;
          else return ack({ text: "Unknown risk rule." });
          riskService.setPositionRule(tid, posId, input);
          await ack({ text: "Risk rule saved." });
        } catch (err) {
          await ack({ text: err instanceof Error ? err.message : "Could not save that rule." });
        }
        await renderPositionRisk(ctx, tid, posId);
        return;
      }
      if (data.startsWith("scan:pick:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        // "scan:pick:<chain>:<mint>" — the chain rides along so a
        // non-Solana token previews on its own chain.
        const rest = data.slice("scan:pick:".length);
        const parts = rest.split(":");
        const chain = parts.length >= 2 ? parts[0] : "solana";
        const mint = parts.length >= 2 ? parts.slice(1).join(":") : rest;
        pushNav(tid, `preview:${chain}:${mint}`);
        const s = newSession(tid);
        s.step = "awaiting_mint";
        try {
          await ack();
          const preview = await service.preview(mint, chain);
          await showPreview(ctx, s, preview, tid);
        } catch (err) {
          sessions.delete(tid);
          await ack({ text: "Could not preview that token." });
          await ctx.editMessageText(
            `Could not preview that token: ${err instanceof Error ? err.message : "unknown error"}`,
            { reply_markup: navKeyboard() },
          );
        }
        return;
      }

      // --- Buy flow ---
      if (data === "buy:cancel") {
        sessions.delete(tid);
        resetNav(tid);
        await ctx.editMessageText("Buy cancelled. No trade was made.", { reply_markup: menuKeyboard(tid) });
        await ack();
        return;
      }
      if (data.startsWith("buy:fund:")) {
        const funding = data.split(":")[2] as FundingCurrency;
        const s = getSession(tid);
        if (!s?.preview) {
          await ctx.editMessageText("Session expired — tap Buy and paste the mint again.", {
            reply_markup: menuKeyboard(tid),
          });
          return;
        }
        // Non-Solana previews are scan-only — no Buy buttons exist for
        // them, but guard the path anyway.
        if (s.preview.chainId !== "solana") {
          await ctx.editMessageText(
            `Paper trading is Solana-only for now — this ${s.preview.chainId} token is scan-only. You can watch it in the Scanner, but you cannot buy it in Zeus yet.`,
            { reply_markup: navKeyboard() },
          );
          return;
        }
        s.funding = funding;
        s.step = "awaiting_amount";
        pushNav(tid, "buy:fund");
        const defaultBuySol = service?.getTradingSettings(tid).default_buy_amount_sol ?? 0.5;
        await ctx.editMessageText(
          [
            "⚡ ZEUS TERMINAL",
            `🛒 BUY ${s.preview.symbol}`,
            "━━━━━━━━━━━━━━━━━━",
            "",
            `Buy with ${funding}.`,
            ``,
            "Pick an amount (simulated):",
          ].join("\n"),
          { reply_markup: amountKeyboard(funding, defaultBuySol) },
        );
        await ack();
        return;
      }
      if (data.startsWith("buy:amt:")) {
        const s = getSession(tid);
        if (!s?.preview || !s.funding) {
          await ctx.editMessageText("Session expired — start again.", { reply_markup: menuKeyboard(tid) });
          return;
        }
        const raw = data.split(":")[2];
        if (raw === "custom") {
          await ctx.editMessageText(`Type a custom amount in ${s.funding} (a number greater than 0):`, {
            reply_markup: navKeyboard(),
          });
          await ack();
          return;
        }
        const amount = Number(raw);
        s.amount = amount;
        s.step = "awaiting_confirm";
        pushNav(tid, "buy:confirm");
        // Confirm Trades OFF → buy straight away, no confirm screen.
        if (service && !service.getTradingSettings(tid).confirm_trades) {
          await executeBuy(ctx, tid, s);
          await ack();
          return;
        }
        await ctx.editMessageText(
          await formatBuyConfirmText(tid, s.preview, s.funding, amount),
          { reply_markup: confirmKeyboard() },
        );
        await ack();
        return;
      }
      if (data === "buy:confirm") {
        const s = getSession(tid);
        if (!service || !s?.preview || !s.funding || !s.amount) {
          await ctx.editMessageText("Session expired — start again.", { reply_markup: menuKeyboard(tid) });
          return;
        }
        await executeBuy(ctx, tid, s);
        await ack();
        return;
      }

      // --- Sell flow ---
      if (data.startsWith("sell:pick:")) {
        const posId = Number(data.split(":")[2]);
        const kb = withNav(
          new InlineKeyboard()
            .text("Sell 25%", `sell:do:${posId}:25`)
            .text("Sell 50%", `sell:do:${posId}:50`)
            .text("Sell 100%", `sell:do:${posId}:100`)
            .row()
            .text("🛡️ Risk rules", `risk:pos:${posId}`)
            .text("❌ Cancel", "menu:positions"),
        );
        await ctx.editMessageText(
          [`⚡ ZEUS TERMINAL`, `💰 SELL POSITION #${posId}`, "━━━━━━━━━━━━━━━━━━", "", "Pick how much (simulated):"].join(
            "\n",
          ),
          { reply_markup: kb },
        );
        await ack();
        return;
      }
      if (data.startsWith("sell:do:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const [, , posIdRaw, pctRaw] = data.split(":");
        const posId = Number(posIdRaw);
        const pct = Number(pctRaw);
        // Sell Protection: selling more than 75% of a position needs an
        // extra confirm tap (unless the toggle is OFF).
        if (service.getTradingSettings(tid).sell_protection && pct > 75) {
          const kb = withNav(
            new InlineKeyboard()
              .text(`✅ Yes, sell ${pct}%`, `sell:confirm:${posId}:${pct}`)
              .text("❌ Cancel", "menu:positions")
              .row(),
          );
          await ctx.editMessageText(
            [
              "⚡ ZEUS TERMINAL",
              "⚠️ SELL PROTECTION",
              "━━━━━━━━━━━━━━━━━━",
              "",
              `You are about to sell ${pct}% of position #${posId}.`,
              `That is most of the position — tap to confirm.`,
              ``,
              `Sell Protection can be turned OFF in`,
              `Trading Settings. This is a simulated paper`,
              `trade — no real transaction is sent.`,
            ].join("\n"),
            { reply_markup: kb },
          );
          await ack();
          return;
        }
        await executeSell(ctx, tid, posId, pct);
        await ack();
        return;
      }
      if (data.startsWith("sell:confirm:")) {
        if (!service) return ack({ text: "Paper Trading is not configured yet." });
        const [, , posIdRaw, pctRaw] = data.split(":");
        await executeSell(ctx, tid, Number(posIdRaw), Number(pctRaw));
        await ack();
        return;
      }

      await ack({ text: "Unknown button — use /start for the main menu." });
      logger.info({ data, ms: Date.now() - startedAt }, "callback handled");
    } catch (err) {
      logger.error({ err, data, ms: Date.now() - startedAt }, "Zeus Terminal bot callback error");
      // The query was already answered at the top of the handler, so
      // report the failure on screen instead of a second answer.
      try {
        await ctx.editMessageText("Something went wrong — no trade was made. Try /start.", {
          reply_markup: navKeyboard(),
        });
      } catch {
        // ignore — the message may be gone; the error is logged
      }
    }
  });

  bot.catch((err) => {
    logger.error({ err }, "Zeus Terminal bot error");
  });

  return bot;
}
