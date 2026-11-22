/* Zeus Terminal Mini App — vanilla JS, no build step.
   Talks to the bot's own API (/api/*) with Telegram initData.
   Paper first: every buy/sell here is the same simulated paper trade
   as in chat. Live devnet buys need an on-screen confirm first. */
(function () {
  "use strict";

  var tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  var initData = tg ? tg.initData || "" : "";
  var screen = document.getElementById("screen");
  var statusLine = document.getElementById("statusLine");
  var toastEl = document.getElementById("toast");
  var tab = "portfolio";
  var state = { portfolio: null, scanner: null, token: null, agent: null, live: null };

  // Session token from a bot-minted login link (?auth= code, exchanged
  // once). Stored locally so the app stays logged in for 24h.
  var sessionToken = null;
  try { sessionToken = localStorage.getItem("zeus_session"); } catch (e) {}
  function setSession(token) {
    sessionToken = token;
    try { localStorage.setItem("zeus_session", token); } catch (e) {}
  }
  function clearSession() {
    sessionToken = null;
    try { localStorage.removeItem("zeus_session"); } catch (e) {}
  }

  if (tg) {
    tg.ready();
    tg.expand();
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function fmtUsd(n) {
    if (n == null || !isFinite(n)) return "—";
    return "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
  }
  function fmtSol(n) {
    if (n == null || !isFinite(n)) return "—";
    return Number(n).toLocaleString("en-US", { maximumFractionDigits: 4 }) + " SOL";
  }
  function fmtPct(n) {
    if (n == null || !isFinite(n)) return "—";
    return (n >= 0 ? "+" : "") + Number(n).toFixed(1) + "%";
  }
  function toast(msg, kind) {
    toastEl.textContent = msg;
    toastEl.className = "toast" + (kind ? " " + kind : "");
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(function () { toastEl.className = "toast hidden"; }, 5000);
  }
  function haptic(kind) {
    try { if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred(kind || "light"); } catch (e) {}
  }

  async function api(method, path, body) {
    var headers = { "content-type": "application/json" };
    if (sessionToken) headers["x-zeus-session"] = sessionToken;
    if (initData) headers["x-telegram-init-data"] = initData;
    var res = await fetch(path, {
      method: method,
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || ("Request failed (" + res.status + ")"));
    return data;
  }

  function showLogin() {
    statusLine.textContent = "Not logged in";
    var html = '<div class="card"><h2>⚡ ZEUS TERMINAL</h2><h3>📱 Log in to the Mini App</h3>'
      + '<p class="muted">This app opens with a one-time login link from the bot.</p>';
    if (tg) {
      html += '<button class="btn" id="loginBtn">Log in via Telegram</button>'
        + '<p class="muted small">Tapping it sends a login request to the bot — it replies in chat with a fresh login link. Tap that link to open the app logged in.</p>';
    } else {
      html += '<p>Open this app from Telegram: send /miniapp to @ZeusTerminalBot and tap the button.</p>';
    }
    html += "</div>";
    screen.innerHTML = html;
    var b = document.getElementById("loginBtn");
    if (b) b.onclick = function () {
      try { tg.sendData(JSON.stringify({ action: "miniapp-login" })); }
      catch (e) { toast("Could not send the login request.", "error"); }
    };
  }

  function row(label, value) {
    return '<div class="row"><span class="label">' + esc(label) + '</span><span class="value">' + value + '</span></div>';
  }
  function verdictBadge(v) {
    var cls = String(v || "").toLowerCase().replace(" ", "-");
    return '<span class="badge ' + esc(cls) + '">' + esc(v || "—") + '</span>';
  }

  /* ---------------- Portfolio ---------------- */
  async function renderPortfolio() {
    screen.innerHTML = '<div class="card">Loading portfolio…</div>';
    try {
      var p = await api("GET", "/api/portfolio");
      state.portfolio = p;
      var html = "";
      html += '<div class="card"><h2>💼 PAPER PORTFOLIO</h2>'
        + '<div class="big">' + fmtUsd(p.totalValueUsd) + '</div>'
        + row("Cash SOL", fmtSol(p.balance.sol) + (p.solPriceLive ? "" : " (SOL price fallback)") + "  •  " + fmtUsd(p.balance.sol * p.solPriceUsd))
        + row("Cash USDT", fmtUsd(p.balance.usdt))
        + row("Unrealised PnL", '<span class="' + (p.unrealisedPnlUsd >= 0 ? "pos" : "neg") + '">' + fmtUsd(p.unrealisedPnlUsd) + "</span>")
        + row("Realised PnL", '<span class="' + (p.realisedPnlUsd >= 0 ? "pos" : "neg") + '">' + fmtUsd(p.realisedPnlUsd) + "</span>")
        + '</div>';
      if (!p.positions.length) {
        html += '<div class="card muted">No open positions. Find one in the Scanner.</div>';
      }
      p.positions.forEach(function (pos) {
        var pnlCls = (pos.unrealisedPnlUsd || 0) >= 0 ? "pos" : "neg";
        html += '<div class="card"><h3>' + esc(pos.symbol) + '</h3>'
          + row("Quantity", Number(pos.quantity).toLocaleString())
          + row("Entry", fmtUsd(pos.avgEntryPriceUsd))
          + row("Now", fmtUsd(pos.currentPriceUsd))
          + row("Value", fmtUsd(pos.valueUsd))
          + row("PnL", '<span class="' + pnlCls + '">' + fmtUsd(pos.unrealisedPnlUsd) + " (" + fmtPct(pos.pnlPct) + ")</span>")
          + '<div class="chips">'
          + '<button class="chip" data-sell="' + pos.id + '" data-frac="25">Sell 25%</button>'
          + '<button class="chip" data-sell="' + pos.id + '" data-frac="50">Sell 50%</button>'
          + '<button class="chip" data-sell="' + pos.id + '" data-frac="100">Sell 100%</button>'
          + "</div></div>";
      });
      html += '<button class="btn secondary" id="refreshBtn">↻ Refresh</button>';
      screen.innerHTML = html;
      document.getElementById("refreshBtn").onclick = function () { render(); };
      screen.querySelectorAll("[data-sell]").forEach(function (b) {
        b.onclick = function () { confirmSell(Number(b.dataset.sell), Number(b.dataset.frac)); };
      });
    } catch (e) {
      screen.innerHTML = '<div class="card error">' + esc(e.message) + "</div>";
    }
  }

  async function confirmSell(positionId, frac) {
    var pos = (state.portfolio.positions || []).find(function (x) { return x.id === positionId; });
    if (!pos) return;
    screen.innerHTML = '<div class="card"><h2>SELL ' + esc(pos.symbol) + ' — ' + frac + '%</h2>'
      + '<p class="muted">Paper trade (simulated). Price is the live market price at execution; the receipt shows the exact fill.</p>'
      + row("Quantity", Number(pos.quantity).toLocaleString())
      + row("Selling", Number(pos.quantity * frac / 100).toLocaleString() + " (" + frac + "%)")
      + row("Current price", fmtUsd(pos.currentPriceUsd))
      + '<button class="btn" id="doSell">Confirm sell</button>'
      + '<button class="btn secondary" id="cancelSell">Back</button></div>';
    document.getElementById("cancelSell").onclick = function () { render(); };
    document.getElementById("doSell").onclick = async function () {
      try {
        var r = await api("POST", "/api/sell", { positionId: positionId, fractionPct: frac });
        haptic("medium");
        screen.innerHTML = '<div class="card"><h2>✅ SOLD ' + esc(r.symbol) + '</h2>'
          + row("Sold", Number(r.quantitySold).toLocaleString())
          + row("Exit price", fmtUsd(r.exitPriceUsd))
          + row("Realised PnL", '<span class="' + (r.realisedPnlUsd >= 0 ? "pos" : "neg") + '">' + fmtUsd(r.realisedPnlUsd) + "</span>")
          + row("Position", r.positionClosed ? "Closed" : "Still open")
          + '<button class="btn secondary" id="backBtn">Back to Portfolio</button></div>';
        document.getElementById("backBtn").onclick = function () { render(); };
      } catch (e) { toast(e.message, "error"); render(); }
    };
  }

  /* ---------------- Scanner + Token ---------------- */
  async function renderScanner(kind) {
    kind = kind || "new";
    screen.innerHTML = '<div class="card">Scanning ' + (kind === "trending" ? "Trending" : "New Pairs") + '…</div>';
    try {
      var s = await api("GET", "/api/scanner?kind=" + kind);
      state.scanner = s;
      var html = '<div class="card"><h2>🔎 SCANNER</h2>'
        + '<div class="chips">'
        + '<button class="chip' + (kind === "new" ? " selected" : "") + '" data-kind="new">New Pairs</button>'
        + '<button class="chip' + (kind === "trending" ? " selected" : "") + '" data-kind="trending">Trending</button>'
        + "</div>"
        + row("Chain", esc(s.filters.chain) + "  •  " + esc(s.filters.timeframe))
        + row("Passed filters", s.passed + " of " + s.totalCandidates + " found")
        + row("Source", esc(s.filters.source || "all"))
        + (s.fromCache ? '<div class="muted small">Cached list — tap Refresh in chat for a fresh scan.</div>' : "")
        + "</div>";
      if (!s.tokens.length) html += '<div class="card muted">No tokens passed your filters. Loosen them in Scanner Settings (chat bot).</div>';
      s.tokens.forEach(function (t) {
        html += '<div class="card token" data-mint="' + esc(t.mint) + '"><h3>' + esc(t.symbol) + ' <span class="muted">' + esc(t.name) + "</span></h3>"
          + row("Price", fmtUsd(t.priceUsd))
          + row("Market cap", fmtUsd(t.marketCapUsd))
          + row("Liquidity", fmtUsd(t.liquidityUsd))
          + row("24h volume", fmtUsd(t.volumeUsd24h))
          + row("Score", t.score + " / 100")
          + "</div>";
      });
      html += '<button class="btn secondary" id="refreshBtn">↻ Refresh</button>';
      screen.innerHTML = html;
      document.getElementById("refreshBtn").onclick = function () { render(); };
      screen.querySelectorAll("[data-kind]").forEach(function (b) {
        b.onclick = function () { renderScanner(b.dataset.kind); };
      });
      screen.querySelectorAll("[data-mint]").forEach(function (el) {
        el.onclick = function () { renderToken(el.dataset.mint); };
      });
    } catch (e) {
      screen.innerHTML = '<div class="card error">' + esc(e.message) + "</div>";
    }
  }

  async function renderToken(mint) {
    screen.innerHTML = '<div class="card">Loading token…</div>';
    try {
      var t = await api("GET", "/api/token?mint=" + encodeURIComponent(mint));
      state.token = t;
      var html = '<div class="card"><h2>' + esc(t.symbol) + " " + verdictBadge(t.verdict) + "</h2>"
        + '<div class="muted small">' + esc(t.name) + " • " + esc(t.chainId) + "</div>"
        + row("Price", fmtUsd(t.priceUsd))
        + row("Market cap", fmtUsd(t.marketCapUsd))
        + row("Liquidity", fmtUsd(t.liquidityUsd))
        + row("24h volume", fmtUsd(t.volumeUsd24h) + "  •  Buys " + (t.buys24h == null ? "—" : t.buys24h) + " / Sells " + (t.sells24h == null ? "—" : t.sells24h))
        + row("Score", (t.score == null ? "—" : t.score + " / 100"))
        + row("Mint authority", t.mintAuthority == null ? "UNKNOWN" : t.mintAuthority ? "ACTIVE — risky" : "Revoked ✓")
        + row("Freeze authority", t.freezeAuthority == null ? "UNKNOWN" : t.freezeAuthority ? "ACTIVE — risky" : "Revoked ✓")
        + row("Top-10 holders", t.top10HolderSharePct == null ? "UNKNOWN" : t.top10HolderSharePct.toFixed(1) + "%")
        + "</div>";
      if (t.warnings && t.warnings.length) {
        html += '<div class="card"><h3>⚠️ Warnings</h3>' + t.warnings.map(function (w) { return '<div class="warn small">• ' + esc(w) + "</div>"; }).join("") + "</div>";
      }
      if (t.chainId === "solana") {
        html += '<div class="card"><h3>🛒 BUY (Paper — simulated)</h3>'
          + '<div class="chips"><button class="chip selected" data-fund="sol">SOL</button><button class="chip" data-fund="usdt">USDT</button></div>'
          + '<input type="number" id="buyAmount" placeholder="Amount" step="any" min="0" value="0.1" />'
          + '<div class="chips">'
          + '<button class="chip" data-amt="0.1">0.1</button><button class="chip" data-amt="0.5">0.5</button>'
          + '<button class="chip" data-amt="1">1</button><button class="chip" data-amt="2">2</button>'
          + "</div>"
          + '<button class="btn" id="reviewBuy">Review buy</button>'
          + '<div class="muted small">Simulated fee ~0.30% + slippage. Paper trades never touch the chain.</div></div>';
      } else {
        html += '<div class="card muted">Paper trading is Solana-only for now — this ' + esc(t.chainId) + " token is scan-only.</div>";
      }
      html += '<button class="btn secondary" id="backBtn">← Back to Scanner</button>';
      screen.innerHTML = html;
      document.getElementById("backBtn").onclick = function () { renderScanner("new"); };
      var funding = "sol";
      screen.querySelectorAll("[data-fund]").forEach(function (b) {
        b.onclick = function () {
          funding = b.dataset.fund;
          screen.querySelectorAll("[data-fund]").forEach(function (x) { x.classList.toggle("selected", x === b); });
          document.getElementById("buyAmount").value = funding === "sol" ? "0.1" : "10";
        };
      });
      screen.querySelectorAll("[data-amt]").forEach(function (b) {
        b.onclick = function () { document.getElementById("buyAmount").value = b.dataset.amt; };
      });
      document.getElementById("reviewBuy").onclick = function () {
        var amount = Number(document.getElementById("buyAmount").value);
        if (!isFinite(amount) || amount <= 0) { toast("Enter a positive amount.", "error"); return; }
        confirmBuy(t, funding, amount);
      };
    } catch (e) {
      screen.innerHTML = '<div class="card error">' + esc(e.message) + "</div>";
    }
  }

  function confirmBuy(t, funding, amount) {
    var usd = funding === "sol" ? amount * (t.solPriceUsd || 0) : amount;
    var qty = t.priceUsd ? usd / t.priceUsd : null;
    screen.innerHTML = '<div class="card"><h2>CONFIRM BUY — ' + esc(t.symbol) + "</h2>"
      + row("Funding", funding === "sol" ? fmtSol(amount) : fmtUsd(amount))
      + row("Est. value", fmtUsd(usd) + (t.solPriceLive ? "" : " (SOL price fallback)"))
      + row("Est. quantity", qty == null ? "—" : Number(qty).toLocaleString())
      + row("Price", fmtUsd(t.priceUsd))
      + '<p class="muted small">Paper trade (simulated). Fee ~0.30% + slippage applied at execution. The receipt shows the exact fill.</p>'
      + '<button class="btn" id="doBuy">Confirm buy</button>'
      + '<button class="btn secondary" id="cancelBuy">Back</button></div>';
    document.getElementById("cancelBuy").onclick = function () { renderToken(t.mintAddress); };
    document.getElementById("doBuy").onclick = async function () {
      try {
        var r = await api("POST", "/api/buy", { mint: t.mintAddress, fundingCurrency: funding, fundingAmount: amount });
        haptic("medium");
        screen.innerHTML = '<div class="card"><h2>✅ BOUGHT ' + esc(r.symbol) + "</h2>"
          + row("Quantity", Number(r.quantity).toLocaleString())
          + row("Entry price", fmtUsd(r.entryPriceUsd))
          + row("Total cost", fmtUsd(r.totalCostUsd))
          + row("Fee", fmtUsd(r.feeUsd))
          + (r.duplicate ? '<div class="muted small">This was a repeat tap — the original trade was returned, not a second buy.</div>' : "")
          + '<button class="btn secondary" id="backBtn">Back to Portfolio</button></div>';
        document.getElementById("backBtn").onclick = function () { switchTab("portfolio"); };
      } catch (e) { toast(e.message, "error"); renderToken(t.mintAddress); }
    };
  }

  /* ---------------- Agent ---------------- */
  async function renderAgent() {
    screen.innerHTML = '<div class="card">Loading agent…</div>';
    try {
      var a = await api("GET", "/api/agent");
      state.agent = a;
      var s = a.settings, st = a.stats;
      var html = '<div class="card"><h2>🤖 AUTO TRADING — Paper</h2>'
        + row("Status", s.enabled ? '<span class="pos">● ON — scanning every 5 min</span>' : '<span class="muted">● OFF</span>')
        + row("Buy amount", fmtSol(s.buyAmountSol) + " per trade")
        + row("Min score", s.minScore + " (STRONG only)")
        + row("Max trades/day", s.maxTradesPerDay === 0 ? "Unlimited" : s.maxTradesPerDay)
        + row("Stop loss / Take profit", s.stopLossPct + "% / " + s.takeProfitPct + "%")
        + row("Trailing stop", s.trailingStopPct === 0 ? "off" : s.trailingStopPct + "%")
        + row("Cycle", "every 2 min  •  cooldown 1 min")
        + row("Trades today", st.tradesToday)
        + row("Agent buys (all time)", st.agentBuys)
        + row("Open agent positions", st.openAgentPositions)
        + row("Realised PnL", '<span class="' + (st.realisedPnlUsd >= 0 ? "pos" : "neg") + '">' + fmtUsd(st.realisedPnlUsd) + "</span>")
        + '<button class="btn" id="toggleAgent">' + (s.enabled ? "⏸ Turn agent OFF" : "▶ Turn agent ON") + "</button></div>";
      html += '<div class="card"><h3>⚙️ Settings</h3>'
        + '<label class="small muted">Buy amount (SOL)</label>'
        + '<select id="setAmount"><option>0.05</option><option>0.1</option><option>0.25</option><option>0.5</option></select>'
        + '<label class="small muted">Max trades/day (0 = Unlimited)</label>'
        + '<select id="setMax"><option value="0">Unlimited</option><option>5</option><option>10</option><option>20</option><option>50</option></select>'
        + '<label class="small muted">Min score</label>'
        + '<select id="setScore"><option>70</option><option>80</option><option>90</option><option>95</option></select>'
        + '<label class="small muted">Stop loss %</label>'
        + '<select id="setSl"><option>5</option><option>8</option><option>10</option><option>15</option></select>'
        + '<label class="small muted">Take profit %</label>'
        + '<select id="setTp"><option>10</option><option>15</option><option>25</option><option>50</option></select>'
        + '<label class="small muted">Trailing stop % (0 = off)</label>'
        + '<select id="setTrail"><option value="0">off</option><option>3</option><option>5</option><option>8</option></select>'
        + '<button class="btn secondary" id="saveAgent">Save settings</button></div>';
      if (a.recent && a.recent.length) {
        html += '<div class="card"><h3>📜 Recent activity</h3>' + a.recent.map(function (r) {
          return '<div class="row"><span class="label">' + esc(r.action) + (r.symbol ? " " + esc(r.symbol) : "") + '</span><span class="value small muted">' + esc(r.reason || "") + "</span></div>";
        }).join("") + "</div>";
      } else {
        html += '<div class="card muted">No agent activity yet.</div>';
      }
      html += '<button class="btn secondary" id="refreshBtn">↻ Refresh</button>';
      screen.innerHTML = html;
      document.getElementById("setAmount").value = String(s.buyAmountSol);
      document.getElementById("setMax").value = String(s.maxTradesPerDay);
      document.getElementById("setScore").value = String(s.minScore);
      document.getElementById("setSl").value = String(s.stopLossPct);
      document.getElementById("setTp").value = String(s.takeProfitPct);
      document.getElementById("setTrail").value = String(s.trailingStopPct);
      document.getElementById("toggleAgent").onclick = async function () {
        try {
          await api("POST", "/api/agent/toggle", { enabled: !s.enabled });
          toast(s.enabled ? "Agent turned OFF." : "Agent turned ON — Paper autopilot running.");
          render();
        } catch (e) { toast(e.message, "error"); }
      };
      document.getElementById("saveAgent").onclick = async function () {
        try {
          await api("POST", "/api/agent/settings", {
            buyAmountSol: Number(document.getElementById("setAmount").value),
            maxTradesPerDay: Number(document.getElementById("setMax").value),
            minScore: Number(document.getElementById("setScore").value),
            stopLossPct: Number(document.getElementById("setSl").value),
            takeProfitPct: Number(document.getElementById("setTp").value),
            trailingStopPct: Number(document.getElementById("setTrail").value),
          });
          toast("Agent settings saved.");
          render();
        } catch (e) { toast(e.message, "error"); }
      };
      document.getElementById("refreshBtn").onclick = function () { render(); };
    } catch (e) {
      screen.innerHTML = '<div class="card error">' + esc(e.message) + "</div>";
    }
  }

  /* ---------------- Live (devnet) ---------------- */
  async function renderLive() {
    screen.innerHTML = '<div class="card">Loading live…</div>';
    try {
      var l = await api("GET", "/api/live");
      state.live = l;
      var html = '<div class="card"><h2>🔴 LIVE TRADING — devnet test SOL</h2>'
        + row("Status", l.enabled ? '<span class="pos">● ENABLED</span>' : '<span class="muted">● Disabled</span>')
        + row("Wallet", l.wallet ? "<span class='small'>" + esc(l.wallet.publicAddress.slice(0, 8)) + "…" + esc(l.wallet.publicAddress.slice(-4)) + "</span>" : "No wallet yet")
        + row("SOL balance", fmtSol(l.balances ? l.balances.sol : null))
        + row("devUSDC balance", l.balances && l.balances.devUsdc != null ? Number(l.balances.devUsdc).toLocaleString() : "—")
        + "</div>";
      html += '<div class="card"><h3>🛒 Buy devUSDC (LIVE devnet)</h3>'
        + '<div class="chips"><button class="chip selected" data-sol="0.05">0.05 SOL</button><button class="chip" data-sol="0.1">0.1 SOL</button><button class="chip" data-sol="0.25">0.25 SOL</button></div>'
        + '<button class="btn danger" id="reviewLiveBuy">Review live buy</button>'
        + '<div class="muted small">Real devnet transaction, worthless test SOL. The confirm screen shows the exact quote before anything is sent.</div></div>';
      if (l.positions && l.positions.length) {
        l.positions.forEach(function (p) {
          html += '<div class="card"><h3>' + esc(p.symbol || "devUSDC") + "</h3>"
            + row("Quantity", Number(p.quantity).toLocaleString())
            + row("Entry", fmtUsd(p.avgEntryPriceUsd))
            + row("SOL paid", fmtSol(p.solPaidTotal))
            + '<button class="chip" data-live-sell="' + p.id + '">Sell 100%</button></div>';
        });
      } else {
        html += '<div class="card muted">No open live positions.</div>';
      }
      if (l.trades && l.trades.length) {
        html += '<div class="card"><h3>📜 Live history</h3>' + l.trades.slice(0, 10).map(function (t) {
          return '<div class="row"><span class="label">' + esc(t.side) + " " + esc(t.symbol || "") + '</span><span class="value small">' + fmtSol(t.solAmount) + "</span></div>";
        }).join("") + "</div>";
      }
      html += '<button class="btn secondary" id="refreshBtn">↻ Refresh</button>';
      screen.innerHTML = html;
      var solAmount = 0.05;
      screen.querySelectorAll("[data-sol]").forEach(function (b) {
        b.onclick = function () {
          solAmount = Number(b.dataset.sol);
          screen.querySelectorAll("[data-sol]").forEach(function (x) { x.classList.toggle("selected", x === b); });
        };
      });
      document.getElementById("reviewLiveBuy").onclick = async function () {
        try {
          var q = await api("GET", "/api/live/quote?sol=" + solAmount);
          confirmLiveBuy(solAmount, q);
        } catch (e) { toast(e.message, "error"); }
      };
      screen.querySelectorAll("[data-live-sell]").forEach(function (b) {
        b.onclick = function () { confirmLiveSell(Number(b.dataset.liveSell)); };
      });
      document.getElementById("refreshBtn").onclick = function () { render(); };
    } catch (e) {
      screen.innerHTML = '<div class="card error">' + esc(e.message) + "</div>";
    }
  }

  function confirmLiveBuy(solAmount, q) {
    screen.innerHTML = '<div class="card"><h2>🔴 CONFIRM LIVE BUY — devnet</h2>'
      + row("You pay", fmtSol(solAmount))
      + row("You receive (est.)", Number(q.estimatedDevUsdc).toLocaleString() + " devUSDC")
      + row("Minimum received", Number(q.minDevUsdc).toLocaleString() + " devUSDC")
      + row("Rate", Number(q.devUsdcPerSol).toFixed(4) + " devUSDC / SOL")
      + row("Trade fee", fmtSol(q.tradeFeeSol))
      + '<p class="warn small">This sends a REAL devnet transaction with test SOL. Mainnet is OFF.</p>'
      + '<button class="btn danger" id="doLiveBuy">Confirm live buy</button>'
      + '<button class="btn secondary" id="cancelLiveBuy">Back</button></div>';
    document.getElementById("cancelLiveBuy").onclick = function () { render(); };
    document.getElementById("doLiveBuy").onclick = async function () {
      try {
        var r = await api("POST", "/api/live/buy", { solAmount: solAmount, confirmed: true });
        haptic("medium");
        screen.innerHTML = '<div class="card"><h2>✅ LIVE BUY CONFIRMED</h2>'
          + row("Received", Number(r.devUsdcReceived).toLocaleString() + " devUSDC")
          + row("SOL spent", fmtSol(r.solSpent))
          + row("Tx", r.txSignature ? '<a href="https://solscan.io/tx/' + esc(r.txSignature) + '?cluster=devnet" target="_blank" rel="noopener">View on Solscan ↗</a>' : "—")
          + '<button class="btn secondary" id="backBtn">Back to Live</button></div>';
        document.getElementById("backBtn").onclick = function () { render(); };
      } catch (e) { toast(e.message, "error"); render(); }
    };
  }

  function confirmLiveSell(positionId) {
    screen.innerHTML = '<div class="card"><h2>🔴 CONFIRM LIVE SELL — devnet</h2>'
      + '<p class="muted">Sell 100% of this live position. Real devnet transaction.</p>'
      + '<button class="btn danger" id="doLiveSell">Confirm live sell</button>'
      + '<button class="btn secondary" id="cancelLiveSell">Back</button></div>';
    document.getElementById("cancelLiveSell").onclick = function () { render(); };
    document.getElementById("doLiveSell").onclick = async function () {
      try {
        var r = await api("POST", "/api/live/sell", { positionId: positionId, fractionPct: 100, confirmed: true });
        haptic("medium");
        screen.innerHTML = '<div class="card"><h2>✅ LIVE SELL CONFIRMED</h2>'
          + row("SOL received", fmtSol(r.solReceived))
          + row("Realised PnL", fmtUsd(r.realisedPnlUsd))
          + row("Tx", r.txSignature ? '<a href="https://solscan.io/tx/' + esc(r.txSignature) + '?cluster=devnet" target="_blank" rel="noopener">View on Solscan ↗</a>' : "—")
          + '<button class="btn secondary" id="backBtn">Back to Live</button></div>';
        document.getElementById("backBtn").onclick = function () { render(); };
      } catch (e) { toast(e.message, "error"); render(); }
    };
  }

  /* ---------------- More ---------------- */
  async function renderMore() {
    var html = '<div class="card"><h2>⚙️ MORE</h2>'
      + '<p class="muted small">Deep settings (Trading Settings, Scanner Settings, risk rules, wallet tracking) still live in the chat bot — this app covers the daily screens. More settings move here as the app grows.</p>'
      + '<button class="btn" id="openBot">Open @ZeusTerminalBot in chat</button>'
      + '<button class="btn secondary" id="logoutBtn">Log out of this app</button>'
      + '<button class="btn secondary" id="refreshStatus">↻ Check connection</button></div>'
      + '<div class="card"><h3>About</h3>'
      + row("App", "Zeus Terminal Mini App")
      + row("Paper", "Simulated — never touches the chain")
      + row("Live", "Devnet only — mainnet OFF")
      + "</div>";
    screen.innerHTML = html;
    document.getElementById("openBot").onclick = function () {
      if (tg) tg.openTelegramLink("https://t.me/ZeusTerminalBot");
      else window.open("https://t.me/ZeusTerminalBot", "_blank");
    };
    document.getElementById("logoutBtn").onclick = async function () {
      try { await api("POST", "/api/logout", {}); } catch (e) {}
      clearSession();
      showLogin();
    };
    document.getElementById("refreshStatus").onclick = async function () {
      try {
        var s = await api("GET", "/api/status");
        var p = await api("GET", "/api/portfolio");
        statusLine.textContent = "Paper " + fmtUsd(p.totalValueUsd) + " • " + s.paper.openPositions + " open • Agent " + (s.agent.enabled ? "ON" : "OFF") + " • Live " + (s.live.enabled ? "ON" : "OFF");
        toast("Connected.");
      } catch (e) { toast(e.message, "error"); }
    };
  }

  /* ---------------- Router ---------------- */
  function render() {
    if (tab === "portfolio") renderPortfolio();
    else if (tab === "scanner") renderScanner("new");
    else if (tab === "agent") renderAgent();
    else if (tab === "live") renderLive();
    else renderMore();
  }

  function switchTab(next) {
    tab = next;
    document.querySelectorAll(".tab").forEach(function (b) {
      b.classList.toggle("active", b.dataset.tab === next);
    });
    render();
  }

  document.querySelectorAll(".tab").forEach(function (b) {
    b.onclick = function () { switchTab(b.dataset.tab); };
  });

  (async function init() {
    // A login link (?auth= code) is exchanged once for a session token,
    // then removed from the URL so it cannot be reused or shared.
    var code = new URLSearchParams(location.search).get("auth");
    if (code) {
      try {
        var ex = await fetch("/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: code }),
        });
        var exData = await ex.json().catch(function () { return {}; });
        if (ex.ok && exData.sessionToken) {
          setSession(exData.sessionToken);
          history.replaceState(null, "", location.pathname);
        } else {
          toast("That login link expired — ask the bot for a fresh one.", "error");
        }
      } catch (e) { toast(e.message, "error"); }
    }
    try {
      var s = await api("GET", "/api/status");
      var p = await api("GET", "/api/portfolio");
      statusLine.textContent = "Paper " + fmtUsd(p.totalValueUsd) + " • " + s.paper.openPositions + " open • Agent " + (s.agent.enabled ? "ON" : "OFF") + " • Live " + (s.live.enabled ? "ON" : "OFF");
      render();
    } catch (e) {
      showLogin();
    }
  })();
})();
