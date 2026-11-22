/**
 * Wallet activity provider — Phase 5 Wallet Tracking (tracking ONLY).
 * Read-only RPC polling on the PUBLIC Solana RPC (user decision, 2026-11-21):
 * getSignaturesForAddress, then getParsedTransaction for new signatures only.
 * NEVER sends transactions, NEVER copies trades, NEVER touches keys.
 *
 * Rate limits matter here: the public endpoint is rate-limited with no SLA,
 * and getSignaturesForAddress is an expensive call. The service polls one
 * wallet at a time, at most 10 signatures and 5 transaction fetches per
 * wallet per poll, every 5 minutes.
 *
 * Decoding is conservative: a transaction is only a buy/sell when the
 * wallet's token balance for a mint clearly went up (buy) or down (sell).
 * Anything else — SOL transfers, failed transactions, multi-hop swaps we
 * cannot attribute — is stored as side='UNKNOWN', never invented.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";

export const MAX_SIGNATURES_PER_POLL = 10;
export const MAX_TX_FETCHES_PER_POLL = 5;

export interface WalletSignature {
  signature: string;
  slot: number;
  blockTime: number | null;
}

export type ActivitySide = "buy" | "sell" | "UNKNOWN";

export interface WalletActivity {
  signature: string;
  side: ActivitySide;
  /** Mint whose balance changed most for this wallet (null when UNKNOWN). */
  tokenMint: string | null;
  tokenSymbol: string | null;
  /** Token quantity moved (absolute), null when UNKNOWN. */
  amount: number | null;
  /** Net SOL moved by the wallet in this tx (absolute), null when unknown. */
  amountSol: number | null;
  /** USD price of the token at fetch time — filled in by the service, not the provider. */
  priceUsd: number | null;
  slot: number | null;
  blockTime: number | null;
  /** True only when side is buy/sell (i.e. the tx was actually decoded). */
  decoded: boolean;
}

export interface WalletActivityProvider {
  /** Newest-first signatures for a wallet (public RPC, confirmed). */
  listSignatures(address: string, limit?: number): Promise<WalletSignature[]>;
  /** Decode one transaction for a wallet. Never throws for an undecodable
   * tx — it returns side='UNKNOWN' instead. */
  getActivity(address: string, signature: string): Promise<WalletActivity>;
  /** Newest-first decoded activities for signatures not yet seen.
   * `seen` is the set of signatures already stored; fetching stops early
   * once a seen signature is hit (list is newest-first). */
  fetchNewActivities(
    address: string,
    seen: Set<string>,
  ): Promise<WalletActivity[]>;
}

/** A Solana wallet address is a valid Base58 public key (32 bytes). */
export function isValidSolanaAddress(address: string): boolean {
  try {
    new PublicKey(address.trim());
    return true;
  } catch {
    return false;
  }
}

interface TokenBalanceChange {
  mint: string;
  delta: number; // post - pre uiAmount for this wallet
}

/**
 * Pure decode of a parsed transaction for one wallet — no I/O, easy to test.
 * Compares the wallet's pre/post token balances (owner == wallet) per mint
 * and its pre/post SOL balance. Picks the mint with the largest absolute
 * token-balance change. Up = buy, down = sell, no change / failed tx =
 * UNKNOWN.
 */
export function classifyParsedTransaction(
  tx: ParsedTransactionWithMeta | null,
  walletAddress: string,
  signature: string,
): WalletActivity {
  const unknown: WalletActivity = {
    signature,
    side: "UNKNOWN",
    tokenMint: null,
    tokenSymbol: null,
    amount: null,
    amountSol: null,
    priceUsd: null,
    slot: tx?.slot ?? null,
    blockTime: tx?.blockTime ?? null,
    decoded: false,
  };
  if (!tx || tx.meta?.err) return unknown; // failed tx — never a buy/sell
  const meta = tx.meta;
  if (!meta) return unknown;

  // --- token balance changes for this wallet, per mint ---
  const deltas = new Map<string, number>();
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];
  const byKey = new Map<string, number>();
  for (const b of pre) {
    if (b.owner === walletAddress) {
      byKey.set(`${b.mint}:${b.accountIndex}`, b.uiTokenAmount.uiAmount ?? 0);
    }
  }
  for (const b of post) {
    if (b.owner !== walletAddress) continue;
    const key = `${b.mint}:${b.accountIndex}`;
    const before = byKey.get(key) ?? 0;
    const after = b.uiTokenAmount.uiAmount ?? 0;
    deltas.set(b.mint, (deltas.get(b.mint) ?? 0) + (after - before));
  }
  // Accounts that disappeared from post (closed accounts): pre-only entries
  // count as a full outflow for that mint.
  for (const b of pre) {
    if (b.owner !== walletAddress) continue;
    const key = `${b.mint}:${b.accountIndex}`;
    const stillThere = post.some(
      (p) => p.owner === walletAddress && `${p.mint}:${p.accountIndex}` === key,
    );
    if (!stillThere) {
      deltas.set(b.mint, (deltas.get(b.mint) ?? 0) - (b.uiTokenAmount.uiAmount ?? 0));
    }
  }

  let best: TokenBalanceChange | null = null;
  for (const [mint, delta] of deltas) {
    if (delta === 0) continue;
    if (!best || Math.abs(delta) > Math.abs(best.delta)) best = { mint, delta };
  }

  // --- net SOL moved by the wallet's own account ---
  let amountSol: number | null = null;
  try {
    const keys = tx.transaction.message.accountKeys as unknown as {
      pubkey: { toBase58: () => string };
    }[];
    const idx = keys.findIndex((k) => k.pubkey.toBase58() === walletAddress);
    if (idx >= 0 && meta.preBalances && meta.postBalances) {
      const preB = meta.preBalances[idx];
      const postB = meta.postBalances[idx];
      if (preB !== undefined && postB !== undefined) {
        const moved = Math.abs(postB - preB) / 1e9;
        amountSol = moved > 0 ? moved : null;
      }
    }
  } catch {
    amountSol = null;
  }

  if (!best) return { ...unknown, amountSol };
  const side: ActivitySide = best.delta > 0 ? "buy" : "sell";
  return {
    signature,
    side,
    tokenMint: best.mint,
    tokenSymbol: null, // symbol enrichment lives in the service (DexScreener)
    amount: Math.abs(best.delta),
    amountSol,
    priceUsd: null,
    slot: tx.slot,
    blockTime: tx.blockTime ?? null,
    decoded: true,
  };
}

export class RpcWalletActivityProvider implements WalletActivityProvider {
  constructor(private connection: Connection) {}

  async listSignatures(address: string, limit = MAX_SIGNATURES_PER_POLL): Promise<WalletSignature[]> {
    const pubkey = new PublicKey(address);
    const sigs = await this.connection.getSignaturesForAddress(pubkey, { limit });
    return sigs.map((s) => ({
      signature: s.signature,
      slot: s.slot,
      blockTime: s.blockTime ?? null,
    }));
  }

  async getActivity(address: string, signature: string): Promise<WalletActivity> {
    try {
      const tx = await this.connection.getParsedTransaction(signature, {
        maxSupportedTransactionVersion: 0,
      });
      return classifyParsedTransaction(tx, address, signature);
    } catch {
      return {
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
      };
    }
  }

  async fetchNewActivities(address: string, seen: Set<string>): Promise<WalletActivity[]> {
    const sigs = await this.listSignatures(address);
    const fresh: WalletSignature[] = [];
    for (const s of sigs) {
      if (seen.has(s.signature)) break; // list is newest-first
      fresh.push(s);
    }
    // Decode oldest-first so the cursor advances in order.
    fresh.reverse();
    const out: WalletActivity[] = [];
    for (const s of fresh.slice(0, MAX_TX_FETCHES_PER_POLL)) {
      out.push(await this.getActivity(address, s.signature));
    }
    return out;
  }
}
