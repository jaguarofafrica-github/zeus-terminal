import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase, openTestDatabase } from "../src/db/index.js";
import {
  APP_PHASE,
  APP_VERSION,
  collectDiagnostics,
  DEFAULT_OWNER_TELEGRAM_ID,
  formatDeveloperText,
  formatUptime,
  isOwner,
  type Diagnostics,
} from "../src/developer/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import { PaperTradingService } from "../src/services/index.js";
import { mainMenuTextFor, MAIN_MENU_TEXT } from "../src/telegram/mainMenu.js";

const OWNER = DEFAULT_OWNER_TELEGRAM_ID; // 7092747764 — Goodnews
const STRANGER = "1234567890";

function stubMarket(price: number | null = 150) {
  return {
    getPairByMint: async () => null,
    getSolPriceUsd: async () => price,
  };
}

function stubRpc(verified = true) {
  return {
    getMintInfo: async () => ({
      mintAddress: "So11111111111111111111111111111111111111112",
      mintAuthority: null,
      freezeAuthority: null,
      supply: 1_000_000,
      decimals: 9,
      largestAccounts: [],
      top10SharePct: 10,
      largestHolderSharePct: 2,
      tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      holderCount: null,
      verified,
    }),
  };
}

function fakeDiagnostics(): Diagnostics {
  return {
    uptime: "12m 34s",
    liveTradingEnabled: false,
    dexscreener: { status: "OK", detail: "SOL $150.00" },
    rpc: { status: "OK", detail: "wSOL mint verified" },
    database: { status: "OK", detail: "7 tables • 1 user" },
    scannerCache: { entries: 2, kinds: ["all", "new"] },
    paperEngine: { status: "OK", detail: "paper engine ready" },
  };
}

describe("Developer Mode — owner authorization", () => {
  it("only the owner id passes isOwner", () => {
    expect(isOwner(OWNER, OWNER)).toBe(true);
    expect(isOwner(STRANGER, OWNER)).toBe(false);
    expect(isOwner("", OWNER)).toBe(false);
  });

  it("the default owner is Goodnews (7092747764)", () => {
    expect(DEFAULT_OWNER_TELEGRAM_ID).toBe("7092747764");
  });
});

describe("Developer Mode — toggle persistence", () => {
  it("defaults to Standard (off) for a new user", () => {
    const db = openTestDatabase();
    const engine = new PaperTradingEngine(db);
    expect(engine.getDeveloperMode(OWNER)).toBe(false);
    expect(engine.getDeveloperMode("nobody-yet")).toBe(false);
  });

  it("persists on/off across a database reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "zeus-dev-"));
    try {
      const path = join(dir, "zeus.db");
      const db1 = openDatabase(path);
      const engine1 = new PaperTradingEngine(db1);
      engine1.setDeveloperMode(OWNER, true);
      expect(engine1.getDeveloperMode(OWNER)).toBe(true);
      db1.close();

      const db2 = openDatabase(path);
      const engine2 = new PaperTradingEngine(db2);
      expect(engine2.getDeveloperMode(OWNER)).toBe(true);
      engine2.setDeveloperMode(OWNER, false);
      expect(engine2.getDeveloperMode(OWNER)).toBe(false);
      db2.close();

      // Reopening an existing DB never fails on the 004 migration.
      const db3 = openDatabase(path);
      expect(new PaperTradingEngine(db3).getDeveloperMode(OWNER)).toBe(false);
      db3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the users table has the developer_mode column", () => {
    const db = openTestDatabase();
    const cols = db.prepare("PRAGMA table_info(users)").all() as { name: string }[];
    expect(cols.map((c) => c.name)).toContain("developer_mode");
  });
});

describe("Developer Mode — owner-only toggle via the service", () => {
  function service() {
    const db = openTestDatabase();
    return new PaperTradingService({
      db,
      market: stubMarket(),
      rpc: null,
      solPriceFallbackUsd: 150,
    });
  }

  it("owner can turn it on and off", () => {
    const s = service();
    expect(s.isDeveloperMode(OWNER)).toBe(false);
    const on = s.setDeveloperMode(OWNER, true, OWNER);
    expect(on).toEqual({ allowed: true, enabled: true });
    expect(s.isDeveloperMode(OWNER)).toBe(true);
    const off = s.setDeveloperMode(OWNER, false, OWNER);
    expect(off).toEqual({ allowed: true, enabled: false });
    expect(s.isDeveloperMode(OWNER)).toBe(false);
  });

  it("a non-owner is denied and the stored mode is untouched", () => {
    const s = service();
    s.setDeveloperMode(OWNER, true, OWNER);
    expect(s.isDeveloperMode(OWNER)).toBe(true);

    const deniedOn = s.setDeveloperMode(STRANGER, true, OWNER);
    expect(deniedOn.allowed).toBe(false);
    expect(s.isDeveloperMode(STRANGER)).toBe(false);

    const deniedOff = s.setDeveloperMode(STRANGER, false, OWNER);
    expect(deniedOff.allowed).toBe(false);
    // The stranger cannot switch the owner's mode off either.
    expect(s.isDeveloperMode(OWNER)).toBe(true);
  });
});

describe("Developer Mode — screen and diagnostics", () => {
  it("non-owners get a polite owner-only denial, no health data", () => {
    const text = formatDeveloperText({ enabled: false, owner: false, diagnostics: fakeDiagnostics() });
    expect(text).toContain("Developer Mode is owner-only");
    expect(text).toContain("Standard Mode");
    expect(text).not.toContain("📊 HEALTH");
    expect(text).not.toContain("SOL $150.00");
  });

  it("owner in Standard mode sees the toggle prompt, no diagnostics", () => {
    const text = formatDeveloperText({ enabled: false, owner: true });
    expect(text).toContain("DEVELOPER MODE — OFF");
    expect(text).toContain("Tap the toggle button below");
    expect(text).not.toContain("📊 HEALTH");
  });

  it("owner in Developer mode sees the full health card", () => {
    const text = formatDeveloperText({ enabled: true, owner: true, diagnostics: fakeDiagnostics() });
    expect(text).toContain("DEVELOPER MODE — ON");
    expect(text).toContain("📊 HEALTH");
    expect(text).toContain(`Zeus Terminal v${APP_VERSION}`);
    expect(text).toContain(APP_PHASE);
    expect(text).toContain("Uptime: 12m 34s");
    expect(text).toContain("Paper Trading: 🟢 ON");
    expect(text).toContain("Live Trading:  🔴 OFF — DISABLED");
    expect(text).toContain("DexScreener: 🟢 OK — SOL $150.00");
    expect(text).toContain("Solana RPC:  🟢 OK — wSOL mint verified");
    expect(text).toContain("Database:    🟢 OK — 7 tables • 1 user");
    expect(text).toContain("Scanner cache: 2 entries (all, new)");
    expect(text).toContain("Paper engine: 🟢 OK");
    expect(text).toContain("no token, key or DB content is shown");
  });

  it("collectDiagnostics reports OK for healthy stubs, with no secrets", async () => {
    const db = openTestDatabase();
    const d = await collectDiagnostics({
      market: stubMarket(123.45),
      rpc: stubRpc(true),
      db,
      scannerCache: { entries: 0, kinds: [] },
      liveTradingEnabled: false,
      uptimeSeconds: 754,
    });
    expect(d.dexscreener).toEqual({ status: "OK", detail: "SOL $123.45" });
    expect(d.rpc).toEqual({ status: "OK", detail: "wSOL mint verified" });
    expect(d.database.status).toBe("OK");
    expect(d.uptime).toBe("12m 34s");
    expect(d.liveTradingEnabled).toBe(false);
    const text = formatDeveloperText({ enabled: true, owner: true, diagnostics: d });
    // No secret VALUES ever appear: no surrogate/token, no key material,
    // no RPC URL (it can carry an API key), no DB path.
    for (const secret of ["hsurr:", "bot123456:ABC", "sk-", "api.mainnet-beta", "zeus.db", "/home/hatch"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("collectDiagnostics reports UNAVAILABLE — never throws — when providers fail", async () => {
    const db = openTestDatabase();
    const d = await collectDiagnostics({
      market: {
        getPairByMint: async () => {
          throw new Error("DexScreener down");
        },
        getSolPriceUsd: async () => {
          throw new Error("DexScreener down");
        },
      },
      rpc: {
        getMintInfo: async () => {
          throw new Error("RPC down");
        },
      },
      db,
      scannerCache: { entries: 1, kinds: ["trending"] },
      liveTradingEnabled: false,
      uptimeSeconds: 30,
    });
    expect(d.dexscreener.status).toBe("UNAVAILABLE");
    expect(d.rpc.status).toBe("UNAVAILABLE");
    expect(d.database.status).toBe("OK");
    expect(d.uptime).toBe("30s");
  });

  it("formats uptime compactly", () => {
    expect(formatUptime(45)).toBe("45s");
    expect(formatUptime(125)).toBe("2m 5s");
    expect(formatUptime(3725)).toBe("1h 2m");
  });

  it("main menu badge appears only when Developer Mode is ON", () => {
    expect(mainMenuTextFor(false)).toBe(MAIN_MENU_TEXT);
    expect(mainMenuTextFor(true)).toContain("🛠️ Developer Mode: ON");
  });
});
