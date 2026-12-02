import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb, getDb } from '../db.js';
import { closeRedis } from '../redis.js';
import { claim, conversationId, setStatus } from './conversations.js';

// Task 8.2: claim race condition. Needs a live Mongo (and Redis, via
// appendEvent's seq counter) — run `npm run up` first.
const WORKSPACE = 'ws_acme';

function uniqueContact(label: string): string {
  return `+1test${label}${Date.now()}${Math.floor(Math.random() * 1000)}`;
}

test('claim: six concurrent claims on the same contact resolve to exactly one winner', async () => {
  const contact = uniqueContact('race');
  const agents = ['agent_1', 'agent_2', 'agent_3', 'agent_4', 'agent_5', 'agent_6'];

  const results = await Promise.all(agents.map((agent) => claim(WORKSPACE, contact, agent)));

  const claimed = results.filter((r) => r.status === 'claimed');
  const conflicts = results.filter((r) => r.status === 'conflict');
  assert.equal(claimed.length, 1, 'exactly one agent should win the claim');
  assert.equal(conflicts.length, agents.length - 1, 'everyone else should see a conflict');

  // The winner is whichever conversation doc now exists, and it's consistent
  // across every response (including the conflicting ones, which report who
  // actually holds it).
  const winner = claimed[0];
  for (const r of results) {
    assert.equal(r.conversation.assignee, winner.conversation.assignee);
  }

  const db = await getDb();
  await db.collection('conversations').deleteOne({ _id: conversationId(WORKSPACE, contact) as never });
});

test('claim: the current holder re-claiming gets "already-holder", not a conflict', async () => {
  const contact = uniqueContact('reclaim');
  const first = await claim(WORKSPACE, contact, 'agent_a');
  assert.equal(first.status, 'claimed');

  const second = await claim(WORKSPACE, contact, 'agent_a');
  assert.equal(second.status, 'already-holder');
  assert.equal(second.conversation.assignee, 'agent_a');

  const other = await claim(WORKSPACE, contact, 'agent_b');
  assert.equal(other.status, 'conflict');
  assert.equal(other.conversation.assignee, 'agent_a');

  const db = await getDb();
  await db.collection('conversations').deleteOne({ _id: conversationId(WORKSPACE, contact) as never });
});

test('claim: creates the conversation if the contact has not written yet (3.6)', async () => {
  const contact = uniqueContact('fresh');
  const db = await getDb();
  const before = await db.collection('conversations').findOne({ _id: conversationId(WORKSPACE, contact) as never });
  assert.equal(before, null);

  const result = await claim(WORKSPACE, contact, 'agent_z');
  assert.equal(result.status, 'claimed');

  const after_ = await db.collection('conversations').findOne({ _id: conversationId(WORKSPACE, contact) as never });
  assert.ok(after_);
  assert.equal(after_!.status, 'open');

  await db.collection('conversations').deleteOne({ _id: conversationId(WORKSPACE, contact) as never });
});

test('setStatus: close then reopen round-trips, and a nonexistent conversation returns null', async () => {
  const contact = uniqueContact('close');
  await claim(WORKSPACE, contact, 'agent_c');

  const closed = await setStatus(WORKSPACE, contact, 'closed');
  assert.equal(closed?.status, 'closed');

  const reopened = await setStatus(WORKSPACE, contact, 'open');
  assert.equal(reopened?.status, 'open');

  const missing = await setStatus(WORKSPACE, uniqueContact('never-existed'), 'closed');
  assert.equal(missing, null);

  const db = await getDb();
  await db.collection('conversations').deleteOne({ _id: conversationId(WORKSPACE, contact) as never });
});

after(async () => {
  await closeDb();
  await closeRedis();
});
