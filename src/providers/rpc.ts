import { Connection, PublicKey } from "@solana/web3.js";

/**
 * Solana RPC provider — Phase 2 on-chain verification (read-only).
 * Used for token preview: mint/freeze authority, supply, largest accounts.
 * NEVER sends transactions in Phases 1–6. Failures return UNKNOWN, never a pass.
 */

export interface MintInfo {
  mintAddress: string;
  /** null = no mint authority (good), string = authority exists, "UNKNOWN" = could not verify */
  mintAuthority: string | null | "UNKNOWN";
  freezeAuthority: string | null | "UNKNOWN";
  supply: number | null;
  decimals: number | null;
  /** Top holders as {address, amountUi} — accounts, not necessarily unique wallets */
  largestAccounts: { address: string; amountUi: number }[];
  top10SharePct: number | null;
  /** Phase 4: share of supply in the single largest token account. */
  largestHolderSharePct?: number | null;
  /** Phase 4: owning program id (SPL Token / Token-2022 / other), "UNKNOWN" if unverified. */
  tokenProgram?: string | "UNKNOWN";
  /** Phase 4: always null for now — Solana RPC has no holder-count endpoint.
   * getTokenLargestAccounts caps at 20 accounts, and a token account is NOT
   * necessarily a unique holder, so a count would be invented. A real holder
   * count needs an indexer (e.g. Helius) — shown as UNKNOWN until then. */
  holderCount?: number | null;
  verified: boolean;
}

/** Known Solana token programs. Anything else is recorded as-is and
 * flagged in the preview — an unrecognised program is not assumed safe. */
export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPn3uDDgBXu2oQwF3aX";

export function tokenProgramName(program: string | "UNKNOWN"): string {
  if (program === SPL_TOKEN_PROGRAM) return "SPL Token";
  if (program === TOKEN_2022_PROGRAM) return "Token-2022";
  if (program === "UNKNOWN") return "UNKNOWN";
  return "Unrecognised program";
}

/**
 * Pure holder-concentration math — no I/O, so it is easy to test.
 * `accounts` are token ACCOUNTS, not necessarily unique holders: one wallet
 * can own several accounts, so top-10 / largest-holder shares are a lower
 * bound on real concentration, never an exact holder count.
 */
export function computeHolderStats(
  accounts: { address: string; amountUi: number }[],
  supplyUi: number | null,
): {
  top10SharePct: number | null;
  largestHolderSharePct: number | null;
  topAccounts: { address: string; amountUi: number; sharePct: number | null }[];
} {
  if (!supplyUi || supplyUi <= 0 || accounts.length === 0) {
    return {
      top10SharePct: null,
      largestHolderSharePct: null,
      topAccounts: accounts.slice(0, 5).map((a) => ({ ...a, sharePct: null })),
    };
  }
  const sorted = [...accounts].sort((a, b) => b.amountUi - a.amountUi);
  const top10 = sorted.slice(0, 10).reduce((s, a) => s + a.amountUi, 0);
  const largest = sorted[0];
  return {
    top10SharePct: (top10 / supplyUi) * 100,
    largestHolderSharePct: largest ? (largest.amountUi / supplyUi) * 100 : null,
    topAccounts: sorted.slice(0, 5).map((a) => ({ ...a, sharePct: (a.amountUi / supplyUi) * 100 })),
  };
}

export interface RpcProvider {
  getMintInfo(mintAddress: string): Promise<MintInfo>;
}

/** One SPL token account of a wallet: mint + UI amount. Read-only. */
export interface TokenAccountBalance {
  mint: string;
  amountUi: number;
  decimals: number;
}

/** Read-only wallet portfolio data (TTF wallet portfolio view).
 * Returns what the chain says and nothing else — no private keys, no
 * signing, no importing. Amounts of 0 are dropped by the caller. */
export interface WalletPortfolioProvider {
  /** SPL token accounts with a non-zero balance, largest first by amount. */
  getTokenAccountsByOwner(address: string): Promise<TokenAccountBalance[]>;
  /** Native SOL balance, or null when it cannot be read. */
  getSolBalance(address: string): Promise<number | null>;
}

export function createConnection(rpcUrl: string): Connection {
  return new Connection(rpcUrl, "confirmed");
}

export class SolanaRpcProvider implements RpcProvider, WalletPortfolioProvider {
  constructor(private connection: Connection) {}

  /** SPL token accounts of a wallet (parsed). Failures return [] — the
   * caller shows UNKNOWN, never invented holdings. */
  async getTokenAccountsByOwner(address: string): Promise<TokenAccountBalance[]> {
    try {
      const owner = new PublicKey(address);
      const res = await this.connection.getParsedTokenAccountsByOwner(owner, {
        programId: new PublicKey(SPL_TOKEN_PROGRAM),
      });
      const out: TokenAccountBalance[] = [];
      for (const { account } of res.value) {
        const data = account.data;
        if (!data || typeof data !== "object" || !("parsed" in data)) continue;
        const info = (data as { parsed?: { info?: Record<string, unknown> } }).parsed?.info;
        const tokenAmount = info?.tokenAmount as
          | { uiAmount?: number; decimals?: number }
          | undefined;
        const mint = typeof info?.mint === "string" ? info.mint : null;
        const amountUi = tokenAmount?.uiAmount ?? 0;
        if (!mint || !Number.isFinite(amountUi) || amountUi <= 0) continue;
        out.push({
          mint,
          amountUi,
          decimals: typeof tokenAmount?.decimals === "number" ? tokenAmount.decimals : 0,
        });
      }
      // Largest amount first — prices are applied by the caller.
      out.sort((a, b) => b.amountUi - a.amountUi);
      return out;
    } catch {
      return [];
    }
  }

  async getSolBalance(address: string): Promise<number | null> {
    try {
      const lamports = await this.connection.getBalance(new PublicKey(address));
      return lamports / 1_000_000_000;
    } catch {
      return null;
    }
  }

  async getMintInfo(mintAddress: string): Promise<MintInfo> {
    const unknown: MintInfo = {
      mintAddress,
      mintAuthority: "UNKNOWN",
      freezeAuthority: "UNKNOWN",
      supply: null,
      decimals: null,
      largestAccounts: [],
      top10SharePct: null,
      largestHolderSharePct: null,
      tokenProgram: "UNKNOWN",
      holderCount: null,
      verified: false,
    };
    // The mint authority / freeze authority check is the safety-critical
    // part — it must never be lost because an unrelated call failed.
    // Public RPCs rate-limit getTokenSupply / getTokenLargestAccounts
    // (and some reject them outright), so those two are fetched
    // independently: if they fail, only supply / holder stats degrade
    // to UNKNOWN, while the verified authorities still come through.
    // (Found 2026-11-21 while proving the Auto Trading agent: every
    // mint check was degrading to UNKNOWN on 429s from the holder calls.)
    let parsed: Awaited<ReturnType<Connection["getParsedAccountInfo"]>>;
    try {
      const pubkey = new PublicKey(mintAddress);
      parsed = await this.connection.getParsedAccountInfo(pubkey);
    } catch {
      return unknown;
    }
    try {
      const data = parsed.value?.data;
      let mintAuthority: string | null | "UNKNOWN" = "UNKNOWN";
      let freezeAuthority: string | null | "UNKNOWN" = "UNKNOWN";
      let decimals: number | null = null;
      if (data && typeof data === "object" && "parsed" in data) {
        const info = (data as { parsed?: { info?: Record<string, unknown> } })
          .parsed?.info;
        if (info) {
          mintAuthority =
            typeof info.mintAuthority === "string" ? info.mintAuthority : null;
          freezeAuthority =
            typeof info.freezeAuthority === "string" ? info.freezeAuthority : null;
          decimals = typeof info.decimals === "number" ? info.decimals : null;
        }
      }
      // Owning program: SPL Token or Token-2022 for standard mints.
      // getParsedAccountInfo returns the account owner (the program id).
      const tokenProgram: string | "UNKNOWN" =
        parsed.value?.owner?.toBase58() ?? "UNKNOWN";

      let supplyUi: number | null = null;
      let accounts: { address: string; amountUi: number }[] = [];
      try {
        const pubkey = new PublicKey(mintAddress);
        const [supply, largest] = await Promise.all([
          this.connection.getTokenSupply(pubkey),
          this.connection.getTokenLargestAccounts(pubkey),
        ]);
        supplyUi = supply.value.uiAmount ?? null;
        accounts = (largest.value ?? []).map((a) => ({
          address: a.address.toBase58(),
          amountUi: a.uiAmount ?? 0,
        }));
      } catch {
        // Holder stats unavailable — supply / top-10 stay UNKNOWN.
        // The authorities above are still valid and are returned.
      }
      const stats = computeHolderStats(accounts, supplyUi);

      return {
        mintAddress,
        mintAuthority,
        freezeAuthority,
        supply: supplyUi,
        decimals,
        largestAccounts: accounts.slice(0, 10),
        top10SharePct: stats.top10SharePct,
        largestHolderSharePct: stats.largestHolderSharePct,
        tokenProgram,
        holderCount: null, // no RPC holder-count endpoint — see MintInfo note
        verified: true,
      };
    } catch {
      return unknown;
    }
  }
}
