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
  },
});
