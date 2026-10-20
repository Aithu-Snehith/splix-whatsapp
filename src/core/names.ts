/**
 * Resolve free-text person references ("me", "Ravi", "@9198...") to JIDs
 * using the group roster. Fuzzy: case-insensitive prefix/substring match
 * on alias and push-name.
 */
export interface Member {
  jid: string;
  name: string;
}

export class NameResolutionError extends Error {
  constructor(
    public ref: string,
    public candidates: Member[]
  ) {
    super(
      candidates.length === 0
        ? `I don't know who "${ref}" is in this group.`
        : `"${ref}" is ambiguous — could be ${candidates.map((c) => c.name).join(" or ")}.`
    );
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
// Matching key for person names. Falls back to the literal name (minus surrounding
// quotes) when it has no letters or digits — WhatsApp names like "." or "🙂" — which
// norm() would otherwise erase to "", leaving that member impossible to name.
const personKey = (s: string) =>
  norm(s) || s.trim().replace(/^["'`“”‘’]+(.+?)["'`“”‘’]+$/u, "$1").toLowerCase();

export function resolvePerson(
  ref: string,
  senderJid: string,
  members: Member[],
  mentionedJids: string[] = [],
  nicknames: { nickname: string; jid: string }[] = []
): string {
  const r = ref.trim();
  if (/^(me|i|myself|self)$/i.test(r)) return senderJid;

  // Raw phone / JID reference e.g. "@919876543210" or "919876543210@s.whatsapp.net"
  const digits = r.replace(/\D/g, "");
  if (digits.length >= 10) {
    const hit = members.find((m) => m.jid.split("@")[0].split(":")[0].endsWith(digits));
    if (hit) return hit.jid;
    const mentioned = mentionedJids.find((j) => j.split("@")[0].split(":")[0].endsWith(digits));
    if (mentioned) return mentioned;
  }

  const nr = personKey(r);
  if (!nr) throw new NameResolutionError(ref, []);
  const exact = members.filter((m) => personKey(m.name) === nr);
  if (exact.length === 1) return exact[0].jid;
  // learned nickname from past conversations
  const nick = nicknames.find((n) => personKey(n.nickname) === nr);
  if (nick && members.some((m) => m.jid === nick.jid)) return nick.jid;
  const prefix = members.filter((m) => personKey(m.name).startsWith(nr));
  if (prefix.length === 1) return prefix[0].jid;
  const sub = members.filter((m) => personKey(m.name).includes(nr));
  if (sub.length === 1) return sub[0].jid;
  // first-name style match: any word in the member name
  const word = members.filter((m) =>
    m.name.toLowerCase().split(/\s+/).some((w) => personKey(w) === nr || personKey(w).startsWith(nr))
  );
  if (word.length === 1) return word[0].jid;

  const candidates = [...new Set([...exact, ...prefix, ...sub, ...word])];
  throw new NameResolutionError(ref, candidates);
}

/** Resolve a group by name among the groups a user belongs to. */
export function resolveGroup(
  ref: string,
  groups: { jid: string; name: string }[]
): { jid: string; name: string } {
  const nr = norm(ref);
  const exact = groups.filter((g) => norm(g.name) === nr);
  if (exact.length === 1) return exact[0];
  const sub = groups.filter((g) => norm(g.name).includes(nr) || nr.includes(norm(g.name)));
  if (sub.length === 1) return sub[0];
  const candidates = [...new Set([...exact, ...sub])];
  throw new NameResolutionError(ref, candidates.map((g) => ({ jid: g.jid, name: g.name })));
}
