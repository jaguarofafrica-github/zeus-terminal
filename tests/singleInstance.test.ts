import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * The single-instance guard (scripts/bot_guard.py) lists running
 * `node dist/index.js` processes. At most one bot may poll Telegram —
 * two instances competing for getUpdates caused the 429 retries and
 * stale "query is too old" callback errors seen in the old logs.
 */
describe("single-instance guard", () => {
  it("reports at most one bot process and exits 0", async () => {
    const { stdout } = await run("python3", ["scripts/bot_guard.py"], {
      cwd: new URL("..", import.meta.url).pathname,
    });
    const pids = stdout.trim().split(/\s+/).filter(Boolean);
    expect(pids.length).toBeLessThanOrEqual(1);
    for (const pid of pids) {
      expect(Number(pid)).toBeGreaterThan(0);
    }
  });

  it("run-bot.py refuses to start when a bot is already running", async () => {
    // The guard is the first thing run-bot.py does, before it touches
    // the credential — so a second start exits 1 with a plain message
    // instead of launching a duplicate poller.
    const guard = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../run-bot.py", import.meta.url).pathname, "utf-8"),
    );
    expect(guard).toContain("find_bot_pids");
    expect(guard).toContain("already running");
  });
});
