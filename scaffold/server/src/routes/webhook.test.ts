import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { config } from '../config.js';
import { closeDb, getDb } from '../db.js';
import { closeRedis } from '../redis.js';
import { webhookRouter } from './webhook.js';

// Task 8.2: webhook idempotency, signature verification, and status rank
// non-regression — exercised as real HTTP requests against the actual
// route (not a reimplementation), the same way Pigeon would call it.
// Needs a live Mongo/Redis (`npm run up`).

function sign(body: string, t: number, secret = config.pigeon.webhookSecret): string {
  const hex = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${hex}`;
}

let baseUrl: string;
let server: ReturnType<typeof createServer>;

before(async () => {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(webhookRouter);
  // Same error handler as index.ts: a body we can't parse is a 400, never a
  // bare Express 500 — this test app must match production behavior here.
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'body' in (err as object)) {
      return res.status(400).json({ error: 'invalid json' });
    }
    next(err);
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDb();
  await closeRedis();
});

async function postWebhook(body: string, header: string): Promise<Response> {
  return fetch(`${baseUrl}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': header },
    body,
  });
}

test('webhook: bad signature -> 401', async () => {
  const body = JSON.stringify({ id: randomUUID(), type: 'message.inbound', workspace: 'ws_acme', occurred_at: new Date().toISOString(), data: {} });
  const res = await postWebhook(body, sign(body, Math.floor(Date.now() / 1000), 'wrong-secret'));
  assert.equal(res.status, 401);
});

test('webhook: missing signature -> 401', async () => {
  const body = JSON.stringify({ id: randomUUID(), type: 'message.inbound', workspace: 'ws_acme', occurred_at: new Date().toISOString(), data: {} });
  const res = await fetch(`${baseUrl}/webhooks/pigeon`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal(res.status, 401);
});

test('webhook: stale timestamp -> 401', async () => {
  const body = JSON.stringify({ id: randomUUID(), type: 'message.inbound', workspace: 'ws_acme', occurred_at: new Date().toISOString(), data: {} });
  const sixMinutesAgo = Math.floor(Date.now() / 1000) - 6 * 60;
  const res = await postWebhook(body, sign(body, sixMinutesAgo));
  assert.equal(res.status, 401);
});

test('webhook: unknown workspace -> 2xx, ignored (not stored)', async () => {
  const eventId = randomUUID();
  const body = JSON.stringify({ id: eventId, type: 'message.inbound', workspace: 'ws_does_not_exist', occurred_at: new Date().toISOString(), data: {} });
  const res = await postWebhook(body, sign(body, Math.floor(Date.now() / 1000)));
  assert.equal(res.status, 200);

  const db = await getDb();
  const dedupe = await db.collection('webhook_events').findOne({ _id: eventId as never });
  assert.equal(dedupe, null, 'an unknown-workspace event must not be recorded as processed');
});

test('webhook: message.inbound is idempotent by event id — a resend does not duplicate the message', async () => {
  const eventId = randomUUID();
  const messageId = randomUUID();
  const contact = `+1test${Date.now()}`;
  const body = JSON.stringify({
    id: eventId,
    type: 'message.inbound',
    workspace: 'ws_acme',
    occurred_at: new Date().toISOString(),
    data: { message_id: messageId, from: contact, text: 'hello' },
  });
  const header = sign(body, Math.floor(Date.now() / 1000));

  const first = await postWebhook(body, header);
  assert.equal(first.status, 200);
  const second = await postWebhook(body, header); // exact same event id, as a retry/replay would send
  assert.equal(second.status, 200);

  const db = await getDb();
  const count = await db.collection('messages').countDocuments({ _id: messageId as never });
  assert.equal(count, 1, 'the message must only be stored once despite the duplicate webhook delivery');

  await db.collection('messages').deleteOne({ _id: messageId as never });
  await db.collection('conversations').deleteOne({ _id: `ws_acme|${contact}` as never });
});

test('webhook: message.status does not regress a later status to an earlier one', async () => {
  const clientRef = randomUUID();
  const db = await getDb();
  // Seed an outbox row as if we'd already sent it and Pigeon already
  // confirmed delivery — the realistic "delivered arrived, now a stale
  // 'sent' shows up late" scenario PIGEON.md warns about.
  await db.collection('outbox').insertOne({
    _id: clientRef as never,
    workspace: 'ws_acme',
    contact: '+14155550101',
    text: 'hi',
    status: 'delivered',
    statusRank: 2,
    attempts: 0,
    nextAttemptAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const body = JSON.stringify({
    id: randomUUID(),
    type: 'message.status',
    workspace: 'ws_acme',
    occurred_at: new Date().toISOString(),
    data: { client_ref: clientRef, status: 'sent' }, // out of order: arrives after 'delivered'
  });
  const res = await postWebhook(body, sign(body, Math.floor(Date.now() / 1000)));
  assert.equal(res.status, 200); // still acked...

  const doc = await db.collection('outbox').findOne({ _id: clientRef as never });
  assert.equal(doc?.status, 'delivered', 'status must not regress from delivered back to sent');

  await db.collection('outbox').deleteOne({ _id: clientRef as never });
});

test('webhook: status update for a client_ref we never sent is ignored, still 2xx', async () => {
  const body = JSON.stringify({
    id: randomUUID(),
    type: 'message.status',
    workspace: 'ws_acme',
    occurred_at: new Date().toISOString(),
    data: { client_ref: randomUUID(), status: 'delivered' },
  });
  const res = await postWebhook(body, sign(body, Math.floor(Date.now() / 1000)));
  assert.equal(res.status, 200);
});

test('webhook: unparsable body -> 400, never 5xx', async () => {
  const body = '{not valid json';
  const res = await postWebhook(body, sign(body, Math.floor(Date.now() / 1000)));
  assert.equal(res.status, 400);
});
