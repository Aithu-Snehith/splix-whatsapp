import { downloadMediaMessage, type WAMessage, type WASocket, type GroupMetadata } from "@whiskeysockets/baileys";
import type { ImageInput } from "../ai/parser.js";
import { Ledger } from "../core/ledger.js";
import { Service, helpText, reminderPostedLine, reminderFailedLine, type ExecContext, type ExecResult } from "../core/service.js";
import { groupNotes } from "../core/activity.js";
import { parseCommand, parseNote } from "../commands.js";
import { parseWithAI, looksRelevant, aiAvailable } from "../ai/parser.js";
import { runAgent, type AgentResult } from "../ai/agent.js";
import { makeAdapter } from "../ai/provider.js";
import type { Intent } from "../core/intents.js";
import { needsDraft, draftMessage, type Draft, type DraftReason } from "../core/draft.js";
import { resolvePerson, type Member } from "../core/names.js";
import { canonicalJid, isGroupJid, bareId } from "./jids.js";
import { config } from "../config.js";

const META_TTL_MS = 10 * 60 * 1000;
const CLARIFY_TTL_MS = 5 * 60 * 1000;
/** Drafts awaiting "yes" (spec: 10 minutes). */
const CONFIRM_TTL_MS = 10 * 60 * 1000;
/** Conversation ring buffer: how much recent chat the LLM sees. */
const CHAT_MAX_ENTRIES = 12;
const CHAT_TTL_MS = 30 * 60 * 1000;
const CHAT_ENTRY_CHARS = 300;

type TxRef = { kind: "expense" | "settlement"; id: number };
/**
 * A reply to a 📎/🗒️ message containing any of these words removes that
 * attachment — never the entry ("galat hai", "this photo is wrong").
 */
const REMOVE_RE = /\b(wrong|galat|tappu|remove|delete|undo|hatao)\b/i;

interface PendingClarify {
  intent: Intent;
  ref: string;
  candidates: Member[];
  at: number;
  /** The entry the original message replied to — the answer usually isn't a reply. */
  replyRef?: ExecContext["replyRef"];
  /** The write was held for a draft: the answer shows the draft, it never records. */
  draft?: { reason: DraftReason; image?: ImageInput };
}

/**
 * "yes" in a group without addressing the bot: only words that can't be
 * chatter. Looser ones (ok, sure, ha…) confirm only when addressed or in a DM.
 */
const YES_STRICT_RE = /^(yes|yeah|yep|yup|haan|confirm)[.! ]*$/;
const YES_LOOSE_RE = /^(ok|okay|ha|y|sure|go ahead|do it)[.! ]*$/;

/** Writes shown as a draft, held until the sender says yes / no / what to change. */
interface PendingDraft {
  drafts: Draft[];
  at: number;
  /** The entry the original message replied to — "yes" usually quotes nothing. */
  replyRef?: ExecContext["replyRef"];
  /** The message's own bill photo, kept on every entry "yes" records. */
  image?: ImageInput;
}

export class MessageHandler {
  private service: Service;
  private metaCache = new Map<string, { meta: GroupMetadata; at: number }>();
  /** Unanswered "who did you mean?" questions, keyed by chat|sender. */
  private pendingClarify = new Map<string, PendingClarify>();
  /** Drafted writes awaiting an explicit "yes", keyed by chat|sender. */
  private pendingConfirm = new Map<string, PendingDraft>();
  /** Recent user/bot exchanges per chat, rendered into the agent's prompt. */
  private recentChat = new Map<string, { who: string; text: string; at: number }[]>();
  /** LLM backend for the agent loop (null when no API key is configured). */
  private adapter = makeAdapter();
  /** Per-chat serialization: a chat's messages are handled strictly in order. */
  private chatQueues = new Map<string, Promise<void>>();
  /** Media download (injectable for tests). */
  private download: (msg: WAMessage) => Promise<Buffer>;

  constructor(
    private sock: WASocket,
    private ledger: Ledger,
    opts: { download?: (msg: WAMessage) => Promise<Buffer>; service?: Service } = {}
  ) {
    this.service = opts.service ?? new Service(ledger);
    this.download = opts.download ?? (async (m) => (await downloadMediaMessage(m, "buffer", {})) as Buffer);
  }

  /** All JIDs that identify the bot itself (PN + LID forms). */
  private botIds(): Set<string> {
    const ids = new Set<string>();
    const u = this.sock.user;
    if (u?.id) ids.add(bareId(u.id));
    if (u?.lid) ids.add(bareId(u.lid));
    return ids;
  }

  private async groupMeta(jid: string, force = false): Promise<GroupMetadata> {
    const hit = this.metaCache.get(jid);
    if (!force && hit && Date.now() - hit.at < META_TTL_MS) return hit.meta;
    const meta = await this.sock.groupMetadata(jid);
    if (process.env.SPLIX_DEBUG) {
      // The UNTOUCHED payload WhatsApp returns for this group — everything we
      // will ever know before members speak comes from exactly this.
      console.log(
        `[debug] raw WhatsApp group meta "${meta.subject}": ${JSON.stringify(meta.participants)}`
      );
    }
    this.metaCache.set(jid, { meta, at: Date.now() });
    // keep ledger roster in sync
    this.ledger.upsertGroup(jid, meta.subject);
    const memberJids: string[] = [];
    for (const p of meta.participants) {
      const mJid = canonicalJid(p.phoneNumber, p.id);
      if (this.botIds().has(bareId(mJid))) continue; // bot isn't a debtor
      memberJids.push(mJid);
      this.ledger.upsertUser(mJid, p.notify ?? p.name);
    }
    this.ledger.syncMembers(jid, memberJids);
    if (process.env.SPLIX_DEBUG) {
      const roster = this.ledger
        .rosterDetails(jid)
        .map((d) => {
          const phone = "+" + d.jid.split("@")[0].split(":")[0];
          return `${phone} push=${d.pushName ?? "∅"} alias=${d.alias ?? "∅"}`;
        })
        .join("  |  ");
      console.log(`[debug] roster "${meta.subject}": ${roster}`);
    }
    return meta;
  }

  invalidateGroup(jid: string) {
    this.metaCache.delete(jid);
  }

  /**
   * Re-read a group's roster now, so DM access follows membership the moment
   * someone is removed — not whenever the group next speaks. Never throws:
   * if the bot itself was removed the fetch fails and memberships stay as-is.
   */
  async refreshGroup(jid: string) {
    try {
      await this.groupMeta(jid, true);
    } catch (err) {
      console.error(`roster refresh failed for ${jid}:`, err);
    }
  }

  /**
   * Queue per chat: two quick messages in one group must not interleave
   * (the agent loop reads and writes the ledger mid-flight). Different chats
   * still run concurrently.
   */
  async onMessage(msg: WAMessage): Promise<void> {
    const key = msg.key.remoteJid ?? "global";
    const prev = this.chatQueues.get(key) ?? Promise.resolve();
    const run = prev.then(
      () => this.handleAndMirror(msg),
      () => this.handleAndMirror(msg)
    );
    // The stored tail must never reject, or the whole queue would stick.
    this.chatQueues.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  /**
   * Handle a message; if it was a DM, tell each affected group what the
   * sender changed. Rows are collected afterwards (by actor + via='dm'), so
   * every write path is covered: agent tool calls, "yes" confirmations and
   * clarify answers alike. One chat's messages run one at a time, so the
   * bookmark can't pick up another message's writes.
   */
  private async handleAndMirror(msg: WAMessage): Promise<void> {
    const chatJid = msg.key.remoteJid;
    const isDm = !!chatJid && !msg.key.fromMe && !isGroupJid(chatJid) &&
      chatJid !== "status@broadcast" && !chatJid.endsWith("@newsletter");
    const mark = isDm ? this.ledger.lastActivityId() : 0;
    try {
      await this.handleMessage(msg);
    } finally {
      if (isDm) {
        try {
          await this.mirrorDmChanges(chatJid!, canonicalJid(msg.key.remoteJidAlt, chatJid!), mark);
        } catch (err) {
          console.error("DM change mirroring failed:", err);
        }
      }
    }
  }

  private async mirrorDmChanges(chatJid: string, senderJid: string, mark: number) {
    const rows = this.ledger.activitySince(mark, senderJid, "dm");
    if (rows.length === 0) return;
    const nameOf = (j: string) => this.ledger.displayName(j);
    for (const note of groupNotes(rows, nameOf, nameOf(senderJid))) {
      try {
        const sent = await this.send(note.groupJid, note.text);
        if (note.anchor && sent?.key?.id)
          this.ledger.rememberMessageRef(sent.key.id, note.groupJid, note.anchor.kind, note.anchor.txId);
      } catch (err) {
        console.error(`DM change note to ${note.groupJid} failed:`, err);
        const name = this.ledger.groupsOf(senderJid).find((g) => g.jid === note.groupJid)?.name ?? "the group";
        try {
          await this.send(chatJid, `⚠️ Saved, but I couldn't tell *${name}* — am I still in it?`);
        } catch {
          /* the DM itself is unreachable — nothing more to do */
        }
      }
    }
  }

  private async handleMessage(msg: WAMessage): Promise<void> {
    if (!msg.message || msg.key.fromMe) return;
    const chatJid = msg.key.remoteJid;
    if (!chatJid || chatJid === "status@broadcast" || chatJid.endsWith("@newsletter")) return;

    // A photo without a caption still matters: it may be a reply that attaches it.
    const ownImage = msg.message.imageMessage ?? msg.message.ephemeralMessage?.message?.imageMessage;
    const text = extractText(msg) ?? (ownImage ? "" : undefined);
    if (text === undefined) return;

    const isGroup = isGroupJid(chatJid);
    const senderJid = isGroup
      ? canonicalJid(msg.key.participantAlt, msg.key.participant)
      : canonicalJid(msg.key.remoteJidAlt, chatJid);
    // LID → phone-number mapping from group metadata: mentions arrive as
    // @lid ids, but the ledger stores phone JIDs.
    const lidToPn = new Map<string, string>();
    if (isGroup) {
      const meta = this.metaCache.get(chatJid)?.meta ?? (await this.groupMeta(chatJid));
      for (const p of meta.participants) {
        if (p.id?.endsWith("@lid") && p.phoneNumber)
          lidToPn.set(bareId(p.id), canonicalJid(p.phoneNumber));
      }
    }
    const pushName = msg.pushName ?? undefined;
    if (process.env.SPLIX_DEBUG && pushName && this.ledger.pushNameOf(senderJid) !== pushName) {
      console.log(
        `[debug] learned push name: +${senderJid.split("@")[0].split(":")[0]} → "${pushName}"`
      );
    }
    this.ledger.upsertUser(senderJid, pushName);

    if (isGroup) await this.groupMeta(chatJid);

    const ctxInfo =
      msg.message.extendedTextMessage?.contextInfo ??
      msg.message.imageMessage?.contextInfo ??
      undefined;
    const mentionedJids = (ctxInfo?.mentionedJid ?? []).map(
      (j: string) => lidToPn.get(bareId(j)) ?? canonicalJid(j)
    );
    const bot = this.botIds();
    // Normalize mention text: translate @lid digits to phone digits (so they
    // match ledger members), then drop mentions of the bot itself entirely.
    let cleanText = text;
    for (const [lid, pn] of lidToPn) cleanText = cleanText.split("@" + lid).join("@" + bareId(pn));
    for (const b of bot) cleanText = cleanText.replace(new RegExp(`@${b}\\b[\\s,:]*`, "g"), "");
    cleanText = cleanText.trim();
    // If this is a reply to one of the bot's own messages, capture that message's
    // text so the LLM has the conversational context ("idhi tappu" → about what?),
    // and trace it to the exact ledger entry the replied-to confirmation anchors.
    const isReplyToBot = !!ctxInfo?.participant && bot.has(bareId(ctxInfo.participant));
    // In a DM, any quote is of this 1:1 chat, and message_refs only holds the
    // bot's own confirmations (looked up per chat) — so don't depend on
    // WhatsApp filling contextInfo.participant for DM quotes.
    const refHit =
      (isReplyToBot || !isGroup) && ctxInfo?.stanzaId ? this.ledger.lookupMessageRef(ctxInfo.stanzaId) : undefined;
    const ownHit = refHit && refHit.groupJid === chatJid ? refHit : undefined;
    // A 📎/🗒️ reply is about that attachment — never about the entry itself,
    // so "wrong" on it can't delete the expense.
    const attachmentRef =
      ownHit?.kind === "attachment"
        ? (() => {
            const a = this.ledger.getAttachment(ownHit.txId);
            return a ? { id: a.id, type: a.type, entry: { kind: a.kind, id: a.txId } as TxRef } : undefined;
          })()
        : undefined;
    const replyRef: TxRef | undefined =
      ownHit && ownHit.kind !== "attachment" ? { kind: ownHit.kind, id: ownHit.txId } : undefined;
    // A message_refs hit in a DM means the quote was the bot's own confirmation.
    // A 📎/🗒️ message's text ("📎 Photo added to *e12*.") is never shown to
    // the agent: it names the entry, and "wrong" there must not delete it.
    let quotedFromBot =
      ownHit?.kind !== "attachment" && (isReplyToBot || (!isGroup && !!replyRef))
        ? (ctxInfo?.quotedMessage?.conversation ??
          ctxInfo?.quotedMessage?.extendedTextMessage?.text ??
          undefined)
        : undefined;
    if (replyRef && quotedFromBot) {
      quotedFromBot += `\n[this message refers to ledger entry ${replyRef.kind === "expense" ? "e" : "s"}${replyRef.id}]`;
    }
    const wasAddressed =
      !isGroup ||
      (ctxInfo?.mentionedJid ?? []).some((j: string) => bot.has(bareId(j))) ||
      (ctxInfo?.participant ? bot.has(bareId(ctxInfo.participant)) : false) || // reply to bot
      new RegExp(`^@?${config.botName}\\b`, "i").test(text.trim());

    const cleanMentions = mentionedJids.filter((j) => !bot.has(bareId(j)));
    const execCtx: ExecContext = { chatJid, isGroup, senderJid, mentionedJids: cleanMentions, replyRef };

    // Is this an answer to a pending "who did you mean?" question?
    const pkey = `${chatJid}|${bareId(senderJid)}`;

    // Attachment paths: deterministic, never the LLM.
    // A note that merely mentions "wrong" ("note: amount was wrong") is still a note.
    if (attachmentRef && REMOVE_RE.test(cleanText) && !parseNote(cleanText)) {
      const result = await this.service.execute({ type: "remove_attachment", id: attachmentRef.id }, execCtx);
      if (result.reply) await this.send(chatJid, result.reply, msg);
      return;
    }
    const photoTarget = ownImage ? (replyRef ?? attachmentRef?.entry) : undefined;
    if (photoTarget) {
      const image = await this.downloadImage(msg, ctxInfo, chatJid);
      const result = image
        ? this.service.attachPhoto(photoTarget, Buffer.from(image.base64, "base64"), cleanText || undefined, execCtx)
        : { reply: "⚠️ Couldn't save that photo — try sending it again.", error: true };
      const sent = await this.send(chatJid, result.reply!, msg);
      if ("attachmentId" in result && result.attachmentId && sent?.key?.id)
        this.ledger.rememberMessageRef(sent.key.id, chatJid, "attachment", result.attachmentId);
      return;
    }
    // A note replying to a 📎/🗒️ message is about that message's entry.
    if (attachmentRef && parseNote(cleanText)) execCtx.replyRef = attachmentRef.entry;
    // Anything else replying to a 📎/🗒️ message ("incorrect", "mistake", a
    // question) never reaches the AI: it would see the entry the message names,
    // and a delete there is exactly what this path exists to prevent.
    else if (attachmentRef) {
      await this.send(chatJid, `Reply *wrong* to remove this ${attachmentRef.type}, or *note: …* to add a note.`, msg);
      return;
    }
    // A captionless photo that attaches to nothing is dropped, as before.
    if (!text) return;
    const pending = this.pendingClarify.get(pkey);
    if (pending && Date.now() - pending.at > CLARIFY_TTL_MS) this.pendingClarify.delete(pkey);
    else if (pending) {
      let answeredJid: string | undefined;
      try {
        answeredJid = resolvePerson(cleanText, senderJid, pending.candidates, cleanMentions);
      } catch {
        /* not an answer — treat as a normal message below */
      }
      if (answeredJid) {
        this.pendingClarify.delete(pkey);
        // Rerun in the original message's context: its reply anchor, not
        // this answer's (which usually quotes nothing).
        const rerunCtx = { ...execCtx, replyRef: pending.replyRef };
        // Learn the nickname where the request acts: this group, or — from a
        // DM — the group the pending request resolves to. Without it a DM
        // rerun fails on the same name and the conversation dead-ends.
        const target = isGroup
          ? { jid: chatJid, name: "" }
          : this.service.groupForIntent(pending.intent, rerunCtx);
        let learned: string | undefined;
        if (target) {
          try {
            this.ledger.learnNickname(target.jid, pending.ref, answeredJid);
            learned =
              `👍 Learned: "${pending.ref}" = ${this.ledger.displayName(answeredJid)}` +
              (isGroup ? "." : ` in *${target.name}*.`);
          } catch (err) {
            console.error("learnNickname failed:", err);
          }
        }
        let result: ExecResult;
        if (pending.draft) {
          // The clarify came first; the draft follows — still nothing written until "yes".
          // Recompute so a large amount keeps its warning line.
          const reason = needsDraft(pending.intent, { userText: "", hasImage: false, force: true }) ?? pending.draft.reason;
          const d = this.service.draft(pending.intent, rerunCtx, reason);
          if ("draft" in d) {
            // Drafts from the same turn (or left after a "yes" stopped here) wait alongside it.
            const prior = this.pendingConfirm.get(pkey);
            const keep = prior && Date.now() - prior.at <= CONFIRM_TTL_MS ? prior : undefined;
            const drafts = [...(keep?.drafts ?? []), d.draft];
            this.pendingConfirm.set(pkey, {
              drafts, at: Date.now(), replyRef: keep?.replyRef ?? pending.replyRef, image: keep?.image ?? pending.draft.image,
            });
            await this.send(chatJid, [learned, draftMessage(drafts)].filter(Boolean).join("\n"), msg);
            return;
          }
          result = d.result;
        } else {
          result = await this.service.execute(pending.intent, rerunCtx);
        }
        // Another unknown name: ask again, keeping the draft gate.
        if (result.clarify) {
          this.pendingClarify.set(pkey, {
            intent: pending.intent, ref: result.clarify.ref, candidates: result.clarify.candidates,
            at: Date.now(), replyRef: pending.replyRef, draft: pending.draft,
          });
        }
        const text = [learned, result.reply].filter(Boolean).join("\n") || `👍 Got it.`;
        const sent = await this.send(chatJid, text, msg);
        if (result.txRef && sent?.key?.id) {
          this.ledger.rememberMessageRef(sent.key.id, chatJid, result.txRef.kind, result.txRef.id);
        }
        return;
      }
    }

    // Is this the answer to a pending draft?
    let revising: PendingDraft | undefined;
    const confirmPending = this.pendingConfirm.get(pkey);
    if (confirmPending && Date.now() - confirmPending.at > CONFIRM_TTL_MS) this.pendingConfirm.delete(pkey);
    else if (confirmPending) {
      const answer = cleanText
        .trim()
        .replace(new RegExp(`^@?${config.botName}\\b[,:]?\\s*`, "i"), "")
        .trim()
        .toLowerCase();
      if (YES_STRICT_RE.test(answer) || (wasAddressed && YES_LOOSE_RE.test(answer))) {
        this.pendingConfirm.delete(pkey);
        await this.recordDrafts(confirmPending, execCtx, chatJid, pkey, msg);
        return;
      }
      if (/^(no|nah|nope|cancel|nahi|drop it)[.! ]*$/.test(answer)) {
        this.pendingConfirm.delete(pkey);
        await this.send(chatJid, "👍 Dropped — nothing recorded.", msg);
        return;
      }
      // Group chatter not meant for the bot (an unaddressed "ok" included)
      // leaves the draft alone; anything addressed is a correction — the
      // agent redrafts it below.
      if (!isGroup || wasAddressed) {
        this.pendingConfirm.delete(pkey);
        revising = confirmPending;
        // The correction usually quotes nothing: keep the entry the draft
        // replied to, so a redrafted edit still knows which entry it's about.
        execCtx.replyRef ??= revising.replyRef;
      }
    }

    // Mention-only mode (default): in groups, act only when explicitly addressed —
    // @mention, reply to the bot, or starting with its name. Deterministic, no guessing.
    if (isGroup && !wasAddressed && !config.autoCapture) return;

    // Bill photos: an image sent with an addressing caption, or an addressing
    // reply to an earlier image. Downloaded only when addressed (cost control).
    let image: ImageInput | undefined;
    if (wasAddressed) image = await this.downloadImage(msg, ctxInfo, chatJid);

    // Snapshot recent chat BEFORE recording this message, so the prompt's
    // history block excludes the message being handled.
    const recentChat = this.renderRecentChat(chatJid);
    this.recordChat(chatJid, this.ledger.displayName(senderJid), cleanText);

    // 👀 as soon as we hand the message to the LLM, so the sender knows it was picked up.
    let reacted = false;
    const parsed = await this.parse(cleanText, { chatJid, isGroup, senderJid, wasAddressed, quotedFromBot, recentChat, execCtx, revising }, image, async () => {
      if (isGroup) {
        reacted = true;
        await this.react(msg, "👀");
      }
    });
    // A revision that produced no new draft and no question (an unrelated
    // question, an LLM failure, no AI) leaves the original draft waiting —
    // with its original time, so it still expires 10 minutes after drafting.
    if (revising) {
      const a = "agent" in parsed ? parsed.agent : undefined;
      if (!a?.drafts?.length && !a?.clarify && !this.pendingConfirm.has(pkey)) this.pendingConfirm.set(pkey, revising);
    }
    if (process.env.SPLIX_DEBUG) {
      const roster = isGroup ? this.ledger.members(chatJid).map((m) => m.name) : [];
      console.log(
        `[debug] from=${this.ledger.displayName(senderJid)} ${isGroup ? "group" : "DM"} text=${JSON.stringify(text)}${cleanText !== text.trim() ? ` clean=${JSON.stringify(cleanText)}` : ""} addressed=${wasAddressed} ${"agent" in parsed ? `agent=${JSON.stringify(parsed.agent && { reply: parsed.agent.reply?.slice(0, 200), clarify: parsed.agent.clarify?.ref })}` : `intent=${JSON.stringify(parsed.intent)}`} members=${JSON.stringify(roster)}`
      );
    }

    // Agent path: the loop already executed everything; just deliver the outcome.
    if ("agent" in parsed) {
      const a = parsed.agent;
      if (!a || (!a.reply && !a.clarify && !a.drafts?.length)) {
        if (wasAddressed) {
          if (reacted) await this.react(msg, "");
          await this.send(chatJid, `🤷 Not sure what you meant — say "help" to see what I can do.`, msg);
        } else if (reacted) {
          await this.react(msg, "🤷");
        }
        return;
      }
      if (reacted) await this.react(msg, a.clarify || a.drafts?.length ? "🤔" : "✅");
      // A photo held for "yes": this message's own, or the revised draft's.
      const draftImage = (ownImage ? image : undefined) ?? revising?.image;
      if (a.clarify) {
        this.pendingClarify.set(pkey, {
          intent: a.clarify.intent,
          ref: a.clarify.ref,
          candidates: a.clarify.candidates,
          at: Date.now(),
          replyRef: execCtx.replyRef,
          draft: a.clarify.draftReason ? { reason: a.clarify.draftReason, image: draftImage } : undefined,
        });
      }
      // Held until "yes". Only this message's own photo is kept — or, for a
      // revision, the photo the original draft came with.
      if (a.drafts?.length) {
        this.pendingConfirm.set(pkey, {
          drafts: a.drafts, at: Date.now(), replyRef: execCtx.replyRef, image: draftImage,
        });
      }
      // The bill photo is kept on every entry it produced; the confirmation is the receipt.
      const photoNote = this.keepPhoto(ownImage ? image : undefined, a.txRefs ?? [], execCtx);
      const replyText = photoNote ? `${a.reply ?? ""}\n${photoNote}`.trim() : a.reply;
      const sent = await this.deliver(chatJid, replyText, a.toGroup, msg);
      if (a.txRef && sent?.key?.id) {
        this.ledger.rememberMessageRef(sent.key.id, chatJid, a.txRef.kind, a.txRef.id);
      }
      return;
    }

    const intent = parsed.intent;
    if (!intent || intent.type === "none") {
      if (wasAddressed) {
        // Addressed directly → never go silent.
        if (reacted) await this.react(msg, "");
        const fallback =
          (intent?.type === "none" && intent.reply) ||
          `🤷 Not sure what you meant — say "help" to see what I can do.`;
        await this.send(chatJid, fallback, msg);
      } else if (reacted) {
        // Considered it, decided it's not for me: leave a subtle trace instead of silence.
        await this.react(msg, "🤷");
      }
      return;
    }

    // Not straightforward → shown as a draft; nothing is written until "yes".
    const keptImage = ownImage ? image : undefined;
    const reason = needsDraft(intent, { userText: cleanText, hasImage: !!image });
    if (reason) {
      const d = this.service.draft(intent, execCtx, reason);
      if ("draft" in d) {
        this.pendingConfirm.set(pkey, { drafts: [d.draft], at: Date.now(), replyRef: execCtx.replyRef, image: keptImage });
        if (reacted) await this.react(msg, "🤔");
        await this.send(chatJid, draftMessage([d.draft]), msg);
        return;
      }
      // clarify / error / noop: handled exactly like an executed result
      return this.finishResult(d.result, intent, execCtx, chatJid, pkey, msg, reacted, { reason, image: keptImage });
    }

    const result = await this.service.execute(intent, execCtx);
    const photoNote = result.txRef ? this.keepPhoto(keptImage, [result.txRef], execCtx) : undefined;
    if (photoNote) result.reply = `${result.reply ?? ""}\n${photoNote}`.trim();
    return this.finishResult(result, intent, execCtx, chatJid, pkey, msg, reacted);
  }

  /** Deliver a single-intent result: react, stash a clarify, anchor the confirmation. */
  private async finishResult(
    result: ExecResult,
    intent: Intent,
    execCtx: ExecContext,
    chatJid: string,
    pkey: string,
    msg: WAMessage,
    reacted: boolean,
    /** Set when the result came from a draft preview: a clarify answer re-drafts. */
    draft?: PendingClarify["draft"]
  ) {
    if (process.env.SPLIX_DEBUG && result.reply) {
      console.log(`[debug] reply=${JSON.stringify(result.reply.slice(0, 120))}`);
    }
    if (reacted) await this.react(msg, result.clarify ? "🤔" : "✅");
    if (result.clarify) {
      this.pendingClarify.set(pkey, {
        intent,
        ref: result.clarify.ref,
        candidates: result.clarify.candidates,
        at: Date.now(),
        replyRef: execCtx.replyRef,
        draft,
      });
    }
    const sent = await this.deliver(chatJid, result.reply, result.toGroup, msg);
    // Anchor the confirmation to its ledger entry so future replies to it
    // target exactly that entry.
    if (result.txRef && sent?.key?.id) {
      this.ledger.rememberMessageRef(sent.key.id, chatJid, result.txRef.kind, result.txRef.id);
    }
    // 🗒️ replies anchor to the note, so "wrong" on them removes only the note.
    if (result.attachmentId && sent?.key?.id)
      this.ledger.rememberMessageRef(sent.key.id, chatJid, "attachment", result.attachmentId);
  }

  /** "yes": record every pending draft exactly as shown, one confirmation each. */
  private async recordDrafts(p: PendingDraft, execCtx: ExecContext, chatJid: string, pkey: string, msg: WAMessage) {
    const ctx = { ...execCtx, replyRef: p.replyRef };
    // "yes" agrees to the drafts as shown. Re-run every dry run first, against
    // the state they were all drafted on (before any of them writes): a roster
    // or nickname change since must not change what gets recorded invisibly.
    const fresh = p.drafts.map((d) => {
      const reason = needsDraft(d.intent, { userText: "", hasImage: false, force: true }) ?? "force";
      const r = this.service.draft(d.intent, ctx, reason);
      return "draft" in r ? r.draft : d; // a clarify / error is handled below, as before
    });
    for (const [i, d] of p.drafts.entries()) {
      if (fresh[i].text !== d.text) {
        // Would record something other than what was shown: show it again instead.
        const drafts = fresh.slice(i);
        this.pendingConfirm.set(pkey, { ...p, drafts, at: Date.now() });
        await this.send(chatJid, `Things changed since that draft — check again:\n${draftMessage(drafts)}`, msg);
        return;
      }
      const result = await this.service.execute(d.intent, ctx);
      if (result.clarify) {
        // The people changed since the draft was shown: the answer re-drafts it
        // for another "yes"; drafts not reached yet stay pending alongside.
        this.pendingClarify.set(pkey, {
          intent: d.intent, ref: result.clarify.ref, candidates: result.clarify.candidates, at: Date.now(), replyRef: p.replyRef,
          draft: { reason: "force", image: p.image },
        });
        const rest = fresh.slice(i + 1); // as they'd record now, so the re-shown list is accurate
        if (rest.length) this.pendingConfirm.set(pkey, { ...p, drafts: rest, at: Date.now() });
      }
      const photoNote = result.txRef ? this.keepPhoto(p.image, [result.txRef], ctx) : undefined;
      const text = [result.reply, photoNote].filter(Boolean).join("\n");
      const sent = text ? await this.send(chatJid, text, msg) : undefined;
      if (result.txRef && sent?.key?.id) this.ledger.rememberMessageRef(sent.key.id, chatJid, result.txRef.kind, result.txRef.id);
      if (result.clarify) return; // the rest waits on that answer
    }
  }

  /**
   * Keep the photo this message carried on every entry it wrote — its own
   * photo only; a quoted earlier one (e.g. an edit replying to the bill) would
   * just add a duplicate copy. Returns a suffix for the reply when it failed.
   */
  private keepPhoto(image: ImageInput | undefined, refs: TxRef[], ctx: ExecContext): string | undefined {
    if (!image || refs.length === 0) return undefined;
    const bytes = Buffer.from(image.base64, "base64");
    let failed = false;
    for (const r of refs) if (this.service.attachPhoto(r, bytes, undefined, ctx).error) failed = true;
    return failed ? "(photo not saved)" : undefined;
  }

  private async parse(
    text: string,
    ctx: {
      chatJid: string;
      isGroup: boolean;
      senderJid: string;
      wasAddressed: boolean;
      quotedFromBot?: string;
      recentChat?: string;
      execCtx: ExecContext;
      /** A correction to this pending draft: always the agent, always redrafted. */
      revising?: PendingDraft;
    },
    image?: ImageInput,
    onLlmStart?: () => Promise<void>
  ): Promise<{ intent?: Intent | null; agent?: AgentResult | null }> {
    const stripped = ctx.wasAddressed
      ? text.trim().replace(new RegExp(`^@?${config.botName}\\b[,:]?\\s*`, "i"), "").trim()
      : text.trim();

    // Text-only shortcuts don't apply when a photo is attached — the image is
    // the payload and only the LLM can read it. A revision is the same: only
    // the agent can apply "make it 750" to the pending draft.
    if (!image && !ctx.revising) {
      // 1. Deterministic commands always win
      const cmd = parseCommand(stripped);
      if (cmd) return { intent: cmd };
      const note = parseNote(stripped);
      if (note) return { intent: note };

      // 2. Trivial keywords, no LLM needed
      const lower = stripped.toLowerCase().replace(/[?!. ]+$/g, "");
      const quick: Record<string, Intent> = {
        undo: { type: "undo" },
        balance: { type: "balance" },
        balances: { type: "balance" },
        hisab: { type: "balance" },
        hisaab: { type: "balance" },
        history: { type: "history" },
        expenses: { type: "history" },
        changes: { type: "changes" },
        audit: { type: "changes" },
        help: { type: "help" },
        total: { type: "stats" },
        stats: { type: "stats" },
        dashboard: { type: "web_ledger" },
        ledger: { type: "web_ledger" },
      };
      if (quick[lower]) return { intent: quick[lower] };

      // 3. LLM parsing, gated by a cheap relevance filter in groups
      if (ctx.isGroup && !looksRelevant(stripped, ctx.wasAddressed)) return { intent: null };
    }
    // Without the agent a revision can't be applied; the caller restores the draft.
    if (ctx.revising && !(config.agentEnabled && this.adapter && aiAvailable())) return { intent: null };
    if (!aiAvailable()) {
      // No API key: only react when clearly addressed
      return {
        intent: ctx.wasAddressed
          ? { type: "none", reply: "I couldn't parse that. Try /help for the command syntax." }
          : null,
      };
    }

    const groups = ctx.isGroup ? [] : this.ledger.groupsOf(ctx.senderJid);
    // In DMs there's no chat roster — give the LLM the people from all the
    // sender's groups so "I paid manu 450" resolves to a person, not a description.
    const members = ctx.isGroup
      ? this.ledger.members(ctx.chatJid)
      : [...new Map(groups.flatMap((g) => this.ledger.members(g.jid)).map((m) => [m.jid, m])).values()];
    // Include learned nicknames so the LLM recognizes them instantly.
    const nicksByJid = new Map<string, string[]>();
    if (ctx.isGroup) {
      for (const n of this.ledger.nicknames(ctx.chatJid)) {
        nicksByJid.set(n.jid, [...(nicksByJid.get(n.jid) ?? []), n.nickname]);
      }
    }
    await onLlmStart?.();
    const promptCtx = {
      isGroup: ctx.isGroup,
      senderName: this.ledger.displayName(ctx.senderJid),
      memberNames: members.map((m) => {
        const aka = nicksByJid.get(m.jid);
        return aka?.length ? `${m.name} (aka ${aka.join(", ")})` : m.name;
      }),
      quotedFromBot: ctx.quotedFromBot,
      groupNames: groups.map((g) => g.name),
      wasAddressed: ctx.wasAddressed,
      recentChat: ctx.recentChat,
      pendingDraft: ctx.revising
        ? draftMessage(ctx.revising.drafts) + "\nIntents (JSON): " + JSON.stringify(ctx.revising.drafts.map((d) => d.intent))
        : undefined,
    };
    if (config.agentEnabled && this.adapter) {
      return {
        agent: await runAgent(stripped, promptCtx, ctx.execCtx, {
          adapter: this.adapter,
          service: this.service,
          ledger: this.ledger,
        }, image, ctx.revising ? { forceDraft: true, imageFloor: !!ctx.revising.image } : undefined),
      };
    }
    return { intent: await parseWithAI(stripped, promptCtx, image) };
  }

  /** Fetch the photo attached to this message, or the one it replies to. */
  private async downloadImage(
    msg: WAMessage,
    ctxInfo: { quotedMessage?: WAMessage["message"]; stanzaId?: string | null; participant?: string | null } | undefined,
    chatJid: string
  ): Promise<ImageInput | undefined> {
    try {
      const direct =
        msg.message?.imageMessage ?? msg.message?.ephemeralMessage?.message?.imageMessage;
      if (direct) {
        const buf = await this.download(msg);
        return { base64: buf.toString("base64"), mime: direct.mimetype ?? "image/jpeg" };
      }
      const quotedImg = ctxInfo?.quotedMessage?.imageMessage;
      if (quotedImg && ctxInfo?.stanzaId) {
        const wrapped = {
          key: {
            remoteJid: chatJid,
            id: ctxInfo.stanzaId,
            fromMe: false,
            participant: ctxInfo.participant ?? undefined,
          },
          message: ctxInfo.quotedMessage,
        } as WAMessage;
        const buf = await this.download(wrapped);
        return { base64: buf.toString("base64"), mime: quotedImg.mimetype ?? "image/jpeg" };
      }
    } catch (err) {
      console.error("image download failed:", err);
    }
    return undefined;
  }

  /**
   * Post to the other group FIRST, then tell the sender what actually
   * happened — a failed post (e.g. the bot was removed) must not leave a
   * "posted ✅" behind.
   */
  private async deliver(
    chatJid: string,
    reply: string | undefined,
    toGroup: { jid: string; name: string; text: string } | undefined,
    quoted: WAMessage
  ) {
    let text = reply;
    if (toGroup) {
      try {
        await this.send(toGroup.jid, toGroup.text);
      } catch (err) {
        console.error(`post to ${toGroup.jid} failed:`, err);
        const posted = reminderPostedLine(toGroup.name);
        if (text?.includes(posted)) text = text.replace(posted, reminderFailedLine(toGroup.name));
        else text = `${text ?? ""}${text ? "\n" : ""}${reminderFailedLine(toGroup.name)}`;
      }
    }
    return text ? this.send(chatJid, text, quoted) : undefined;
  }

  private async send(jid: string, text: string, quoted?: WAMessage) {
    this.recordChat(jid, config.botName, text);
    return this.sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
  }

  private recordChat(chatJid: string, who: string, text: string) {
    const arr = this.recentChat.get(chatJid) ?? [];
    arr.push({ who, text: text.slice(0, CHAT_ENTRY_CHARS), at: Date.now() });
    while (arr.length > CHAT_MAX_ENTRIES) arr.shift();
    this.recentChat.set(chatJid, arr);
  }

  /** Recent exchanges as a plain transcript block for the agent prompt. */
  private renderRecentChat(chatJid: string): string | undefined {
    const cutoff = Date.now() - CHAT_TTL_MS;
    const arr = (this.recentChat.get(chatJid) ?? []).filter((e) => e.at >= cutoff);
    if (arr.length === 0) return undefined;
    return arr.map((e) => `[${e.who}]: ${e.text}`).join("\n");
  }

  /** React to a message (empty string removes the reaction). Best-effort. */
  private async react(msg: WAMessage, emoji: string) {
    try {
      await this.sock.sendMessage(msg.key.remoteJid!, { react: { text: emoji, key: msg.key } });
    } catch {
      /* reactions are cosmetic — never fail the flow over one */
    }
  }

  /** Greet when the bot is added to a group. */
  async onAddedToGroup(jid: string) {
    await this.groupMeta(jid, true);
    await this.send(jid, helpText(true));
  }
}

function extractText(msg: WAMessage): string | undefined {
  const m = msg.message;
  if (!m) return undefined;
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.ephemeralMessage?.message?.conversation ??
    m.ephemeralMessage?.message?.extendedTextMessage?.text ??
    undefined
  );
}
