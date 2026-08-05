import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  type WASocket,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import pino from "pino";
import { config } from "../config.js";

export interface ConnectionCallbacks {
  onReady: (sock: WASocket) => void;
}

export async function startConnection(cb: ConnectionCallbacks): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const logger = pino({ level: process.env.SPLIX_LOG ?? "warn" });

  const sock = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false, // don't suppress the owner phone's notifications
    syncFullHistory: false,
    generateHighQualityLinkPreview: true, // web-ledger links render as tappable cards
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log("\nScan this QR with the bot's WhatsApp (Linked devices → Link a device):\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      console.log(`✅ Connected as ${sock.user?.id} (${sock.user?.name ?? "unnamed"})`);
      cb.onReady(sock);
    }
    if (connection === "close") {
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error("❌ Logged out. Delete the auth folder and re-scan the QR.");
        process.exit(1);
      }
      console.log(`Connection closed (code ${code}). Reconnecting…`);
      startConnection(cb).catch((e) => {
        console.error("Reconnect failed:", e);
        process.exit(1);
      });
    }
  });
}
