import { createServer } from "node:http";
import type { Ledger } from "../core/ledger.js";
import { fmtMoney } from "../core/service.js";
import { describeActivityWithMeta, fmtDay } from "../core/activity.js";
import { config } from "../config.js";

/**
 * Read-only web ledger. One page per group behind an unguessable token
 * (capability URL) — holding the link is the credential, mirroring the
 * WhatsApp-group trust boundary. All writes stay in chat.
 */
export function startWebServer(ledger: Ledger): void {
  if (!config.webPort) return;
  const server = createServer((req, res) => {
    try {
      const m = (req.url ?? "").match(/^\/g\/([A-Za-z0-9_-]{16,})\/?$/);
      const group = m ? ledger.groupByToken(m[1]) : undefined;
      if (!group) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store", // financial data — never cache
        "referrer-policy": "no-referrer", // don't leak the token via referrer
        "x-robots-tag": "noindex, nofollow",
      });
      res.end(renderPage(ledger, group));
    } catch (err) {
      console.error("web ledger error:", err);
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Something went wrong");
    }
  });
  server.listen(config.webPort, "0.0.0.0", () => {
    console.log(`🌐 Web ledger on port ${config.webPort}`);
  });
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Escape first, then turn WhatsApp *bold* into <b> — never the other way round. */
const waToHtml = (s: string) => esc(s).replace(/\*([^*\n]+)\*/g, "<b>$1</b>");

function renderPage(ledger: Ledger, group: { jid: string; name: string }): string {
  const name = (jid: string) => esc(ledger.displayName(jid));
  const balances = [...ledger.balances(group.jid).entries()].filter(([, v]) => v !== 0);
  balances.sort((a, b) => b[1] - a[1]);
  const plan = ledger.settlementPlan(group.jid);
  const total = ledger.totalSpent(group.jid);
  const fmtDate = (ts: number) =>
    new Date(ts * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

  const activity = [
    ...ledger.history(group.jid, 50).map((e) => ({
      at: e.createdAt,
      html: `<span class="ico">💸</span><span class="what"><b>${esc(e.description)}</b> — paid by ${esc(ledger.payerNames(e.payers))} <span class="ref">e${e.id}</span></span><span class="amt">${fmtMoney(e.amountCents)}</span>`,
    })),
    ...ledger.settlementHistory(group.jid, 50).map((s) => ({
      at: s.createdAt,
      html: `<span class="ico">🤝</span><span class="what">${name(s.fromJid)} paid ${name(s.toJid)} <span class="ref">s${s.id}</span></span><span class="amt">${fmtMoney(s.amountCents)}</span>`,
    })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 50);

  const balanceRows =
    balances.length === 0
      ? `<p class="empty">✨ All settled up</p>`
      : balances
          .map(
            ([jid, v]) =>
              `<div class="row"><span>${name(jid)}</span><span class="${v > 0 ? "pos" : "neg"}">${v > 0 ? "gets back " : "owes "}${fmtMoney(v)}</span></div>`
          )
          .join("");

  const planRows = plan
    .map(
      (t) =>
        `<div class="row"><span>${name(t.from)} <span class="arrow">→</span> ${name(t.to)}</span><span class="amt">${fmtMoney(t.amountCents)}</span></div>`
    )
    .join("");

  const activityRows =
    activity.length === 0
      ? `<p class="empty">No activity yet</p>`
      : activity
          .map((a) => `<div class="row act"><span class="date">${fmtDate(a.at)}</span>${a.html}</div>`)
          .join("");

  const changes = ledger.activityFor(group.jid, 50);
  const since = ledger.firstActivityAt();
  const changeRows =
    (changes.length === 0
      ? `<p class="empty">No changes recorded yet</p>`
      : changes
          .map((r) => `<div class="row act"><span class="what">${waToHtml(describeActivityWithMeta(r, (j) => ledger.displayName(j)))}</span></div>`)
          .join("")) + (since ? `<p class="empty">Recorded since ${fmtDay(since)}.</p>` : "");

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta property="og:title" content="📊 ${esc(group.name)} — group ledger">
<meta property="og:description" content="Live balances, who-pays-who, and every expense. Tap to view.">
<meta property="og:site_name" content="Splix">
<title>${esc(group.name)} — Splix</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#16202a; --muted:#68737f; --line:#e6e9ed;
          --green:#0f8a4d; --red:#c2382e; --accent:#0b5cad; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#10151b; --card:#1a212a; --text:#e8edf2; --muted:#8b97a3; --line:#2a333d;
            --green:#3fca85; --red:#ff7a6e; --accent:#6ab2f2; }
  }
  * { box-sizing:border-box; margin:0 }
  body { background:var(--bg); color:var(--text);
         font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; padding:16px; }
  .wrap { max-width:640px; margin:0 auto }
  header { margin:8px 0 20px }
  h1 { font-size:1.35rem } h1 small { color:var(--muted); font-weight:400; font-size:.95rem }
  .total { color:var(--muted); margin-top:2px }
  section { background:var(--card); border:1px solid var(--line); border-radius:14px;
            padding:14px 16px; margin-bottom:16px; }
  h2 { font-size:.8rem; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); margin-bottom:10px }
  .row { display:flex; justify-content:space-between; gap:10px; padding:8px 0;
         border-top:1px solid var(--line); }
  .row:first-of-type { border-top:none }
  .pos { color:var(--green); font-weight:600 } .neg { color:var(--red); font-weight:600 }
  .amt { font-variant-numeric:tabular-nums; font-weight:600; white-space:nowrap }
  .arrow { color:var(--accent) }
  .act { align-items:baseline } .act .what { flex:1 }
  .date { color:var(--muted); font-size:.8rem; min-width:52px }
  .ico { margin-right:2px }
  .ref { color:var(--muted); font-size:.75rem }
  .empty { color:var(--muted); padding:6px 0 }
  footer { color:var(--muted); font-size:.8rem; text-align:center; margin:24px 0 8px }
</style></head><body><div class="wrap">
<header>
  <h1>${esc(group.name)} <small>· Splix ledger</small></h1>
  <div class="total">${fmtMoney(total)} total spend · read-only, live</div>
</header>
<section><h2>Balances</h2>${balanceRows}</section>
${plan.length ? `<section><h2>Simplest way to settle</h2>${planRows}</section>` : ""}
<section><h2>Activity</h2>${activityRows}</section>
<section><h2>Changes</h2>${changeRows}</section>
<footer>Add or fix entries in the WhatsApp group · refs (e5/s3) work in chat</footer>
</div></body></html>`;
}
