import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { getSession, readSidFromRequest } from '../auth/session.js';
import { getSubscriber } from '../redis.js';
import { channelFor, replayAfter, workspaceFromChannel, type Frame } from './events.js';

// Per-connection state used to make the replay → live hand-off gap-free and
// duplicate-free (Task 5.4):
//
// - `lastSeq`: the highest `seq` actually sent down this socket so far.
//   Both the replay path and the live-push path check against it before
//   sending, so the exact same frame is never delivered twice no matter how
//   the two interleave.
// - `ready`/`buffer`: while a replay is in flight, live frames that arrive
//   for this socket are queued instead of sent immediately — subscribing to
//   the live channel happens *before* the replay query runs, so nothing in
//   between is missed, and queueing (instead of sending right away) keeps
//   frames arriving in order instead of a live frame jumping ahead of
//   replayed history.
type ConnState = { lastSeq: number; ready: boolean; buffer: string[] };

const byWorkspace = new Map<string, Map<WebSocket, ConnState>>();
let subscribed = false;

function ensureSubscriber() {
  if (subscribed) return;
  subscribed = true;
  const sub = getSubscriber();
  sub.psubscribe('events:*');
  sub.on('pmessage', (_pattern, channel, message) => {
    const workspace = workspaceFromChannel(channel);
    const sockets = byWorkspace.get(workspace);
    if (!sockets) return;

    const frame = safeParseFrame(message);
    for (const [ws, state] of sockets) {
      if (ws.readyState !== ws.OPEN) continue;
      if (!state.ready) {
        state.buffer.push(message);
        continue;
      }
      if (frame && frame.seq <= state.lastSeq) continue; // already delivered (replay or an earlier live frame)
      if (frame) state.lastSeq = frame.seq;
      ws.send(message);
    }
  });
}

function safeParseFrame(message: string): Frame | null {
  try {
    return JSON.parse(message) as Frame;
  } catch {
    return null;
  }
}

function subscribeLocal(workspace: string, ws: WebSocket, state: ConnState) {
  let sockets = byWorkspace.get(workspace);
  if (!sockets) byWorkspace.set(workspace, (sockets = new Map()));
  sockets.set(ws, state);
  ws.on('close', () => {
    sockets!.delete(ws);
    if (sockets!.size === 0) byWorkspace.delete(workspace);
  });
}

// Send a replayed/buffered frame only if it's newer than anything already
// sent on this connection, and bump the watermark. Shared by the replay
// loop and the buffer-flush loop so both honor the same dedupe rule.
function sendIfNewer(ws: WebSocket, state: ConnState, raw: string, frame: Frame | null): void {
  if (ws.readyState !== ws.OPEN) return;
  if (frame && frame.seq <= state.lastSeq) return;
  if (frame) state.lastSeq = frame.seq;
  ws.send(raw);
}

function refuse(socket: Socket, status: number, message: string) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/**
 * Attach `GET /ws?workspace=<id>&after=<seq>` to the given HTTP server.
 *
 * - Auth happens during the upgrade, using the same session cookie as the
 *   rest of the API. No session, or not a member of that workspace -> the
 *   upgrade is refused (never opens).
 * - `after` replays everything the client missed (from the durable
 *   `events_log`) before the socket starts receiving live frames, so a
 *   reconnect never loses anything — and nothing arrives twice: live frames
 *   that land mid-replay are buffered then flushed, with every send
 *   deduped against the highest `seq` already delivered.
 * - Live frames are fanned out through Redis pub/sub, so a browser connected
 *   to one copy of the server receives what a different copy processed.
 */
export function attachRealtime(server: Server) {
  ensureSubscriber();
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    void (async () => {
      const url = new URL(req.url ?? '', 'http://internal');
      if (url.pathname !== '/ws') return; // not ours; let other upgrade handlers (if any) see it

      const workspace = url.searchParams.get('workspace');
      if (!workspace) return refuse(socket, 400, 'Bad Request');

      const sid = readSidFromRequest(req);
      const user = await getSession(sid);
      if (!user) return refuse(socket, 401, 'Unauthorized');
      if (!user.workspaces.some((w) => w.id === workspace)) return refuse(socket, 403, 'Forbidden');

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, { workspace, after: url.searchParams.get('after') });
      });
    })().catch(() => {
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    });
  });

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage, ctx: { workspace: string; after: string | null }) => {
    const hasAfter = ctx.after !== null && ctx.after !== '';
    // No `after` -> nothing to replay, go live immediately. With `after`,
    // stay "not ready" (buffering) until the replay below finishes.
    const state: ConnState = { lastSeq: 0, ready: !hasAfter, buffer: [] };
    subscribeLocal(ctx.workspace, ws, state);

    // Heartbeat so dead connections (network drop without a close frame) get
    // cleaned up instead of leaking.
    let alive = true;
    ws.on('pong', () => {
      alive = true;
    });
    const interval = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30000);
    ws.on('close', () => clearInterval(interval));

    if (hasAfter) {
      const afterSeq = Number(ctx.after);
      const startSeq = Number.isFinite(afterSeq) ? afterSeq : 0;

      const goLive = () => {
        state.ready = true;
        const buffered = state.buffer;
        state.buffer = [];
        for (const raw of buffered) sendIfNewer(ws, state, raw, safeParseFrame(raw));
      };

      replayAfter(ctx.workspace, startSeq)
        .then((frames) => {
          for (const frame of frames) sendIfNewer(ws, state, JSON.stringify(frame), frame);
          goLive();
        })
        .catch(() => {
          // Best effort: a replay failure shouldn't strand the connection in
          // "buffering forever" — go live anyway so at least new events flow.
          goLive();
        });
    }
  });

  return wss;
}
