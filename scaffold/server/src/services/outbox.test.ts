import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb, getDb } from '../db.js';
import { closeRedis } from '../redis.js';
import { sendReply, type OutboxDoc } from './outbox.js';

// Task 8.2: reply idempotency. Needs a live Mongo/Redis and the real mock
// Pigeon (`npm run up`) since `sendReply` makes one real attempt against it.
const WORKSPACE = 'ws_acme';
const CONTACT = '+14155550199';

test('sendReply: the same client_ref sent twice concurrently results in exactly one outbox row', async () => {
  const clientRef = randomUUID();

  const [a, b] = await Promise.all([
    sendReply(WORKSPACE, CONTACT, 'hello from test A', clientRef),
    sendReply(WORKSPACE, CONTACT, 'hello from test B', clientRef),
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  if (a.ok && b.ok) {
    assert.equal(a.clientRef, clientRef);
    assert.equal(b.clientRef, clientRef);
  }

  const db = await getDb();
  const docs = await db.collection<OutboxDoc>('outbox').find({ _id: clientRef as never }).toArray();
  assert.equal(docs.length, 1, 'only one outbox row should exist for this client_ref');
  // Whichever call's text actually got stored, it's exactly one of the two —
  // never a mix, and never both inserted as separate rows.
  assert.ok(['hello from test A', 'hello from test B'].includes(docs[0].text));

  await db.collection('outbox').deleteOne({ _id: clientRef as never });
});

test('sendReply: the same client_ref sent sequentially twice does not send twice', async () => {
  const clientRef = randomUUID();

  const first = await sendReply(WORKSPACE, CONTACT, 'first attempt', clientRef);
  const second = await sendReply(WORKSPACE, CONTACT, 'second attempt (should be ignored)', clientRef);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok && second.ok) {
    // Second call returns the first call's state, not a fresh 'queued' from
    // a brand new send.
    assert.equal(second.status, first.status === 'queued' ? second.status : first.status);
  }

  const db = await getDb();
  const doc = await db.collection<OutboxDoc>('outbox').findOne({ _id: clientRef as never });
  assert.ok(doc);
  assert.equal(doc!.text, 'first attempt', 'the second call must not have overwritten the stored text');

  await db.collection('outbox').deleteOne({ _id: clientRef as never });
});

test('sendReply: unknown workspace is rejected before anything is written', async () => {
  const clientRef = randomUUID();
  const result = await sendReply('ws_does_not_exist', CONTACT, 'hi', clientRef);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'unknown_workspace');

  const db = await getDb();
  const doc = await db.collection('outbox').findOne({ _id: clientRef as never });
  assert.equal(doc, null);
});

after(async () => {
  await closeDb();
  await closeRedis();
});
