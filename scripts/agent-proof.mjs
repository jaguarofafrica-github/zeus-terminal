/**
 * Agent proof — one real Auto Trading cycle against the live database.
 * Mirrors src/index.ts construction, enables the agent, runs a single
 * cycle with real DexScreener data, prints the result + status, then
 * DISABLES the agent again so the owner activates it himself in
 * Telegram. Paper only — no real money, no live transactions.
 */
import { loadConfig } from "../dist/config/index.js";
import { openDatabase } from "../dist/db/index.js";
import { PaperTradingService } from "../dist/services/index.js";
import { ScannerService } from "../dist/scanner/index.js";
import { DexScreenerProvider } from "../dist/providers/dexscreener.js";
import { SolanaRpcProvider, createConnection } from "../dist/providers/rpc.js";
import { AgentService } from "../dist/services/autoTrading.js";

const config = loadConfig();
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
const agent = new AgentService({
  db,
  scanner,
  market,
  rpc,
  engine: service.engineInstance,
  ownerTelegramId: config.OWNER_TELEGRAM_ID,
  solPriceFallbackUsd: config.SOL_PRICE_USD_FALLBACK,
});

const owner = config.OWNER_TELEGRAM_ID;
console.log("Owner:", owner);
console.log("Before:", JSON.stringify(agent.getSettings(owner), null, 2));
agent.setEnabled(owner, true);
const result = await agent.runCycleOnce(owner, async (_tid, text) => {
  console.log("--- NOTIFY ---");
  console.log(text);
});
console.log("Cycle result:", JSON.stringify(result, null, 2));
const status = agent.getStatus(owner);
console.log("After:", JSON.stringify(status.settings, null, 2));
console.log("Stats:", JSON.stringify(status.stats, null, 2));
console.log("Recent activity:");
for (const a of status.recent) console.log(`  [${a.action}] ${a.symbol ?? a.mint ?? ""} — ${a.reason}`);
const userId = service.engineInstance.ensureUser(owner);
console.log("Open paper positions:", service.engineInstance.getOpenPositions(userId).length);
for (const p of service.engineInstance.getOpenPositions(userId)) {
  console.log(`  ${p.symbol} ${p.mint_address.slice(0, 8)}… qty=${p.quantity} entry=$${p.avg_entry_price}`);
}
agent.setEnabled(owner, false);
console.log("Agent left DISABLED for the owner to activate in Telegram.");
process.exit(0);
