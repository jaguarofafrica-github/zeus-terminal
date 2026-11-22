/**
 * Phase 7 — Live Trading (DEVNET ONLY) tests.
 *
 * Everything here runs against a mocked Orca provider and mocked
 * balances — no network, no mainnet, no real transactions. The real
 * devnet swap is proven separately by the live proof run (see the
 * Phase 7 plan doc); these tests prove the gating, limits, encryption,
 * idempotency and separation logic around it.
 */
import { describe, expect, it, vi } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { loadConfig } from "../src/config/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import {
  LiveEngine,
  LiveNotEnabledError,
  LiveTradingError,
  MAX_DAILY_LIVE_SPEND_USD,
  MAX_LIVE_POSITION_USD,
} from "../src/trading/liveEngine.js";
import {
  formatLiveBuyReceiptText,
  formatLiveMenuText,
  LiveService,
} from "../src/services/live.js";
import {
  decryptSecretKey,
  encryptSecretKey,
  generateEncryptionKeyHex,
  generateWalletKeypair,
  keypairFromSecretKey,
  parseEncryptionKey,
  publicAddressOf,
} from "../src/security/wallet.js";
import {
  DEVUSDC_MINT,
  WSOL_MINT,
  type OrcaQuote,
  type OrcaSwapPort,
} from "../src/providers/orca.js";
import type { MarketDataProvider, PairInfo } from "../src/providers/dexscreener.js";

const SOL = 150;
const USER = "7092747764";
const OTHER_USER = "123456789";
const FAKE_SIG = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";

/** Fake market: SOL price fixed, no pairs (live only needs the SOL rate). */
function fakeMarket(sol = SOL): MarketDataProvider {
  return {
    async getPairByMint(): Promise<PairInfo | null> {
      return null;
    },
    async getSolPriceUsd(): Promise<number | null> {
      return sol;
    },
  };
}

/** Mock Orca: pool rate is mutable so tests can move the price. */
function mockOrca() {
  const state = { rate: 22.6, executeCalls: 0, failExecute: false };
  const orca: OrcaSwapPort = {
    async quote(inputMint: string, inputAmountRaw: bigint): Promise<OrcaQuote> {
      const rateMilli = BigInt(Math.round(state.rate * 1000));
      if (inputMint === WSOL_MINT) {
        // SOL (lamports) -> devUSDC (base units, 6dp): out = L * rate / 1000
        const estimatedOutRaw = (inputAmountRaw * rateMilli) / 1_000_000n;
        return {
          inputRaw: inputAmountRaw,
          estimatedOutRaw,
          minOutRaw: (estimatedOutRaw * 99n) / 100n,
          tradeFeeRaw: 100_000n,
          devUsdcPerSol: state.rate,
        };
      }
      // devUSDC (base units) -> SOL (lamports): out = B * 1000 / rate
      const estimatedOutRaw = (inputAmountRaw * 1_000_000n) / rateMilli;
      return {
        inputRaw: inputAmountRaw,
        estimatedOutRaw,
        minOutRaw: (estimatedOutRaw * 99n) / 100n,
        tradeFeeRaw: 100_000n,
        devUsdcPerSol: state.rate,
      };
    },
    async executeSwap() {
      state.executeCalls += 1;
      if (state.failExecute) throw new Error("mock swap failure");
      return { signature: FAKE_SIG, estimatedOutRaw: 0n, minOutRaw: 0n, tradeFeeRaw: 100_000n };
    },
  };
  return { orca, state };
}

function makeLive(opts?: {
  network?: string;
  devnetEnabled?: boolean;
  encryptionKey?: Buffer;
  orca?: OrcaSwapPort;
}) {
  const db = openTestDatabase();
  const paper = new PaperTradingEngine(db);
  // `encryptionKey: undefined` passed explicitly means "no key" (used by
  // the missing-key test); otherwise generate a fresh one.
  const key =
    opts && "encryptionKey" in opts ? opts.encryptionKey : parseEncryptionKey(generateEncryptionKeyHex());
  const engine = new LiveEngine({
    db,
    orca: opts?.orca ?? mockOrca().orca,
    market: fakeMarket(),
    paperEngine: paper,
    network: opts?.network ?? "devnet",
    devnetEnabled: opts?.devnetEnabled ?? true,
    encryptionKey: key,
  });
  return { db, paper, engine, key };
}

/** Enable live for the user and create their wallet. */
function enableLive(engine: LiveEngine, tid = USER): void {
  engine.ensureWallet(tid);
  engine.setLiveEnabled(tid, true);
}

/** Queue of balance snapshots the engine will "read" from the RPC. */
function mockBalances(engine: LiveEngine, queue: Array<{ sol: number | null; devUsdc: number | null }>) {
  const spy = vi.spyOn(engine, "getBalances");
  spy.mockImplementation(async () => queue.shift() ?? { sol: 0, devUsdc: 0 });
  return spy;
}

/** Buy 0.05 SOL of devUSDC with the standard balance script. */
async function buyDevUsdc(engine: LiveEngine, solAmount = 0.05, key = "buy-1") {
  mockBalances(engine, [
    { sol: 1, devUsdc: 0 },
    { sol: 1 - solAmount - 0.001, devUsdc: solAmount * 22.6 },
  ]);
  return engine.buy({ telegramId: USER, solAmount, idempotencyKey: key });
}

describe("config — mainnet stays code-gated OFF", () => {
  it("defaults to devnet with devnet execution off", () => {
    const config = loadConfig({});
    expect(config.LIVE_NETWORK).toBe("devnet");
    expect(config.LIVE_DEVNET_ENABLED).toBe(false);
    expect(config.LIVE_TRADING_ENABLED).toBe(false);
  });

  it("refuses to boot with LIVE_NETWORK=mainnet", () => {
    expect(() => loadConfig({ LIVE_NETWORK: "mainnet" })).toThrow(/devnet-only/i);
  });

  it("refuses to boot with LIVE_TRADING_ENABLED=true", () => {
    expect(() => loadConfig({ LIVE_TRADING_ENABLED: "true" })).toThrow(/not allowed/i);
  });
});

describe("wallet encryption — no plaintext key in the database", () => {
  it("encrypts the secret on creation and decrypts it back to the same keypair", () => {
    const { db, engine, key } = makeLive();
    const wallet = engine.ensureWallet(USER);
    const row = db
      .prepare("SELECT * FROM live_wallets WHERE telegram_id = ?")
      .get(USER) as { public_address: string; secret_key_enc: string; network: string };
    expect(row.network).toBe("devnet");
    expect(row.public_address).toBe(wallet.publicAddress);
    // The stored blob is one base64 string (12-byte IV + 64-byte secret
    // + 16-byte GCM tag, concatenated) — never the key itself.
    expect(row.secret_key_enc).not.toContain(wallet.publicAddress);
    expect(Buffer.from(row.secret_key_enc, "base64").length).toBe(12 + 64 + 16);
    // Decrypting with the key gives back the keypair for that address.
    const secret = decryptSecretKey(row.secret_key_enc, key);
    expect(publicAddressOf(keypairFromSecretKey(secret))).toBe(wallet.publicAddress);
    // A different key cannot decrypt it.
    const otherKey = parseEncryptionKey(generateEncryptionKeyHex());
    expect(() => decryptSecretKey(row.secret_key_enc, otherKey)).toThrow();
  });

  it("round-trips a fresh keypair through encrypt/decrypt", () => {
    const key = parseEncryptionKey(generateEncryptionKeyHex());
    const kp = generateWalletKeypair();
    const enc = encryptSecretKey(kp.secretKey, key);
    const dec = decryptSecretKey(enc, key);
    expect(publicAddressOf(keypairFromSecretKey(dec))).toBe(publicAddressOf(kp));
  });

  it("refuses to create a wallet without an encryption key", () => {
    const { engine } = makeLive({ encryptionKey: undefined });
    expect(() => engine.ensureWallet(USER)).toThrow(/encryption key is not configured/i);
  });

  it("the same user always gets the same wallet (no duplicates)", () => {
    const { db, engine } = makeLive();
    const a = engine.ensureWallet(USER);
    const b = engine.ensureWallet(USER);
    expect(b.publicAddress).toBe(a.publicAddress);
    const count = db.prepare("SELECT COUNT(*) AS c FROM live_wallets WHERE telegram_id = ?").get(USER) as { c: number };
    expect(count.c).toBe(1);
  });
});

describe("devnet-only gating", () => {
  it("a mainnet-configured engine refuses every trade", async () => {
    const { engine } = makeLive({ network: "mainnet" });
    engine.ensureWallet(USER);
    engine.setLiveEnabled(USER, true);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "m1" })).rejects.toThrow(
      LiveNotEnabledError,
    );
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "m1" })).rejects.toThrow(
      /MAINNET_NOT_ENABLED/,
    );
  });

  it("devnet execution off at deployment blocks trades", async () => {
    const { engine } = makeLive({ devnetEnabled: false });
    enableLive(engine);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "d1" })).rejects.toThrow(
      /LIVE_DEVNET_ENABLED=false/,
    );
  });

  it("live not enabled for the user blocks trades", async () => {
    const { engine } = makeLive();
    engine.ensureWallet(USER);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "u1" })).rejects.toThrow(
      /Live trading is OFF/,
    );
  });

  it("the kill switch blocks trades instantly, lifting it unblocks", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    engine.setKillSwitch(USER, true);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "k1" })).rejects.toThrow(
      /Kill switch is ON/,
    );
    engine.setKillSwitch(USER, false);
    const result = await buyDevUsdc(engine, 0.05, "k2");
    expect(result.txSignature).toBe(FAKE_SIG);
  });

  it("quote without a wallet throws a plain-language error", async () => {
    const { engine } = makeLive();
    await expect(engine.quoteBuy(USER, 0.05)).rejects.toThrow(/No live wallet yet/);
  });
});

describe("live buy — limits, balances, confirmation data", () => {
  it("a buy records a confirmed trade + position with the real signature", async () => {
    const { db, engine } = makeLive();
    enableLive(engine);
    const result = await buyDevUsdc(engine, 0.05, "buy-ok");
    expect(result.duplicate).toBe(false);
    expect(result.txSignature).toBe(FAKE_SIG);
    expect(result.quantity).toBeCloseTo(1.13, 6);
    expect(result.solSpent).toBeCloseTo(0.051, 6); // 0.05 SOL + 0.001 tx fee, from balances
    expect(result.priceUsdPerToken).toBeCloseTo(7.5 / 1.13, 6);
    expect(result.feeLamports).toBe(100_000);

    const trades = engine.liveTrades(USER);
    expect(trades).toHaveLength(1);
    expect(trades[0].status).toBe("confirmed");
    expect(trades[0].txSignature).toBe(FAKE_SIG);
    expect(trades[0].side).toBe("buy");
    expect(trades[0].solAmount).toBeCloseTo(0.051, 6);
    const positions = engine.livePositions(USER);
    expect(positions).toHaveLength(1);
    expect(positions[0].mint).toBe(DEVUSDC_MINT);
    expect(positions[0].quantity).toBeCloseTo(1.13, 6);
    // The trade is in the live table, and nowhere else.
    const paperTrades = db.prepare("SELECT COUNT(*) AS c FROM trades").get() as { c: number };
    expect(paperTrades.c).toBe(0);
  });

  it("the buy receipt shows the signature and a Solscan devnet link", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    const result = await buyDevUsdc(engine, 0.05, "buy-receipt");
    const text = formatLiveBuyReceiptText(result);
    expect(text).toContain(FAKE_SIG);
    expect(text).toContain("solscan.io/tx/");
    expect(text).toContain("cluster=devnet");
    expect(text).toContain("🔴 LIVE");
  });

  it("the live menu carries the LIVE banner and the wallet address, never a secret", () => {
    const { engine } = makeLive();
    enableLive(engine);
    const wallet = engine.getWallet(USER);
    const text = formatLiveMenuText({
      enabled: true,
      killSwitch: false,
      wallet,
      solBalance: 1,
      devUsdcBalance: 0,
      solPriceUsd: SOL,
    });
    expect(text).toContain("🔴 LIVE — REAL TRANSACTIONS");
    expect(text).toContain("devnet");
    expect(text).toContain(wallet!.publicAddress);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("seed");
  });

  it("rejects a buy below the 0.01 SOL minimum", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.005, idempotencyKey: "min1" })).rejects.toThrow(
      /at least 0.01 SOL/,
    );
  });

  it("rejects a buy when the wallet cannot cover amount + fee reserve", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    mockBalances(engine, [{ sol: 0.02, devUsdc: 0 }]);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "bal1" })).rejects.toThrow(
      /Insufficient devnet SOL/,
    );
    expect(engine.liveTrades(USER)).toHaveLength(0);
  });

  it(`rejects a buy that would push the position over the $${MAX_LIVE_POSITION_USD} max`, async () => {
    const { engine } = makeLive();
    enableLive(engine);
    mockBalances(engine, [{ sol: 5, devUsdc: 0 }]);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.4, idempotencyKey: "lim1" })).rejects.toThrow(
      new RegExp(`over the \\$${MAX_LIVE_POSITION_USD} live max`),
    );
    expect(engine.liveTrades(USER)).toHaveLength(0);
  });

  it(`rejects a buy that would push daily spend over the $${MAX_DAILY_LIVE_SPEND_USD} max`, async () => {
    const { db, paper, engine } = makeLive();
    enableLive(engine);
    const userId = paper.ensureUser(USER);
    // Seed $90 of live buys today, then a $15 buy would make $105.
    db.prepare(
      `INSERT INTO live_trades (user_id, telegram_id, idempotency_key, side, mint, symbol, quantity, sol_amount,
        price_usd_per_token, fee_lamports, slippage_bps, tx_signature, status, network)
       VALUES (?, ?, 'seed-daily', 'buy', ?, 'devUSDC', 13.56, 0.6, 6.637, 100000, 100, 'seed', 'confirmed', 'devnet')`,
    ).run(userId, USER, DEVUSDC_MINT);
    mockBalances(engine, [{ sol: 5, devUsdc: 0 }]);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.1, idempotencyKey: "lim2" })).rejects.toThrow(
      /Daily live spend limit/,
    );
    expect(engine.liveTrades(USER)).toHaveLength(1); // only the seeded row
  });

  it("a failed swap records nothing — no trade, no position", async () => {
    const { orca, state } = mockOrca();
    state.failExecute = true;
    const { engine } = makeLive({ orca });
    enableLive(engine);
    mockBalances(engine, [{ sol: 1, devUsdc: 0 }]);
    await expect(engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "fail1" })).rejects.toThrow(
      /no trade was made/i,
    );
    expect(state.executeCalls).toBe(1);
    expect(engine.liveTrades(USER)).toHaveLength(0);
    expect(engine.livePositions(USER)).toHaveLength(0);
  });
});

describe("idempotency — a double confirm trades once", () => {
  it("the same idempotency key returns the original trade and does not re-execute", async () => {
    const { orca, state } = mockOrca();
    const { engine } = makeLive({ orca });
    enableLive(engine);
    mockBalances(engine, [
      { sol: 1, devUsdc: 0 },
      { sol: 0.949, devUsdc: 1.13 },
    ]);
    const first = await engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "dup-1" });
    expect(first.duplicate).toBe(false);
    const second = await engine.buy({ telegramId: USER, solAmount: 0.05, idempotencyKey: "dup-1" });
    expect(second.duplicate).toBe(true);
    expect(second.tradeId).toBe(first.tradeId);
    expect(second.txSignature).toBe(first.txSignature);
    expect(state.executeCalls).toBe(1);
    expect(engine.liveTrades(USER)).toHaveLength(1);
  });
});

describe("paper / live separation", () => {
  it("a live buy leaves paper balances untouched", async () => {
    const { paper, engine } = makeLive();
    enableLive(engine);
    const before = paper.getBalance(paper.ensureUser(USER));
    await buyDevUsdc(engine, 0.05, "sep-1");
    const after = paper.getBalance(paper.ensureUser(USER));
    expect(after).toEqual(before);
    expect(after.sol).toBe(10);
    expect(after.usdt).toBe(1000);
  });

  it("a paper buy leaves live tables untouched", () => {
    const { db, paper, engine } = makeLive();
    enableLive(engine);
    const userId = paper.ensureUser(USER);
    paper.buy({
      userId,
      mintAddress: "So11111111111111111111111111111111111111112",
      chainId: "solana",
      symbol: "TST",
      priceUsd: 1,
      solPriceUsd: SOL,
      fundingCurrency: "USDT",
      fundingAmount: 10,
      idempotencyKey: `paper-${Math.random()}`,
    });
    expect(engine.liveTrades(USER)).toHaveLength(0);
    expect(engine.livePositions(USER)).toHaveLength(0);
    const liveWallets = db.prepare("SELECT COUNT(*) AS c FROM live_wallets").get() as { c: number };
    expect(liveWallets.c).toBe(1); // only the wallet created by enableLive
  });

  it("live state is per-user — another user has no wallet, positions or trades", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    await buyDevUsdc(engine, 0.05, "sep-2");
    expect(engine.getWallet(OTHER_USER)).toBeNull();
    expect(engine.livePositions(OTHER_USER)).toHaveLength(0);
    expect(engine.liveTrades(OTHER_USER)).toHaveLength(0);
  });
});

describe("live sell", () => {
  it("sells 50%, keeps the rest, then a 100% sell closes the position", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    const bought = await buyDevUsdc(engine, 0.05, "sell-1");
    const positionId = bought.positionId;
    mockBalances(engine, [
      { sol: 0.949, devUsdc: 1.13 },
      { sol: 0.999, devUsdc: 0.565 },
    ]);
    const half = await engine.sell({ telegramId: USER, positionId, fractionPct: 50, idempotencyKey: "sell-half" });
    expect(half.quantitySold).toBeCloseTo(0.565, 6);
    expect(half.solReceived).toBeCloseTo(0.05, 6);
    expect(half.closed).toBe(false);
    expect(half.remainingQuantity).toBeCloseTo(0.565, 6);
    expect(half.txSignature).toBe(FAKE_SIG);
    mockBalances(engine, [
      { sol: 0.999, devUsdc: 0.565 },
      { sol: 1.024, devUsdc: 0 },
    ]);
    const rest = await engine.sell({ telegramId: USER, positionId, fractionPct: 100, idempotencyKey: "sell-rest" });
    expect(rest.closed).toBe(true);
    expect(rest.remainingQuantity).toBe(0);
    expect(engine.livePositions(USER)).toHaveLength(0);
    expect(engine.liveTrades(USER)).toHaveLength(3); // buy + 2 sells
  });

  it("a sell of an unknown position throws and records nothing", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    await expect(
      engine.sell({ telegramId: USER, positionId: 999, fractionPct: 100, idempotencyKey: "sell-missing" }),
    ).rejects.toThrow(/position not found/i);
    expect(engine.liveTrades(USER)).toHaveLength(0);
  });
});

describe("live risk rules — set, trigger, Auto Sell ON vs OFF", () => {
  async function setupPositionWithRule() {
    const { orca, state } = mockOrca();
    const { db, paper, engine } = makeLive({ orca });
    enableLive(engine);
    const bought = await buyDevUsdc(engine, 0.05, "risk-1");
    const userId = paper.ensureUser(USER);
    const rule = engine.setLivePositionRule(userId, bought.positionId, {
      stopLossPct: null,
      takeProfitPct: 10,
      takeProfitSellPct: 100,
      trailingStopPct: null,
    });
    expect(rule?.take_profit_pct).toBe(10);
    const service = new LiveService({ db, engine, paperEngine: paper });
    return { db, paper, engine, service, orca, state, positionId: bought.positionId };
  }

  it("Auto Sell OFF (default): the rule fires once, notifies, and does NOT sell", async () => {
    const { service, state, engine, positionId } = await setupPositionWithRule();
    // Move the pool price up: rate 22.6 -> 18 devUSDC/SOL means
    // $150/18 = $8.33 per devUSDC, above the $7.30 take-profit trigger.
    state.rate = 18;
    const notes: string[] = [];
    const summary = await service.checkLiveTriggersOnce(async (_tid, text) => {
      notes.push(text);
    });
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(1);
    expect(summary.notified).toBe(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("NOT EXECUTED");
    expect(notes[0]).toContain("Auto Sell is OFF");
    // No sell happened: still 1 execute call (the buy) and the position is open.
    expect(state.executeCalls).toBe(1);
    expect(engine.livePositions(USER)).toHaveLength(1);
    expect(engine.getLivePositionRule(positionId)?.status).toBe("triggered");
    // A second check does not re-fire: the rule already fired.
    const again = await service.checkLiveTriggersOnce(async () => {});
    expect(again.triggered).toBe(0);
  });

  it("Auto Sell ON: the same trigger executes a real (mocked) devnet sell", async () => {
    const { paper, service, state, engine, positionId } = await setupPositionWithRule();
    paper.setTradingSettings(paper.ensureUser(USER), { auto_sell: true });
    state.rate = 18;
    mockBalances(engine, [
      { sol: 0.949, devUsdc: 1.13 },
      { sol: 1.0118, devUsdc: 0 },
    ]);
    const notes: string[] = [];
    const summary = await service.checkLiveTriggersOnce(async (_tid, text) => {
      notes.push(text);
    });
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(0);
    expect(state.executeCalls).toBe(2); // buy + trigger sell
    expect(engine.livePositions(USER)).toHaveLength(0);
    // The position row is deleted on close, so its risk rule goes with
    // it (ON DELETE CASCADE) — nothing is left to re-fire.
    expect(engine.getLivePositionRule(positionId)).toBeNull();
    expect(notes[0]).toContain("EXECUTED");
    expect(notes[0]).toContain(FAKE_SIG);
  });

  it("no live price means no trigger and no notification — never guessed", async () => {
    const { orca } = mockOrca();
    const { db, paper, engine } = makeLive({ orca });
    enableLive(engine);
    const bought = await buyDevUsdc(engine, 0.05, "risk-2");
    const userId = paper.ensureUser(USER);
    engine.setLivePositionRule(userId, bought.positionId, {
      stopLossPct: 10,
      takeProfitPct: null,
      takeProfitSellPct: 100,
      trailingStopPct: null,
    });
    // Break the quote path: the checker must skip, not guess.
    orca.quote = async () => {
      throw new Error("mock quote down");
    };
    const service = new LiveService({ db, engine, paperEngine: paper });
    const summary = await service.checkLiveTriggersOnce(async () => {});
    expect(summary.triggered).toBe(0);
    expect(engine.livePositions(USER)).toHaveLength(1);
  });
});

describe("quotes", () => {
  it("quoteBuy returns the pool price and a USD price per devUSDC", async () => {
    const { engine } = makeLive();
    enableLive(engine);
    const q = await engine.quoteBuy(USER, 0.05);
    expect(q.estimatedDevUsdc).toBeCloseTo(1.13, 6);
    expect(q.minDevUsdc).toBeCloseTo(1.13 * 0.99, 6);
    expect(q.devUsdcPerSol).toBeCloseTo(22.6, 6);
    expect(q.priceUsdPerDevUsdc).toBeCloseTo(150 / 22.6, 6);
    expect(q.solPriceLive).toBe(true);
  });
});
