import { config } from "./config.js";
import { openDb } from "./core/db.js";
import { Ledger } from "./core/ledger.js";
import { MessageHandler } from "./wa/handler.js";
import { startConnection } from "./wa/connection.js";
import { aiAvailable } from "./ai/parser.js";
import { startWebServer } from "./web/server.js";
import { canonicalJid, bareId } from "./wa/jids.js";

const db = openDb(config.dbPath);
const ledger = new Ledger(db);
startWebServer(ledger);

console.log(`Splix starting — AI parsing: ${aiAvailable() ? `ON (${config.provider}: ${config.model})` : "OFF (commands only — set ANTHROPIC_API_KEY or OPENAI_API_KEY to enable)"}`);

await startConnection({
  onReady(sock) {
    const handler = new MessageHandler(sock, ledger);

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        try {
          await handler.onMessage(msg);
        } catch (err) {
          console.error("Message handling error:", err);
        }
      }
    });

    sock.ev.on("group-participants.update", async (ev) => {
      handler.invalidateGroup(ev.id);
      if (ev.action === "remove") await handler.refreshGroup(ev.id);
      const botBare = new Set(
        [sock.user?.id, sock.user?.lid].filter(Boolean).map((j) => bareId(j as string))
      );
      const botAdded =
        ev.action === "add" &&
        ev.participants.some((p) => {
          const pj = typeof p === "string" ? p : (p.phoneNumber ?? p.id);
          return botBare.has(bareId(canonicalJid(pj)));
        });
      if (botAdded) {
        try {
          await handler.onAddedToGroup(ev.id);
        } catch (err) {
          console.error("Greeting error:", err);
        }
      }
    });

    sock.ev.on("groups.update", (updates) => {
      for (const u of updates) if (u.id) handler.invalidateGroup(u.id);
    });

    // Passive name harvesting: WhatsApp occasionally pushes contact records
    // (push names) to linked sessions. Low yield on a fresh account, but free —
    // sometimes fills in a member's name before their first message.
    const harvestContacts = (contacts: { id?: string | null; notify?: string | null }[]) => {
      for (const c of contacts) {
        if (!c.id || !c.notify) continue;
        const jid = canonicalJid(c.id);
        if (!jid.endsWith("@s.whatsapp.net")) continue; // ledger keys on phone JIDs
        if (process.env.SPLIX_DEBUG) {
          console.log(`[debug] contact sync: +${bareId(jid)} → "${c.notify}"`);
        }
        ledger.upsertUser(jid, c.notify);
      }
    };
    sock.ev.on("contacts.upsert", harvestContacts);
    sock.ev.on("contacts.update", (us) => harvestContacts(us as { id?: string; notify?: string }[]));
  },
});
