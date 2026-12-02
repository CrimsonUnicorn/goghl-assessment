import { getDb } from '../db.js';
import { getRedis } from '../redis.js';

export type Frame = { seq: number; type: string; [key: string]: unknown };

const CHANNEL = (workspace: string) => `events:${workspace}`;
const SEQ_KEY = (workspace: string) => `seq:${workspace}`;

/**
 * Durably record one change for a workspace and fan it out live.
 *
 * `seq` comes from a Redis INCR, so it is a single monotonic counter shared
 * by every copy of the server (level 3 requirement), not a per-process
 * variable. The frame is written to Mongo *before* it is published, so a
 * client that reconnects and asks for `after=<seq>` can always recover it
 * from `events_log`, even if nobody was listening on the pub/sub channel at
 * the moment it happened.
 */
export async function appendEvent(workspace: string, type: string, payload: Record<string, unknown>): Promise<Frame> {
  const seq = await getRedis().incr(SEQ_KEY(workspace));
  const frame: Frame = { seq, type, ...payload };
  const db = await getDb();
  await db.collection('events_log').insertOne({ workspace, seq, frame, createdAt: new Date() });
  await getRedis().publish(CHANNEL(workspace), JSON.stringify(frame));
  return frame;
}

export async function replayAfter(workspace: string, afterSeq: number): Promise<Frame[]> {
  const db = await getDb();
  const docs = await db
    .collection('events_log')
    .find({ workspace, seq: { $gt: afterSeq } })
    .sort({ seq: 1 })
    .toArray();
  return docs.map((d) => d.frame as Frame);
}

export function channelFor(workspace: string): string {
  return CHANNEL(workspace);
}

export function workspaceFromChannel(channel: string): string {
  return channel.slice(CHANNEL('').length);
}
