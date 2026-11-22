/**
 * DexScreener market-data provider — Phase 2 real HTTP client.
 * Free tier, no API key. https://api.dexscreener.com
 * - getPairByMint: GET /tokens/v1/solana/<mint> — pick highest-liquidity Solana pair.
 * - getSolPriceUsd: same endpoint for wrapped SOL mint So111...
 * - getLatestTokenProfiles: GET /token-profiles/latest/v1 (Phase 3 discovery)
 * - getTopBoostedTokens: GET /token-boosts/top/v1 (Phase 3 discovery; boosted = promoted, not endorsed)
 * Caching (30s), 8s timeout, retries (1 retry on 5xx / network error).
 * On provider failure the caller gets a ProviderError — never fake data.
 */

export interface PairInfo {
  mintAddress: string;
  /** DexScreener chainId slug (solana / bsc / ethereum / base / arbitrum / ton). */
  chainId: string;
  symbol: string;
  name: string;
  priceUsd: number;
  marketCapUsd: number;
  fdvUsd: number;
  liquidityUsd: number;
  volumeUsd24h: number;
  /** Phase 4: shorter windows DexScreener provides — null when absent. */
  volumeUsdH1?: number | null;
  volumeUsdH6?: number | null;
  buys24h: number;
  sells24h: number;
  buysH1?: number;
  sellsH1?: number;
  buysH6?: number;
  sellsH6?: number;
  priceChangeH1: number | null;
  priceChangeH6: number | null;
  priceChangeH24: number | null;
  dexId: string;
  pairAddress: string;
  pairCreatedAt: number | null; // epoch ms, null if unknown
}

export interface MarketDataProvider {
  getPairByMint(mintAddress: string): Promise<PairInfo | null>;
  /** Best-liquidity pair for a token on the given chain. Optional so
   * older fakes keep compiling — callers fall back to getPairByMint
   * (Solana) when it is absent. */
  getPairByMintOnChain?(chainId: string, mintAddress: string): Promise<PairInfo | null>;
  getSolPriceUsd(): Promise<number | null>;
}

/** Discovery source for the Phase 3 scanner. Kept separate from
 * MarketDataProvider so existing callers / test doubles are unaffected. */
export interface TokenProfile {
  tokenAddress: string;
  chainId: string;
}

export interface TokenDiscoveryProvider extends MarketDataProvider {
  /** Newest token profiles on DexScreener for one chain (newest first —
   * this is the "newly listed" feed; there is no documented latest-pairs
   * list endpoint, only latest profiles + one pair by chain/pair id).
   * No argument keeps the old Solana-only behaviour. */
  getLatestTokenProfiles(chainId?: string): Promise<TokenProfile[]>;
  /** Top boosted (promoted) tokens on DexScreener for one chain.
   * Boosted = paid promotion, NOT an endorsement or a trending signal. */
  getTopBoostedTokens(chainId?: string): Promise<TokenProfile[]>;
  /** Multi-token search (Rick /ds): GET /latest/dex/search?q=<query>.
   * Returns up to 10 pairs, best liquidity first, de-duplicated by
   * chain + mint. Optional so older fakes keep compiling. */
  searchPairs?(query: string): Promise<PairInfo[]>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

const SOL_MINT = "So11111111111111111111111111111111111111112";
const CACHE_TTL_MS = 30_000;
/** SOL price is cached longer (60s) — it is read on almost every screen. */
const SOL_CACHE_TTL_MS = 60_000;
const PROFILE_CACHE_TTL_MS = 30_000;
const FETCH_TIMEOUT_MS = 8000;

interface DexScreenerPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  marketCap?: number;
  fdv?: number;
  liquidity?: { usd?: number };
  volume?: { h24?: number; h1?: number; h6?: number };
  txns?: { h24?: { buys?: number; sells?: number }; h1?: { buys?: number; sells?: number }; h6?: { buys?: number; sells?: number } };
  priceChange?: { h1?: number; h6?: number; h24?: number };
  pairCreatedAt?: number;
}

function toPairInfo(mint: string, p: DexScreenerPair): PairInfo {
  const price = Number(p.priceUsd ?? 0);
  return {
    mintAddress: mint,
    chainId: p.chainId,
    symbol: p.baseToken.symbol,
    name: p.baseToken.name,
    priceUsd: Number.isFinite(price) ? price : 0,
    marketCapUsd: p.marketCap ?? p.fdv ?? 0,
    fdvUsd: p.fdv ?? 0,
    liquidityUsd: p.liquidity?.usd ?? 0,
    volumeUsd24h: p.volume?.h24 ?? 0,
    volumeUsdH1: p.volume?.h1 ?? null,
    volumeUsdH6: p.volume?.h6 ?? null,
    buys24h: p.txns?.h24?.buys ?? 0,
    sells24h: p.txns?.h24?.sells ?? 0,
    buysH1: p.txns?.h1?.buys ?? 0,
    sellsH1: p.txns?.h1?.sells ?? 0,
    buysH6: p.txns?.h6?.buys ?? 0,
    sellsH6: p.txns?.h6?.sells ?? 0,
    priceChangeH1: p.priceChange?.h1 ?? null,
    priceChangeH6: p.priceChange?.h6 ?? null,
    priceChangeH24: p.priceChange?.h24 ?? null,
    dexId: p.dexId,
    pairAddress: p.pairAddress,
    pairCreatedAt: p.pairCreatedAt ?? null,
  };
}

interface TokenProfileRow {
  tokenAddress?: string;
  chainId?: string;
}

export class DexScreenerProvider implements TokenDiscoveryProvider {
  private cache = new Map<string, { at: number; value: PairInfo | null }>();
  private solCache: { at: number; value: number | null } | null = null;
  private profileCache = new Map<string, { at: number; value: TokenProfile[] }>();
  private boostCache = new Map<string, { at: number; value: TokenProfile[] }>();
  private searchCache = new Map<string, { at: number; value: PairInfo[] }>();
  private fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = fetch) {
    this.fetchFn = fetchFn;
  }

  private async fetchJson(url: string): Promise<unknown> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
        try {
          const res = await this.fetchFn(url, {
            signal: ctrl.signal,
            headers: { Accept: "application/json" },
          });
          if (!res.ok) {
            throw new ProviderError(
              `DexScreener HTTP ${res.status} for ${url}`,
              res.status,
            );
          }
          return (await res.json()) as unknown;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastErr = err;
        if (err instanceof ProviderError && err.status && err.status < 500) throw err;
        if (attempt === 1) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("DexScreener fetch failed");
  }

  async getPairByMint(mintAddress: string): Promise<PairInfo | null> {
    return this.getPairByMintOnChain("solana", mintAddress);
  }

  /** Best-liquidity pair for a token on any supported chain.
   * GET /tokens/v1/{chainId}/{tokenAddress} (300 rpm tier). */
  async getPairByMintOnChain(chainId: string, mintAddress: string): Promise<PairInfo | null> {
    const mint = mintAddress.trim();
    const cacheKey = `${chainId}:${mint}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

    const data = (await this.fetchJson(
      `https://api.dexscreener.com/tokens/v1/${encodeURIComponent(chainId)}/${mint}`,
    )) as DexScreenerPair[] | null;

    if (!Array.isArray(data) || data.length === 0) {
      this.cache.set(cacheKey, { at: Date.now(), value: null });
      return null;
    }
    // Prefer pairs on the requested chain, highest liquidity first.
    const onChain = data.filter((p) => p.chainId === chainId);
    const pool = onChain.length > 0 ? onChain : data;
    pool.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const best = pool[0];
    if (!best) {
      this.cache.set(cacheKey, { at: Date.now(), value: null });
      return null;
    }
    const value = toPairInfo(mint, best);
    this.cache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  async getSolPriceUsd(): Promise<number | null> {
    if (this.solCache && Date.now() - this.solCache.at < SOL_CACHE_TTL_MS) {
      return this.solCache.value;
    }
    const pair = await this.getPairByMint(SOL_MINT);
    const value = pair && pair.priceUsd > 0 ? pair.priceUsd : null;
    this.solCache = { at: Date.now(), value };
    return value;
  }

  /** Latest token profiles, newest first, for one chain. The profiles feed
   * is DexScreener's "newly listed" feed (there is no documented
   * latest-pairs list endpoint — only latest profiles and one pair by
   * chain/pair id). Rate limit 60/min — cached 30s per chain. */
  async getLatestTokenProfiles(chainId = "solana"): Promise<TokenProfile[]> {
    const cached = this.profileCache.get(chainId);
    if (cached && Date.now() - cached.at < PROFILE_CACHE_TTL_MS) {
      return cached.value;
    }
    const data = (await this.fetchJson(
      "https://api.dexscreener.com/token-profiles/latest/v1",
    )) as TokenProfileRow[] | null;
    const value = dedupeProfiles(data, chainId);
    this.profileCache.set(chainId, { at: Date.now(), value });
    return value;
  }

  /** Top boosted tokens for one chain. Boosted = paid promotion, not a
   * quality or trending signal — the scanner labels it as such. */
  async getTopBoostedTokens(chainId = "solana"): Promise<TokenProfile[]> {
    const cached = this.boostCache.get(chainId);
    if (cached && Date.now() - cached.at < PROFILE_CACHE_TTL_MS) {
      return cached.value;
    }
    const data = (await this.fetchJson(
      "https://api.dexscreener.com/token-boosts/top/v1",
    )) as TokenProfileRow[] | null;
    const value = dedupeProfiles(data, chainId);
    this.boostCache.set(chainId, { at: Date.now(), value });
    return value;
  }

  /** Multi-token search (Rick /ds): GET /latest/dex/search?q=<query>.
   * Up to 10 pairs, best liquidity first, one row per token (chain +
   * mint) — the same ticker on several chains shows up once per chain.
   * Cached 30s per query. Throws ProviderError on failure — never fake
   * results. */
  async searchPairs(query: string): Promise<PairInfo[]> {
    const q = query.trim();
    if (!q) return [];
    const cached = this.searchCache.get(q);
    if (cached && Date.now() - cached.at < PROFILE_CACHE_TTL_MS) {
      return cached.value;
    }
    const data = (await this.fetchJson(
      `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`,
    )) as { pairs?: DexScreenerPair[] } | null;
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    // Best liquidity first, one row per token (chain + mint).
    const sorted = [...pairs].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const seen = new Set<string>();
    const value: PairInfo[] = [];
    for (const p of sorted) {
      const key = `${p.chainId}:${p.baseToken.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      value.push(toPairInfo(p.baseToken.address, p));
      if (value.length >= 10) break;
    }
    this.searchCache.set(q, { at: Date.now(), value });
    return value;
  }
}

function dedupeProfiles(data: TokenProfileRow[] | null, chainId = "solana"): TokenProfile[] {
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: TokenProfile[] = [];
  for (const row of data) {
    if (!row?.tokenAddress || row.chainId !== chainId) continue;
    if (seen.has(row.tokenAddress)) continue;
    seen.add(row.tokenAddress);
    out.push({ tokenAddress: row.tokenAddress, chainId });
    if (out.length >= 50) break;
  }
  return out;
}
