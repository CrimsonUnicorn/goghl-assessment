import { getDb } from '../db.js';
import { appendEvent } from '../realtime/events.js';

// Task 3.1 — shared conversation data model.
//
// One document per (workspace, contact) pair. `_id` encodes both so the
// webhook inbound path, the `/api/conversations*` routes, and
// `/__grader/claim` all agree on identity without a second lookup.
//
// Lifecycle:
//   - created on first inbound message (webhook.ts) OR on first claim
//     (Task 3.6) — whichever happens first, via upsert with the same key.
//   - `assignee` starts `null`, set by claim (Task 3.4).
//   - `status` starts `'open'`, toggled by close/reopen (Task 3.5).
//   - `lastActivityAt` bumped by any inbound/outbound message.
export type ConversationStatus = 'open' | 'closed';

export interface Conversation {
  _id: string;
  workspace: string;
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  lastActivityAt: Date;
}

// The one place the `${workspace}|${contact}` key is built, so every
// reader/writer (webhook ingestion, API routes, grader routes) derives the
// same `_id` for the same pair.
export function conversationId(workspace: string, contact: string): string {
  return `${workspace}|${contact}`;
}

// Shape returned to API/UI/grader consumers — never leaks `_id`.
export interface ConversationDTO {
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  lastActivityAt: Date;
}

export function toConversationDTO(doc: Partial<Conversation> & { contact: string }): ConversationDTO {
  return {
    contact: doc.contact,
    assignee: doc.assignee ?? null,
    status: (doc.status as ConversationStatus) ?? 'open',
    lastActivityAt: doc.lastActivityAt as Date,
  };
}

// --- Task 3.2: paginated listing -------------------------------------------
//
// Cursor-based, not `skip`-based: `lastActivityAt` changes on every new
// message, so an offset would skip/repeat rows as conversations jump to the
// top mid-pagination. The cursor instead pins "strictly older than the last
// row I saw", tie-broken by `_id` so two conversations with the exact same
// timestamp still get a stable, total order.
export interface ConversationPage {
  items: ConversationDTO[];
  nextCursor: string | null;
}

// Generic opaque cursor: a timestamp field + `_id` tiebreaker, shared by
// conversation listing (3.2) and message listing (3.3) — same reasoning
// applies to both (the sort key changes underneath a `skip`-based page).
interface DecodedCursor {
  value: string; // ISO timestamp of the sort field
  id: string;
}

function encodeCursor(c: DecodedCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): DecodedCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof parsed?.value === 'string' && typeof parsed?.id === 'string') return parsed;
    return null;
  } catch {
    return null; // malformed/tampered cursor: treat as "no cursor" (first page)
  }
}

export async function listConversations(
  workspace: string,
  opts: { cursor?: string; limit?: number } = {}
): Promise<ConversationPage> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
  const db = await getDb();

  const filter: Record<string, unknown> = { workspace };
  const decoded = opts.cursor ? decodeCursor(opts.cursor) : null;
  if (decoded) {
    const lastActivityAt = new Date(decoded.value);
    filter.$or = [
      { lastActivityAt: { $lt: lastActivityAt } },
      { lastActivityAt, _id: { $lt: decoded.id } },
    ];
  }

  // Fetch one extra row to know whether a next page exists without a
  // separate count query.
  const docs = await db
    .collection<Conversation>('conversations')
    .find(filter)
    .sort({ lastActivityAt: -1, _id: -1 })
    .limit(limit + 1)
    .toArray();

  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor({ value: new Date(last.lastActivityAt).toISOString(), id: String(last._id) }) : null;

  return { items: page.map((d) => toConversationDTO(d)), nextCursor };
}

// --- Task 3.3: per-conversation message history -----------------------------
//
// Oldest-first (matches how a chat thread reads top-to-bottom). Paginated
// the same cursor way as 3.2: `occurredAt` + `_id` tiebreaker, "strictly
// after the last row I saw" since we're walking forward in time.
//
// Inbound and outbound live in two different collections (`messages` /
// `outbox` — see `db.ts`), so a single thread is a merge of both, sorted by
// timestamp. Pagination stays correct across the merge because the top
// `limit+1` of a merge of two sorted streams is always contained within the
// top `limit+1` of each stream individually — so querying `limit+1` from
// each side before merging is enough, not just `limit`.
export interface MessageDTO {
  message_id: string;
  direction: 'in' | 'out';
  text: string;
  occurredAt: Date;
  // Only present for outbound messages — Task 6.5's status badge
  // (queued/sent/delivered/failed) reads straight off this instead of the
  // client having to separately correlate `message.status` WS frames by
  // `client_ref` against already-persisted history.
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
}

export interface MessagePage {
  items: MessageDTO[];
  nextCursor: string | null;
}

export async function getMessages(
  workspace: string,
  contact: string,
  opts: { cursor?: string; limit?: number } = {}
): Promise<MessagePage> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const db = await getDb();

  const decoded = opts.cursor ? decodeCursor(opts.cursor) : null;
  const inboundFilter: Record<string, unknown> = { workspace, contact };
  const outboundFilter: Record<string, unknown> = { workspace, contact };
  if (decoded) {
    const ts = new Date(decoded.value);
    // `messages` (inbound) is timestamped `occurredAt`; `outbox` (outbound)
    // is timestamped `createdAt` — different field, same role in the merge.
    inboundFilter.$or = [{ occurredAt: { $gt: ts } }, { occurredAt: ts, _id: { $gt: decoded.id } }];
    outboundFilter.$or = [{ createdAt: { $gt: ts } }, { createdAt: ts, _id: { $gt: decoded.id } }];
  }

  const [inboundDocs, outboundDocs] = await Promise.all([
    db.collection('messages').find(inboundFilter).sort({ occurredAt: 1, _id: 1 }).limit(limit + 1).toArray(),
    db.collection('outbox').find(outboundFilter).sort({ createdAt: 1, _id: 1 }).limit(limit + 1).toArray(),
  ]);

  const combined: MessageDTO[] = [
    ...inboundDocs.map((d) => ({
      message_id: String(d._id),
      direction: 'in' as const,
      text: (d.text as string) ?? '',
      occurredAt: d.occurredAt as Date,
    })),
    ...outboundDocs.map((d) => ({
      message_id: String(d._id), // outbox's _id is the client_ref
      direction: 'out' as const,
      text: (d.text as string) ?? '',
      occurredAt: d.createdAt as Date,
      status: d.status as MessageDTO['status'],
    })),
  ];

  combined.sort((a, b) => {
    const diff = a.occurredAt.getTime() - b.occurredAt.getTime();
    if (diff !== 0) return diff;
    return a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0;
  });

  const hasMore = combined.length > limit;
  const page = hasMore ? combined.slice(0, limit) : combined;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ value: last.occurredAt.toISOString(), id: last.message_id }) : null;

  return { items: page, nextCursor };
}

// --- Task 3.4 / 3.6: atomic claim --------------------------------------------
//
// Six concurrent claims on the same contact must resolve to exactly one
// winner. Mongo's `findOneAndUpdate` is atomic per-document, so the filter
// `{ _id, assignee: null }` is the whole mechanism — no separate Redis lock
// needed. `upsert: true` also satisfies 3.6 ("claim creates the conversation
// if the contact hasn't written yet") for free: the same call that claims an
// existing open conversation also creates one from nothing.
//
// Quirk this has to work around: Mongo's upsert only treats a document as
// "matched" if the full filter (including `assignee: null`) passes. If a
// document exists with that `_id` but a different (or the same) assignee,
// the filter doesn't match, upsert tries to *insert* anyway, and collides on
// the existing `_id` with a duplicate-key error. So every "already claimed"
// case — by this agent or another — surfaces as that error, not as a clean
// "no match". We catch it and re-read the document to tell the two cases
// apart.
export type ClaimResult = { status: 'claimed' | 'already-holder' | 'conflict'; conversation: ConversationDTO };

function isDuplicateKeyError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code: number }).code === 11000;
}

export async function claim(workspace: string, contact: string, agent: string, attempt = 0): Promise<ClaimResult> {
  const db = await getDb();
  const collection = db.collection<Conversation>('conversations');
  const id = conversationId(workspace, contact);

  try {
    const result = await collection.findOneAndUpdate(
      { _id: id as never, assignee: null },
      { $set: { assignee: agent }, $setOnInsert: { workspace, contact, status: 'open', lastActivityAt: new Date() } },
      { upsert: true, returnDocument: 'after' }
    );
    if (!result) throw new Error('claim upsert returned no document');
    await appendEvent(workspace, 'conversation.assigned', { contact, assignee: agent });
    return { status: 'claimed', conversation: toConversationDTO(result) };
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;

    const existing = await collection.findOne({ _id: id as never });
    if (!existing) {
      // Vanishingly rare timing window (lost the insert race, then the doc
      // disappeared before we could re-read it). Bounded retry, then give up.
      if (attempt >= 3) throw e;
      return claim(workspace, contact, agent, attempt + 1);
    }
    if (existing.assignee === agent) {
      // Holder re-claiming: contract says 200, no state change, no re-broadcast.
      return { status: 'already-holder', conversation: toConversationDTO(existing) };
    }
    if (existing.assignee === null) {
      // Someone released the claim between our failed insert and this read;
      // retry so the null-filter branch can win it cleanly this time.
      if (attempt >= 3) throw e;
      return claim(workspace, contact, agent, attempt + 1);
    }
    return { status: 'conflict', conversation: toConversationDTO(existing) };
  }
}

// --- Task 3.5: close/reopen --------------------------------------------------
//
// Unlike claim, close/reopen don't create a conversation out of nothing —
// there's nothing sensible to close if the contact has never written and
// nobody has claimed it yet. `null` return means "no such conversation",
// mapped to 404 by the route.
export async function setStatus(
  workspace: string,
  contact: string,
  status: ConversationStatus
): Promise<ConversationDTO | null> {
  const db = await getDb();
  const id = conversationId(workspace, contact);

  const result = await db
    .collection<Conversation>('conversations')
    .findOneAndUpdate({ _id: id as never }, { $set: { status } }, { returnDocument: 'after' });
  if (!result) return null;

  await appendEvent(workspace, status === 'closed' ? 'conversation.closed' : 'conversation.reopened', { contact });
  return toConversationDTO(result);
}
