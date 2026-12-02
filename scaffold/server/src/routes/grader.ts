import { Router } from 'express';
import { requireGraderToken } from '../auth/middleware.js';
import { getDb } from '../db.js';
import { getRedis } from '../redis.js';
import { claim } from '../services/conversations.js';
import { buildSnapshot } from '../services/snapshot.js';

export const graderRouter = Router();
graderRouter.use(requireGraderToken);

const APP_COLLECTIONS = ['webhook_events', 'messages', 'outbox', 'conversations', 'events_log'];
// Keys this app owns in Redis, beyond sessions (which must survive a reset)
// and in-flight OIDC login state (harmless to lose, but irrelevant here).
const APP_KEY_PREFIXES = ['seq:', 'ratelimit:', 'lock:'];

graderRouter.post('/__grader/reset', async (_req, res) => {
  const db = await getDb();
  await Promise.all(APP_COLLECTIONS.map((name) => db.collection(name).deleteMany({})));

  const redis = getRedis();
  for (const prefix of APP_KEY_PREFIXES) {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(keys);
  }
  res.status(200).json({ ok: true });
});

graderRouter.get('/__grader/snapshot', async (_req, res) => {
  res.json(await buildSnapshot());
});

// Task 4: idempotent reply via the same service the UI/public API use.
graderRouter.post('/__grader/reply', async (_req, res) => {
  res.status(501).json({ error: 'not implemented yet (Task 4)' });
});

// Task 3.4/3.6: atomic claim via the same service the UI/public API use.
// Contract: `{ workspace, contact, agent }` -> 200 if `agent` now holds it
// (new claim or re-claim by the current holder), 409 if someone else does.
graderRouter.post('/__grader/claim', async (req, res) => {
  const { workspace, contact, agent } = req.body ?? {};
  if (!workspace || !contact || !agent) {
    return res.status(400).json({ error: 'workspace, contact and agent are required' });
  }
  const result = await claim(workspace, contact, agent);
  res.status(result.status === 'conflict' ? 409 : 200).json(result.conversation);
});
