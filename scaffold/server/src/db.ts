import { MongoClient, type Db } from 'mongodb';
import { config } from './config.js';

let client: MongoClient | undefined;
let indexesReady: Promise<void> | undefined;

// Connects on first use. Call from anywhere: const db = await getDb();
export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl);
    await client.connect();
  }
  return client.db();
}

// For graceful shutdown and test teardown (Task 8.2) — lets a `node --test`
// process exit instead of hanging on an open connection.
export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
    indexesReady = undefined;
  }
}

/**
 * Collections (created lazily by Mongo on first write; indexes made explicit
 * here so every instance that boots agrees on the shape):
 *
 * - webhook_events   dedupe table for inbound Pigeon events. _id = event id.
 * - messages         every inbound message. _id = Pigeon message_id.
 * - outbox           every reply an agent sent or is sending. _id = client_ref.
 *                    This is the durable record a crashed/restarted server
 *                    (or a different copy) resumes from.
 * - conversations    one per (workspace, contact). _id = `${workspace}|${contact}`.
 *                    Shape defined once in `services/conversations.ts`
 *                    (`Conversation` type, `conversationId()` helper).
 * - events_log       the durable, ordered, per-workspace feed the WebSocket
 *                    replays from after a reconnect (`seq` is assigned via
 *                    Redis INCR so it is monotonic across every copy).
 * - notes            Task 8.1 private notes. Server only ever stores
 *                    `{ciphertext, iv}` plus non-secret metadata (who wrote
 *                    it, when, which conversation) — see `PROTOCOL.md`.
 */
export async function ensureIndexes(): Promise<void> {
  if (!indexesReady) {
    indexesReady = (async () => {
      const db = await getDb();
      await Promise.all([
        db.collection('messages').createIndex({ workspace: 1, contact: 1, occurredAt: 1 }),
        db.collection('outbox').createIndex({ workspace: 1, status: 1 }),
        db.collection('outbox').createIndex({ status: 1, nextAttemptAt: 1 }),
        db.collection('outbox').createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
        db.collection('conversations').createIndex({ workspace: 1, lastActivityAt: -1 }),
        db.collection('events_log').createIndex({ workspace: 1, seq: 1 }, { unique: true }),
        db.collection('notes').createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
      ]);
    })();
  }
  return indexesReady;
}
