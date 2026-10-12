import { createServer } from "node:http";
import { fmtMoney } from "../core/service.js";
import { describeActivityWithMeta, fmtDay } from "../core/activity.js";
import { config } from "../config.js";
import { AttachmentStore } from "../core/attachments.js";
import type { Ledger, EntryKind, EntryDetail } from "../core/ledger.js";

const SECURITY_HEADERS = {
  "cache-control": "no-store", // financial data — never cache
  "referrer-policy": "no-referrer", // don't leak the token via referrer
  "x-robots-tag": "noindex, nofollow",
} as const;

/**
 * Read-only web ledger. One page per group behind an unguessable token
 * (capability URL) — holding the link is the credential, mirroring the
 * WhatsApp-group trust boundary. All writes stay in chat.
 */
export function startWebServer(ledger: Ledger, store = new AttachmentStore(config.attachDir)): void {
  if (!config.webPort) return;
  const server = createServer((req, res) => {
    try {
      const m = (req.url ?? "").match(/^\/g\/([A-Za-z0-9_-]{16,})(?:\/([esa])\/(\d{1,12}))?\/?$/);
      const group = m ? ledger.groupByToken(m[1]) : undefined;
      const notFound = () => {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
      };
      if (!m || !group) return notFound();
      const token = m[1];
      if (!m[2]) return html(res, renderPage(ledger, group, token));
      const id = Number(m[3]);
      if (m[2] === "a") {
        const att = ledger.getAttachment(id);
        const bytes = att && att.groupJid === group.jid && !att.removed && att.file ? store.read(att.file) : undefined;
        if (!att || !bytes) return notFound();
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": att.mime ?? "application/octet-stream", "x-content-type-options": "nosniff" });
        res.end(bytes);
        return;
      }
      const kind: EntryKind = m[2] === "e" ? "expense" : "settlement";
      const entry = ledger.entryDetail(group.jid, kind, id);
      if (!entry) return notFound();
      return html(res, renderEntry(ledger, group, token, entry));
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

function html(res: import("node:http").ServerResponse, body: string) {
  res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Escape first, then turn WhatsApp *bold* into <b> — never the other way round. */
const waToHtml = (s: string) => esc(s).replace(/\*([^*\n]+)\*/g, "<b>$1</b>");

function renderPage(ledger: Ledger, group: { jid: string; name: string }, token: string): string {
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
      entry: ledger.entryDetail(group.jid, "expense", e.id),
    })),
    ...ledger.settlementHistory(group.jid, 50).map((s) => ({
      at: s.createdAt,
      html: `<span class="ico">🤝</span><span class="what">${name(s.fromJid)} paid ${name(s.toJid)} <span class="ref">s${s.id}</span></span><span class="amt">${fmtMoney(s.amountCents)}</span>`,
      entry: ledger.entryDetail(group.jid, "settlement", s.id),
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
          .map((a) => {
            const row = `<div class="row act"><span class="date">${fmtDate(a.at)}</span>${a.html}</div>`;
            return a.entry
              ? `<details id="${a.entry.kind === "expense" ? "e" : "s"}${a.entry.id}"><summary>${row.replace(/<\/div>$/, '<span class="chev" aria-hidden="true"></span></div>')}</summary>${renderDropdown(ledger, group, token, a.entry)}</details>`
              : row;
          })
          .join("");

  const changes = ledger.activityFor(group.jid, 50);
  const since = ledger.firstActivityAt();
  const changeRows =
    (changes.length === 0
      ? `<p class="empty">No changes recorded yet</p>`
      : changes
          .map((r) => {
            const row = `<div class="row act"><span class="what">${waToHtml(describeActivityWithMeta(r, (j) => ledger.displayName(j)))}</span></div>`;
            return r.kind && r.txId !== undefined
              ? `<a class="rowlink" href="/g/${token}/${r.kind === "expense" ? "e" : "s"}/${r.txId}">${row}</a>`
              : row;
          })
          .join("")) + (since ? `<p class="empty">Recorded since ${fmtDay(since)}.</p>` : "");

  return shell(`${esc(group.name)} — Splix`, `<header>
  <h1>${esc(group.name)} <small>· Splix ledger</small></h1>
  <div class="total">${fmtMoney(total)} total spend · read-only, live</div>
</header>
<section><h2>Balances</h2>${balanceRows}</section>
${plan.length ? `<section><h2>Simplest way to settle</h2>${planRows}</section>` : ""}
<section><h2>Activity</h2>${activityRows}</section>
<section><h2>Changes</h2>${changeRows}</section>
<footer>Add or fix entries in the WhatsApp group · refs (e5/s3) work in chat</footer>
`, {
    title: `📊 ${esc(group.name)} — group ledger`,
    description: "Live balances, who-pays-who, and every expense. Tap to view.",
  });
}

function shell(title: string, body: string, og?: { title: string; description: string }): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
${og ? `<meta property="og:title" content="${og.title}">
<meta property="og:description" content="${og.description}">
<meta property="og:site_name" content="Splix">
` : ""}<title>${title}</title>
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
  a.rowlink { color:inherit; text-decoration:none; display:block }
  a.rowlink:hover .what { text-decoration:underline }
  .banner { background:var(--red); color:#fff; border-radius:10px; padding:8px 12px; margin-bottom:16px; font-weight:600 }
  .photos { display:grid; grid-template-columns:repeat(auto-fill,minmax(96px,1fr)); gap:8px }
  .photos img { width:100%; aspect-ratio:1; object-fit:cover; border-radius:10px; border:1px solid var(--line) }
  .caption { color:var(--muted); font-size:.8rem }
  .back { color:var(--accent); text-decoration:none; font-size:.9rem }
  details { border-top:1px solid var(--line) }
  details:first-of-type { border-top:none }
  details > summary { list-style:none; cursor:pointer }
  details > summary::-webkit-details-marker { display:none }
  details > summary .row { border-top:none }
  details > summary { -webkit-tap-highlight-color:transparent; border-radius:10px; margin:0 -8px; padding:0 8px }
  details > summary .row { align-items:center }
  .chev { flex:none; width:28px; height:28px; border-radius:50%; background:var(--line);
          display:inline-flex; align-items:center; justify-content:center }
  .chev::before { content:""; width:7px; height:7px; border:solid var(--muted); border-width:0 2px 2px 0;
                  transform:translateY(-2px) rotate(45deg); transition:transform .15s }
  details[open] > summary { background:var(--line) }
  details[open] > summary .chev { background:var(--accent) }
  details[open] > summary .chev::before { border-color:var(--card); transform:translateY(2px) rotate(-135deg) }
  @media (hover:hover) { details > summary:hover .chev { background:var(--accent) } details > summary:hover .chev::before { border-color:var(--card) } }
  .drop { padding:2px 0 12px 14px; border-left:2px solid var(--line); margin:0 0 4px 4px }
  .drop h3 { font-size:.72rem; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); margin:10px 0 2px }
  .drop .row { padding:5px 0; font-size:.92rem }
  .drop .row:first-of-type { border-top:none }
  .dropfoot { color:var(--muted); font-size:.78rem; margin-top:10px }
  .dropfoot a { color:var(--accent); text-decoration:none }
</style></head><body><div class="wrap">
${body}
</div></body></html>`;
}

type Part = { title: string; html: string };

/** Shared by the entry page and the Activity dropdown so the two never disagree. */
function entryParts(ledger: Ledger, group: { jid: string; name: string }, token: string, entry: EntryDetail) {
  const name = (jid: string) => esc(ledger.displayName(jid));
  const tag = `${entry.kind === "expense" ? "e" : "s"}${entry.id}`;
  const rows = (items: [string, string][]) =>
    items.map(([l, r]) => `<div class="row"><span>${l}</span><span class="amt">${r}</span></div>`).join("");

  const history = ledger.activityForEntry(group.jid, entry.kind, entry.id);
  const added = history.find((r) => r.action === "add" || r.action === "settle");
  const atts = ledger.attachmentsFor(group.jid, entry.kind, entry.id);
  const notes = atts.filter((a) => a.type === "note");
  const photos = atts.filter((a) => a.type === "photo");

  const parts: Part[] = [];
  if (entry.kind === "expense") {
    const per = entry.splits[0]?.shareCents ?? 0;
    const equal = entry.splits.length > 1 && entry.splits.every((s) => Math.abs(s.shareCents - per) <= 1);
    parts.push({ title: "Paid by", html: rows(entry.payers.map((p) => [name(p.userJid), fmtMoney(p.paidCents)])) });
    parts.push({
      title: "Split",
      html: `${equal ? `<p class="empty">Split equally between ${entry.splits.length}</p>` : ""}${rows(entry.splits.map((s) => [name(s.userJid), fmtMoney(s.shareCents)]))}`,
    });
  } else if (entry.note) {
    parts.push({ title: "Note", html: `<p>${esc(entry.note)}</p>` });
  }
  if (notes.length)
    parts.push({
      title: "Notes",
      html: notes.map((n) => `<div class="row act"><span class="what">${esc(n.text ?? "")}</span><span class="date">${name(n.addedBy)} · ${fmtDay(n.addedAt)}</span></div>`).join(""),
    });
  if (photos.length)
    parts.push({
      title: "Photos",
      html: `<div class="photos">${photos
        .map((p) => {
          const src = `/g/${token}/a/${p.id}`;
          return `<a href="${src}"><img src="${src}" loading="lazy" alt="${esc(p.text ?? "photo")}"></a>${p.text ? `<div class="caption">${esc(p.text)}</div>` : ""}`;
        })
        .join("")}</div>`,
    });
  if (history.length)
    parts.push({
      title: "History",
      html: history.map((r) => `<div class="row act"><span class="what">${waToHtml(describeActivityWithMeta(r, (j) => ledger.displayName(j)))}</span></div>`).join(""),
    });

  const loggedBy = entry.kind === "expense" ? (added?.actorJid ?? entry.createdBy) : added?.actorJid;
  const via = added?.via === "dm" ? " (via DM)" : "";
  const footer = `${loggedBy ? `Logged by ${name(loggedBy)}${via} · ` : ""}fix it in chat: reply to the confirmation or use ${tag}`;
  return { tag, parts, footer };
}

/** The expanded body of an Activity row. */
function renderDropdown(ledger: Ledger, group: { jid: string; name: string }, token: string, entry: EntryDetail): string {
  const { tag, parts, footer } = entryParts(ledger, group, token, entry);
  return `<div class="drop">${parts.map((p) => `<h3>${p.title}</h3>${p.html}`).join("")}` +
    `<p class="dropfoot">${footer} · <a href="/g/${token}/${tag[0]}/${entry.id}">Full page →</a></p></div>`;
}

function renderEntry(ledger: Ledger, group: { jid: string; name: string }, token: string, entry: EntryDetail): string {
  const name = (jid: string) => esc(ledger.displayName(jid));
  const { tag, parts, footer } = entryParts(ledger, group, token, entry);
  const day = fmtDay(entry.createdAt);
  const head =
    entry.kind === "expense"
      ? `<h1>${esc(entry.description)} <small>· ${tag}</small></h1><div class="total">${fmtMoney(entry.amountCents)} · ${day}</div>`
      : `<h1>${name(entry.fromJid)} <span class="arrow">→</span> ${name(entry.toJid)} <small>· ${tag}</small></h1><div class="total">${fmtMoney(entry.amountCents)} · ${day}</div>`;

  return shell(
    `${tag} — ${esc(group.name)}`,
    `<header><a class="back" href="/g/${token}">← ${esc(group.name)}</a>${head}</header>` +
      (entry.deleted ? `<div class="banner">Deleted — no longer counted in balances</div>` : "") +
      parts.map((p) => `<section><h2>${p.title}</h2>${p.html}</section>`).join("") +
      `<footer>${footer}</footer>`
  );
}
