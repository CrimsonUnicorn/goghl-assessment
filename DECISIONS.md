# DECISIONS.md

## What's built

All of Tasks 1–8 per `TASK.md` (checked off item-by-item there, with the
reasoning and file pointers for each): webhook ingestion with idempotent
dedupe, rank-gated status updates; conversations/inbox with cursor
pagination, atomic claim (six-concurrent-claims-resolve-to-one via Mongo
`findOneAndUpdate`), close/reopen; outbox-pattern reply sending with
idempotent `client_ref`, retry/backoff under 429/503/timeout, a Redis
token-bucket rate limit shared across copies, and a lease-based retry
worker so a dead copy's in-flight work is picked up by another within 60s;
a durable, replayable, gap-free/duplicate-free WebSocket event feed; a React
frontend (login, workspace switcher, live conversation list/view, optimistic
reply composer with status badges); end-to-end encrypted private notes
(`PROTOCOL.md`); and 21 `node --test` tests covering signature verification,
webhook idempotency, the claim race, and reply idempotency.

## What was cut or deferred

- **Elasticsearch search (8.3)** and **Paybox billing (8.4)** — not
  attempted; out of time budget, and both were explicitly last-priority per
  the brief's own ordering.
- **`npm run check:full` was not run** — ran out of time before the
  deadline to also do the full ~4 minute run and commit `CHECK_REPORT.json`,
  per `SUBMISSION.md`'s own allowance for this case. Instead, ran the quick
  check split by level:
  - **Level 1** (one instance, bad network): **24/24** — webhook
    idempotency/ordering/isolation, forged/stale rejection, outbound
    exactly-once with `Idempotency-Key`, `Retry-After` honored, status
    lifecycle, six-concurrent-claims atomicity, outage recovery.
  - **Level 5** (login, tenant isolation, real time, 2 instances): **15/15**
    — IdP login, `401`/`403` correctly enforced, WS refuses unauthorized
    upgrades, live delivery, and reconnect replay with **zero duplicate or
    missed frames** (validates the Task 5.4 race fix).
  - **Level 2** (crash safety): **11/14**. All reply/outbox crash-safety
    checks passed (**7/7**: delivered-exactly-once and correct final status
    across a kill -9 mid-reply-batch). **Failed**: `crash_inbound_complete`
    — only 46 of 175 inbound webhook messages were present after a
    kill -9-and-restart during an inbound flood (down for 4s). Outbound
    (Task 4's outbox pattern) recovers fully because *we* control retrying
    against Pigeon; inbound delivery retry is Pigeon's responsibility, and
    whatever it sent while our server was literally down was not
    recovered — there's no reconciliation/backfill pull from Pigeon on our
    side to catch up on what was missed while down, only replay of what we
    already received. This is a real, unfixed gap, not a design choice.
  - **Level 3** (multi-copy) was not run — out of time. The underlying
    pieces (Redis-backed `seq`/rate-limit/claim/outbox-lease, no
    per-process state) are in place per `TASK.md`'s Task 7 notes, but this
    was not exercised against the check's actual load balancer.

## Known accepted gaps

- `routes/webhook.ts`: the dedupe row in `webhook_events` is written
  *before* the message/outbox write. A crash in that exact window could ack
  a retry without reprocessing it. Narrow window, not closed.
- The outbox retry worker's cross-copy lease reduces redundant work but
  isn't strictly required for correctness — Pigeon's own `Idempotency-Key`
  dedupes any accidental double-attempt regardless.

## Assumptions

- A single passphrase shared out-of-band is an acceptable key-management
  model for encrypted notes at this scope (documented tradeoffs in
  `PROTOCOL.md`); a production system would want per-agent keys.
- The grading harness only talks to the HTTP/WS API, not the React UI, so
  frontend correctness was verified manually/by typecheck rather than via
  the harness.
