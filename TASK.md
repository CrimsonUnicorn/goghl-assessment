# Switchboard — Build Task List

Shared team inbox. Customers message a business through **Pigeon**
(simulated), support agents log in (IdP), see conversations in real time,
reply, and leave private notes. Multi-tenant (workspaces) and multi-instance
(no in-memory-only state).

Order of work matters: **1 → 5 → 2 → 3 → 4**, product before durability.
Commit at least every 15 minutes. Run `npm run check` early and often.

---

## Task 0 — Environment setup
- [ ] 0.1 `git init && git add -A && git commit -m "starter"`
- [ ] 0.2 `npm run up` (Mongo, Redis, Pigeon, IdP, Paybox in Docker)
- [ ] 0.3 `npm run doctor` and fix anything it flags
- [ ] 0.4 `npm run scaffold:install` (or delete `scaffold/` and bring your
      own stack, then update `start` in `switchboard.json`)
- [ ] 0.5 Create `.env` from the defaults in `scaffold/server/src/config.ts`
      (or `.env.example` if you add one) — do not hard-code ports/URLs
- [ ] 0.6 Create a **private** GitHub repo, push `starter` commit

---

## Task 1 — Configure backend scaffolding
- [ ] 1.1 Configure **Pigeon** client (`src/pigeon.ts` or similar)
      - read `PIGEON_URL`, per-workspace API keys from `config.ts`
      - `sendMessage(workspace, to, text, client_ref)` → `POST /v1/messages`
        with `Authorization: Bearer <key>` and `Idempotency-Key: client_ref`
      - handle `429` (respect `Retry-After`), `503`, slow responses, and
        total Pigeon outages (queue + retry later, never lose the reply)
      - verify webhook signature: HMAC-SHA256 of `"<t>.<rawBody>"` with
        `PIGEON_WEBHOOK_SECRET`, compare to `x-pigeon-signature`'s `v1`
      - reject timestamps older than 5 minutes
- [ ] 1.2 Configure **MongoDB** connection (`src/db.ts`)
      - connect once, reuse the client/pool
      - design collections: `events` (raw inbound dedupe by event id),
        `messages` (inbound + outbound, keyed by `message_id`/`client_ref`),
        `conversations` (per workspace+contact, assignee, status),
        `workspaces` (optional cache), `outbox` (pending sends for crash
        recovery)
      - create indexes: unique on event id, unique on `client_ref`,
        compound `{workspace, contact}` for conversations
- [ ] 1.3 Configure **Redis** connection (`src/redis.ts`)
      - connect once, reuse the client
      - use for: per-workspace rate-limit token bucket (shared across
        copies), WebSocket pub/sub fan-out between server instances,
        distributed lock for "claim conversation", monotonic `seq` counter
        per workspace
- [ ] 1.4 Configure **Express app** (`src/index.ts`)
      - `express.json({ verify })` to capture the **raw body** for webhook
        signature checks (must hash the raw bytes, not re-serialized JSON)
      - `/healthz` already present — keep it fast and dependency-free
      - CORS for `WEB_ORIGIN` with credentials, for the dev frontend
      - central error handler that never leaks a `5xx` for client mistakes
- [ ] 1.5 Configure **session/auth middleware**
      - cookie-based session store (Redis-backed so it works across copies)
      - `requireSession` and `requireWorkspaceMember(role?)` middlewares
- [ ] 1.6 Configure **mock IdP (OIDC) client**
      - discovery from `OIDC_ISSUER/.well-known/openid-configuration`
      - authorization code + PKCE (S256), `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI`
      - store `sub` + `workspaces` claim in the session on callback
- [ ] 1.7 Configure **WebSocket server**
      - attach to the same `http.Server` as Express, path `/ws`
      - auth via session cookie during the HTTP upgrade; reject if not a
        member of `?workspace=`
      - subscribe to Redis pub/sub channel per workspace for cross-copy
        fan-out
      - support `?after=<seq>` replay from a durable per-workspace event
        log (Mongo or Redis stream), then continue live
- [ ] 1.8 Configure **grader endpoints**, gated by `x-grader-token`
      - `POST /__grader/reset`, `GET /__grader/snapshot`,
        `POST /__grader/reply`, `POST /__grader/claim`
      - must reuse the *same* service functions as the public API/UI

---

## Task 2 — Webhook ingestion (Pigeon → you)
- [ ] 2.1 `POST /webhooks/pigeon`: verify signature → `401` if bad/missing
- [ ] 2.2 Reject timestamps > 5 min old → `401`
- [ ] 2.3 Parse body; unparsable → `400` (never `5xx`)
- [ ] 2.4 Idempotent storage by event `id`: if already processed, `2xx`
      immediately without reprocessing (dedupe table, unique index)
- [ ] 2.5 Unknown `type` → `2xx`, ignore
- [ ] 2.6 Unknown `workspace` → `2xx`, ignore
- [ ] 2.7 `message.inbound`: upsert conversation, append message, bump
      workspace `seq`, broadcast `message.inbound` frame, respond `2xx`
      within 5s even under burst load (enqueue + ack fast if needed)
- [ ] 2.8 `message.status`: update outbound message status by
      `message_id`/`client_ref`; status for a message you never sent → `2xx`
      and ignore; handle `delivered` arriving before `sent` (use a status
      rank, don't regress); broadcast `message.status` frame
- [ ] 2.9 Handle duplicate/out-of-order/forged/replayed events correctly
      under concurrent bursts (level 1)

---

## Task 3 — Conversations & inbox
- [ ] 3.1 Data model: conversation = `{workspace, contact, assignee,
      status(open/closed), lastActivityAt}`
- [ ] 3.2 `GET /api/conversations?workspace=<id>` — list, newest activity
      first, paginated; `403` non-member, `401` no session
- [ ] 3.3 `GET /api/conversations/:contact/messages?workspace=<id>` —
      ordered oldest-first
- [ ] 3.4 Claim: atomic compare-and-set (Mongo `findOneAndUpdate` with
      `assignee: null` filter, or Redis lock) so six concurrent claims
      resolve to exactly one winner; holder re-claiming → `200`; others →
      `409`; broadcast `conversation.assigned`
- [ ] 3.5 Close/reopen conversation endpoints
- [ ] 3.6 Claim creates the conversation if the contact hasn't written yet

---

## Task 4 — Sending replies (agent → Pigeon)
- [ ] 4.1 `POST /__grader/reply` and your own UI reply endpoint share one
      `sendReply(workspace, contact, text, client_ref)` service
- [ ] 4.2 Idempotency: same `client_ref` twice (even concurrently) → one
      send, both callers get `202`; store intent in Mongo **before** calling
      Pigeon (outbox pattern) so a crash between "accepted" and "sent to
      Pigeon" can be recovered/retried on restart
- [ ] 4.3 Unknown workspace → `4xx`
- [ ] 4.4 Call Pigeon `POST /v1/messages` with `Idempotency-Key: client_ref`;
      handle `429` (backoff per `Retry-After`), `503`, slow/timeout
      responses, and outages (retry loop / background worker, never
      double-send, never drop)
- [ ] 4.5 Track status transitions: `queued → sent → delivered|failed`,
      broadcast each change
- [ ] 4.6 Respect Pigeon's per-workspace token bucket (8 burst, 4/s refill)
      — for level 3 this must be shared across all copies (Redis)

---

## Task 5 — Real-time delivery
- [ ] 5.1 Durable, ordered event log per workspace (`seq` monotonic,
      persisted — not just in-memory) so replay works after a restart
- [ ] 5.2 Broadcast helper: write event with next `seq` → persist → publish
      to Redis channel → all server copies push to their connected sockets
- [ ] 5.3 `GET /ws?workspace=<id>` — reject upgrade without session or
      without membership
- [ ] 5.4 `?after=<seq>` replay of missed frames before going live, no gaps
      no duplicates
- [ ] 5.5 Heartbeat/ping-pong so dead sockets are cleaned up

---

## Task 6 — Frontend (React)
- [ ] 6.1 Login button → `/auth/login` → callback → `/api/me`
- [ ] 6.2 Workspace switcher (from `workspaces` claim)
- [ ] 6.3 Conversation list (poll `/api/conversations` once, then live via WS)
- [ ] 6.4 Conversation view: messages oldest→newest, claim/close buttons
- [ ] 6.5 Reply composer: optimistic send with local `client_ref`, show
      status badge (queued/sent/delivered/failed)
- [ ] 6.6 WebSocket client: connect with `?after=<lastSeq>` on
      reconnect, apply frames, handle reconnect/backoff
- [ ] 6.7 Private notes UI (if attempted — see Task 8)

---

## Task 7 — Resilience (levels 2 & 3)
- [ ] 7.1 **Crash safety (level 2):** kill -9 mid-webhook-flood and
      mid-reply-batch — verify via `npm run check -- --levels 2` nothing is
      lost/duplicated/double-sent after restart (relies on outbox + dedupe
      tables from Tasks 2 & 4, not in-memory queues)
- [ ] 7.2 **Multi-copy (level 3):** run 2+ server instances behind the
      check's load balancer; rate limiting, locks, `seq` counters, and
      WS fan-out must all be centralized in Mongo/Redis, not per-process
- [ ] 7.3 On startup, recover any outbox entries left `pending` from a
      previous crash (re-attempt or confirm with Pigeon)
- [ ] 7.4 When one copy dies, in-flight claimed work (e.g. retry loops)
      must be picked up by another copy within 60s (e.g. lease/expiry on
      outbox rows)

---

## Task 8 — Also valued (not auto-checked)
- [ ] 8.1 Private, end-to-end encrypted notes: client-side encryption,
      server stores ciphertext only; write `PROTOCOL.md` (key holder,
      what's stored, 3 attacks it doesn't stop)
- [ ] 8.2 Tests for: webhook idempotency/signature verification, claim
      race condition, reply idempotency
- [ ] 8.3 Elasticsearch search over messages, scoped to workspace
      (`npm run up:search`)
- [ ] 8.4 Bonus: Paybox per-seat billing (see `BONUS_BILLING.md`) — last,
      if time remains

---

## Task 9 — Submission
- [ ] 9.1 `README.md` — how to run from a clean clone
- [ ] 9.2 `DECISIONS.md` (half page) — what you built, cut, assumed, and
      what you know is still wrong
- [ ] 9.3 `npm run check:full` → commit the generated `CHECK_REPORT.json`
- [ ] 9.4 `ai-logs/` — exported transcripts of every AI session (required)
- [ ] 9.5 Verify `switchboard.json` `install`/`start` work from a clean
      clone on a port chosen by the check (not hard-coded 4000)
- [ ] 9.6 Push, make repo public, submit the form (see `SUBMISSION.md`)
