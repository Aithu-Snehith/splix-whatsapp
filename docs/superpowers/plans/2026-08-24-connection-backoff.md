# Connection Backoff & Terminal-Failure Handling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop the bot from retrying back-to-back forever after a disconnect — add backoff for retryable failures, and make unrecoverable failures (like a WhatsApp-side logout) stay down instead of restart-looping.

**Architecture:** Two independent, uncoordinated retry loops caused the incident: an in-process reconnect in `startConnection()` that recurses with zero delay, and systemd's `Restart=always` policy with no cap, which together produced 284 restarts in ~1.5 hours after WhatsApp force-removed the linked device. Fix both layers: (1) add exponential backoff with jitter to the in-process reconnect, extracted as a pure, unit-testable function; (2) give the unrecoverable `loggedOut` case a distinct process exit code and configure systemd to *not* restart on that code, so a dead session fails loudly (`systemctl status` shows `failed`) instead of spinning; (3) add a systemd-level restart-rate cap as defense-in-depth for any other repeated-crash scenario; (4) bring the systemd unit file into version control so this fix (and any future one) isn't invisible, server-only config.

**Tech Stack:** TypeScript (Node.js), `tsx` for running `.test.ts` files directly (existing project convention, no test framework installed), systemd unit file.

**Spec:** This plan is self-contained; there is no separate spec doc. Root cause and requirements are captured in the Goal/Architecture above and were confirmed against `journalctl -u splix.service` output and `src/wa/connection.ts` during a live incident on 2026-08-24 (WhatsApp sent `stream:error code=401 reason=device_removed` at 08:35:58 UTC; systemd's restart counter reached 284 before manual intervention).

## Global Constraints

- No new npm dependencies — the backoff math is a few lines; hand-roll it (matches this repo's existing style, e.g. `src/core/simplify.ts`).
- Tests follow the existing convention: plain `node:assert/strict` scripts named `*.test.ts`, run via `tsx`, wired into the `test` script in `package.json` (see `src/core/ledger.test.ts` for the pattern). No Jest/Vitest.
- `deploy.sh` does not touch systemd unit files today and this plan does not change that — applying `deploy/splix.service` to `/etc/systemd/system/splix.service` stays a manual, one-time step (documented in `DEPLOY.md`), not part of the automated pull-deploy flow.
- Exit code contract introduced by this plan: `1` = unexpected/retryable failure (systemd restarts as today), `2` = terminal failure requiring human action (systemd must NOT restart). This contract is enforced on the systemd side via `RestartPreventExitStatus=2`.

---

### Task 1: Extract and test the backoff calculation

**Files:**
- Create: `src/wa/backoff.ts`
- Test: `src/wa/backoff.test.ts`
- Modify: `package.json:7` (the `"test"` script)

**Interfaces:**
- Produces: `backoffDelayMs(attempt: number): number` — exported from `src/wa/backoff.ts`. `attempt` is a zero-based retry counter (0 = first retry after the initial connection). Returns a delay in milliseconds, exponential with a cap and jitter. Task 2 imports and calls this.

- [ ] **Step 1: Write the failing test**

```typescript
// src/wa/backoff.test.ts
/**
 * Unit tests for reconnect backoff math. Run: npm test
 */
import assert from "node:assert/strict";
import { backoffDelayMs } from "./backoff.js";

// attempt 0 stays near the 1s base (±20% jitter)
for (let i = 0; i < 30; i++) {
  const d = backoffDelayMs(0);
  assert.ok(d >= 800 && d <= 1200, `attempt 0 delay ${d}ms out of [800,1200]`);
}

// delay grows with attempt number
assert.ok(backoffDelayMs(3) > backoffDelayMs(0));
assert.ok(backoffDelayMs(5) > backoffDelayMs(3));

// large attempt counts stay capped at 30s (+20% jitter), never runaway
for (let i = 0; i < 30; i++) {
  const d = backoffDelayMs(20);
  assert.ok(d <= 36_000, `attempt 20 delay ${d}ms exceeded 30s cap + jitter`);
  assert.ok(d >= 24_000, `attempt 20 delay ${d}ms fell below 30s cap - jitter`);
}

// never negative, never zero for attempt 0
assert.ok(backoffDelayMs(0) > 0);

console.log("backoff.test.ts passed");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx src/wa/backoff.test.ts`
Expected: FAIL — `Cannot find module './backoff.js'` (file doesn't exist yet).

- [ ] **Step 3: Write minimal implementation**

```typescript
// src/wa/backoff.ts
/**
 * Exponential backoff with jitter for reconnect attempts. Kept as a pure
 * function so the delay math is testable without a live socket.
 */
const BASE_MS = 1_000;
const MAX_MS = 30_000;
const JITTER_RATIO = 0.2;

export function backoffDelayMs(attempt: number): number {
  const raw = Math.min(MAX_MS, BASE_MS * 2 ** Math.max(0, attempt));
  const jitter = raw * JITTER_RATIO * (Math.random() * 2 - 1);
  return Math.max(1, Math.round(raw + jitter));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx src/wa/backoff.test.ts`
Expected: PASS, prints `backoff.test.ts passed`.

- [ ] **Step 5: Wire into the `test` npm script**

Modify `package.json:7`:

```json
"test": "tsx src/core/ledger.test.ts && tsx src/ai/agent.test.ts && tsx src/wa/backoff.test.ts",
```

Run: `npm test`
Expected: all three test files pass in sequence.

- [ ] **Step 6: Commit**

```bash
git add src/wa/backoff.ts src/wa/backoff.test.ts package.json
git commit -m "Add exponential backoff with jitter for WA reconnects"
```

---

### Task 2: Wire backoff into the in-process reconnect path, and give terminal logout a distinct exit code

**Files:**
- Modify: `src/wa/connection.ts` (full file is 52 lines; the `connection.update` handler is lines 29–51)

**Interfaces:**
- Consumes: `backoffDelayMs(attempt: number): number` from Task 1 (`src/wa/backoff.ts`).
- Produces: `startConnection(cb: ConnectionCallbacks, attempt?: number): Promise<void>` — same exported name, now with an optional second parameter (defaults to `0`), so `src/index.ts:16` (`await startConnection({ onReady... })`) keeps working unchanged.

- [ ] **Step 1: Modify `src/wa/connection.ts`**

Replace the full file with:

```typescript
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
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

export async function startConnection(
  cb: ConnectionCallbacks,
  attempt = 0
): Promise<void> {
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
      attempt = 0; // reset backoff — this connection succeeded
      cb.onReady(sock);
    }
    if (connection === "close") {
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error("❌ Logged out. Delete the auth folder and re-scan the QR.");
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
```

- [ ] **Step 2: Type-check and build**

Run: `npm run build`
Expected: no TypeScript errors.

- [ ] **Step 3: Run the full test suite**

Run: `npm test`
Expected: all tests still pass (this task doesn't add new automated tests — `connection.ts` has no existing unit tests since it needs a live socket; see Task 5 for manual verification).

- [ ] **Step 4: Commit**

```bash
git add src/wa/connection.ts
git commit -m "Back off in-process reconnects; exit distinctly on terminal logout"
```

---

### Task 3: Track the systemd unit in git with restart-rate limiting, and stop restarting on terminal exit

**Files:**
- Create: `deploy/splix.service`
- Modify: `DEPLOY.md` (the "Layout on the server" table and the "Deploying changes" section)

**Interfaces:** None (infra config, not consumed by application code).

- [ ] **Step 1: Create `deploy/splix.service`**

```ini
[Unit]
Description=Splix WhatsApp expense-splitting bot
After=network-online.target
Wants=network-online.target
# Defense in depth: if the service fails to stay up 10 times within 5
# minutes for ANY reason, stop restarting and go to `failed` instead of
# looping forever. (Incident 2026-08-24: a dead WhatsApp session caused
# 284 restarts in ~1.5h before this existed.)
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=simple
WorkingDirectory=/opt/splix
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=5
# Exit code 2 = terminal failure (WhatsApp session logged out). Only a
# human re-pairing the device can fix this — don't restart-loop on it.
# See the EXIT_TERMINAL contract in src/wa/connection.ts.
RestartPreventExitStatus=2
Environment=NODE_ENV=production
# WhatsApp session + SQLite live in /opt/splix/data — backed up = everything
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

- [ ] **Step 2: Update `DEPLOY.md`**

In the "Layout on the server" table, change the `Service unit` row to:

```markdown
| Service unit | `/etc/systemd/system/splix.service` — tracked in this repo at `deploy/splix.service`; **not** auto-applied by `deploy.sh` (see below) |
```

Add a new subsection after "Deploying changes":

```markdown
### Updating the systemd unit

`deploy.sh` only pulls, builds, tests, and restarts the app — it does not
touch systemd config. If you change `deploy/splix.service`, apply it to the
server by hand after the code deploy lands:

\`\`\`bash
cp /opt/splix/deploy/splix.service /etc/systemd/system/splix.service
systemctl daemon-reload
systemctl restart splix.service
\`\`\`

The unit enforces two safety limits (added after the 2026-08-24 incident
where a dead WhatsApp session caused 284 restarts in ~1.5h):

- `StartLimitIntervalSec=300` / `StartLimitBurst=10` — caps restarts at 10
  per 5 minutes for any crash. Past that, `systemctl status splix` shows
  `failed` instead of restarting forever.
- `RestartPreventExitStatus=2` — the app exits with code `2` specifically
  when the WhatsApp session is logged out (unrecoverable without a human
  re-pairing the device). Systemd will not restart on that code; the unit
  goes straight to `failed`, which is the honest state to be in.
```

- [ ] **Step 3: Commit**

```bash
git add deploy/splix.service DEPLOY.md
git commit -m "Track systemd unit in git; cap restarts and stop looping on terminal logout"
```

*(Applying the unit file to the running server — `cp` + `daemon-reload` +
`restart` — is a manual server-side step, done once when this plan is
actually executed. It's out of scope for `deploy.sh` per the Global
Constraints above.)*

---

### Task 4: Manual verification on the server

**Files:** None — this is a runtime check, not a code change.

**Interfaces:** None.

- [ ] **Step 1: Verify the restart cap and terminal exit code together**

After Tasks 1–3 are deployed and `deploy/splix.service` has been applied
(Task 3, Step 2), deliberately reproduce a terminal logout in a way that
doesn't touch the real session:

```bash
# on the server, as root
cp -r /opt/splix/data/auth /opt/splix/data/auth.verify-backup
echo '{"invalid":"broken on purpose"}' > /opt/splix/data/auth/creds.json
systemctl restart splix.service
sleep 8
journalctl -u splix.service -n 15 --no-pager   # expect: "❌ Logged out..." then no further restart
systemctl status splix.service --no-pager      # expect: Active: failed (Result: exit-code), NOT "activating (auto-restart)"
```

Expected: the unit shows `failed`, not an active restart loop — confirms
`RestartPreventExitStatus=2` is working as configured.

- [ ] **Step 2: Restore the real session**

```bash
rm -rf /opt/splix/data/auth
mv /opt/splix/data/auth.verify-backup /opt/splix/data/auth
systemctl reset-failed splix.service
systemctl start splix.service
sleep 5
journalctl -u splix.service -n 5 --no-pager   # expect: "✅ Connected as ..."
```

- [ ] **Step 3: Confirm backoff logging on a transient close (optional, opportunistic)**

No deliberate repro needed — just watch `journalctl -u splix.service -f`
after this deploy the next time a normal (non-logout) disconnect happens,
and confirm the log line reads `Reconnecting in Ns…` with `N` increasing
across consecutive closes, instead of reconnecting instantly.

---

## Self-Review

**Spec coverage:**
- In-process back-to-back retries → Task 1 (backoff math) + Task 2 (wiring). ✅
- systemd back-to-back restarts on the terminal `loggedOut` case → Task 2 (`EXIT_TERMINAL`) + Task 3 (`RestartPreventExitStatus=2`). ✅
- systemd unbounded restarts for any other crash type → Task 3 (`StartLimitIntervalSec`/`StartLimitBurst`). ✅
- Unit file previously untracked / server-only config → Task 3 (`deploy/splix.service` + `DEPLOY.md`). ✅
- Confirming the fix actually behaves as intended → Task 4 (manual verification; `connection.ts` isn't unit-testable without a live socket, consistent with it having no existing tests today). ✅
- Alerting on downtime (raised in conversation, not yet decided) → explicitly **out of scope** for this plan. There's no existing notification channel in this codebase (checked `deploy.sh` for hooks — none). Recommend a separate, small follow-up once you pick a channel (e.g. a healthcheck ping, a second WhatsApp/Telegram number, email) rather than guessing one now.

**Placeholder scan:** No TBD/TODO markers; every step has literal code or literal commands.

**Type consistency:** `backoffDelayMs(attempt: number): number` in Task 1 matches the import and call in Task 2. `startConnection(cb, attempt = 0)` signature matches its two call sites in Task 2 (`src/index.ts` unaffected since `attempt` is optional).
