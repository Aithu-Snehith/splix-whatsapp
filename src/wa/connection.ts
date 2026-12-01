import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  type WAVersion,
  type WASocket,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import pino from "pino";
import { config } from "../config.js";
import { backoffDelayMs } from "./backoff.js";

export interface ConnectionCallbacks {
  onReady: (sock: WASocket) => void;
}

/**
 * Exit code contract with the systemd unit (see deploy/splix.service):
 * 1 = unexpected/retryable failure, systemd restarts as usual.
 * 2 = terminal failure (session logged out) — systemd must NOT restart;
 *     the session can only be revived by a human re-pairing the device.
 */
const EXIT_RETRYABLE = 1;
const EXIT_TERMINAL = 2;

/**
 * WhatsApp rejects retired client versions with close code 405 on every
 * connect — indistinguishable from a dead session in the logs. Baileys'
 * bundled version goes stale within weeks (it caused a 405 loop on
 * 2026-12-01 with a healthy session), so ask WhatsApp Web for the current
 * one each connect. On failure Baileys returns its bundled default.
 */
async function waVersion(): Promise<WAVersion> {
  const { version, isLatest, error } = await fetchLatestWaWebVersion({});
  if (!isLatest) console.warn("Could not fetch latest WA Web version; using bundled", version, error ?? "");
  return version;
}

export async function startConnection(
  cb: ConnectionCallbacks,
  attempt = 0
): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const logger = pino({ level: process.env.SPLIX_LOG ?? "warn" });

  const sock = makeWASocket({
    auth: state,
    version: await waVersion(),
    logger,
    markOnlineOnConnect: false, // don't suppress the owner phone's notifications
    syncFullHistory: false,
    // Off deliberately. This flag makes Baileys UPLOAD the page's og:image as a
    // thumbnail, and the ledger page has no og:image — so `const [image] =
    // info.images` is undefined and Baileys' upload branch (unlike its fallback)
    // passes it straight to getStream, which does `item.url.toString()` and
    // throws. The whole preview was then dropped: every dashboard link since
    // d9ebcdf logged "url generation failed" and sent with NO card at all.
    // Off, Baileys takes its guarded path and the link previews properly from
    // og:title/og:description. Add an og:image to src/web/server.ts and this can
    // go back to true — see the precondition test in src/web/server.test.ts.
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on("creds.update", saveCreds);

  let pairingRequested = false;
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    // A qr event means WhatsApp is ready to link a new device. With a phone
    // number configured, link by 8-character code instead of QR (once per
    // socket — the qr event repeats as each QR expires).
    if (qr && config.pairPhone) {
      if (!pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(config.pairPhone);
          console.log(
            `\nPairing code: ${code.match(/.{1,4}/g)?.join("-") ?? code}\n` +
              "On the bot's phone: WhatsApp → Linked devices → Link a device → " +
              "Link with phone number instead → enter the code.\n"
          );
        } catch (e) {
          console.error("Pairing code request failed:", e);
        }
      }
    } else if (qr) {
      console.log("\nScan this QR with the bot's WhatsApp (Linked devices → Link a device):\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      console.log(`✅ Connected as ${sock.user?.id} (${sock.user?.name ?? "unnamed"})`);
      attempt = 0; // reset backoff — this connection succeeded
      cb.onReady(sock);
    }
    if (connection === "close") {
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error(
          "❌ Logged out — session unrecoverable. systemd will NOT auto-restart " +
            "(RestartPreventExitStatus=2). To recover: re-pair (DEPLOY.md § Linking " +
            "a WhatsApp number), then `systemctl reset-failed splix && systemctl start splix`."
        );
        process.exit(EXIT_TERMINAL);
      }
      const delay = backoffDelayMs(attempt);
      console.log(`Connection closed (code ${code}). Reconnecting in ${Math.round(delay / 1000)}s…`);
      setTimeout(() => {
        startConnection(cb, attempt + 1).catch((e) => {
          console.error("Reconnect failed:", e);
          process.exit(EXIT_RETRYABLE);
        });
      }, delay);
    }
  });
}
