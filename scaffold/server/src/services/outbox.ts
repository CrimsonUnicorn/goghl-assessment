import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { sendPigeonMessage } from '../pigeon.js';
import { appendEvent } from '../realtime/events.js';
import { SEND_TOKEN_RETRY_SECONDS, takeSendToken } from '../redis.js';
import { conversationId } from './conversations.js';

// Identifies this process's worker when it leases an outbox row (Task 7.4).
// Doesn't need to be anything meaningful — just distinct per process.
const INSTANCE_ID = randomUUID();

// Task 4.1 — shared send-reply service.
//
// `/__grader/reply` and the agent-facing `/api/conversations/:contact/reply`
// both call this one function (contract requirement D) instead of each
// re-implementing the outbox write + Pigeon call.
//
// Status progression never regresses: same `STATUS_RANK` table and
// rank-gated update that `routes/webhook.ts`'s `message.status` handler
// uses, since both write to the same `outbox` doc and must agree on which
// update wins when they race (our own "accepted" write vs. Pigeon's async
// status webhook).
export const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, failed: 2 };

export type OutboxStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface OutboxDoc {
  _id: string; // = client_ref
  workspace: string;
  contact: string;
  text: string;
  status: OutboxStatus;
  statusRank: number;
  providerMessageId?: string;
  attempts: number;
  // When the retry worker (Task 4.4) is next allowed to try this row again.
  // Also what Task 7.3's startup recovery scans for.
  nextAttemptAt: Date;
  // Task 7.4: which process is currently attempting this row, and until
  // when. Lets a *different* copy pick up work left behind by one that
  // crashed mid-attempt, once the lease expires — without a separate lock
  // service, just an atomic conditional update on the same document.
  leasedBy?: string;
  leaseExpiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type SendReplyResult =
  | { ok: true; clientRef: string; status: OutboxStatus }
  | { ok: false; reason: 'unknown_workspace' };

function isDuplicateKeyError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code: number }).code === 11000;
}

/**
 * Durable, idempotent reply send.
 *
 * - Unknown workspace -> `{ ok: false }` before anything is written (BRIEF.md:
 *   "a workspace that does not exist is a 4xx" — never stored as if it were
 *   a real pending send).
 * - The outbox row is inserted *before* Pigeon is called (outbox pattern):
 *   a crash between "stored" and "sent to Pigeon" still has a durable record
 *   to resume from (Task 7.3 recovers it on restart).
 * - Same `client_ref` twice — even concurrently — is one send: the second
 *   `insertOne` loses the unique-`_id` race, we catch that and hand back the
 *   existing row instead of sending again.
 * - One inline attempt happens here so the common case returns fast with a
 *   real status. `rate_limited`/`unavailable` leave the row `queued` with
 *   `nextAttemptAt` set; the background worker (`startOutboxWorker`) retries
 *   it from there — the HTTP caller is never blocked on Pigeon recovering.
 *   The shared Redis rate-limit bucket across copies is Task 4.6.
 */
export async function sendReply(workspace: string, contact: string, text: string, clientRef: string): Promise<SendReplyResult> {
  if (!(workspace in config.pigeon.apiKeys)) {
    return { ok: false, reason: 'unknown_workspace' };
  }

  const db = await getDb();
  const now = new Date();

  try {
    await db.collection<OutboxDoc>('outbox').insertOne({
      _id: clientRef as never,
      workspace,
      contact,
      text,
      status: 'queued',
      statusRank: STATUS_RANK.queued,
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    });
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
    // Already seen this client_ref (sequential retry or a concurrent
    // duplicate call that lost the race) — return its current state instead
    // of sending a second message.
    const existing = await db.collection<OutboxDoc>('outbox').findOne({ _id: clientRef as never });
    if (existing) return { ok: true, clientRef, status: existing.status };
    throw e;
  }

  // The reply may be the first activity ever recorded for this contact —
  // mirror the inbound webhook path's upsert so the conversation shows up
  // in the inbox either way.
  await db.collection('conversations').findOneAndUpdate(
    { _id: conversationId(workspace, contact) as never },
    { $setOnInsert: { workspace, contact, assignee: null, status: 'open' }, $set: { lastActivityAt: now } },
    { upsert: true }
  );

  await appendEvent(workspace, 'message.status', { contact, client_ref: clientRef, status: 'queued' });

  // First attempt happens inline so the common case (Pigeon healthy) doesn't
  // wait for the next poll tick. If it hits a 429/503/timeout, the row is
  // left `queued` with `nextAttemptAt` set — the background worker (below)
  // picks it up from there. Pigeon dedupes on `Idempotency-Key`, so even the
  // rare overlap between this inline attempt and a worker tick racing it is
  // safe: at worst two HTTP calls with the same client_ref, never two sends.
  await attemptSend(db, workspace, contact, text, clientRef, 0);

  return { ok: true, clientRef, status: 'queued' };
}

// Exponential backoff ceiling for `unavailable` (503/timeout/connection
// error) — Pigeon gives no `Retry-After` for those, unlike 429.
const MAX_BACKOFF_SECONDS = 60;

async function attemptSend(
  db: Awaited<ReturnType<typeof getDb>>,
  workspace: string,
  contact: string,
  text: string,
  clientRef: string,
  attempts: number
): Promise<void> {
  // Task 4.6: respect Pigeon's per-workspace token bucket (8 burst, 4/s
  // refill) ourselves, shared across every server copy via Redis. If the
  // bucket's empty, treat it exactly like a 429 — reschedule without even
  // spending an HTTP call on Pigeon (which would just answer 429 anyway).
  const hasToken = await takeSendToken(workspace);
  if (!hasToken) {
    await scheduleRetry(db, workspace, clientRef, attempts, SEND_TOKEN_RETRY_SECONDS);
    return;
  }

  const result = await sendPigeonMessage(workspace, contact, text, clientRef);
  if (result.outcome === 'accepted') {
    await updateOutboxStatus(db, workspace, contact, clientRef, 'sent', result.providerId);
  } else if (result.outcome === 'rejected') {
    await updateOutboxStatus(db, workspace, contact, clientRef, 'failed');
  } else if (result.outcome === 'rate_limited') {
    // Respect Pigeon's own backoff hint exactly — don't guess.
    await scheduleRetry(db, workspace, clientRef, attempts, result.retryAfterSeconds);
  } else {
    // unavailable: 503, timeout, or connection error. The message may still
    // have been accepted and be slow (PIGEON.md) — status stays `queued`,
    // never regressed to `failed`, and we keep retrying with the same
    // client_ref (safe to repeat indefinitely thanks to Pigeon's
    // idempotency key) until it resolves to accepted/rejected. Never drop.
    const delaySeconds = Math.min(MAX_BACKOFF_SECONDS, 2 ** attempts);
    await scheduleRetry(db, workspace, clientRef, attempts, delaySeconds);
  }
}

async function scheduleRetry(
  db: Awaited<ReturnType<typeof getDb>>,
  workspace: string,
  clientRef: string,
  attempts: number,
  delaySeconds: number
): Promise<void> {
  await db.collection<OutboxDoc>('outbox').updateOne(
    { _id: clientRef as never, workspace, status: 'queued' },
    {
      $set: { nextAttemptAt: new Date(Date.now() + delaySeconds * 1000), updatedAt: new Date(), attempts: attempts + 1 },
      // Release the lease immediately rather than let it ride out its full
      // 60s: a 429/short-backoff retry might be due again in under a
      // second, and the lease is only meant to reclaim work from a *dead*
      // process, not block a live one's own next attempt.
      $unset: { leasedBy: '', leaseExpiresAt: '' },
    }
  );
  // No match: the row already moved past `queued` (e.g. the webhook or a
  // racing attempt already resolved it) — nothing to reschedule.
}

// --- Task 4.4/7.3/7.4: retry/backoff worker, crash & multi-copy safe --------
//
// Polls for `outbox` rows that are `queued` and due (`nextAttemptAt <=
// now`) and retries them. This is what turns "left `queued` after a
// 429/503/timeout, or after a crash" into "eventually sent" without
// blocking the original HTTP caller or needing a separate recovery step —
// a row left `queued` by a process that died is indistinguishable from one
// that's merely waiting for its next backoff attempt, and both are picked
// up the same way.
//
// Each row is claimed one at a time via an atomic, conditional
// `findOneAndUpdate` (the lease) before being attempted — this is what
// makes it safe for multiple server copies to run this same poll loop
// concurrently (Task 7.2): two copies racing for the same row can't both
// win, and a copy that crashes mid-attempt only blocks that row for the
// lease's lifetime (60s), after which any other live copy's next tick
// claims it (Task 7.4's "picked up within 60s").
const POLL_INTERVAL_MS = 1000;
const BATCH_SIZE = 20;
const LEASE_MS = 60_000;

let pollTimer: ReturnType<typeof setInterval> | undefined;
let polling = false;

export function startOutboxWorker(): void {
  if (pollTimer) return;
  void pollOnce(); // Task 7.3: recover anything left `queued` immediately on boot, don't wait for the first tick
  pollTimer = setInterval(() => {
    void pollOnce();
  }, POLL_INTERVAL_MS);
}

export function stopOutboxWorker(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
}

async function claimDueRow(db: Awaited<ReturnType<typeof getDb>>): Promise<OutboxDoc | null> {
  const now = new Date();
  return db.collection<OutboxDoc>('outbox').findOneAndUpdate(
    {
      status: 'queued',
      nextAttemptAt: { $lte: now },
      // Free to claim if nobody holds the lease, or the holder's lease has
      // expired (presumed dead — this is the only signal we need, no
      // heartbeat or liveness check against the other process required).
      $or: [{ leaseExpiresAt: { $exists: false } }, { leaseExpiresAt: { $lt: now } }],
    },
    { $set: { leasedBy: INSTANCE_ID, leaseExpiresAt: new Date(now.getTime() + LEASE_MS) } },
    { returnDocument: 'after' }
  );
}

async function pollOnce(): Promise<void> {
  if (polling) return; // previous tick still running on this process; don't overlap with ourselves
  polling = true;
  try {
    const db = await getDb();
    for (let i = 0; i < BATCH_SIZE; i++) {
      const doc = await claimDueRow(db);
      if (!doc) break; // nothing left to claim right now
      try {
        await attemptSend(db, doc.workspace, doc.contact, doc.text, doc._id, doc.attempts ?? 0);
      } catch (err) {
        console.error('outbox retry attempt failed', doc._id, err);
      }
    }
  } catch (err) {
    console.error('outbox worker poll failed', err);
  } finally {
    polling = false;
  }
}

async function updateOutboxStatus(
  db: Awaited<ReturnType<typeof getDb>>,
  workspace: string,
  contact: string,
  clientRef: string,
  status: OutboxStatus,
  providerMessageId?: string
): Promise<void> {
  const newRank = STATUS_RANK[status];
  const result = await db.collection<OutboxDoc>('outbox').findOneAndUpdate(
    {
      _id: clientRef as never,
      workspace,
      $or: [{ statusRank: { $exists: false } }, { statusRank: { $lte: newRank } }],
    },
    { $set: { status, statusRank: newRank, providerMessageId, updatedAt: new Date() }, $unset: { leasedBy: '', leaseExpiresAt: '' } },
    { returnDocument: 'after' }
  );
  if (!result) return; // a later status (e.g. from the webhook) already won; don't regress it

  await appendEvent(workspace, 'message.status', { contact, client_ref: clientRef, status });
}
