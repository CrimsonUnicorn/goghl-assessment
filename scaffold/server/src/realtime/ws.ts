import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { getSession, readSidFromRequest } from '../auth/session.js';
import { getSubscriber } from '../redis.js';
import { channelFor, replayAfter, workspaceFromChannel } from './events.js';

const byWorkspace = new Map<string, Set<WebSocket>>();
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
    for (const ws of sockets) if (ws.readyState === ws.OPEN) ws.send(message);
  });
}

function subscribeLocal(workspace: string, ws: WebSocket) {
  let set = byWorkspace.get(workspace);
  if (!set) byWorkspace.set(workspace, (set = new Set()));
  set.add(ws);
  ws.on('close', () => {
    set!.delete(ws);
    if (set!.size === 0) byWorkspace.delete(workspace);
  });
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
 *   reconnect never loses anything.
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
    subscribeLocal(ctx.workspace, ws);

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

    if (ctx.after !== null && ctx.after !== '') {
      const afterSeq = Number(ctx.after);
      replayAfter(ctx.workspace, Number.isFinite(afterSeq) ? afterSeq : 0)
        .then((frames) => {
          for (const frame of frames) if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
        })
        .catch(() => {
          /* best effort: a replay failure should not drop the live connection */
        });
    }
  });

  return wss;
}
