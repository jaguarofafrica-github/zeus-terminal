import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().optional().default(""),
  // Phase 4 — Developer Mode owner. Only this Telegram id can enable
  // Developer Mode. Default is the product owner (Goodnews).
  OWNER_TELEGRAM_ID: z.string().min(1).default("7092747764"),
  DATABASE_PATH: z.string().min(1).default("./data/zeus.db"),
  SOLANA_RPC_URL: z
    .string()
    .url()
    .default("https://api.mainnet-beta.solana.com"),
  LIVE_TRADING_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  // Phase 7 — Live Trading (devnet first). Mainnet stays code-gated OFF:
  // LIVE_NETWORK must be "devnet" in this build; anything else refuses
  // to boot. LIVE_DEVNET_ENABLED is the separate per-deployment switch
  // for devnet execution (default off); the owner also toggles it in
  // Telegram, and the engine checks the per-user flag too.
  LIVE_NETWORK: z.string().default("devnet"),
  LIVE_DEVNET_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  // Devnet RPC endpoint for live execution and balances. Never a mainnet
  // URL — the engine is devnet-only and the provider refuses other
  // networks; this URL is only used for devnet calls.
  LIVE_DEVNET_RPC_URL: z.string().url().default("https://api.devnet.solana.com"),
  // AES-256 key (64 hex chars) for the devnet wallet secret. Generated
  // once, kept in .env (gitignored), never logged or shown in Telegram.
  LIVE_WALLET_ENCRYPTION_KEY: z.string().optional().default(""),
  LOG_LEVEL: z.string().default("info"),
  // Phase 2 — Paper Trading defaults (configurable, virtual only)
  PAPER_DEFAULT_SOL: z.coerce.number().positive().default(10),
  PAPER_DEFAULT_USDT: z.coerce.number().positive().default(1000),
  // Simulated fee / slippage in basis points. 30 bps = 0.30%, 50 bps = 0.50%.
  PAPER_FEE_BPS: z.coerce.number().min(0).max(1000).default(30),
  PAPER_SLIPPAGE_BPS: z.coerce.number().min(0).max(5000).default(50),
  // Fallback SOL price (USD) used only if the live SOL price fetch fails.
  // Labelled as fallback wherever it is used.
  SOL_PRICE_USD_FALLBACK: z.coerce.number().positive().default(150),
  // Phase 8 — Telegram Mini App: local HTTP server for the app UI + API.
  // The app needs a public HTTPS URL to open inside Telegram (see
  // docs/phase8-mini-app-plan.md); MINIAPP_URL is that URL once hosting
  // is set up. Until then the server still runs locally for testing.
  MINIAPP_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v.toLowerCase() === "true"),
  MINIAPP_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  MINIAPP_URL: z.string().optional().default(""),
});

export type AppConfig = z.infer<typeof envSchema>;

/**
 * Parse and validate environment.
 * Safety gate: Live Trading MUST stay disabled until Phase 7.
 * If anyone sets LIVE_TRADING_ENABLED=true, fail fast — do not boot.
 * Phase 7 is devnet-only: LIVE_NETWORK must be "devnet" in this build;
 * mainnet refuses to boot until a later phase explicitly enables it.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const config = envSchema.parse(env);
  if (config.LIVE_TRADING_ENABLED) {
    throw new Error(
      "LIVE_TRADING_ENABLED=true is not allowed. " +
        "Live Trading stays disabled until the product owner explicitly approves Phase 7.",
    );
  }
  if (config.LIVE_NETWORK !== "devnet") {
    throw new Error(
      `LIVE_NETWORK=${config.LIVE_NETWORK} is not allowed in this build. ` +
        "Phase 7 is devnet-only; mainnet needs a separate explicit approval.",
    );
  }
  return config;
}
