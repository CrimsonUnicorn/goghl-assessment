import { getDb } from '../db.js';

/**
 * Shape required by BRIEF.md:
 *
 * {
 *   "workspaces": {
 *     "ws_acme": {
 *       "contacts": { "+1415...": { "inbound": ["pmsg_..."], "assignee": "u_ben" } },
 *       "outbound": { "<client_ref>": "delivered" }
 *     }
 *   }
 * }
 */
export async function buildSnapshot() {
  const db = await getDb();
  const [conversations, messages, outbox] = await Promise.all([
    db.collection('conversations').find({}).toArray(),
    db
      .collection('messages')
      .find({ direction: 'in' })
      .sort({ occurredAt: 1 })
      .toArray(),
    db.collection('outbox').find({}).toArray(),
  ]);

  const workspaces: Record<string, { contacts: Record<string, { inbound: string[]; assignee: string | null }>; outbound: Record<string, string> }> = {};

  const wsEntry = (workspace: string) => (workspaces[workspace] ??= { contacts: {}, outbound: {} });

  for (const c of conversations) {
    wsEntry(c.workspace).contacts[c.contact] = { inbound: [], assignee: c.assignee ?? null };
  }
  for (const m of messages) {
    const contact = wsEntry(m.workspace).contacts[m.contact] ??= { inbound: [], assignee: null };
    contact.inbound.push(String(m._id));
  }
  for (const o of outbox) {
    wsEntry(o.workspace).outbound[String(o._id)] = o.status;
  }

  return { workspaces };
}
