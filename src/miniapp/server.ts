import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { validateInitData } from "./auth.js";
import {
  exchangeLoginCode,
  revokeSessions,
  validateSessionToken,
} from "./sessions.js";
import { handleMiniAppApi, type MiniAppApiDeps } from "./api.js";
import type { ZeusDatabase } from "../db/index.js";
import { logger } from "../utils/logger.js";

/**
 * Phase 8 — Telegram Mini App HTTP server.
 *
 * Serves the app UI (static files from ./web) and the JSON API under
 * /api/*. Listens on localhost only: Telegram reaches it once the bot
 * has a public HTTPS address (Phase 9 hosting); until then it is the
 * local test/preview server. A failure to bind never stops the bot —
 * the chat bot is the primary interface.
 */

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

export interface MiniAppServerDeps extends MiniAppApiDeps {
  db: ZeusDatabase;
  botToken: string;
  port: number;
  host?: string;
}

export class MiniAppServer {
  private deps: MiniAppServerDeps;
  private server = createServer((req, res) => {
    void this.handle(req, res).catch((err) => {
      logger.error({ err }, "Mini App request failed");
      this.sendJson(res, 500, { error: "Internal error." });
    });
  });

  constructor(deps: MiniAppServerDeps) {
    this.deps = deps;
  }

  start(): void {
    const host = this.deps.host ?? "127.0.0.1";
    this.server.once("error", (err) => {
      logger.warn(
        { err, port: this.deps.port },
        "Mini App server could not start — the Telegram bot keeps running",
      );
    });
    this.server.listen(this.deps.port, host, () => {
      logger.info(
        { host, port: this.deps.port },
        "Mini App server listening (localhost only until public hosting)",
      );
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Port the server is actually listening on (0 until started). */
  listeningPort(): number {
    const addr = this.server.address();
    return addr && typeof addr === "object" ? addr.port : 0;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error("Request body too large.");
      chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) return {};
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Request body must be a JSON object.");
    }
    return parsed as Record<string, unknown>;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;

    // Unauthenticated health check (hosting / watchdog use).
    if (path === "/api/health" && req.method === "GET") {
      this.sendJson(res, 200, { ok: true, app: "zeus-miniapp" });
      return;
    }

    // Session exchange: a bot-minted single-use login code becomes a
    // 24h session token. No auth needed — the code IS the credential.
    if (path === "/api/session" && req.method === "POST") {
      let body: Record<string, unknown> = {};
      try {
        body = await this.readJsonBody(req);
      } catch (e) {
        this.sendJson(res, 400, {
          error: e instanceof Error ? e.message : "Bad request body.",
        });
        return;
      }
      const code = body.code;
      const token =
        typeof code === "string" ? exchangeLoginCode(this.deps.db, code) : null;
      if (!token) {
        this.sendJson(res, 401, { error: "Invalid or expired login code." });
        return;
      }
      this.sendJson(res, 200, { sessionToken: token, expiresInSec: 86_400 });
      return;
    }

    // Logout: revoke all sessions for the authenticated user.
    if (path === "/api/logout" && req.method === "POST") {
      const authedId = this.authenticate(req);
      if (!authedId) {
        this.sendJson(res, 401, { error: "Not logged in." });
        return;
      }
      revokeSessions(this.deps.db, authedId);
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (path.startsWith("/api/")) {
      const authedId = this.authenticate(req);
      if (!authedId) {
        this.sendJson(res, 401, {
          error: "Not logged in. Open the Mini App from the bot to get a login link.",
        });
        return;
      }
      if (authedId !== this.deps.ownerTelegramId) {
        this.sendJson(res, 403, { error: "This Mini App is owner-only." });
        return;
      }
      if (req.method !== "GET" && req.method !== "POST") {
        this.sendJson(res, 405, { error: "Method not allowed." });
        return;
      }
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        try {
          body = await this.readJsonBody(req);
        } catch (e) {
          this.sendJson(res, 400, {
            error: e instanceof Error ? e.message : "Bad request body.",
          });
          return;
        }
      }
      const result = await handleMiniAppApi(
        this.deps,
        req.method,
        path,
        authedId,
        body,
        url.searchParams,
      );
      this.sendJson(res, result.status, result.body);
      return;
    }

    // Static UI. Only GET; anything else is a 405.
    if (req.method !== "GET") {
      this.sendJson(res, 405, { error: "Method not allowed." });
      return;
    }
    await this.serveStatic(path, res);
  }

  /**
   * Resolve the caller to a Telegram id, or null.
   *
   * Two paths, in order:
   * 1. A session token (x-zeus-session) minted from a bot login code —
   *    the path that works in this deployment, where the bot holds a
   *    credential surrogate instead of the real token.
   * 2. Telegram initData (x-telegram-init-data), validated against the
   *    bot token — works in deployments that hold the real token.
   */
  private authenticate(req: IncomingMessage): string | null {
    const session = req.headers["x-zeus-session"];
    if (typeof session === "string" && session.length > 0) {
      const id = validateSessionToken(this.deps.db, session);
      if (id) return id;
    }
    const initData = req.headers["x-telegram-init-data"];
    if (typeof initData === "string" && initData.length > 0) {
      const user = validateInitData(initData, this.deps.botToken);
      if (user) return user.id;
    }
    return null;
  }

  private async serveStatic(path: string, res: ServerResponse): Promise<void> {
    const webRoot = fileURLToPath(new URL("./web/", import.meta.url));
    const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
    const safe = normalize(join(webRoot, rel));
    if (!safe.startsWith(webRoot)) {
      this.sendJson(res, 403, { error: "Forbidden." });
      return;
    }
    // SPA fallback: unknown paths serve the app shell.
    let file = safe;
    try {
      await readFile(file);
    } catch {
      file = join(webRoot, "index.html");
    }
    const ext = extname(file);
    res.writeHead(200, {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
    });
    createReadStream(file).pipe(res);
  }
}
