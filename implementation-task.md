# Switchboard — Implementation Strategy

Working plan for Tasks 2–9 in `TASK.md`. Order of work stays **1 → 5 → 2 →
3 → 4 → 6 → 7 → 8 → 9** per `TASK.md`/`BRIEF.md` ("product before
durability"). Task 1 and the plumbing half of Task 5 are already done
(`src/realtime/ws.ts`, `src/realtime/events.ts`). This doc covers what's
left, file by file, with the integration points and how each piece gets
tested before moving on.

Server root for all paths below: `scaffold/server/src/`.

---

## Task 2 — Webhook ingestion ✅ implemented, needs verification

**Status:** `routes/webhook.ts` now handles 2.1–2.9: signature check (401),
stale timestamp (401, via `verifyPigeonSignature`'s tolerance), bad JSON
(400), unknown workspace (2xx ignore, checked against
`config.pigeon.apiKeys`), dedupe on `webhook_events._id = event.id` (2xx
immediately on repeat), `message.inbound` (upsert `conversations`, insert
`messages`, `appendEvent`), `message.status` (rank-gated update on
`outbox`, ignored if the `client_ref` is unknown or the update would
regress `queued→sent→delivered/failed`), unknown type (acked, not
processed).

**Files touched:** `routes/webhook.ts` only. Reuses `realtime/events.ts`
(`appendEvent`) and `db.ts` collections — no new collections needed.

**Known gap (tracked for Task 7):** the dedupe row in `webhook_events` is
written *before* the message/outbox write. A crash in that narrow window
would mean a retried event is acked without being reprocessed. Acceptable
for now — Task 7.3 (startup recovery) is the place to decide whether to
reconcile this, or document it as a known limitation in `DECISIONS.md`.

**Testing approach:**
- `npm run check -- --levels 1` exercises duplicate/out-of-order/forged/
  replayed bursts automatically (level 1, 24 pts).
- Manual smoke test before running the check:
  ```bash
  npm run inbound            # harness/pigeon.js inbound - one real webhook
  curl -s localhost:4010/v1/simulate/inbound -H 'content-type: application/json' \
    -d '{"workspace":"ws_acme","from":"+14155550101","text":"hi"}'
  curl -s localhost:4000/__grader/snapshot -H 'x-grader-token: grader-dev-token' | jq
  ```
  Confirm the contact/message show up, then re-POST the exact same body to
  Pigeon (or just restart `npm run inbound`) and confirm no duplicate
  message/seq bump.
- Must always stop any dev server bound to 4000/4001 before `npm run
  check` — the check starts its own copy and the port must be free (bit us
  once already: `lsof -i :4000`/`:4001`, kill stragglers).

---

## Task 3 — Conversations & inbox

**Goal:** list/detail endpoints with pagination, atomic claim, close/
reopen, claim-creates-conversation.

**Files:**
- `services/conversations.ts` *(new)* — shared logic so `/api/...` and
  `/__grader/claim` call the same functions (contract requirement D).
  - `listConversations(workspace, { before, limit })`
  - `getMessages(workspace, contact, { before, limit })`
  - `claim(workspace, contact, agent)` → atomic `findOneAndUpdate` with
    filter `{ _id, $or: [{assignee: null}, {assignee: agent}] }`, upsert
    `true` so an unclaimed/nonexistent conversation is created on claim
    (3.6). Returns `{ status: 'claimed' | 'already-holder' | 'conflict' }`.
  - `setStatus(workspace, contact, 'open'|'closed')` for close/reopen.
- `routes/api.ts` — extend:
  - `GET /api/conversations?workspace=&cursor=&limit=` — paginate on
    `lastActivityAt` (cursor = last seen value + `_id` tiebreaker, not
    `skip`, so it stays correct while new messages insert). `403` via
    existing `requireWorkspaceMember`.
  - `GET /api/conversations/:contact/messages?workspace=` — oldest-first,
    paginate the same way (cursor on `occurredAt`).
  - `POST /api/conversations/:contact/claim` and `POST .../close` /
    `.../reopen` — thin wrappers around the service, `401`/`403` via
    existing middleware.
- `routes/grader.ts` — replace the `501` for `/__grader/claim` with a call
  into `services/conversations.ts#claim`, mapping its result to `200`/
  `409`.
- `db.ts` — no schema change; `conversations` already has the right shape
  and index (`{workspace, lastActivityAt: -1}`). Add
  `{workspace, contact, _id}` unique is implicit since `_id` already
  encodes both.

**Integration points:**
- Mongo atomicity is the whole mechanism for "six concurrent claims →
  exactly one winner" — no Redis lock needed, `findOneAndUpdate` is
  already atomic per document. Simpler and fewer moving parts than a
  Redis lock, and avoids a second source of truth to keep in sync.
- Every successful claim/close/reopen calls `appendEvent(workspace,
  'conversation.assigned' | 'conversation.closed' | 'conversation.reopened',
  {...})` so the WebSocket picks it up for free (Task 5 plumbing already
  in place).

**Testing approach:**
- Unit-style script or `node --test` hitting `claim()` directly with
  `Promise.all([...6 calls...])` and asserting exactly one `'claimed'`.
  (Also covers 8.2's "claim race condition" test.)
- `npm run check -- --levels 1` includes the six-concurrent-claims
  scenario — rerun after implementing.
- Manual: claim via curl, claim again as the same agent → `200`; claim as
  a different agent → `409`; claim a contact that never wrote → creates
  conversation, appears in `/api/conversations`.

---

## Task 4 — Sending replies (agent → Pigeon)

**Goal:** idempotent outbox-pattern send, status tracking, retry/backoff
under 429/503/timeout, shared rate-limit bucket.

**Files:**
- `services/outbox.ts` *(new)*:
  - `sendReply(workspace, contact, text, clientRef)`:
    1. `insertOne` into `outbox` with `_id: clientRef, status: 'queued',
       statusRank: 0` *before* calling Pigeon (durability — a crash after
       this still has a record to resume). Duplicate key → fetch the
       existing doc and return it as-is (idempotent, both callers get
       `202`/the same result).
    2. Also upsert/bump `conversations` the same way the inbound path does
       (contract: "the contact may not have written yet... a conversation
       now exists").
    3. Hand off to the send worker (below) instead of calling Pigeon
       inline, so the HTTP response isn't blocked on Pigeon's up-to-12s
       slow path.
  - `attemptSend(doc)`: one call to `sendPigeonMessage` (already in
    `pigeon.ts`), then:
    - `accepted` → status `sent`, rank 1, `appendEvent('message.status')`.
    - `rate_limited` → reschedule after `retryAfterSeconds` (respect the
      shared bucket, see below), don't touch status.
    - `unavailable` → backoff + retry, don't touch status (it's still
      `queued` from Pigeon's point of view, per PIGEON.md "may still have
      accepted and be slow").
    - `rejected` → status `failed`, rank 2, broadcast.
  - A small in-process interval (or Redis-backed queue, see Task 7) that
    pulls `outbox` docs with `status: 'queued'` and `nextAttemptAt <= now`
    and calls `attemptSend`. Started from `index.ts` on boot.
- `pigeon.ts` — no change needed; `sendPigeonMessage` already returns the
  typed outcomes this depends on.
- `redis.ts` — add `takeRateLimitToken(workspace)`: Lua script or
  `MULTI` implementing an 8-burst/4-per-second token bucket in Redis
  (key `ratelimit:<workspace>`), shared across copies for Task 4.6/level 3.
  Call this before every Pigeon send attempt; if no token, treat exactly
  like a `429` (reschedule) without even calling Pigeon.
- `routes/api.ts` — `POST /api/conversations/:contact/reply` (agent UI
  entry point) calling `sendReply`, generating `clientRef` server-side if
  the client didn't supply one (optimistic UI can supply its own).
- `routes/grader.ts` — replace `/__grader/reply`'s `501` with
  `sendReply(...)`, mapping to `202` per contract D (and `4xx` for unknown
  workspace, already handled by `sendPigeonMessage`'s `rejected` outcome —
  promote that specific case to a `4xx` HTTP response rather than storing
  it in the outbox at all).
- `db.ts` — `outbox` doc shape:
  `{ _id: clientRef, workspace, contact, text, status, statusRank,
  providerMessageId, attempts, nextAttemptAt, createdAt, updatedAt }`.
  Add index `{status: 1, nextAttemptAt: 1}` for the worker's poll query
  (in addition to the existing `{workspace, status}` index).

**Integration points:**
- Reuses `webhook.ts`'s `message.status` handler unchanged — Pigeon's
  status webhook updates the same `outbox` doc this service writes,
  rank-gated so whichever arrives last (webhook vs. our own `accepted`
  write) can't regress the other.
- `appendEvent` for every transition so the WS gets `queued→sent→
  delivered|failed` for free.

**Testing approach:**
- Manual: `curl -X POST localhost:4000/__grader/reply ... ` then force
  failures via Pigeon's dev hooks: `-H 'x-pigeon-force: timeout|503|429'`
  (see `PIGEON.md` "While developing") to watch the retry loop recover
  without double-sending (check Pigeon's own idempotency via
  `npm run report`).
- Fire the same `client_ref` twice concurrently
  (`Promise.all([send(ref), send(ref)])`) and assert only one
  `outbox` doc and one upstream Pigeon call (cross-check
  `npm run report`'s message count).
- `npm run chaos` + `npm run check -- --levels 1` for the rate-limit/
  outage scenarios baked into level 1.

---

## Task 5 — Real-time delivery (plumbing done in Task 1)

**Remaining work is just making sure Tasks 2–4 feed it correctly — no new
files expected**, but double-check during 2/3/4 implementation:
- Every mutation that the snapshot/UI cares about goes through
  `appendEvent`, never a bare Mongo write (webhook inbound/status, claim,
  close/reopen, reply status transitions all call it — tracked above).
- `GET /ws?workspace=&after=` replay + live hand-off
  (`realtime/ws.ts:96-105`) — re-verify no gap/duplicate once real traffic
  flows: connect, disconnect, generate events while disconnected (webhook
  or reply), reconnect with `after=<lastSeq>`, assert exactly the missed
  frames arrive once.

**Testing approach:** `npm run check -- --levels 5` once Task 3's
membership-based `/api/conversations` and the WS are both live; this is
also where tenant isolation (`403` cross-workspace) gets exercised.

---

## Task 6 — Frontend (React)

**Files (all new, under `scaffold/web/src/`):**
- `lib/api.ts` — thin fetch wrapper (`credentials: 'include'`) for
  `/api/me`, `/api/conversations`, `/api/conversations/:contact/messages`,
  claim/close/reopen/reply.
- `lib/ws.ts` — WebSocket client: connects to
  `ws://<host>/ws?workspace=<id>&after=<lastSeq>`, exponential backoff
  reconnect, persists `lastSeq` in a ref/state so reconnect always passes
  `after`.
- `App.tsx` — replace placeholder with:
  - Login gate: if `/api/me` is `401`, render a "Log in" button → `window
    .location = '/auth/login'`.
  - `WorkspaceSwitcher` — from `workspaces` claim on `/api/me`.
  - `ConversationList` — initial `GET /api/conversations`, then merges WS
    frames (`message.inbound` bumps `lastActivityAt`/unread,
    `conversation.assigned`/`closed` updates badges).
  - `ConversationView` — `GET .../messages` once, then appends inbound/
    outbound frames live; claim/close/reopen buttons call the API and
    optimistically update, reconciled by the WS echo.
  - `Composer` — generates a local `clientRef` (`crypto.randomUUID()`),
    optimistically renders the message with a `queued` badge, updates the
    badge as `message.status` frames arrive for that `client_ref`.
- No new backend endpoints beyond what Task 3/4 already add.

**Testing approach:** manual — two browser tabs logged in as different
`u_*` users/workspaces (mock IdP has multiple test users), confirm
isolation and live updates; `npm run drizzle` keeps traffic flowing while
clicking around.

---

## Task 7 — Resilience (levels 2 & 3)

**No new product surface — this is about making Tasks 2–4's durable
writes survive a crash and multiple copies.**

- **7.3 startup recovery** (`index.ts`, near `ensureIndexes()`): on boot,
  query `outbox` for `status: 'queued'` (or a stuck `'sending'` lease —
  see below) and feed them back into the same send-worker queue from Task
  4, instead of waiting for the poll interval. This is what makes "kill -9
  mid-reply-batch" safe (7.1) — nothing but Mongo state is needed to
  resume.
- **7.4 lease/expiry so another copy can pick up dead work:** add
  `leasedBy`/`leaseExpiresAt` to the `outbox` doc, claimed via
  `findOneAndUpdate({status:'queued', $or:[{leaseExpiresAt:{$exists:false}},
  {leaseExpiresAt:{$lt: now}}]}, {$set:{leasedBy: instanceId,
  leaseExpiresAt: now+60s}})` before a worker attempts a send — this is
  the per-process worker loop becoming safe under multiple copies (7.2)
  without a separate distributed lock.
- **7.2 rate limiting centralization:** already addressed in Task 4 via
  the Redis token bucket (`ratelimit:<workspace>`) — nothing process-local.
- Re-verify `events.ts`' `seq` (Redis `INCR`) and `ws.ts`'s pub/sub are
  untouched — they're already centralized from Task 1.

**Testing approach:**
- `npm run check -- --levels 2` (kill -9 mid-flood, mid-reply-batch,
  restart, assert nothing lost/duplicated).
- `npm run check -- --levels 3` (multiple copies, shared rate limit,
  60s takeover).
- `npm run check:full` once 2 and 3 both pass locally, before Task 9.

---

## Task 8 — Also valued (optional, time-permitting, in priority order)

1. **8.2 Tests** (cheapest, highest signal-to-effort): `node --test` for
   webhook signature verification (valid/tampered/stale — reuses the
   fixtures already proven out in Task 1), `message.status` rank
   non-regression, claim race (`Promise.all` of 6), reply idempotency
   (`Promise.all` of 2 same `client_ref`). Put them under
   `scaffold/server/src/**/*.test.ts`, run via `node --test
   --import tsx`.
2. **8.1 Encrypted notes:** client-side AES-GCM with a workspace- or
   conversation-scoped key never sent to the server (e.g. derived from a
   passphrase shared out-of-band, or stored only in `localStorage` per
   agent — document the real tradeoff). Server stores `{ciphertext, iv}`
   in a new `notes` collection, keyed by conversation. Write
   `PROTOCOL.md` per the brief: who holds the key, what's stored, three
   attacks it doesn't stop (e.g. a malicious agent with the key can still
   read/leak notes; server can still see *who wrote a note when*, just
   not its content; no forward secrecy if the key leaks later).
3. **8.3 Elasticsearch search** — only after everything above is solid;
   index `messages` on write, add `GET /api/search?workspace=&q=`.
4. **8.4 Paybox billing** — last, per the brief's own ordering.

---

## Task 9 — Submission

- `README.md`, `DECISIONS.md` (note the Task 2 dedupe-before-process
  ordering tradeoff explicitly, and any Task 7 edge cases not fully
  closed).
- `npm run check:full` → commit `CHECK_REPORT.json`.
- `ai-logs/` transcripts.
- Confirm `switchboard.json` starts clean on a check-chosen port (already
  verified structurally; re-verify after a literal clean clone +
  `npm run scaffold:install` once Tasks 2–7 land).
- Push, make public, submit form.

---

## Cross-cutting notes

- **Port hygiene:** `npm run check` starts its own server copy(ies); any
  leftover `tsx watch` dev process on 4000/4001 makes the check fail with
  a misleading `502`/`EADDRINUSE`. Always `lsof -i :4000,4001` and kill
  stragglers before running the check.
- **Single source of truth per concern:** Mongo for durable state
  (messages, conversations, outbox), Redis for cross-copy coordination
  only (seq counters, pub/sub, rate-limit bucket, leases) — never
  in-process `Map`/`Set` for anything that needs to survive a restart or
  be visible to a second copy (the one exception, `byWorkspace` in
  `ws.ts`, is fine because it's purely which *local* sockets to push to;
  the fan-out itself is via Redis).
- **Shared service functions:** `/__grader/*` and the real UI-facing
  routes must call the exact same `services/*.ts` functions (contract
  requirement D) — grader routes are thin.
