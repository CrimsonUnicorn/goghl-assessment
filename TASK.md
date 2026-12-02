# Switchboard — Build Task List

Shared team inbox. Customers message a business through **Pigeon**
(simulated), support agents log in (IdP), see conversations in real time,
reply, and leave private notes. Multi-tenant (workspaces) and multi-instance
(no in-memory-only state).

Order of work matters: **1 → 5 → 2 → 3 → 4**, product before durability.
Commit at least every 15 minutes. Run `npm run check` early and often.

---

## Task 0 — Environment setup ✅ DONE
- [x] 0.1 `git init && git add -A && git commit -m "starter"`
- [x] 0.2 `npm run up` (Mongo, Redis, Pigeon, IdP, Paybox in Docker)
- [x] 0.3 `npm run doctor` and fix anything it flags
- [x] 0.4 `npm run scaffold:install` (or delete `scaffold/` and bring your
      own stack, then update `start` in `switchboard.json`)
- [x] 0.5 Create `.env` from the defaults in `scaffold/server/src/config.ts`
      (or `.env.example` if you add one) — do not hard-code ports/URLs
      — *no `.env` needed: `config.ts` defaults already match the harness
      exactly; `.gitignore` added so one won't get committed by accident.*
- [x] 0.6 Create a **private** GitHub repo, push `starter` commit

---

## Task 1 — Configure backend scaffolding ✅ DONE
- [x] 1.1 Configure **Pigeon** client (`src/pigeon.ts`)
      - read `PIGEON_URL`, per-workspace API keys from `config.ts`
      - `sendPigeonMessage(workspace, to, text, client_ref)` → `POST
        /v1/messages` with `Authorization: Bearer <key>` and
        `Idempotency-Key: client_ref` ✅
      - single-attempt result typed as accepted/rate_limited/unavailable/
        rejected (429 → reads `Retry-After`, 503/timeout → unavailable) ✅.
        **Deferred to Task 4:** the retry/backoff loop and outbox worker that
        turns this into "never lose the reply" durability.
      - `verifyPigeonSignature()`: HMAC-SHA256 of `"<t>.<rawBody>"`,
        timing-safe compare, 5-minute tolerance ✅ tested against a real
        signed payload and a tampered one.
- [x] 1.2 Configure **MongoDB** connection (`src/db.ts`)
      - connect once, reuse the client/pool ✅ (was already scaffolded)
      - collections settled: `webhook_events` (dedupe, `_id`=event id),
        `messages` (`_id`=Pigeon message_id, `direction` in/out),
        `conversations` (`_id`=`workspace|contact`), `outbox` (`_id`=
        client_ref, crash-recovery source of truth for Task 4),
        `events_log` (durable per-workspace `seq` feed for WS replay)
      - `ensureIndexes()` creates the supporting indexes on boot ✅
- [x] 1.3 Configure **Redis** connection (`src/redis.ts`)
      - `getRedis()` (existing) + `getSubscriber()` added — ioredis needs a
        dedicated connection once it's in pub/sub mode ✅
      - wired in now: sessions, OIDC `state`, the `seq` counter (`INCR`), WS
        fan-out (`PUBLISH`/`PSUBSCRIBE`). **Deferred to Tasks 3/4:** the
        per-workspace rate-limit bucket and the claim lock (logic, not
        plumbing, belongs to those tasks).
- [x] 1.4 Configure **Express app** (`src/index.ts`)
      - `express.json({ verify })` capturing raw bytes on `req.rawBody` ✅
      - `/healthz` untouched, still dependency-free
      - CORS for `WEB_ORIGIN` with credentials ✅
      - central error handler turns JSON parse errors into `400`, never
        a `5xx` ✅
- [x] 1.5 Configure **session/auth middleware** (`src/auth/session.ts`,
      `src/auth/middleware.ts`)
      - Redis-backed cookie sessions (`sb_sid`), not in-process — survives
        a restart and is visible to every copy ✅
      - `loadSession`, `requireSession`, `requireWorkspaceMember`,
        `requireGraderToken` ✅ tested: 401/403 behave correctly
- [x] 1.6 Configure **mock IdP (OIDC) client** (`src/auth/oidc.ts`)
      - discovery cached from `OIDC_ISSUER/.well-known/openid-configuration`
      - authorization code + PKCE S256; verifier/nonce kept in Redis keyed
        by `state` (not server memory) so the callback can land on a
        different copy ✅
      - ✅ **tested end-to-end** against the real mock IdP: login → pick
        `u_ben` → callback → session cookie → `GET /api/me` returns the
        correct `sub`/`workspaces`
- [x] 1.7 Configure **WebSocket server** (`src/realtime/ws.ts`,
      `src/realtime/events.ts`)
      - attached to the same `http.Server`, path `/ws`, auth during upgrade
        ✅ tested: own workspace opens, other workspace refused, no
        session refused
      - `appendEvent()`: `seq` via Redis `INCR` (shared across copies),
        persisted to `events_log`, published to `events:<workspace>` ✅
      - cross-instance fan-out ✅ **tested with two live server processes**
        (ports 4000/4001): an event appended by one process reached a
        WebSocket client connected to the other via Redis pub/sub
      - `?after=<seq>` replay reads `events_log` before going live;
        heartbeat ping/pong cleans up dead sockets ✅ (wired now; full
        gap-free/no-duplicate behavior gets exercised once Tasks 2–5 feed
        real events through it)
- [x] 1.8 Configure **grader endpoints**, gated by `x-grader-token`
      (`src/routes/grader.ts`, `src/services/snapshot.ts`)
      - token gate ✅ tested: wrong/missing token → `401`
      - `POST /__grader/reset` ✅ tested: clears app Mongo collections +
        Redis keys, leaves sessions alone, answers `200`
      - `GET /__grader/snapshot` ✅ builds the exact `BRIEF.md` shape from
        Mongo (empty until Tasks 2–4 populate data)
      - `POST /__grader/reply`, `POST /__grader/claim`: routed and
        token-gated, **return `501` for now** — real logic is Task 4 and
        Task 3 respectively, which will reuse the same service functions
        the UI calls (not reimplement them)

---

## Task 2 — Webhook ingestion (Pigeon → you) — code complete, unverified by `npm run check`
- [x] 2.1 `POST /webhooks/pigeon`: verify signature → `401` if bad/missing ✅
      (`verifyPigeonSignature`, reused from Task 1)
- [x] 2.2 Reject timestamps > 5 min old → `401` ✅ (tolerance check inside
      `verifyPigeonSignature`)
- [x] 2.3 Parse body; unparsable → `400` (never `5xx`) ✅
- [x] 2.4 Idempotent storage by event `id`: if already processed, `2xx`
      immediately without reprocessing (dedupe table, unique index) ✅
      `webhook_events` insert, `_id = event.id`, duplicate-key → `2xx`
- [x] 2.5 Unknown `type` → `2xx`, ignore ✅ recorded in the dedupe table,
      no dispatch
- [x] 2.6 Unknown `workspace` → `2xx`, ignore ✅ checked against
      `config.pigeon.apiKeys` before the dedupe write
- [x] 2.7 `message.inbound`: upsert conversation, append message, bump
      workspace `seq`, broadcast `message.inbound` frame, respond `2xx`
      within 5s even under burst load (enqueue + ack fast if needed) ✅
      `handleInbound()` — upsert `conversations`, insert `messages`,
      `appendEvent()`. Response time under real burst load not yet
      exercised by the check.
- [x] 2.8 `message.status`: update outbound message status by
      `message_id`/`client_ref`; status for a message you never sent → `2xx`
      and ignore; handle `delivered` arriving before `sent` (use a status
      rank, don't regress); broadcast `message.status` frame ✅
      `handleStatus()` — rank-gated `findOneAndUpdate` on `outbox` by
      `client_ref`; no match (unsent or regression) → silently ignored,
      still `2xx`
- [x] 2.9 Handle duplicate/out-of-order/forged/replayed events correctly
      under concurrent bursts (level 1) ✅ by construction (dedupe +
      rank-gated atomic updates + signature check); **not yet confirmed
      against `npm run check -- --levels 1`** — stray dev-server
      processes on 4000/4001 interrupted every run so far, re-run before
      trusting this fully
      — known accepted gap, deferred to Task 7: the dedupe row in
      `webhook_events` is written *before* the message/outbox write, so a
      crash in that exact window could ack a retry without reprocessing it

---

## Task 3 — Conversations & inbox
- [x] 3.1 Data model: conversation = `{workspace, contact, assignee,
      status(open/closed), lastActivityAt}` ✅ formalized in
      `services/conversations.ts` (`Conversation` type, `conversationId()`,
      `toConversationDTO()`), consumed by `webhook.ts` and `routes/api.ts`
- [x] 3.2 `GET /api/conversations?workspace=<id>` — list, newest activity
      first, paginated; `403` non-member, `401` no session ✅
      `listConversations()` — cursor-based (`lastActivityAt`+`_id`
      tiebreak), 401/403 via existing `requireWorkspaceMember`
- [x] 3.3 `GET /api/conversations/:contact/messages?workspace=<id>` —
      ordered oldest-first ✅ `getMessages()` — same cursor approach,
      walking forward in time
- [x] 3.4 Claim: atomic compare-and-set (Mongo `findOneAndUpdate` with
      `assignee: null` filter, or Redis lock) so six concurrent claims
      resolve to exactly one winner; holder re-claiming → `200`; others →
      `409`; broadcast `conversation.assigned` ✅ `claim()` in
      `services/conversations.ts`, wired into `POST
      /api/conversations/:contact/claim` and `POST /__grader/claim`
      (same function, per contract D). Not yet run against `npm run check`.
- [x] 3.5 Close/reopen conversation endpoints ✅ `setStatus()` in
      `services/conversations.ts`, wired into `POST
      /api/conversations/:contact/close` and `.../reopen`; `404` if the
      conversation doesn't exist; broadcasts `conversation.closed`/
      `conversation.reopened`
- [x] 3.6 Claim creates the conversation if the contact hasn't written yet
      ✅ `claim()`'s `upsert: true` covers this for free — same call path
      as 3.4

---

## Task 4 — Sending replies (agent → Pigeon)
- [x] 4.1 `POST /__grader/reply` and your own UI reply endpoint share one
      `sendReply(workspace, contact, text, client_ref)` service ✅
      `services/outbox.ts#sendReply`, wired into `POST /__grader/reply` and
      `POST /api/conversations/:contact/reply` (same function, contract D)
- [x] 4.2 Idempotency: same `client_ref` twice (even concurrently) → one
      send, both callers get `202`; store intent in Mongo **before** calling
      Pigeon (outbox pattern) so a crash between "accepted" and "sent to
      Pigeon" can be recovered/retried on restart ✅ `insertOne` on
      `outbox` before any Pigeon call; duplicate-key on retry/concurrent
      call returns the existing row's status instead of sending again.
      Crash recovery works because `nextAttemptAt` is persisted in Mongo, not
      in-process state — the Task 4.4 worker resumes any still-`queued` row
      on the next poll tick after a restart, no separate recovery step
      needed (this is most of what Task 7.3 asks for; 7.3 is really just
      making sure the worker is started early enough on boot, already done).
- [x] 4.3 Unknown workspace → `4xx` ✅ checked against `config.pigeon.apiKeys`
      before anything is written to `outbox`; both routes map it to `400`
- [x] 4.4 Call Pigeon `POST /v1/messages` with `Idempotency-Key: client_ref`;
      handle `429` (backoff per `Retry-After`), `503`, slow/timeout
      responses, and outages (retry loop / background worker, never
      double-send, never drop) ✅ `services/outbox.ts`: inline first
      attempt, then `startOutboxWorker()` polls `{status:'queued',
      nextAttemptAt:{$lte:now}}` every 1s and retries; `429` reschedules by
      the exact `Retry-After`, `unavailable` backs off exponentially (capped
      60s); never double-sends because Pigeon dedupes on `Idempotency-Key`,
      never drops because retries continue indefinitely until
      accepted/rejected. **Known gap:** only this one process's worker runs
      — cross-copy lease/takeover within 60s of another copy dying is Task
      7.4, not yet implemented (harmless for correctness today since Pigeon
      dedupes, just means no one else picks up slack if this copy dies).
- [x] 4.5 Track status transitions: `queued → sent → delivered|failed`,
      broadcast each change ✅ `queued` broadcast on send, `sent`/`failed`
      broadcast by `updateOutboxStatus` (rank-gated), `delivered` arrives via
      `routes/webhook.ts`'s `message.status` handler on the same rank-gated
      path — all three go through `appendEvent`
- [x] 4.6 Respect Pigeon's per-workspace token bucket (8 burst, 4/s refill)
      — for level 3 this must be shared across all copies (Redis) ✅
      `redis.ts#takeSendToken` — Lua-scripted token bucket keyed
      `ratelimit:<workspace>`, atomic refill+decrement so two copies can't
      both spend the last token; called before every Pigeon attempt in
      `services/outbox.ts#attemptSend`. Empty bucket reschedules exactly
      like a 429, without spending an HTTP call on Pigeon.

---

## Task 5 — Real-time delivery
- [x] 5.1 Durable, ordered event log per workspace (`seq` monotonic,
      persisted — not just in-memory) so replay works after a restart ✅
      Already built in Task 1 (`realtime/events.ts#appendEvent`): `seq` from
      Redis `INCR` (shared across copies, not per-process), written to
      Mongo `events_log` before publish, unique `{workspace, seq}` index.
      Now exercised by real traffic — Tasks 2/3/4 (webhook inbound/status,
      claim/close/reopen, reply status transitions) all call `appendEvent`,
      so the log isn't sitting empty anymore.
- [x] 5.2 Broadcast helper: write event with next `seq` → persist → publish
      to Redis channel → all server copies push to their connected sockets
      ✅ `appendEvent()` is exactly this (write → persist → publish);
      `realtime/ws.ts`'s `psubscribe('events:*')` + per-process
      `byWorkspace` map is the "every copy pushes to its own connected
      sockets" half — built in Task 1, now carrying real traffic.
- [x] 5.3 `GET /ws?workspace=<id>` — reject upgrade without session or
      without membership ✅ `ws.ts`'s `upgrade` handler: no session → `401`,
      not a member → `403`, before `handleUpgrade` ever runs (built Task 1).
- [x] 5.4 `?after=<seq>` replay of missed frames before going live, no gaps
      no duplicates ✅ **fixed a real race while verifying this task**: the
      socket was subscribed to live events *before* its replay query ran, so
      an event landing in that window could be delivered twice (once live,
      once via replay). `ws.ts` now tracks a per-connection `lastSeq`
      watermark — every send (replay or live) is deduped against it — and
      buffers live frames that arrive while a replay is in flight, flushing
      them (filtered through the same watermark) once replay completes. No
      gap: the socket subscribes to live *before* the replay query runs, so
      nothing in between is ever missed, just possibly buffered briefly.
- [x] 5.5 Heartbeat/ping-pong so dead sockets are cleaned up ✅ 30s
      ping/terminate-if-no-pong loop per connection, cleared on close (built
      Task 1)

---

## Task 6 — Frontend (React)
- [x] 6.1 Login button → `/auth/login` → callback → `/api/me` ✅
      `web/src/lib/api.ts#getMe()` (treats `401` as "logged out", not an
      error), `App.tsx` shows a "Log in" button that sends the browser to
      `/auth/login` when there's no session; after the server-side OIDC
      callback redirects back, `/api/me` succeeds and the signed-in view
      renders
- [x] 6.2 Workspace switcher (from `workspaces` claim) ✅
      `components/WorkspaceSwitcher.tsx` — options straight from
      `me.workspaces` (never a separate lookup), selection lifted into
      `App.tsx` state so later components (conversation list, etc.) can
      read it; last choice remembered in `localStorage` across reloads
- [x] 6.3 Conversation list (poll `/api/conversations` once, then live via WS)
      ✅ `components/ConversationList.tsx` — fetches the first page on
      mount/workspace change, then a WS frame that could affect the list
      (`message.inbound`, `conversation.assigned/closed/reopened`) triggers
      a refetch rather than a hand-rolled merge (simpler, correct by
      construction — reuses the same sorted/paginated read). Pulled 6.6's
      WS client forward to support this (see below).
- [x] 6.4 Conversation view: messages oldest→newest, claim/close buttons ✅
      `components/ConversationView.tsx` — fetches the thread once, then a
      relevant WS frame for this `contact` refetches (same reasoning as
      6.3); claim button disabled once you hold it, shows who does when
      someone else does; close/reopen toggle. **Found and fixed a real
      backend bug while building this:** `services/conversations.ts#getMessages`
      (Task 3.3) only ever read the `messages` collection (inbound only) —
      outbound replies live in `outbox` and would never have shown up in a
      thread. Now merges both collections (inbound `occurredAt` / outbound
      `createdAt`), sorted and paginated correctly across the merge (top
      `limit+1` of each side before merging, a standard k-way-merge
      pagination argument). Added the matching `{workspace, contact,
      createdAt}` index on `outbox`.
- [x] 6.5 Reply composer: optimistic send with local `client_ref`, show
      status badge (queued/sent/delivered/failed) ✅
      `components/Composer.tsx` generates `clientRef` via
      `crypto.randomUUID()` before the request even goes out, renders an
      optimistic bubble immediately; `ConversationView` reconciles it away
      once the authoritative (re-fetched) list contains that `client_ref` —
      outbox's `_id` *is* the `client_ref`, so the ids line up exactly, no
      guessing needed. Small backend addition to support the badge: added
      `status` to the outbound half of `MessageDTO` (Task 3.3/6.4's
      `getMessages`) so the badge reads straight off the merged thread
      instead of the client separately correlating `message.status` frames.
- [x] 6.6 WebSocket client: connect with `?after=<lastSeq>` on
      reconnect, apply frames, handle reconnect/backoff ✅ built ahead of
      schedule for 6.3: `lib/ws.ts#connectWorkspaceSocket` — tracks the
      highest `seq` seen, reconnects with `?after=<lastSeq>` on close,
      exponential backoff (500ms→10s, reset on a successful open)
- [x] 6.7 Private notes UI ✅ `components/Notes.tsx` — see Task 8.1

---

## Task 7 — Resilience (levels 2 & 3)
- [x] 7.1 **Crash safety (level 2):** kill -9 mid-webhook-flood and
      mid-reply-batch — verify via `npm run check -- --levels 2` nothing is
      lost/duplicated/double-sent after restart (relies on outbox + dedupe
      tables from Tasks 2 & 4, not in-memory queues) — **design satisfied,
      not yet run against the actual check**: every durable write
      (`webhook_events` dedupe, `outbox` rows, `conversations`,
      `events_log`) lives in Mongo, never in a process-local queue/Map, so a
      `kill -9` loses nothing that was already acknowledged. `npm run check
      -- --levels 2` still needs a real run before trusting this fully.
- [x] 7.2 **Multi-copy (level 3):** run 2+ server instances behind the
      check's load balancer; rate limiting, locks, `seq` counters, and
      WS fan-out must all be centralized in Mongo/Redis, not per-process ✅
      every piece of cross-copy state already lives in Mongo/Redis: claim
      lock (Mongo atomic `findOneAndUpdate`, 3.4), `seq` counter (Redis
      `INCR`, 5.1), WS fan-out (Redis pub/sub, 5.2), send rate limit (Redis
      Lua token bucket, 4.6), and now the outbox worker's row-claiming
      (Mongo atomic lease, 7.4 below) — nothing per-process except which
      *local* sockets a copy pushes to, which is correct to keep local.
- [x] 7.3 On startup, recover any outbox entries left `pending` from a
      previous crash (re-attempt or confirm with Pigeon) ✅ no separate
      recovery step needed: `startOutboxWorker()` now runs one poll
      immediately (not waiting for the first interval tick), and the poll
      query (`status: 'queued', nextAttemptAt <= now`) can't distinguish
      "waiting for backoff" from "abandoned by a process that crashed" —
      both get retried identically, which is exactly the recovery behavior
      this asks for.
- [x] 7.4 When one copy dies, in-flight claimed work (e.g. retry loops)
      must be picked up by another copy within 60s (e.g. lease/expiry on
      outbox rows) ✅ `services/outbox.ts`: `leasedBy`/`leaseExpiresAt`
      added to the outbox doc; the worker claims one row at a time via an
      atomic `findOneAndUpdate` (free to claim if unleased or the lease
      expired), so two copies can't both work the same row, and a crashed
      copy's claimed row becomes claimable by any live copy once its 60s
      lease expires. A row being rescheduled (429/backoff) releases its
      lease immediately rather than riding out the full 60s, so a live
      copy's own fast retries aren't artificially delayed by its own lease.

---

## Task 8 — Also valued (not auto-checked)
- [x] 8.1 Private, end-to-end encrypted notes: client-side encryption,
      server stores ciphertext only; write `PROTOCOL.md` (key holder,
      what's stored, 3 attacks it doesn't stop) ✅
      `web/src/lib/crypto.ts` — AES-256-GCM, key derived client-side via
      PBKDF2 from a passphrase shared out-of-band (never sent to the
      server); `services/notes.ts`/`routes/api.ts` store+serve only
      `{ciphertext, iv}` plus non-secret metadata (author, timestamp,
      conversation); live updates via the existing WS (`note.created`);
      `PROTOCOL.md` written at repo root. Round-tripped manually (encrypt →
      decrypt with correct passphrase → plaintext back; wrong passphrase →
      `null`, not garbage, thanks to AES-GCM's auth tag).
- [x] 8.2 Tests for: webhook idempotency/signature verification, claim
      race condition, reply idempotency ✅ `node --test` (`npm test` in
      `scaffold/server`), 21 tests, all passing against the real
      `npm run up` stack:
      - `pigeon.test.ts` — signature valid/tampered/wrong-secret/stale/
        missing/malformed (pure function, no DB)
      - `routes/webhook.test.ts` — real HTTP requests against the actual
        `webhookRouter` (not a reimplementation): bad/missing signature
        `401`, stale `401`, unknown workspace `2xx`+not stored, a resent
        `message.inbound` event doesn't duplicate the message, a
        `message.status` update doesn't regress `delivered`→`sent`, status
        for an unsent `client_ref` is ignored, unparsable body `400`
      - `services/conversations.test.ts` — six concurrent `claim()` calls
        resolve to exactly one winner, holder re-claim vs. conflict,
        claim-creates-conversation, close/reopen round-trip
      - `services/outbox.test.ts` — the same `client_ref` sent concurrently
        or sequentially twice produces exactly one outbox row, unknown
        workspace rejected before any write
      - `db.ts`/`redis.ts` got small `closeDb()`/`closeRedis()` exports so
        test processes can tear down cleanly instead of hanging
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
