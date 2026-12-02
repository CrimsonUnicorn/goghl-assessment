import { config } from '../config.js';
import { getDb } from '../db.js';
import { sendPigeonMessage } from '../pigeon.js';
import { appendEvent } from '../realtime/events.js';
import { SEND_TOKEN_RETRY_SECONDS, takeSendToken } from '../redis.js';
import { conversationId } from './conversations.js';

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
    }
  );
  // No match: the row already moved past `queued` (e.g. the webhook or a
  // racing attempt already resolved it) — nothing to reschedule.
}

// --- Task 4.4: retry/backoff worker ------------------------------------------
//
// Polls for `outbox` rows that are `queued` and due (`nextAttemptAt <=
// now`) and retries them. This is what turns "left `queued` after a
// 429/503/timeout" into "eventually sent" without blocking the original
// HTTP caller. Single-process only for now — picking up rows left behind by
// a *different* crashed copy (lease/expiry across instances) is Task 7.4;
// this worker only needs to not duplicate work against itself, which the
// `polling` guard below handles.
const POLL_INTERVAL_MS = 1000;
const BATCH_SIZE = 20;

let pollTimer: ReturnType<typeof setInterval> | undefined;
let polling = false;

export function startOutboxWorker(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void pollOnce();
  }, POLL_INTERVAL_MS);
}

export function stopOutboxWorker(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
}

async function pollOnce(): Promise<void> {
  if (polling) return; // previous tick still running; don't overlap with ourselves
  polling = true;
  try {
    const db = await getDb();
    const due = await db
      .collection<OutboxDoc>('outbox')
      .find({ status: 'queued', nextAttemptAt: { $lte: new Date() } })
      .limit(BATCH_SIZE)
      .toArray();

    for (const doc of due) {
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
    { $set: { status, statusRank: newRank, providerMessageId, updatedAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!result) return; // a later status (e.g. from the webhook) already won; don't regress it

  await appendEvent(workspace, 'message.status', { contact, client_ref: clientRef, status });
}
