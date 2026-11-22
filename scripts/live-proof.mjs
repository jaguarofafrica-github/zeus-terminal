/**
 * Phase 7 live proof — ONE real devnet swap and one sell back.
 *
 * Run once from ~/workspace/wagmi AFTER the bot is restarted with the
 * Phase 7 build:
 *   node scripts/live-proof.mjs
 *
 * Uses the exact LiveEngine path Telegram uses (same buy/sell methods,
 * same gating, same DB). Prints only public info: balances, quantities,
 * transaction signatures and Solscan devnet links. Never prints keys.
 * Idempotency keys are fixed, so a re-run returns the original trades
 * instead of trading twice.
 */
import "dotenv/config";
import { loadConfig } from "../dist/config/index.js";
import { openDatabase } from "../dist/db/index.js";
import { DexScreenerProvider } from "../dist/providers/dexscreener.js";
import { OrcaSwapProvider } from "../dist/providers/orca.js";
import { PaperTradingEngine } from "../dist/trading/paperEngine.js";
import { LiveEngine } from "../dist/trading/liveEngine.js";
import { parseEncryptionKey } from "../dist/security/wallet.js";

const OWNER = "7092747764";

async function main() {
  const config = loadConfig();
  console.log(`network=${config.LIVE_NETWORK} devnetEnabled=${config.LIVE_DEVNET_ENABLED}`);
  if (config.LIVE_NETWORK !== "devnet" || !config.LIVE_DEVNET_ENABLED) {
    throw new Error("Refusing: live proof needs LIVE_NETWORK=devnet and LIVE_DEVNET_ENABLED=true.");
  }
  const db = openDatabase(config.DATABASE_PATH);
  const market = new DexScreenerProvider();
  const paper = new PaperTradingEngine(db);
  const engine = new LiveEngine({
    db,
    orca: new OrcaSwapProvider(),
    market,
    paperEngine: paper,
    network: config.LIVE_NETWORK,
    devnetEnabled: config.LIVE_DEVNET_ENABLED,
    encryptionKey: config.LIVE_WALLET_ENCRYPTION_KEY
      ? parseEncryptionKey(config.LIVE_WALLET_ENCRYPTION_KEY)
      : undefined,
    solPriceFallbackUsd: config.SOL_PRICE_USD_FALLBACK,
    devnetRpcUrl: config.LIVE_DEVNET_RPC_URL,
  });

  // 1. Enable live for the owner + create the devnet wallet.
  const wallet = engine.ensureWallet(OWNER);
  engine.setLiveEnabled(OWNER, true);
  console.log(`wallet=${wallet.publicAddress}`);

  // 2. Live quote check (needs no funds): proves the Orca devnet pool
  //    route is live right now.
  const quote = await engine.quoteBuy(OWNER, 0.05);
  console.log(
    `live quote 0.05 SOL -> ~${quote.estimatedDevUsdc} devUSDC (min ${quote.minDevUsdc}), ` +
      `rate ${quote.devUsdcPerSol} devUSDC/SOL, fee ${quote.tradeFeeSol} SOL`,
  );

  // 3. Fund from the devnet faucet (1 test SOL, free) — only if the
  //    wallet is short. The public RPC faucet is CLOSED (HTTP 410), so
  //    this usually fails; the error message carries the manual path
  //    (faucet.solana.com in a browser). Re-run after manual funding
  //    and this step is skipped.
  const before = await engine.getBalances(OWNER);
  console.log(`balances before buy: SOL=${before.sol} devUSDC=${before.devUsdc}`);
  if ((before.sol ?? 0) < 0.06) {
    try {
      const funded = await engine.fundWallet(OWNER, 1);
      console.log(`funded: SOL balance after faucet = ${funded}`);
    } catch (err) {
      console.log(`FUNDING NEEDED — ${err instanceof Error ? err.message : err}`);
      console.log(`Manual step: open https://faucet.solana.com, paste ${wallet.publicAddress}, request 1 SOL, then re-run this script.`);
      process.exit(2);
    }
  } else {
    console.log("wallet already funded — skipping faucet.");
  }

  // 4. Buy 0.05 devnet SOL -> devUSDC.
  const buy = await engine.buy({ telegramId: OWNER, solAmount: 0.05, idempotencyKey: "live-proof-buy-1" });
  console.log(`BUY tradeId=${buy.tradeId} positionId=${buy.positionId} qty=${buy.quantity} devUSDC solSpent=${buy.solSpent} SOL priceUsdPerToken=${buy.priceUsdPerToken} feeLamports=${buy.feeLamports}`);
  console.log(`BUY tx=${buy.txSignature}`);
  console.log(`BUY solscan=https://solscan.io/tx/${buy.txSignature}?cluster=devnet`);
  const mid = await engine.getBalances(OWNER);
  console.log(`balances after buy: SOL=${mid.sol} devUSDC=${mid.devUsdc}`);

  // 5. Sell 100% back to SOL.
  const sell = await engine.sell({
    telegramId: OWNER,
    positionId: buy.positionId,
    fractionPct: 100,
    idempotencyKey: "live-proof-sell-1",
  });
  console.log(`SELL tradeId=${sell.tradeId} qtySold=${sell.quantitySold} devUSDC solReceived=${sell.solReceived} SOL priceUsdPerToken=${sell.priceUsdPerToken} realisedPnlUsd=${sell.realisedPnlUsd} closed=${sell.closed}`);
  console.log(`SELL tx=${sell.txSignature}`);
  console.log(`SELL solscan=https://solscan.io/tx/${sell.txSignature}?cluster=devnet`);
  const after = await engine.getBalances(OWNER);
  console.log(`balances after sell: SOL=${after.sol} devUSDC=${after.devUsdc}`);

  // 6. Confirm both trades are in live history.
  const trades = engine.liveTrades(OWNER, 10);
  console.log(`live history (${trades.length} trades):`);
  for (const t of trades) {
    console.log(`  ${t.side} qty=${t.quantity} sol=${t.solAmount} tx=${t.txSignature} status=${t.status}`);
  }
  console.log(`open live positions: ${engine.livePositions(OWNER).length}`);
  console.log("LIVE PROOF DONE");
}

main().catch((err) => {
  console.error(`LIVE PROOF FAILED: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
