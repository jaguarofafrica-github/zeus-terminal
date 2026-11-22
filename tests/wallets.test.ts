import { describe, expect, it } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import {
  classifyParsedTransaction,
  isValidSolanaAddress,
  RpcWalletActivityProvider,
  type WalletActivity,
  type WalletActivityProvider,
  type WalletSignature,
} from "../src/providers/wallets.js";
import {
  formatWalletActivityNotification,
  formatWalletDetailText,
  formatWalletListText,
  MAX_TRACKED_WALLETS,
  WalletTrackingService,
} from "../src/services/wallets.js";
import { DEFAULT_OWNER_TELEGRAM_ID } from "../src/developer/index.js";
import type { PairInfo } from "../src/providers/dexscreener.js";

const OWNER = DEFAULT_OWNER_TELEGRAM_ID; // 7092747764 — Goodnews
const STRANGER = "1234567890";
const WALLET = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"; // valid pubkey
const TOKEN_MINT = "So11111111111111111111111111111111111111112"; // valid pubkey

function fakeTx(opts: {
  wallet: string;
  mint: string;
  pre: number;
  post: number;
  preSol?: number;
  postSol?: number;
  failed?: boolean;
  blockTime?: number;
}): ParsedTransactionWithMeta {
  const tokenBalance = (amount: number, accountIndex: number) => ({
    accountIndex,
    mint: opts.mint,
    owner: opts.wallet,
    programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    uiTokenAmount: { amount: String(amount), decimals: 6, uiAmount: amount, uiAmountString: String(amount) },
  });
  return {
    slot: 300_000_001,
    blockTime: opts.blockTime ?? 1_793_000_000,
    transaction: {
      signatures: ["sig-test"],
      message: {
        accountKeys: [
          { pubkey: new PublicKey(opts.wallet), signer: true, writable: true, source: "transaction" },
        ],
        instructions: [],
        recentBlockhash: "x",
      },
    },
    meta: {
      err: opts.failed ? { InstructionError: [0, "Custom"] } : null,
      fee: 5000,
      preBalances: [(opts.preSol ?? 10) * 1e9],
      postBalances: [(opts.postSol ?? 10) * 1e9],
      preTokenBalances: [tokenBalance(opts.pre, 1)],
      postTokenBalances: [tokenBalance(opts.post, 1)],
      logMessages: [],
      loadedAddresses: { writable: [], readonly: [] },
      innerInstructions: [],
    },
    version: "legacy",
  } as unknown as ParsedTransactionWithMeta;
}

function activity(sig: string, side: WalletActivity["side"]): WalletActivity {
  return {
    signature: sig,
    side,
    tokenMint: side === "UNKNOWN" ? null : TOKEN_MINT,
    tokenSymbol: side === "UNKNOWN" ? null : "TEST",
    amount: side === "UNKNOWN" ? null : 1000,
    amountSol: side === "UNKNOWN" ? null : 1,
    priceUsd: null,
    slot: 300_000_001,
    blockTime: 1_793_000_000,
    decoded: side !== "UNKNOWN",
  };
}

class FakeProvider implements WalletActivityProvider {
  sigs = new Map<string, WalletSignature[]>();
  acts = new Map<string, WalletActivity>();
  calls: string[] = [];

  async listSignatures(address: string, limit = 10): Promise<WalletSignature[]> {
    this.calls.push(`list:${address}`);
    return (this.sigs.get(address) ?? []).slice(0, limit);
  }
  async getActivity(_address: string, signature: string): Promise<WalletActivity> {
    this.calls.push(`get:${signature}`);
    return (
      this.acts.get(signature) ?? {
        signature,
        side: "UNKNOWN",
        tokenMint: null,
        tokenSymbol: null,
        amount: null,
        amountSol: null,
        priceUsd: null,
        slot: null,
        blockTime: null,
        decoded: false,
      }
    );
  }
  async fetchNewActivities(address: string, seen: Set<string>): Promise<WalletActivity[]> {
    const sigs = await this.listSignatures(address);
    const fresh: WalletSignature[] = [];
    for (const s of sigs) {
      if (seen.has(s.signature)) break;
      fresh.push(s);
    }
    fresh.reverse();
    const out: WalletActivity[] = [];
    for (const s of fresh.slice(0, 5)) out.push(await this.getActivity(address, s.signature));
    return out;
  }
}

function stubMarket() {
  return {
    getPairByMint: async (mint: string) => {
      if (mint !== TOKEN_MINT) return null;
      return {
        mintAddress: TOKEN_MINT,
        chainId: "solana",
        symbol: "TEST",
        name: "Test Token",
        priceUsd: 0.001,
        marketCapUsd: 100000,
        fdvUsd: 100000,
        liquidityUsd: 10000,
        volumeUsd24h: 50000,
        buys24h: 10,
        sells24h: 5,
        priceChangeH1: 1,
        priceChangeH6: 2,
        priceChangeH24: 3,
        dexId: "raydium",
        pairAddress: "pair1",
        pairCreatedAt: null,
      } as unknown as PairInfo;
    },
    getSolPriceUsd: async () => 150,
  };
}

function makeService(provider: FakeProvider) {
  const db = openTestDatabase();
  const service = new WalletTrackingService({
    db,
    provider,
    market: stubMarket(),
    ownerTelegramId: OWNER,
    pollDelayMs: 0,
  });
  return { db, service };
}

describe("classifyParsedTransaction — pure decode", () => {
  it("token balance up = buy, with amount and SOL moved", () => {
    const a = classifyParsedTransaction(
      fakeTx({ wallet: WALLET, mint: TOKEN_MINT, pre: 0, post: 1000, preSol: 10, postSol: 9 }),
      WALLET,
      "sig-buy",
    );
    expect(a.side).toBe("buy");
    expect(a.amount).toBe(1000);
    expect(a.tokenMint).toBe(TOKEN_MINT);
    expect(a.amountSol).toBeCloseTo(1);
    expect(a.decoded).toBe(true);
  });

  it("token balance down = sell", () => {
    const a = classifyParsedTransaction(
      fakeTx({ wallet: WALLET, mint: TOKEN_MINT, pre: 1000, post: 400, preSol: 9, postSol: 9.5 }),
      WALLET,
      "sig-sell",
    );
    expect(a.side).toBe("sell");
    expect(a.amount).toBe(600);
    expect(a.decoded).toBe(true);
  });

  it("no token change = UNKNOWN, never invented", () => {
    const a = classifyParsedTransaction(
      fakeTx({ wallet: WALLET, mint: TOKEN_MINT, pre: 100, post: 100 }),
      WALLET,
      "sig-plain",
    );
    expect(a.side).toBe("UNKNOWN");
    expect(a.amount).toBeNull();
    expect(a.decoded).toBe(false);
  });

  it("failed transaction = UNKNOWN", () => {
    const a = classifyParsedTransaction(
      fakeTx({ wallet: WALLET, mint: TOKEN_MINT, pre: 0, post: 1000, failed: true }),
      WALLET,
      "sig-fail",
    );
    expect(a.side).toBe("UNKNOWN");
    expect(a.decoded).toBe(false);
  });

  it("null transaction = UNKNOWN", () => {
    const a = classifyParsedTransaction(null, WALLET, "sig-null");
    expect(a.side).toBe("UNKNOWN");
    expect(a.decoded).toBe(false);
  });
});

describe("address validation", () => {
  it("accepts a real Base58 public key, rejects junk", () => {
    expect(isValidSolanaAddress(WALLET)).toBe(true);
    expect(isValidSolanaAddress("not an address")).toBe(false);
    expect(isValidSolanaAddress("")).toBe(false);
    expect(isValidSolanaAddress("0x1234")).toBe(false);
  });
});

describe("WalletTrackingService — manage wallets", () => {
  it("owner can add with a label; duplicate and invalid are rejected", () => {
    const { service } = makeService(new FakeProvider());
    const w = service.addWallet(OWNER, WALLET, "Whale 1");
    expect(w.address).toBe(WALLET);
    expect(w.label).toBe("Whale 1");
    expect(() => service.addWallet(OWNER, WALLET)).toThrow(/already track/);
    expect(() => service.addWallet(OWNER, "nope")).toThrow(/not a valid/);
  });

  it("non-owner cannot add, remove or toggle", () => {
    const { service } = makeService(new FakeProvider());
    expect(() => service.addWallet(STRANGER, WALLET)).toThrow(/owner-only/);
    const w = service.addWallet(OWNER, WALLET);
    expect(() => service.removeWallet(STRANGER, w.id)).toThrow(/owner-only/);
    expect(() => service.setNotify(STRANGER, w.id, false)).toThrow(/owner-only/);
  });

  it("cap: the 11th wallet is rejected", () => {
    const { service } = makeService(new FakeProvider());
    for (let i = 0; i < MAX_TRACKED_WALLETS; i++) {
      service.addWallet(OWNER, Keypair.generate().publicKey.toBase58(), `W${i}`);
    }
    expect(() => service.addWallet(OWNER, Keypair.generate().publicKey.toBase58())).toThrow(
      new RegExp(`limit reached \\(${MAX_TRACKED_WALLETS}\\)`),
    );
  });

  it("list shows wallets with activity counts", () => {
    const { service } = makeService(new FakeProvider());
    service.addWallet(OWNER, WALLET, "Main");
    const list = service.listWallets(OWNER);
    expect(list).toHaveLength(1);
    expect(list[0].activity_count).toBe(0);
  });
});

describe("WalletTrackingService — poll, dedupe, notify", () => {
  function seeded() {
    const provider = new FakeProvider();
    provider.sigs.set(WALLET, [
      { signature: "sig2", slot: 2, blockTime: 1_793_000_100 },
      { signature: "sig1", slot: 1, blockTime: 1_793_000_000 },
    ]);
    provider.acts.set("sig1", activity("sig1", "buy"));
    provider.acts.set("sig2", activity("sig2", "sell"));
    const { db, service } = makeService(provider);
    const wallet = service.addWallet(OWNER, WALLET, "Whale 1");
    return { db, service, provider, wallet };
  }

  it("dedupe: same signature twice = one row; second poll stores nothing new", async () => {
    const { db, service, wallet } = seeded();
    const first = await service.pollOnce();
    expect(first.newStored).toBe(2);
    const second = await service.pollOnce();
    expect(second.newStored).toBe(0);
    const rows = db
      .prepare("SELECT COUNT(*) AS n FROM wallet_activity WHERE wallet_id = ?")
      .get(wallet.id) as { n: number };
    expect(rows.n).toBe(2);
  });

  it("first poll baselines silently; later new activity notifies the owner", async () => {
    const { service, provider } = seeded();
    const notified: { tid: string; text: string }[] = [];
    const first = await service.pollOnce(async (tid, text) => notified.push({ tid, text }));
    expect(first.notified).toBe(0);
    expect(notified).toHaveLength(0);
    // A brand-new signature appears on top of the list.
    provider.sigs.set(WALLET, [
      { signature: "sig3", slot: 3, blockTime: 1_793_000_200 },
      { signature: "sig2", slot: 2, blockTime: 1_793_000_100 },
      { signature: "sig1", slot: 1, blockTime: 1_793_000_000 },
    ]);
    provider.acts.set("sig3", activity("sig3", "buy"));
    const second = await service.pollOnce(async (tid, text) => notified.push({ tid, text }));
    expect(second.notified).toBe(1);
    expect(notified).toHaveLength(1);
    expect(notified[0].tid).toBe(OWNER);
    expect(notified[0].text).toContain("BUY");
    expect(notified[0].text).toContain("Whale 1");
    expect(notified[0].text).toContain("Tracking only");
  });

  it("notify off = no notification; remove stops polling entirely", async () => {
    const { service, provider, wallet } = seeded();
    await service.pollOnce();
    service.setNotify(OWNER, wallet.id, false);
    provider.sigs.set(WALLET, [
      { signature: "sig3", slot: 3, blockTime: 1_793_000_200 },
      { signature: "sig2", slot: 2, blockTime: 1_793_000_100 },
      { signature: "sig1", slot: 1, blockTime: 1_793_000_000 },
    ]);
    provider.acts.set("sig3", activity("sig3", "buy"));
    const notified: string[] = [];
    const run = await service.pollOnce(async (_t, text) => notified.push(text));
    expect(run.notified).toBe(0);
    expect(notified).toHaveLength(0);

    // Remove the wallet: no more RPC calls for it, activity rows gone too.
    expect(service.removeWallet(OWNER, wallet.id)).toBe(true);
    provider.calls = [];
    const after = await service.pollOnce();
    expect(after.walletsChecked).toBe(0);
    expect(provider.calls.filter((c) => c.includes(WALLET))).toHaveLength(0);
    expect(service.listWallets(OWNER)).toHaveLength(0);
  });

  it("polling never touches paper balances — no trade execution path", async () => {
    const { db, service } = seeded();
    const engine = new PaperTradingEngine(db);
    const before = engine.getBalance(engine.ensureUser(OWNER));
    await service.pollOnce();
    const after = engine.getBalance(engine.ensureUser(OWNER));
    expect(after).toEqual(before);
  });

  it("undecodable tx is stored as UNKNOWN and never notified", async () => {
    const { db, service, provider, wallet } = seeded();
    await service.pollOnce();
    provider.sigs.set(WALLET, [
      { signature: "sigU", slot: 4, blockTime: 1_793_000_300 },
      { signature: "sig2", slot: 2, blockTime: 1_793_000_100 },
      { signature: "sig1", slot: 1, blockTime: 1_793_000_000 },
    ]);
    provider.acts.set("sigU", activity("sigU", "UNKNOWN"));
    const notified: string[] = [];
    const run = await service.pollOnce(async (_t, text) => notified.push(text));
    expect(run.newStored).toBe(1);
    expect(run.notified).toBe(0);
    const row = db
      .prepare("SELECT * FROM wallet_activity WHERE wallet_id = ? AND signature = 'sigU'")
      .get(wallet.id) as { side: string; decoded: number };
    expect(row.side).toBe("UNKNOWN");
    expect(row.decoded).toBe(0);
  });
});

describe("RpcWalletActivityProvider — cursor fetch", () => {
  it("fetchNewActivities stops at the first seen signature, oldest-first", async () => {
    const sigs = ["s3", "s2", "s1"].map((signature, i) => ({
      signature,
      slot: i + 1,
      blockTime: 1_793_000_000 + i,
    }));
    const fetched: string[] = [];
    const fakeConn = {
      getSignaturesForAddress: async () => sigs,
      getParsedTransaction: async (signature: string) => {
        fetched.push(signature);
        return fakeTx({ wallet: WALLET, mint: TOKEN_MINT, pre: 0, post: 10 });
      },
    };
    const provider = new RpcWalletActivityProvider(fakeConn as unknown as never);
    const out = await provider.fetchNewActivities(WALLET, new Set(["s1"]));
    expect(fetched).toEqual(["s2", "s3"]); // oldest first, stops before s1
    expect(out.map((a) => a.signature)).toEqual(["s2", "s3"]);
    expect(out[0].side).toBe("buy");
  });
});

describe("wallet formatting", () => {
  it("list says polling is not real-time and tracking never trades", () => {
    const { service } = makeService(new FakeProvider());
    service.addWallet(OWNER, WALLET, "Whale 1");
    const text = formatWalletListText(service.listWallets(OWNER));
    expect(text).toContain("Polling every 5 min — not real-time");
    expect(text).toContain("Tracking never trades");
    expect(text).toContain("Whale 1");
  });

  it("detail shows UNKNOWN activity honestly, with counts", () => {
    const { service } = makeService(new FakeProvider());
    const w = service.addWallet(OWNER, WALLET, "Whale 1");
    const detail = service.getWalletDetail(OWNER, w.id)!;
    expect(detail.stats.total).toBe(0);
    const text = formatWalletDetailText(
      {
        ...detail,
        activities: [
          {
            id: 1,
            wallet_id: w.id,
            signature: "sigU",
            token_mint: null,
            token_symbol: null,
            side: "UNKNOWN",
            amount: null,
            amount_sol: null,
            amount_usd: null,
            price_usd: null,
            slot: 1,
            block_time: 1_793_000_000,
            decoded: 0,
            created_at: "",
          },
        ],
      },
      150,
    );
    expect(text).toContain("UNKNOWN");
    expect(text).toContain("Could not decode");
    expect(text).toContain("no \"smart wallet\" verdict");
  });

  it("notification shows buy in both SOL and USDT at the live rate", () => {
    const { service } = makeService(new FakeProvider());
    const w = service.addWallet(OWNER, WALLET, "Whale 1");
    const text = formatWalletActivityNotification(
      w,
      { ...activity("sig9", "buy"), amountUsd: 100, tokenSymbol: "TEST" },
      150,
    );
    expect(text).toContain("BUY");
    expect(text).toContain("1,000 TEST");
    expect(text).toContain("$100.00");
    expect(text).toContain("0.6667 SOL");
    expect(text).toContain("Tracking only — Zeus did not trade");
  });
});
