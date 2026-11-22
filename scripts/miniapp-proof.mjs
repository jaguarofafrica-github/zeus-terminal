#!/usr/bin/env node
/**
 * Phase 8 live proof — Mini App server on the real bot (localhost:8787).
 *
 * Proves the real auth path end to end against the live DB:
 * mint a login code (as the bot does) -> exchange it once for a
 * session token -> replay fails -> status/portfolio/token/buy/sell
 * all work with the session -> no-auth is 401 -> a session minted
 * for someone else is 403. The paper buy/sell is a 0.01 SOL wSOL
 * round trip (bought then sold 100% in the same run).
 *
 * No codes or tokens are printed — only statuses and trade results.
 */
import { openDatabase } from "../dist/db/index.js";
import { mintLoginCode } from "../dist/miniapp/sessions.js";

const BASE = "http://127.0.0.1:8787";
const OWNER = "7092747764";
const OTHER = "123456789";
const WSOL = "So11111111111111111111111111111111111111112";

const db = openDatabase("./data/zeus.db");

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: res.status, json, text };
}

function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) process.exitCode = 1;
}

const health = await req("/api/health");
check("health", health.status === 200 && health.json?.ok === true);

const noAuth = await req("/api/status");
check("no auth -> 401", noAuth.status === 401);

const code = mintLoginCode(db, OWNER);
const ex = await req("/api/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code }),
});
check("exchange code -> 200 + session token", ex.status === 200 && typeof ex.json?.sessionToken === "string");
const token = ex.json?.sessionToken;

const replay = await req("/api/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code }),
});
check("replay same code -> 401", replay.status === 401);

const badSession = await req("/api/status", { headers: { "x-zeus-session": "nope" } });
check("bad session -> 401", badSession.status === 401);

const otherCode = mintLoginCode(db, OTHER);
const otherEx = await req("/api/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code: otherCode }),
});
const otherToken = otherEx.json?.sessionToken;
const otherStatus = await req("/api/status", { headers: { "x-zeus-session": otherToken } });
check("other user's session -> 403", otherStatus.status === 403);

const H = { "x-zeus-session": token, "content-type": "application/json" };
const status = await req("/api/status", { headers: H });
check("status with session -> 200", status.status === 200,
  status.json ? `paper ${status.json.paper?.sol} SOL / ${status.json.paper?.usdt} USDT, agent ${status.json.agent?.enabled ? "ON" : "OFF"}` : "");

const pf = await req("/api/portfolio", { headers: H });
check("portfolio -> 200", pf.status === 200,
  pf.json ? `total ${pf.json.totalValueUsd?.toFixed?.(2)} USD, ${pf.json.positions?.length} open` : "");

const tok = await req(`/api/token?mint=${WSOL}`, { headers: H });
check("token preview (wSOL) -> 200", tok.status === 200 && (tok.json?.symbol === "wSOL" || tok.json?.symbol === "SOL"),
  tok.json ? `symbol ${tok.json.symbol}, score ${tok.json.score}, ${tok.json.verdict}` : "");

const agent = await req("/api/agent", { headers: H });
check("agent status -> 200", agent.status === 200,
  agent.json ? `enabled ${agent.json.settings?.enabled}, minScore ${agent.json.settings?.minScore}, max/day ${agent.json.settings?.maxTradesPerDay === 0 ? "Unlimited" : agent.json.settings?.maxTradesPerDay}` : "");

const buy = await req("/api/buy", {
  method: "POST", headers: H,
  body: JSON.stringify({ mint: WSOL, fundingCurrency: "sol", fundingAmount: 0.01 }),
});
check("paper buy 0.01 SOL wSOL -> 200", buy.status === 200,
  buy.json ? `position ${buy.json.positionId}, qty ${buy.json.quantity}` : "");
const positionId = buy.json?.positionId;

if (positionId) {
  const pf2 = await req("/api/portfolio", { headers: H });
  check("portfolio shows the new position", pf2.status === 200 && pf2.json?.positions?.some((p) => p.id === positionId));
  const sell = await req("/api/sell", {
    method: "POST", headers: H,
    body: JSON.stringify({ positionId, fractionPct: 100 }),
  });
  check("paper sell 100% -> 200, closed", sell.status === 200 && sell.json?.positionClosed === true,
    sell.json ? `realised PnL ${sell.json.realisedPnlUsd}` : "");
}

const ui = await req("/");
check("app shell serves", ui.status === 200 && ui.text.includes("Zeus Terminal"));

console.log(process.exitCode ? "MINIAPP PROOF: FAILURES" : "MINIAPP PROOF DONE");
db.close();
