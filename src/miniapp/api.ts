import { randomUUID } from "node:crypto";
import type { PaperTradingService } from "../services/index.js";
import type { ScannerService } from "../scanner/index.js";
import type { AgentService } from "../services/autoTrading.js";
import type { LiveService } from "../services/live.js";

/**
 * Phase 8 — Telegram Mini App API.
 *
 * Thin JSON layer over the SAME engines and services the chat bot uses:
 * PaperTradingService, ScannerService, AgentService, LiveEngine. No
 * duplicate trading logic lives here — the app is a second front door
 * to the same Zeus. Every handler is owner-only (the server checks
 * that before dispatching) and every trade goes through the same
 * idempotency, limits and gates as the chat flow.
 */

export interface MiniAppApiDeps {
  service: PaperTradingService;
  scanner: ScannerService;
  agent: AgentService | null;
  live: LiveService | null;
  ownerTelegramId: string;
}

export interface ApiResult {
  status: number;
  body: unknown;
}

type Handler = (
  deps: MiniAppApiDeps,
  telegramId: string,
  body: Record<string, unknown>,
  query: URLSearchParams,
) => Promise<ApiResult>;

function ok(body: unknown): ApiResult {
  return { status: 200, body };
}

function err(status: number, message: string): ApiResult {
  return { status, body: { error: message } };
}

function requireAgent(deps: MiniAppApiDeps): AgentService {
  if (!deps.agent) throw new Error("Auto Trading is not available right now.");
  return deps.agent;
}

function requireLive(deps: MiniAppApiDeps): LiveService {
  if (!deps.live) throw new Error("Live Trading is not available right now.");
  return deps.live;
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

const handlers: Record<string, Handler> = {
  "GET /api/status": async (deps, telegramId) => {
    const bal = deps.service.balanceForTelegram(telegramId);
    const open = deps.service.positionsForTelegram(telegramId).length;
    const agent = deps.agent
      ? { enabled: deps.agent.getSettings(telegramId).enabled }
      : { enabled: false };
    const live = deps.live
      ? {
          enabled: deps.live.engineInstance.isLiveEnabled(telegramId),
          wallet: deps.live.engineInstance.getWallet(telegramId)?.publicAddress ?? null,
        }
      : { enabled: false, wallet: null };
    return ok({
      paper: { sol: bal.sol, usdt: bal.usdt, openPositions: open },
      agent,
      live,
    });
  },

  "GET /api/portfolio": async (deps, telegramId) => {
    const { portfolio, sol, solLivePriceUsd } =
      await deps.service.portfolioForTelegram(telegramId);
    return ok({
      balance: portfolio.balance,
      totalValueUsd: portfolio.totalValueUsd,
      unrealisedPnlUsd: portfolio.unrealisedPnlUsd,
      realisedPnlUsd: portfolio.realisedPnlUsd,
      positions: portfolio.positions.map((p) => ({
        id: p.id,
        mint: p.mint_address,
        symbol: p.symbol,
        quantity: p.quantity,
        avgEntryPriceUsd: p.avg_entry_price,
        currentPriceUsd: p.currentPriceUsd ?? null,
        valueUsd: p.currentValueUsd ?? null,
        unrealisedPnlUsd: p.unrealisedPnlUsd ?? null,
        pnlPct: p.pnlPct ?? null,
        openedAt: p.created_at,
      })),
      solPriceUsd: sol.priceUsd,
      solPriceLive: solLivePriceUsd !== null,
    });
  },

  "GET /api/history": async (deps, telegramId, _body, query) => {
    const limit = Math.min(
      50,
      Math.max(1, Number(query.get("limit") ?? 20) || 20),
    );
    return ok({ trades: deps.service.historyForTelegram(telegramId, limit) });
  },

  "GET /api/scanner": async (deps, telegramId, _body, query) => {
    const kind = query.get("kind") === "trending" ? "trending" : "new";
    const userId = deps.service.engineInstance.ensureUser(telegramId);
    const filters = deps.scanner.getScanFilters(userId);
    const result = await deps.scanner.runScan(kind, filters, { userId });
    return ok({
      kind: result.kind,
      scannedAt: result.scannedAt,
      discovered: result.discovered,
      totalCandidates: result.totalCandidates,
      passed: result.passed,
      fromCache: result.fromCache,
      filters: {
        chain: result.filters.chain,
        timeframe: result.filters.timeframe,
        source: result.filters.dexSource,
      },
      tokens: result.results.map((t) => ({
        mint: t.pair.mintAddress,
        symbol: t.pair.symbol,
        name: t.pair.name,
        chainId: t.pair.chainId,
        dexId: t.pair.dexId,
        priceUsd: t.pair.priceUsd,
        marketCapUsd: t.pair.marketCapUsd,
        liquidityUsd: t.pair.liquidityUsd,
        volumeUsd24h: t.pair.volumeUsd24h,
        buys24h: t.pair.buys24h,
        score: t.score,
        ageHours: t.ageHours,
        buyPressurePct: t.buyPressurePct,
      })),
    });
  },

  "GET /api/token": async (deps, _telegramId, _body, query) => {
    const mint = query.get("mint");
    if (!mint) return err(400, "Missing mint address.");
    const p = await deps.service.preview(mint);
    return ok({
      mintAddress: p.mintAddress,
      chainId: p.chainId,
      symbol: p.symbol,
      name: p.name,
      priceUsd: p.priceUsd,
      marketCapUsd: p.marketCapUsd,
      liquidityUsd: p.liquidityUsd,
      volumeUsd24h: p.volumeUsd24h,
      buys24h: p.buys24h,
      sells24h: p.sells24h,
      score: p.score.score,
      verdict: p.verdict,
      reasons: p.score.reasons,
      warnings: p.score.warnings,
      layerScores: p.score.factors,
      mintAuthority: p.mintAuthority,
      freezeAuthority: p.freezeAuthority,
      top10HolderSharePct: p.top10SharePct,
      holderCount: p.holderCount,
      solPriceUsd: p.solPriceUsd ?? null,
      fetchedAt: p.fetchedAt,
    });
  },

  "POST /api/buy": async (deps, telegramId, body) => {
    const mint = asString(body.mint);
    const fundingCurrency = body.fundingCurrency === "usdt" ? "USDT" : body.fundingCurrency === "sol" ? "SOL" : null;
    const fundingAmount = asNumber(body.fundingAmount);
    if (!mint) return err(400, "Missing mint address.");
    if (!fundingCurrency) return err(400, "fundingCurrency must be 'sol' or 'usdt'.");
    if (fundingAmount === null || fundingAmount <= 0) return err(400, "fundingAmount must be a positive number.");
    const idempotencyKey = asString(body.idempotencyKey) ?? `miniapp-${randomUUID()}`;
    const { preview, sol, solLive, result } = await deps.service.buyForTelegram({
      telegramId,
      mintAddress: mint,
      fundingCurrency,
      fundingAmount,
      idempotencyKey,
    });
    return ok({
      positionId: result.positionId,
      tradeId: result.tradeId,
      symbol: preview.symbol,
      quantity: result.quantity,
      entryPriceUsd: result.effectivePriceUsd,
      totalCostUsd: result.usdValue,
      feeUsd: result.feeUsd,
      fundingCurrency: result.fundingCurrency,
      fundingAmount: result.fundingAmount,
      avgEntryPriceUsd: result.avgEntryPriceUsd,
      solPriceUsd: sol.priceUsd,
      solPriceLive: solLive !== null,
      duplicate: result.duplicate,
    });
  },

  "POST /api/sell": async (deps, telegramId, body) => {
    const positionId = asNumber(body.positionId);
    const fractionPct = asNumber(body.fractionPct) ?? 100;
    if (positionId === null || !Number.isInteger(positionId)) return err(400, "positionId must be an integer.");
    if (fractionPct <= 0 || fractionPct > 100) return err(400, "fractionPct must be between 1 and 100.");
    const idempotencyKey = asString(body.idempotencyKey) ?? `miniapp-${randomUUID()}`;
    const { preview, position, result } = await deps.service.sellPositionForTelegram({
      telegramId,
      positionId,
      fractionPct,
      idempotencyKey,
    });
    return ok({
      positionId: result.positionId,
      tradeId: result.tradeId,
      symbol: preview.symbol,
      quantitySold: result.quantitySold,
      exitPriceUsd: result.effectivePriceUsd,
      proceedsFunding: result.proceedsFunding,
      fundingCurrency: position.funding_currency,
      feeUsd: result.feeUsd,
      realisedPnlUsd: result.realisedPnlUsd,
      remainingQuantity: result.remainingQuantity,
      positionClosed: result.closed,
      duplicate: result.duplicate,
    });
  },

  "GET /api/agent": async (deps, telegramId) => {
    const agent = requireAgent(deps);
    return ok(agent.getStatus(telegramId));
  },

  "POST /api/agent/toggle": async (deps, telegramId, body) => {
    const agent = requireAgent(deps);
    if (typeof body.enabled !== "boolean") return err(400, "enabled must be true or false.");
    return ok({ settings: agent.setEnabled(telegramId, body.enabled) });
  },

  "POST /api/agent/settings": async (deps, telegramId, body) => {
    const agent = requireAgent(deps);
    const patch: Record<string, number> = {};
    for (const key of ["buyAmountSol", "maxTradesPerDay", "minScore", "stopLossPct", "takeProfitPct", "trailingStopPct"] as const) {
      const v = asNumber(body[key]);
      if (v !== null) patch[key] = v;
    }
    if (Object.keys(patch).length === 0) return err(400, "No valid settings given.");
    return ok({ settings: agent.updateSettings(telegramId, patch) });
  },

  "GET /api/live/quote": async (deps, telegramId, _body, query) => {
    const live = requireLive(deps);
    const sol = Number(query.get("sol") ?? "");
    if (!Number.isFinite(sol) || sol <= 0) return err(400, "sol must be a positive number.");
    return ok(await live.engineInstance.quoteBuy(telegramId, sol));
  },

  "GET /api/live": async (deps, telegramId) => {
    const live = requireLive(deps);
    const engine = live.engineInstance;
    const balances = await engine.getBalances(telegramId);
    return ok({
      enabled: engine.isLiveEnabled(telegramId),
      settings: engine.getLiveSettings(telegramId),
      wallet: engine.getWallet(telegramId),
      balances,
      positions: engine.livePositions(telegramId),
      trades: engine.liveTrades(telegramId, 20),
    });
  },

  "POST /api/live/buy": async (deps, telegramId, body) => {
    const live = requireLive(deps);
    const engine = live.engineInstance;
    const solAmount = asNumber(body.solAmount);
    if (solAmount === null || solAmount <= 0) return err(400, "solAmount must be a positive number.");
    if (body.confirmed !== true) return err(400, "confirmed must be true — the app must show the confirm screen first.");
    const idempotencyKey = asString(body.idempotencyKey) ?? `miniapp-${randomUUID()}`;
    const quote = await engine.quoteBuy(telegramId, solAmount);
    const result = await engine.buy({ telegramId, solAmount, idempotencyKey });
    return ok({
      quote,
      positionId: result.positionId,
      tradeId: result.tradeId,
      devUsdcReceived: result.quantity,
      solSpent: result.solSpent,
      priceUsdPerToken: result.priceUsdPerToken,
      txSignature: result.txSignature,
      duplicate: result.duplicate,
    });
  },

  "POST /api/live/sell": async (deps, telegramId, body) => {
    const live = requireLive(deps);
    const engine = live.engineInstance;
    const positionId = asNumber(body.positionId);
    const fractionPct = asNumber(body.fractionPct) ?? 100;
    if (positionId === null || !Number.isInteger(positionId)) return err(400, "positionId must be an integer.");
    if (fractionPct <= 0 || fractionPct > 100) return err(400, "fractionPct must be between 1 and 100.");
    if (body.confirmed !== true) return err(400, "confirmed must be true — the app must show the confirm screen first.");
    const idempotencyKey = asString(body.idempotencyKey) ?? `miniapp-${randomUUID()}`;
    const result = await engine.sell({ telegramId, positionId, fractionPct, idempotencyKey });
    return ok({
      positionId: result.positionId,
      tradeId: result.tradeId,
      quantitySold: result.quantitySold,
      solReceived: result.solReceived,
      priceUsdPerToken: result.priceUsdPerToken,
      realisedPnlUsd: result.realisedPnlUsd,
      txSignature: result.txSignature,
      positionClosed: result.closed,
      duplicate: result.duplicate,
    });
  },
};

/**
 * Dispatch one API call. The caller (server) has already validated
 * initData and confirmed the user is the owner; this layer re-checks
 * the owner gate so the handlers are safe to call directly in tests.
 */
export async function handleMiniAppApi(
  deps: MiniAppApiDeps,
  method: string,
  path: string,
  telegramId: string,
  body: Record<string, unknown>,
  query: URLSearchParams,
): Promise<ApiResult> {
  if (telegramId !== deps.ownerTelegramId) {
    return err(403, "This Mini App is owner-only.");
  }
  const key = `${method} ${path}`;
  const handler = handlers[key];
  if (!handler) return err(404, `Unknown endpoint ${key}.`);
  try {
    return await handler(deps, telegramId, body, query);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error.";
    return err(400, message);
  }
}
