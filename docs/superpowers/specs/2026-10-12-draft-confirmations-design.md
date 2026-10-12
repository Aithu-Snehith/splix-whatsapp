# Draft confirmations for non-straightforward expenses — design

**Status:** approved in chat, 2026-10-12
**Related:** `2026-10-12-entry-details-and-attachments-design.md` (bill photo is
attached on confirm)

## Goal

When an expense or edit isn't straightforward — read from a photo, a total the
AI computed, item-wise or tax splits, uneven splits, ambiguous wording — the bot
shows the exact draft and records it only after the sender says yes. Simple
expenses keep recording instantly.

## Today

Only one write gate exists: amounts above `SPLIX_MAX_AMOUNT` (₹1,00,000) and
edits whose amount the user never typed return `needsConfirm` from
`executeTool` (`src/ai/tools.ts`). The handler stores the intent in
`pendingConfirm` (keyed chat + sender, 2-minute TTL); `yes` executes it with no
AI call, `no` drops it, anything else discards it. The agent loop stops
executing further tool calls once one needs confirmation.

## Decision: AI flag plus two code floors

The draft gate fires when **any** of these is true:

1. The AI sets `confirm: true` on `add_expense` or `edit_entry` (new boolean in
   both tool schemas). The prompt says when: bill photos, totals it computed,
   item-wise/tax/service allocations, uneven splits, anything it had to
   interpret. And to use it sparingly.
2. **Floor:** the message carried an image.
3. **Floor:** an amount in the intent (total or any payer amount) is not
   licensed by the sender's text — reuse `statedAmounts`/`license`, already used
   for edits.
4. The existing over-`SPLIX_MAX_AMOUNT` check (kept; now uses the draft format).

Floors exist because a model is least likely to ask exactly when it is
confidently wrong. The draft is always rendered by code from the resolved
intent, never written by the AI.

## The draft message

```
📝 Check this before I record it:
*Dinner* ₹2,412 · paid by Ravi
Split: Ravi ₹804 · Anu ₹804 · Sneh ₹804
_From the bill: ₹2,100 + 5% GST + ₹207 service_
Reply *yes* to record, *no* to drop, or tell me what to change.
```

- Names and amounts come from resolving the intent exactly as the write would —
  a new non-writing `Service.preview(intent, ctx)` that runs the same
  resolution (people, payers, split) and returns either the resolved draft, a
  clarify, or an error. If preview needs a clarify, the clarify runs first; the
  draft follows.
- The italic line is the intent's `breakdown`, shown only when present.
- Edits render before → after: `*e42* ₹2,400 → ₹2,000`.
- From a DM, the draft names the target group.

## Replies

Only the original sender's reply counts (existing chat + sender key).

- **yes** (existing word list) → execute the stored intents exactly; no AI call.
  Normal confirmation, message-ref anchor, DM 📝 group note, activity row.
- **no** → `👍 Dropped — nothing recorded.`
- **anything else** → sent to the AI with the pending draft(s) as context; the AI
  produces revised intent(s), which go through the gate again (normally
  producing a new draft). Replaces today's "forget it".
- TTL 10 minutes (was 2).

## Several expenses in one message

Drafted calls no longer stop the agent loop. Each drafted call returns a tool
result telling the AI "drafted; awaiting the user's yes — do not call again".
All drafts from the turn are shown in one reply and one **yes** records all of
them. Calls that didn't need a draft are recorded immediately as today. A
clarify still pauses the loop.

## Bill photo + attachments

The downloaded image is held with the pending draft and attached to the created
expense on **yes**; **no** or expiry discards it. Pending state is in memory, so a
restart drops pending drafts (the user simply re-sends).

## Scope

Agent path (`SPLIX_AGENT=1`, production). The legacy single-shot parser path
gets the two floors and the max-amount check only.

## Testing

- Floors: an image, or an untyped amount, forces a draft even without the flag.
- Flag: `confirm: true` drafts; absent flag with typed amounts records directly.
- yes / no / correction / expiry behave as above; the correction re-drafts.
- Multiple drafts in one turn; one yes records all; non-drafted calls in the
  same turn are recorded immediately.
- Draft text shows exactly what ends up in the ledger (compare after yes).
- Edit drafts show before → after.
- The AI's judgement on when to set the flag is not unit-tested; judged in use.
