/**
 * Solana RPC provider — mint check resilience.
 *
 * getMintInfo must never lose the mint/freeze authority verdict because
 * an unrelated call failed. Public RPCs rate-limit (or reject)
 * getTokenSupply / getTokenLargestAccounts; when those fail, only the
 * supply / holder stats degrade to UNKNOWN — the verified authorities
 * still come through. (Found 2026-11-21 while proving the Auto Trading
 * agent: every mint check degraded to UNKNOWN on 429s from the holder
 * calls, so the agent could never verify a setup.)
 */
import { describe, expect, it } from "vitest";
import { Connection } from "@solana/web3.js";
import { SolanaRpcProvider } from "../src/providers/rpc.js";

const MINT = "So11111111111111111111111111111111111111112";

function fakeConnection(opts: { failHolders?: boolean } = {}): Connection {
  return {
    async getParsedAccountInfo() {
      return {
        value: {
          data: {
            parsed: {
              info: { mintAuthority: null, freezeAuthority: null, decimals: 9 },
            },
          },
          owner: { toBase58: () => "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
        },
      };
    },
    async getTokenSupply() {
      if (opts.failHolders) throw new Error("Rate limit exceeded");
      return { value: { uiAmount: 1_000_000 } };
    },
    async getTokenLargestAccounts() {
      if (opts.failHolders) throw new Error("Indexed requests require a personal token");
      return {
        value: [
          { address: { toBase58: () => "Holder1111111111111111111111111111111111" }, uiAmount: 100_000 },
        ],
      };
    },
  } as unknown as Connection;
}

describe("SolanaRpcProvider.getMintInfo", () => {
  it("returns verified authorities even when the holder calls fail", async () => {
    const rpc = new SolanaRpcProvider(fakeConnection({ failHolders: true }));
    const info = await rpc.getMintInfo(MINT);
    expect(info.mintAuthority).toBeNull();
    expect(info.freezeAuthority).toBeNull();
    expect(info.verified).toBe(true);
    expect(info.supply).toBeNull();
    expect(info.top10SharePct).toBeNull();
  });

  it("returns full info when all three calls succeed", async () => {
    const rpc = new SolanaRpcProvider(fakeConnection());
    const info = await rpc.getMintInfo(MINT);
    expect(info.mintAuthority).toBeNull();
    expect(info.freezeAuthority).toBeNull();
    expect(info.supply).toBe(1_000_000);
    expect(info.top10SharePct).toBe(10);
  });

  it("returns UNKNOWN when the parsed account call itself fails", async () => {
    const conn = {
      async getParsedAccountInfo() {
        throw new Error("Rate limit exceeded");
      },
    } as unknown as Connection;
    const rpc = new SolanaRpcProvider(conn);
    const info = await rpc.getMintInfo(MINT);
    expect(info.mintAuthority).toBe("UNKNOWN");
    expect(info.freezeAuthority).toBe("UNKNOWN");
    expect(info.verified).toBe(false);
  });
});
