import { Router } from 'express';
import { getDb } from '../db.js';
import { verifyPigeonSignature } from '../pigeon.js';

export const webhookRouter = Router();

type PigeonEvent = {
  id: string;
  type: string;
  workspace: string;
  occurred_at: string;
  data: Record<string, unknown>;
};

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

  const db = await getDb();

  // Idempotent by event id: a repeat (retry, duplicate, or the intentional
  // replay Pigeon sends) is acknowledged without being processed again.
  try {
    await db.collection('webhook_events').insertOne({ _id: event.id as never, type: event.type, workspace: event.workspace, receivedAt: new Date() });
  } catch (e) {
    if (isDuplicateKeyError(e)) return res.status(200).json({ ok: true, duplicate: true });
    throw e;
  }

  // TODO (Task 2): dispatch on event.type ('message.inbound' | 'message.status'),
  // store the message / update conversation / outbox, bump the per-workspace
  // seq via appendEvent(), and broadcast over the WebSocket. Unknown types
  // and unknown workspaces are acknowledged here and simply ignored.
  res.status(200).json({ ok: true });
});

function isDuplicateKeyError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code: number }).code === 11000;
}
