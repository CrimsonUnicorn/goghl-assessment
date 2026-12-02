import { Router } from 'express';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { verifyPigeonSignature } from '../pigeon.js';
import { appendEvent } from '../realtime/events.js';
import { conversationId } from '../services/conversations.js';

export const webhookRouter = Router();

type PigeonEvent = {
  id: string;
  type: string;
  workspace: string;
  occurred_at: string;
  data: Record<string, unknown>;
};

// Status progression never regresses: `delivered`/`failed` can arrive before
// `sent` (PIGEON.md says there is no ordering guarantee). Rank lets an
// out-of-order update be dropped instead of overwriting a later state.
const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, failed: 2 };

// Table from PIGEON.md ("How your endpoint must answer"):
//   bad/missing/stale signature      -> 401, never 5xx
//   unparsable body                  -> 400, never 5xx
//   unknown event type               -> 2xx (ack so Pigeon stops retrying)
//   unknown workspace                -> 2xx, ignore
//   already-processed event id       -> 2xx, do not reprocess
//   status for a message never sent  -> 2xx, ignore (handled in Task 2/4)
webhookRouter.post('/webhooks/pigeon', async (req, res) => {
  const rawBody: Buffer | undefined = (req as unknown as { rawBody?: Buffer }).rawBody;
  const check = verifyPigeonSignature(req.header('x-pigeon-signature'), rawBody ?? Buffer.from(''));
  if (!check.ok) return res.status(401).json({ error: 'invalid signature' });

  let event: PigeonEvent;
  try {
    event = JSON.parse((rawBody ?? Buffer.from('')).toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid json' });
  }
  if (!event || typeof event !== 'object' || !event.id || !event.type) {
    return res.status(400).json({ error: 'malformed event' });
  }

  // Unknown workspace: acknowledge and ignore, never process or store it as
  // if it were real tenant data.
  if (!(event.workspace in config.pigeon.apiKeys)) {
    return res.status(200).json({ ok: true, ignored: 'unknown workspace' });
  }

  const db = await getDb();

  // Idempotent by event id: a repeat (retry, duplicate, or the intentional
  // replay Pigeon sends) is acknowledged without being processed again.
  try {
    await db.collection('webhook_events').insertOne({ _id: event.id as never, type: event.type, workspace: event.workspace, receivedAt: new Date() });
  } catch (e) {
    if (isDuplicateKeyError(e)) return res.status(200).json({ ok: true, duplicate: true });
    throw e;
  }

  try {
    if (event.type === 'message.inbound') {
      await handleInbound(db, event);
    } else if (event.type === 'message.status') {
      await handleStatus(db, event);
    }
    // Unknown type: already recorded in webhook_events above, nothing else
    // to do — ack so Pigeon stops retrying.
  } catch (err) {
    // Processing failed after the event was marked received: log and still
    // ack. (Re-processing on our own retry is out of scope for Task 2; see
    // Task 7 for crash recovery of durable state.)
    console.error('webhook processing failed', event.id, event.type, err);
  }

  res.status(200).json({ ok: true });
});

async function handleInbound(db: Awaited<ReturnType<typeof getDb>>, event: PigeonEvent): Promise<void> {
  const data = event.data as { message_id?: string; from?: string; text?: string };
  if (!data.message_id || !data.from) return; // malformed payload for this type: nothing safe to store

  const workspace = event.workspace;
  const contact = data.from;
  const occurredAt = new Date(event.occurred_at) || new Date();

  await db.collection('conversations').findOneAndUpdate(
    { _id: conversationId(workspace, contact) as never },
    {
      $setOnInsert: { workspace, contact, assignee: null, status: 'open' },
      $set: { lastActivityAt: occurredAt },
    },
    { upsert: true }
  );

  try {
    await db.collection('messages').insertOne({
      _id: data.message_id as never,
      workspace,
      contact,
      direction: 'in',
      text: data.text ?? '',
      occurredAt,
    });
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
    return; // already stored (defense in depth beyond the webhook_events dedupe)
  }

  await appendEvent(workspace, 'message.inbound', { contact, message_id: data.message_id });
}

async function handleStatus(db: Awaited<ReturnType<typeof getDb>>, event: PigeonEvent): Promise<void> {
  const data = event.data as { message_id?: string; client_ref?: string; status?: string };
  if (!data.client_ref || !data.status) return;

  const newRank = STATUS_RANK[data.status];
  if (newRank === undefined) return; // unknown status value: nothing sane to record

  const workspace = event.workspace;
  const result = await db.collection('outbox').findOneAndUpdate(
    {
      _id: data.client_ref as never,
      workspace,
      $or: [{ statusRank: { $exists: false } }, { statusRank: { $lte: newRank } }],
    },
    { $set: { status: data.status, statusRank: newRank, providerMessageId: data.message_id } },
    { returnDocument: 'after' }
  );

  // No match: either we never sent this client_ref (status for a message we
  // never sent -> ignore per PIGEON.md), or it's a stale out-of-order update
  // that would regress the status. Either way, ack and do nothing further.
  if (!result) return;

  await appendEvent(workspace, 'message.status', {
    contact: result.contact,
    client_ref: data.client_ref,
    status: data.status,
  });
}

function isDuplicateKeyError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code: number }).code === 11000;
}
