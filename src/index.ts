import { loadConfig } from "./config/index.js";
import { openDatabase } from "./db/index.js";
import { createBot, BOT_COMMANDS } from "./telegram/bot.js";
import { PaperTradingService } from "./services/index.js";
import { ScannerService } from "./scanner/index.js";
import { DexScreenerProvider } from "./providers/dexscreener.js";
import { SolanaRpcProvider, createConnection } from "./providers/rpc.js";
import { RpcWalletActivityProvider } from "./providers/wallets.js";
import { WalletTrackingService } from "./services/wallets.js";
import { RiskService } from "./services/risk.js";
import { ResearchService } from "./services/research.js";
import { OrcaSwapProvider } from "./providers/orca.js";
import { LiveEngine } from "./trading/liveEngine.js";
import { LiveService } from "./services/live.js";
import { AgentService } from "./services/autoTrading.js";
import { MiniAppServer } from "./miniapp/server.js";
import { mintLoginCode } from "./miniapp/sessions.js";
import { parseEncryptionKey } from "./security/wallet.js";
import { collectDiagnostics } from "./developer/index.js";
import { logger } from "./utils/logger.js";

async function main(): Promise<void> {
  // Safety gate: loadConfig throws if LIVE_TRADING_ENABLED=true.
  const config = loadConfig();
  logger.info(
    { liveTradingEnabled: config.LIVE_TRADING_ENABLED, liveNetwork: config.LIVE_NETWORK, liveDevnetEnabled: config.LIVE_DEVNET_ENABLED },
    "Zeus Terminal starting — customizable scan thresholds + research (paper-only), live trading devnet-gated",
  );

  const db = openDatabase(config.DATABASE_PATH);
  const market = new DexScreenerProvider();
  const rpc = new SolanaRpcProvider(createConnection(config.SOLANA_RPC_URL));
  const service = new PaperTradingService({
    db,
    market,
    rpc,
    solPriceFallbackUsd: config.SOL_PRICE_USD_FALLBACK,
  });
  const scanner = new ScannerService(db, market, rpc);
  // Phase 5 — Wallet Tracking on the PUBLIC RPC (user decision, no Helius key).
  // Tracking only: polling reads on-chain activity and reports it; it never trades.
  const walletService = new WalletTrackingService({
    db,
    provider: new RpcWalletActivityProvider(createConnection(config.SOLANA_RPC_URL)),
    market,
    ownerTelegramId: config.OWNER_TELEGRAM_ID,
  });
  // Phase 6 — Risk Management, Paper only. Checks open positions every
  // 60s against their stop loss / take profit / trailing stop rules and
  // executes SIMULATED paper sells when a rule fires. Never a guaranteed
  // fill; never a live trade.
  const riskService = new RiskService({
    db,
    market,
    engine: service.engineInstance,
    solPriceFallbackUsd: config.SOL_PRICE_USD_FALLBACK,
  });
  // Research (TTF / Phanes / Rick) — research features only, never trades.
  // Price / ATH alerts are checked on the same 60s rhythm as risk rules.
  const researchService = new ResearchService({
    db,
    market,
    engine: service.engineInstance,
    rpc,
  });

  // Phase 7 — Live Trading, DEVNET ONLY. The engine is code-gated to
  // devnet: any mainnet configuration refuses to boot (see config).
  // The live wallet key is encrypted with LIVE_WALLET_ENCRYPTION_KEY
  // from .env; the key is never logged or shown in Telegram.
  const liveService = new LiveService({
    db,
    paperEngine: service.engineInstance,
    engine: new LiveEngine({
      db,
      orca: new OrcaSwapProvider(),
      market,
      paperEngine: service.engineInstance,
      network: config.LIVE_NETWORK,
      devnetEnabled: config.LIVE_DEVNET_ENABLED,
      encryptionKey: config.LIVE_WALLET_ENCRYPTION_KEY
        ? parseEncryptionKey(config.LIVE_WALLET_ENCRYPTION_KEY)
        : undefined,
      solPriceFallbackUsd: config.SOL_PRICE_USD_FALLBACK,
      devnetRpcUrl: config.LIVE_DEVNET_RPC_URL,
    }),
  });

  // Auto Trading Agent — Paper autopilot (Clawd-style "Activate agent").
  // Scans Solana every 5 min and buys the strongest setups in Paper.
  // It never trades live: the only verified live route is the SOL/devUSDC
  // devnet pool, so there is no live "setup" to buy.
  const agentService = new AgentService({
    db,
    scanner,
    market,
    rpc,
    engine: service.engineInstance,
    ownerTelegramId: config.OWNER_TELEGRAM_ID,
    solPriceFallbackUsd: config.SOL_PRICE_USD_FALLBACK,
  });

  if (!config.TELEGRAM_BOT_TOKEN) {
    logger.warn(
      "TELEGRAM_BOT_TOKEN is not set. Copy .env.example to .env and add your BotFather token, then run again. Not connecting to Telegram.",
    );
    return;
  }

  const bot = createBot(config.TELEGRAM_BOT_TOKEN, {
    service,
    scanner,
    research: researchService,
    walletService,
    riskService,
    live: liveService,
    agent: agentService,
    miniAppUrl: config.MINIAPP_URL,
    miniAppLogin: (telegramId: string) => mintLoginCode(db, telegramId),
    ownerTelegramId: config.OWNER_TELEGRAM_ID,
    diagnostics: () =>
      collectDiagnostics({
        market,
        rpc,
        db,
        scannerCache: scanner.cacheStatus(),
        liveTradingEnabled: config.LIVE_TRADING_ENABLED,
        uptimeSeconds: process.uptime(),
      }),
  });
  // Persistent Telegram menu (the Menu button): /start /help /status
  // /wallet /balance /positions /history /settings. If registration
  // fails the bot still starts — the inline menu keeps working.
  try {
    await bot.api.setMyCommands(BOT_COMMANDS);
    logger.info("Telegram menu commands registered");
  } catch (err) {
    logger.warn({ err }, "Could not register Telegram menu commands — continuing");
  }
  // Phase 8 — Mini App menu button (only when a public URL is set;
  // the app needs public hosting before Telegram can open it).
  if (config.MINIAPP_URL) {
    try {
      await bot.api.setChatMenuButton({
        menu_button: {
          type: "web_app",
          text: "Open Zeus",
          web_app: { url: config.MINIAPP_URL },
        },
      });
      logger.info("Telegram Mini App menu button registered");
    } catch (err) {
      logger.warn({ err }, "Could not register Mini App menu button — continuing");
    }
  }
  // Phase 8 — Mini App local server (UI + API). Localhost only until
  // public hosting; a bind failure never stops the bot.
  if (config.MINIAPP_ENABLED) {
    try {
      const miniApp = new MiniAppServer({
        db,
        service,
        scanner,
        agent: agentService,
        live: liveService,
        ownerTelegramId: config.OWNER_TELEGRAM_ID,
        botToken: config.TELEGRAM_BOT_TOKEN,
        port: config.MINIAPP_PORT,
      });
      miniApp.start();
    } catch (err) {
      logger.warn({ err }, "Mini App server failed to start — continuing");
    }
  }
  // Phase 5 poll loop: every 5 min, one wallet at a time, public RPC.
  // Notifications go to the wallet owner only, as plain Telegram messages.
  walletService.startPolling(async (telegramId, text) => {
    try {
      await bot.api.sendMessage(telegramId, text);
    } catch (err) {
      logger.warn({ err, telegramId }, "Wallet activity notification failed");
    }
  });
  // Phase 6 risk trigger checks: every 60s, notifications to the owner.
  riskService.startChecking(async (telegramId, text) => {
    try {
      await bot.api.sendMessage(telegramId, text);
    } catch (err) {
      logger.warn({ err, telegramId }, "Risk trigger notification failed");
    }
  });
  // Research token alerts: every 60s, fire-once notifications to the owner.
  // Alerts only notify — they never buy or sell anything.
  researchService.startChecking(async (telegramId, text) => {
    try {
      await bot.api.sendMessage(telegramId, text);
    } catch (err) {
      logger.warn({ err, telegramId }, "Token alert notification failed");
    }
  });
  // Phase 7 live trigger checks: every 60s, on live positions. With
  // Auto Sell ON a triggered rule executes a REAL devnet sell; with
  // Auto Sell OFF it only notifies. Nothing runs while live devnet is
  // disabled or the kill switch is on.
  liveService.startChecking(async (telegramId, text) => {
    try {
      await bot.api.sendMessage(telegramId, text);
    } catch (err) {
      logger.warn({ err, telegramId }, "Live trigger notification failed");
    }
  });
  // Auto Trading Agent: every 5 min, Paper only. Buys the strongest
  // setup when one passes; otherwise logs why nothing was bought.
  agentService.startChecking(async (telegramId, text) => {
    try {
      await bot.api.sendMessage(telegramId, text);
    } catch (err) {
      logger.warn({ err, telegramId }, "Agent notification failed");
    }
  });
  logger.info("Starting Telegram bot (long polling)…");
  await bot.start();
}

main().catch((err) => {
  logger.error({ err }, "Zeus Terminal failed to start");
  process.exit(1);
});
