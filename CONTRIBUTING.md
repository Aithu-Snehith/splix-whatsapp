# Contributing to Splix

Thanks for wanting to help. This is a small codebase (~6k lines of TypeScript)
with a deliberately narrow set of rules — read them once and you'll be fine.

## First, the thing that makes this repo unusual

**A live instance of this code holds real people's money records.** Real
friend groups settle real rupees against the ledger it keeps, there is no
staging environment, and `main` is what gets deployed. That doesn't make the
project precious — it just means a few things are non-negotiable, and they're
all listed below.

Work from a **fork and a pull request**. Please don't push to `main`.

## Getting set up

You need Node 20+. You do **not** need a WhatsApp number or an API key to
work on the core:

```bash
npm install
npm test        # ledger, split math, name resolution, agent loop, web ledger
```

The suite runs against an in-memory SQLite DB with a scripted mock LLM
adapter. No network, no credentials, a couple of seconds. If you're changing
anything in `core/` or `ai/`, this is your feedback loop.

To run the actual bot you'll need a spare WhatsApp number and a provider key —
see [README.md](README.md#setup-10-minutes). Use your own `.env` and your own
`./data/`; never copy a `data/auth` session between machines.

## The rules that matter

**1. Money is integer paise. Always.**
`ledger.ts` and `simplify.ts` store and compute in integer paise, and splits
are reconciled with largest-remainder rounding so they sum *exactly* to the
total. Never let a float into the money path — not "just for display", not
"just this once". If you find one, that's a bug worth reporting.

**2. `core/` must not know about WhatsApp.**
`core/` is transport-agnostic: it speaks `Intent` in and formatted replies
out. `wa/` is a thin adapter over Baileys. If you're tempted to import
something from `wa/` into `core/`, the abstraction needs a different shape —
say so in the PR rather than reaching across.

**3. Schema changes need a migration story.**
`core/db.ts` runs against a database with live data in it. A change that
requires an existing DB to be recreated is not mergeable as-is. Describe the
upgrade path in your PR.

**4. Don't loosen the safety brakes without saying so.**
`ai/tools.ts` refuses to write amounts above `SPLIX_MAX_AMOUNT` or amounts
that appear nowhere in the user's message, and stops to ask for an explicit
`yes` instead. Model free text is stripped of URLs before it goes back to
WhatsApp. These exist because an LLM confidently inventing ₹4,000 into
someone's ledger is the worst thing this app can do. Changes here get read
closely.

**5. Tests come with the change.**
`npm test` must pass. New behaviour in `core/` or `ai/` should arrive with
coverage — the existing test files are good models, especially
`ledger.test.ts` for money math and `agent.test.ts` for tool-loop behaviour.

## Sending a PR

- One concern per PR. Small and reviewable beats complete and sprawling.
- Say what you changed and *why*, and how you convinced yourself it's right.
- Run `npm run build` and `npm test` before you push — both must pass. There's
  no CI yet, so this one is on the honour system.
- Match the surrounding style. There's no linter — just read the neighbours.

## Good places to start

- Anything in the README's **Roadmap ideas**.
- A Telegram adapter — the `core/`-is-transport-agnostic design exists
  precisely so this is possible without touching the ledger.
- Test coverage for `wa/handler.ts`, which is the thinnest-tested area.
- Bug reports from actually using it. Genuinely useful.

## Reporting something security-relevant

Don't open a public issue. Email the maintainer instead. Things worth
reporting: a way to get the agent to write a value the user never stated, a
way to read one group's ledger from another group, or anything that leaks the
web-ledger token. (Note that the web ledger is *by design* a read-only
capability URL — anyone holding the link can view that group's page.)

## A word on the WhatsApp side

Splix rides on [Baileys](https://github.com/WhiskeySockets/Baileys), an
unofficial library. This breaks WhatsApp's ToS and the number can be banned.
Develop against a spare SIM, never a personal number, and don't build features
that push this toward mass or commercial use.
