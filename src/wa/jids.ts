import { jidNormalizedUser } from "@whiskeysockets/baileys";

/** Prefer the phone-number JID (@s.whatsapp.net) over LID when both are known. */
export function canonicalJid(...candidates: (string | null | undefined)[]): string {
  const defined = candidates.filter((c): c is string => !!c);
  const pn = defined.find((c) => c.endsWith("@s.whatsapp.net"));
  return jidNormalizedUser(pn ?? defined[0] ?? "");
}

export const isGroupJid = (jid: string) => jid.endsWith("@g.us");

export const bareId = (jid: string) => jid.split("@")[0].split(":")[0];
