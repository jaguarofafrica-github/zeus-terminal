# Phase 7 — Live Trading Plan (Devnet First)

Status: APPROVED to build by the product owner (Goodnews) on 2026-11-21,
as proposed: **devnet first** (real transactions, worthless test SOL).
Mainnet ONLY after a separate explicit approval. This build keeps mainnet
code-gated OFF.

## 1. Execution route (spiked 2026-11-21, verified live)

- **Jupiter: REJECTED for devnet.** `lite-api.jup.ag/swap/v1/quote` for
  SOL → devUSDC returns `TOKEN_NOT_TRADABLE`. Multiple sources confirm
  Jupiter liquidity is mainnet-only. Jupiter stays the intended mainnet
  route for a later phase; it is NOT used in this build.
- **Chosen route: Orca Whirlpools SDK** (`@orca-so/whirlpools` 8.0.1 +
  `@solana/kit`), devnet deployment, SOL/devUSDC whirlpool
  `3KBZiL2g8C7tiJ32hTv5v3KM7aK9htpqTw4cTXz1HvPt`.
  - Verified live 2026-11-21: `swapInstructions` for 0.05 SOL in returns a
    real quote (est. out 1,129,488 raw devUSDC, min out 1,118,193 at 100 bps
    slippage, trade fee 100,000 lamports) and 5 instructions (create WSOL
    ATA, wrap SOL, Whirlpool swap, close WSOL ATA).
  - Re-verified live 2026-11-22 via the built LiveEngine quote path
    (`scripts/live-proof.mjs`): 0.05 SOL → ~1.129488 devUSDC
    (min 1.118193), rate 22.58976 devUSDC/SOL, fee 0.0001 SOL. The pool
    route is healthy; the live proof swap itself is still pending because
    the owner's devnet wallet holds 0 SOL and the RPC faucet is closed
    (see Funding above). No trade has been simulated or recorded.
  - Pool state verified on-chain: 326.5 SOL + 7,964 devUSDC in vaults;
    devUSDC mint `BRjpCHtyQLNCo8gqRUr8jtdAj5AjPYQaoqbvcZiHok1k`, 6 decimals,
    name "devUSDC". Price ≈ 22.6 devUSDC/SOL (devnet price, arbitrary).
  - The SDK uses @solana/kit (web3.js v2) and coexists with the existing
    @solana/web3.js v1 used by the rest of the bot; the live engine is the
    only module that touches kit.
- **Fallback considered and rejected:** hand-rolling Whirlpool swap
  instructions in web3.js v1 (tick-array derivation, sqrt-price math,
  oracle account) — error-prone; the official SDK is the reliable path.
  Raydium AMM v4 hand-rolled swap was also considered; no verified devnet
  pool address was found, and Orca's pool is verified live.

## 2. Architecture

```
Telegram (owner-only Live section)
  └─ src/services/live.ts        — Telegram-facing live service (confirm screens, portfolio)
  └─ src/trading/liveEngine.ts   — live buy/sell: quote → simulate → sign → send → confirm
       ├─ src/providers/orca.ts  — Orca SDK wrapper (quote + instructions, devnet only)
       └─ src/security/wallet.ts — AES-256-GCM key encryption, keypair loading
  └─ src/providers/rpc.ts        — read-only balances (existing, reused)
  └─ src/trading/risk.ts         — limits + triggers (reused for live positions)
```

- **Strict separation from paper.** Paper engine, paper balances, paper
  positions/trades are untouched by live code. Live has its own tables
  (`live_wallets`, `live_positions`, `live_trades`). A live trade never
  touches a paper balance and vice versa.
- **Network config.** `LIVE_NETWORK` (default `devnet`). Devnet RPC is
  `https://api.devnet.solana.com`. Mainnet RPC is never configured in this
  build.
- **Gating (default-deny).**
  - `LIVE_TRADING_ENABLED` (mainnet) stays `false`, and the existing
    fail-fast in `loadConfig` stays: setting it `true` refuses to boot.
  - New flag `LIVE_DEVNET_ENABLED` (default `false`): the owner enables
    live devnet trading in Telegram (owner-only toggle, off by default).
    The live engine refuses any execution unless the network is `devnet`
    AND `LIVE_DEVNET_ENABLED` is true AND the kill switch is off.
  - Any code path that would execute on mainnet refuses unless BOTH the
    mainnet flag is explicitly set AND a separate explicit mainnet flag is
    set. In this build the mainnet path does not exist — the engine throws
    `MAINNET_NOT_ENABLED` for any non-devnet network.
- **Kill switch.** Owner-only "⛔ Disable Live Trading" button + a
  `live_enabled` flag in the DB. When off, new live trades are refused
  immediately; existing live positions stay visible but cannot be traded
  until re-enabled. Every refusal is logged.

## 3. Wallet custody (devnet only)

- The bot generates ONE fresh devnet-only keypair for the owner on first
  enable (no import in this build).
- The secret key is stored **encrypted with AES-256-GCM** in
  `live_wallets.secret_key_enc` (one base64 string: 12-byte IV +
  ciphertext + 16-byte GCM tag, concatenated); the
  encryption key is a random 32-byte key generated once and kept in `.env`
  as `LIVE_WALLET_ENCRYPTION_KEY` (gitignored, never logged, never shown
  in Telegram, never in diagnostics or tests).
- Telegram shows only the public address + balances. The secret key, seed
  phrase and encryption key are never displayed, logged or sent anywhere.
- Funding: devnet faucet `requestAirdrop` (1 devnet SOL, test SOL only,
  free). The wallet is funded on enable; the user can also fund it from
  any devnet faucet by pasting the public address.
  **2026-11-22 update — the public RPC faucet is CLOSED.** The public
  devnet RPC now answers `requestAirdrop` with HTTP 410 Gone ("The RPC
  faucet is closed on this cluster. Request test SOL at
  https://faucet.solana.com"). So `fundWallet` keeps `requestAirdrop`
  as a first try (it may come back), but its failure message now points
  at the official web faucet with the wallet address. Funding a fresh
  wallet currently needs a browser visit to https://faucet.solana.com
  (paste the public address, request 1–2 SOL, max 2 requests per 8h).
  No programmatic faucet API exists — the web faucets are browser forms
  (captcha/GitHub-gated). The live proof therefore runs in two steps:
  fund the wallet in a browser first, then re-run `scripts/live-proof.mjs`,
  which skips funding when the wallet already holds ≥ 0.06 SOL.

## 4. Execution flow (live buy / live sell)

1. Owner picks token (SOL/devUSDC pair only in this build — the only
   verified devnet pool) and amount in SOL.
2. Engine fetches a fresh Orca quote; checks slippage (quote must be
   within the 1% max; otherwise refuse with a plain message).
3. Confirmation screen shows: exact SOL in, expected devUSDC out, min
   out, trade fee, network (DEVNET — TEST SOL), wallet address.
4. Owner confirms → engine simulates the transaction first; if
   simulation fails, no trade, clear message.
5. Engine signs with the decrypted keypair (decrypted in memory only,
   for the duration of the call), sends, waits for `confirmed`, records
   the transaction signature.
6. Receipt shows the signature + a Solscan devnet link. DB write is
   atomic with an idempotency key; a duplicate confirm cannot double-buy.
7. Any failure (quote, simulation, send, timeout, insufficient balance)
   → no trade, clear message, nothing recorded as a success. A trade is
   never reported as executed without a confirmed signature.

## 5. Limits (enforced before execution, plain-language rejections)

- Max live position: $50 (valued at the quote price).
- Max open live positions: 3.
- Max daily live spend: $100 (devnet SOL valued at the devnet pool price;
  labelled as an approximation).
- Max slippage: 1% (live quote must be within it or the trade is refused).
- Phase 6 risk triggers also apply to live positions: with Auto Sell ON
  they execute real devnet sells; with Auto Sell OFF they notify only —
  same rule as paper.

## 6. Telegram (owner-only)

- Live Trading section (Advanced menu, owner only) with a permanent
  banner: "🔴 LIVE — REAL TRANSACTIONS (devnet test SOL, no real value)".
- Enable/disable toggle (owner only, off by default), wallet card
  (address + SOL/devUSDC balances + faucet hint), live buy/sell with the
  confirmation screen above, live portfolio / positions / history screens
  (separate from paper), kill-switch button.
- Every live receipt: signature + Solscan devnet link.

## 7. Storage — migration `011_live.sql`

- `live_wallets` (owner telegram id, public address, encrypted secret,
  network `devnet`, created_at).
- `live_positions` (open live positions: mint, qty, avg entry, network).
- `live_trades` (idempotency key UNIQUE, side, mint, qty, SOL in/out,
  quote, fee lamports, slippage bps, tx signature, status, created_at).

## 8. Failure handling

- Failed quote / simulation / send / timeout / insufficient balance →
  no trade, clear message, nothing recorded as success.
- Duplicate button presses: idempotency keys on every live trade.
- RPC outage: live screens show UNAVAILABLE, never stale balances as
  current.

## 9. What this build does NOT do

- No mainnet execution, no mainnet wallet, no real money.
- No wallet import, no seed phrases, no private-key display.
- No copy trading, no sniping, no other pairs (SOL/devUSDC only — the
  only verified devnet pool).
- No Mini App changes.

## 10. Verification

- Typecheck, build, `tests/live.test.ts` (encryption round-trip with no
  plaintext key in the DB, mainnet refusal by default, devnet-only
  gating, limits enforced, idempotency, paper/live separation, kill
  switch blocks trades, confirmation data correctness — all with mocked
  connection/swap, never hitting mainnet in tests).
- Live proof: ONE real devnet swap (0.05 devnet SOL → devUSDC) and one
  sell back, with both transaction signatures, before/after balances,
  and both trades visible in live trade history.
- Restart detached (`setsid nohup`), verify exactly ONE
  `node dist/index.js` process + startup log.
