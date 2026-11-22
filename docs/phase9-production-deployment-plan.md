# Phase 9 — Production Deployment plan (Zeus Terminal)

Status: PLAN — written 2026-11-22. User said "let's proceed" 2026-11-22 02:39 EST.
Goal: the bot stops dying. It runs in the Muse VM today and instances
last ~1 hour before the runtime kills them; the 30-min watchdog restarts
it, so the bot spends real stretches offline and the agent cannot trade
during those gaps. Production = a small always-on server with systemd
(auto-restart, survives reboots), the SQLite database on a real disk,
and a public HTTPS address so the Phase 8 Mini App can open in Telegram.

## What moves to the server (nothing is rebuilt)

- The whole `~/workspace/wagmi` codebase, as-is (Node 22, `npm run build`).
- `data/zeus.db` — paper balance, positions, trade history, agent
  settings + activity, scanner settings, live devnet wallet + trades.
  Copied once at cutover; the VM copy becomes the backup.
- `.env` — secrets are copied to the server directly, never printed or
  pasted in chat. Contains `LIVE_WALLET_ENCRYPTION_KEY` (decrypts the
  live devnet wallet in the DB) and the bot token (see below).
- `bot.log` stays local to the server; systemd journal is the log.

## The one thing the user must supply: the REAL BotFather token

The Muse VM runs the bot with a credential SURROGATE — the egress proxy
swaps it for the real token only on requests to api.telegram.org. A
server outside Muse cannot use the surrogate; it needs the real token
in the env file. The user has it in his chat with @BotFather (from when
the bot was created). He supplies it via the Secure Vault flow; it is
never shown in chat and never written to any doc.

## Host options (list prices checked 2026-11-22, before tax)

Zeus is a small workload: one Node process, SQLite (no Postgres),
Telegram long polling + DexScreener/RPC calls. ~200 MB RAM. The hard
requirement is a PERSISTENT disk — SQLite must survive restarts and
deploys, so ephemeral filesystems (Render free tier, Railway without a
volume) are out unless a volume/disk is attached.

| Host | What it is | Cost | HTTPS domain for Mini App | Notes |
| --- | --- | --- | --- | --- |
| Oracle Cloud Always Free (RECOMMENDED — try first) | ARM VM, up to 2–4 OCPU / 12–24 GB, 200 GB disk, free forever | $0 | DuckDNS free subdomain + Caddy auto-TLS ($0) | Genuinely free. Catches: card needed for verification (~$1 hold, refunded); ARM capacity is often exhausted — getting an instance can take hours of retries; docs now say 2 OCPU/12 GB (was 4/24, enforcement murky) — either is far more than Zeus needs. |
| Google Cloud e2-micro free tier | 1 vCPU / 1 GB micro VM, US regions, always free | $0 | DuckDNS + Caddy ($0) | Backup $0 option if Oracle has no capacity. |
| DigitalOcean Basic Droplet 1 GiB | Small VPS, US region, 25 GB SSD | $6/mo fixed | DuckDNS + Caddy ($0) | Real disk, fixed bill, full control. Fallback if both free options fail. |
| Railway Hobby | Managed platform, usage-billed | $5/mo incl. $5 usage, then metered | Free `*.up.railway.app` with TLS | Easiest deploy, but usage billing can surprise; needs a volume for SQLite. |
| Render Starter 512 MB | Managed web service | $7/mo + persistent disk (~$0.25/GB/mo) | Free `*.onrender.com` with TLS | Fixed-ish bill, but disk is an add-on; free tier sleeps (not usable). |
| Hetzner CX23 (EU) | Small VPS, 2 vCPU / 4 GB | €5.99/mo | DuckDNS + Caddy ($0) | Cheapest per spec, but EU-only at that price; US plans cost far more. User is in New York. |

Recommendation: try Oracle Cloud Always Free first ($0). If it has no
capacity after a fair attempt, fall back to the DigitalOcean Droplet
($6/mo). The user creates the account and payment/verification method
(his account, his card — Oracle only holds ~$1 for verification);
I do everything on the server over SSH.

## GitHub repo (added 2026-11-22 — user asked)

The code is NOT in a git repo yet (checked: no `.git` in
`~/workspace/wagmi`). The `.gitignore` already keeps secrets and state
out (`.env`, `*.db`, `data/`, `node_modules/`, `dist/`, `*.log`), so a
push is safe: no token, no encryption key, no database, no balances.
Setup: connect the GitHub connector (OAuth, Muse GitHub App), create a
PRIVATE repo (suggested name `zeus-terminal`), first commit + push of
the code via the connector's snapshot-push flow, then the production
server deploys from the repo (`git pull` for updates). The repo is also
the code backup. The database still moves separately (copied file, not
in git) and the `.env` secrets are placed on the server directly.

## Deployment steps

1. User picks a host (above) and creates the account; I get SSH access.
2. Provision: Ubuntu, Node 22, git; copy code + `data/zeus.db` + `.env`.
3. Real BotFather token into `.env` via Secure Vault (never in chat).
4. systemd unit `zeus.service`: runs `node dist/index.js`, restarts on
   failure, starts on boot. `logrotate` for the log.
5. Mini App HTTPS: DuckDNS subdomain (free) + Caddy reverse proxy with
   automatic TLS to `127.0.0.1:8787`; set `MINIAPP_URL` to the public
   address; the Telegram menu button + `/miniapp` login links go live.
6. Cutover: stop the Muse-VM bot FIRST (single-instance guard — two
   bots polling the same token fight over updates), then start the
   production service.
7. Verify live: `/start` replies; agent cycles run (cycles_run
   increments); a paper buy/sell round trip works; Mini App opens in
   Telegram and logs in with a code; live devnet wallet + history
   intact; kill switch works.
8. Retire the 30-min HEARTBEAT watchdog (systemd replaces it) and
   update HEARTBEAT.md + MEMORY.md. Keep the VM copy of the code/DB as
   a rollback: if production fails, stop the service and restart the
   VM bot the old way.

## What does NOT change

- Paper trading stays paper; live stays devnet-only; mainnet still OFF
  and code-gated. No new trading approval is needed for this phase.
- No private keys or seed phrases are involved. The devnet wallet
  secret stays encrypted; only its encryption key moves (in `.env`).
- Copy trading and mainnet are still separate discussions, after
  Phase 9 is live.

## Cost

~$6/mo (DigitalOcean) + $0 for the domain/TLS. No other new cost.
The user pays the provider directly; I never see the card.
