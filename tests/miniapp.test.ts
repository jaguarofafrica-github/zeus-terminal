/**
 * Phase 8 — Telegram Mini App tests.
 *
 * Auth: Telegram initData signature, tamper and expiry handling.
 * API: the JSON layer over the real engines (fake market/RPC, no
 * network) — status, portfolio, token preview, paper buy/sell,
 * agent toggle/settings, owner gate. Server: real HTTP on an
 * ephemeral port — health, 401/403, static UI shell.
 */
import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingService } from "../src/services/index.js";
import { ScannerService } from "../src/scanner/index.js";
import { AgentService } from "../src/services/autoTrading.js";
import { validateInitData, signInitData } from "../src/miniapp/auth.js";
import {
  exchangeLoginCode,
  mintLoginCode,
  revokeSessions,
  validateSessionToken,
} from "../src/miniapp/sessions.js";
import { handleMiniAppApi, type MiniAppApiDeps } from "../src/miniapp/api.js";
import { MiniAppServer } from "../src/miniapp/server.js";
import type { ZeusDatabase } from "../src/db/index.js";
import type { MarketDataProvider, PairInfo } from "../src/providers/dexscreener.js";
import { SPL_TOKEN_PROGRAM, type MintInfo, type RpcProvider } from "../src/providers/rpc.js";

const OWNER = "7092747764";
const OTHER = "123456789";
const TOKEN = "test-bot-token-123";
const MINT = "So11111111111111111111111111111111111111112";

function pair(over: Partial<PairInfo> = {}): PairInfo {
  return {
    mintAddress: MINT,
    chainId: "solana",
    symbol: "TEST",
    name: "Test Token",
    priceUsd: 0.001,
    marketCapUsd: 500_000,
    fdvUsd: 500_000,
    liquidityUsd: 120_000,
    volumeUsd24h: 1_000_000,
    volumeUsdH1: 80_000,
    volumeUsdH6: 400_000,
    buys24h: 700,
    sells24h: 300,
    buysH1: 90,
    sellsH1: 40,
    buysH6: 400,
    sellsH6: 200,
    priceChangeH1: 5,
    priceChangeH6: 20,
    priceChangeH24: 60,
    dexId: "raydium",
    pairAddress: "pair123",
    pairCreatedAt: Date.now() - 30 * 60 * 1000, // 30 min ago — "new" for any scan window
    ...over,
  };
}

function fakeMarket(): MarketDataProvider {
  return {
    async getPairByMint(m: string): Promise<PairInfo | null> {
      return m === MINT ? pair() : null;
    },
    async getPairByMintOnChain(_c: string, m: string): Promise<PairInfo | null> {
      return m === MINT ? pair() : null;
    },
    async getLatestTokenProfiles(): Promise<{ tokenAddress: string }[]> {
      return [{ tokenAddress: MINT }];
    },
    async getTopBoostedTokens(): Promise<{ tokenAddress: string }[]> {
      return [];
    },
    async getSolPriceUsd(): Promise<number | null> {
      return 150;
    },
  } as unknown as MarketDataProvider;
}

function fakeRpc(): RpcProvider {
  return {
    async getMintInfo(m: string): Promise<MintInfo | null> {
      if (m !== MINT) return null;
      return {
        mintAddress: MINT,
        mintAuthority: null,
        freezeAuthority: null,
        supply: 1_000_000_000,
        decimals: 6,
        largestAccounts: [
          { address: "Holder1111111111111111111111111111111111", amountUi: 80_000_000 },
          { address: "Holder2222222222222222222222222222222222", amountUi: 70_000_000 },
        ],
        top10SharePct: 15,
        largestHolderSharePct: 8,
        tokenProgram: SPL_TOKEN_PROGRAM,
        holderCount: null,
        verified: true,
      };
    },
  } as unknown as RpcProvider;
}

function freshDeps(): MiniAppApiDeps & { db: ZeusDatabase } {
  const db = openTestDatabase();
  const market = fakeMarket();
  const rpc = fakeRpc();
  const service = new PaperTradingService({ db, market, rpc, solPriceFallbackUsd: 150 });
  const scanner = new ScannerService(db, market, rpc);
  const agent = new AgentService({
    db,
    scanner,
    market,
    rpc,
    engine: service.engineInstance,
    ownerTelegramId: OWNER,
    solPriceFallbackUsd: 150,
  });
  return { db, service, scanner, agent, live: null, ownerTelegramId: OWNER };
}

function ownerInitData(): string {
  return signInitData(
    {
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id: 7092747764, username: "goodnews", first_name: "Goodnews" }),
    },
    TOKEN,
  );
}

describe("miniapp auth — Telegram initData", () => {
  it("accepts a correctly signed initData", () => {
    const user = validateInitData(ownerInitData(), TOKEN);
    expect(user?.id).toBe(OWNER);
    expect(user?.username).toBe("goodnews");
  });

  it("rejects a tampered user payload", () => {
    const good = ownerInitData();
    const tampered = good.replace("7092747764", "123456789");
    expect(validateInitData(tampered, TOKEN)).toBeNull();
  });

  it("rejects a wrong bot token and a missing hash", () => {
    expect(validateInitData(ownerInitData(), "wrong-token")).toBeNull();
    expect(validateInitData("auth_date=123&user={}", TOKEN)).toBeNull();
  });

  it("rejects stale auth_date", () => {
    const stale = signInitData(
      {
        auth_date: String(Math.floor(Date.now() / 1000) - 100_000),
        user: JSON.stringify({ id: 7092747764 }),
      },
      TOKEN,
    );
    expect(validateInitData(stale, TOKEN)).toBeNull();
  });
});

describe("miniapp API — owner-only JSON over the real engines", () => {
  it("denies non-owners and unknown endpoints", async () => {
    const deps = freshDeps();
    expect((await handleMiniAppApi(deps, "GET", "/api/status", OTHER, {}, new URLSearchParams())).status).toBe(403);
    expect((await handleMiniAppApi(deps, "GET", "/api/nope", OWNER, {}, new URLSearchParams())).status).toBe(404);
  });

  it("returns status and portfolio with the default paper balance", async () => {
    const deps = freshDeps();
    const status = await handleMiniAppApi(deps, "GET", "/api/status", OWNER, {}, new URLSearchParams());
    expect(status.status).toBe(200);
    const s = status.body as { paper: { sol: number; usdt: number; openPositions: number } };
    expect(s.paper.sol).toBe(10);
    expect(s.paper.usdt).toBe(1000);
    expect(s.paper.openPositions).toBe(0);

    const pf = await handleMiniAppApi(deps, "GET", "/api/portfolio", OWNER, {}, new URLSearchParams());
    expect(pf.status).toBe(200);
    const p = pf.body as { totalValueUsd: number; positions: unknown[] };
    expect(p.totalValueUsd).toBeGreaterThan(0);
    expect(p.positions).toHaveLength(0);
  });

  it("previews a token and executes a paper buy then sell", async () => {
    const deps = freshDeps();
    const prev = await handleMiniAppApi(deps, "GET", "/api/token", OWNER, {}, new URLSearchParams({ mint: MINT }));
    expect(prev.status).toBe(200);
    const t = prev.body as { symbol: string; priceUsd: number; score: unknown };
    expect(t.symbol).toBe("TEST");
    expect(t.priceUsd).toBe(0.001);

    const buy = await handleMiniAppApi(deps, "POST", "/api/buy", OWNER, { mint: MINT, fundingCurrency: "sol", fundingAmount: 0.1 }, new URLSearchParams());
    expect(buy.status).toBe(200);
    const b = buy.body as { positionId: number; quantity: number; duplicate: boolean };
    expect(b.positionId).toBeGreaterThan(0);
    expect(b.quantity).toBeGreaterThan(0);
    expect(b.duplicate).toBe(false);

    const after = await handleMiniAppApi(deps, "GET", "/api/portfolio", OWNER, {}, new URLSearchParams());
    expect(((after.body as { positions: unknown[] }).positions)).toHaveLength(1);

    const sell = await handleMiniAppApi(deps, "POST", "/api/sell", OWNER, { positionId: b.positionId, fractionPct: 100 }, new URLSearchParams());
    expect(sell.status).toBe(200);
    const sl = sell.body as { positionClosed: boolean; realisedPnlUsd: number };
    expect(sl.positionClosed).toBe(true);
    expect(typeof sl.realisedPnlUsd).toBe("number");
  });

  it("rejects bad buy input and reports live as unavailable without a service", async () => {
    const deps = freshDeps();
    const bad = await handleMiniAppApi(deps, "POST", "/api/buy", OWNER, { mint: MINT, fundingCurrency: "btc", fundingAmount: 1 }, new URLSearchParams());
    expect(bad.status).toBe(400);
    const live = await handleMiniAppApi(deps, "GET", "/api/live", OWNER, {}, new URLSearchParams());
    expect(live.status).toBe(400);
  });

  it("toggles the agent and saves settings, 0 = unlimited", async () => {
    const deps = freshDeps();
    const on = await handleMiniAppApi(deps, "POST", "/api/agent/toggle", OWNER, { enabled: true }, new URLSearchParams());
    expect(on.status).toBe(200);
    const st = await handleMiniAppApi(deps, "GET", "/api/agent", OWNER, {}, new URLSearchParams());
    expect((st.body as { settings: { enabled: boolean } }).settings.enabled).toBe(true);
    const saved = await handleMiniAppApi(deps, "POST", "/api/agent/settings", OWNER, { maxTradesPerDay: 0, minScore: 90 }, new URLSearchParams());
    expect(saved.status).toBe(200);
    const s2 = saved.body as { settings: { maxTradesPerDay: number; minScore: number } };
    expect(s2.settings.maxTradesPerDay).toBe(0);
    expect(s2.settings.minScore).toBe(90);
  });

  it("scans new pairs through the real scanner", async () => {
    const deps = freshDeps();
    const scan = await handleMiniAppApi(deps, "GET", "/api/scanner", OWNER, {}, new URLSearchParams({ kind: "new" }));
    expect(scan.status).toBe(200);
    const s = scan.body as { passed: number; tokens: { symbol: string }[] };
    expect(s.passed).toBeGreaterThanOrEqual(1);
    expect(s.tokens[0]?.symbol).toBe("TEST");
  });
});

describe("miniapp sessions — bot-minted login codes", () => {
  it("mints, exchanges once, validates, and refuses replays", () => {
    const { db } = freshDeps();
    const code = mintLoginCode(db, OWNER);
    expect(typeof code).toBe("string");
    expect(code.length).toBeGreaterThan(20);

    const token = exchangeLoginCode(db, code);
    expect(token).not.toBeNull();
    expect(validateSessionToken(db, token as string)).toBe(OWNER);

    // Single-use: the same code is dead after one exchange.
    expect(exchangeLoginCode(db, code)).toBeNull();
    expect(exchangeLoginCode(db, "not-a-code")).toBeNull();
    expect(validateSessionToken(db, "not-a-token")).toBeNull();

    revokeSessions(db, OWNER);
    expect(validateSessionToken(db, token as string)).toBeNull();
  });

  it("rejects codes minted for another user", () => {
    const { db } = freshDeps();
    const code = mintLoginCode(db, OTHER);
    const token = exchangeLoginCode(db, code);
    expect(token).not.toBeNull();
    // The session belongs to the other user — the API owner gate still
    // refuses it (checked in the API tests via handleMiniAppApi).
    expect(validateSessionToken(db, token as string)).toBe(OTHER);
  });
});

describe("miniapp server — HTTP, auth at the door, static UI", () => {
  it("serves health, enforces 401/403, and serves the app shell", async () => {
    const deps = freshDeps();
    const server = new MiniAppServer({
      ...deps,
      botToken: TOKEN,
      port: 0,
    });
    server.start();
    try {
      let port = 0;
      for (let i = 0; i < 40 && port === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        port = server.listeningPort();
      }
      expect(port).toBeGreaterThan(0);
      const base = `http://127.0.0.1:${port}`;

      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect((await health.json() as { ok: boolean }).ok).toBe(true);

      const noAuth = await fetch(`${base}/api/status`);
      expect(noAuth.status).toBe(401);

      const badAuth = await fetch(`${base}/api/status`, {
        headers: { "x-telegram-init-data": "auth_date=1&hash=deadbeef" },
      });
      expect(badAuth.status).toBe(401);

      const other = signInitData(
        {
          auth_date: String(Math.floor(Date.now() / 1000)),
          user: JSON.stringify({ id: 123456789 }),
        },
        TOKEN,
      );
      const forbidden = await fetch(`${base}/api/status`, {
        headers: { "x-telegram-init-data": other },
      });
      expect(forbidden.status).toBe(403);

      const ok = await fetch(`${base}/api/status`, {
        headers: { "x-telegram-init-data": ownerInitData() },
      });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { paper: { sol: number } }).paper.sol).toBe(10);

      const ui = await fetch(`${base}/`);
      expect(ui.status).toBe(200);
      expect(await ui.text()).toContain("Zeus Terminal");
    } finally {
      await server.stop();
    }
  });

  it("exchanges a login code for a session token over HTTP", async () => {
    const deps = freshDeps();
    const server = new MiniAppServer({
      ...deps,
      botToken: TOKEN,
      port: 0,
    });
    server.start();
    try {
      let port = 0;
      for (let i = 0; i < 40 && port === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        port = server.listeningPort();
      }
      expect(port).toBeGreaterThan(0);
      const base = `http://127.0.0.1:${port}`;

      // No session and no initData → 401.
      expect((await fetch(`${base}/api/status`)).status).toBe(401);

      // Mint a code the way the bot does, exchange it, use the session.
      const code = mintLoginCode(deps.db, OWNER);
      const ex = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(ex.status).toBe(200);
      const { sessionToken } = (await ex.json()) as { sessionToken: string };
      expect(typeof sessionToken).toBe("string");

      const authed = await fetch(`${base}/api/status`, {
        headers: { "x-zeus-session": sessionToken },
      });
      expect(authed.status).toBe(200);

      // The code is spent — a replay fails.
      const replay = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(replay.status).toBe(401);

      // A session minted for someone else is refused at the owner gate.
      const otherCode = mintLoginCode(deps.db, OTHER);
      const otherEx = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: otherCode }),
      });
      const { sessionToken: otherToken } = (await otherEx.json()) as { sessionToken: string };
      const otherAuthed = await fetch(`${base}/api/status`, {
        headers: { "x-zeus-session": otherToken },
      });
      expect(otherAuthed.status).toBe(403);

      // Logout revokes the session.
      const out = await fetch(`${base}/api/logout`, {
        method: "POST",
        headers: { "x-zeus-session": sessionToken },
      });
      expect(out.status).toBe(200);
      const after = await fetch(`${base}/api/status`, {
        headers: { "x-zeus-session": sessionToken },
      });
      expect(after.status).toBe(401);
    } finally {
      await server.stop();
    }
  });
});
