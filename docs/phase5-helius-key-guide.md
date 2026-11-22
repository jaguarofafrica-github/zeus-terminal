# Phase 5 — Free Helius API key: draft guide (not yet sent to user)

Prepared 2026-11-21, after the Phase 5 provider decision was presented.
Use only if Goodnews picks the free Helius option (option B in
`phase5-wallet-tracking-plan.md`). Do not send unprompted — the decision
was presented 2026-11-21 17:13 UTC with "no rush, test Phase 4 first",
and no reply had arrived by 18:07 UTC.

## Steps for Goodnews (phone, ~2 minutes)

1. Open https://dashboard.helius.dev in a browser and sign up / sign in.
2. Create a project (Free plan — $0, 1M credits/month, 10 req/s RPC).
   No card is needed for the Free plan on the dashboard route.
3. Copy the API key shown for that project.
4. Do NOT paste the key in Telegram chat. Tell Bingo he's ready and
   Bingo will send the same secure entry used for the Telegram bot token.

## What Bingo does with the key

- Stores it the same secure way as the Telegram bot token (never in
  chat, never committed to git, never shown in diagnostics).
- Sets it as the Helius RPC endpoint for wallet polling only:
  `https://mainnet.helius-rpc.com/?api-key=<key>`
- Phase 5 stays tracking-only: no auto-trading, no copy trading,
  Live Trading stays OFF, no private keys or seed phrases.

## Do NOT use the agent/CLI signup route

`helius signup` (CLI) is a different, paid Agent-plan flow ($10 USDC
one-time). The dashboard route above is the free one for this project.

## Sources checked 2026-11-21

- Helius FAQ: "Sign up at dashboard.helius.dev and create a project —
  your API key is shown in the dashboard" —
  https://www.helius.dev/docs/faqs
- Helius docs getting started: sign up at dashboard.helius.dev, get
  API key, RPC endpoint `https://mainnet.helius-rpc.com/?api-key=<key>` —
  https://www.helius.dev/docs/llms.txt
- Free tier: $0, 1,000,000 credits/month, 10 req/s RPC —
  https://www.helius.dev/docs/api-reference/rpc/http/llms.txt
