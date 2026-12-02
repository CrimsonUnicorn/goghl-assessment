import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from './config.js';
import { verifyPigeonSignature } from './pigeon.js';

// Task 8.2: signature verification (valid / tampered / stale). No DB or
// network involved — this is pure function logic, so it's fast and doesn't
// need `npm run up`.

function sign(body: string, t: number, secret = config.pigeon.webhookSecret): string {
  const hex = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${hex}`;
}

test('verifyPigeonSignature: accepts a correctly signed, fresh payload', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'message.inbound' });
  const header = sign(body, Math.floor(Date.now() / 1000));
  const result = verifyPigeonSignature(header, Buffer.from(body));
  assert.deepEqual(result, { ok: true });
});

test('verifyPigeonSignature: rejects a tampered body', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'message.inbound' });
  const header = sign(body, Math.floor(Date.now() / 1000));
  const tampered = JSON.stringify({ id: 'evt_1', type: 'message.status' }); // signed for a different body
  const result = verifyPigeonSignature(header, Buffer.from(tampered));
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'mismatch');
});

test('verifyPigeonSignature: rejects a signature from the wrong secret', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'message.inbound' });
  const header = sign(body, Math.floor(Date.now() / 1000), 'wrong-secret');
  const result = verifyPigeonSignature(header, Buffer.from(body));
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'mismatch');
});

test('verifyPigeonSignature: rejects a stale timestamp (> 5 minutes old)', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'message.inbound' });
  const sixMinutesAgo = Math.floor(Date.now() / 1000) - 6 * 60;
  const header = sign(body, sixMinutesAgo);
  const result = verifyPigeonSignature(header, Buffer.from(body));
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'stale');
});

test('verifyPigeonSignature: rejects a missing header', () => {
  const result = verifyPigeonSignature(undefined, Buffer.from('{}'));
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'malformed');
});

test('verifyPigeonSignature: rejects a malformed header', () => {
  const result = verifyPigeonSignature('not-a-valid-header', Buffer.from('{}'));
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'malformed');
});
