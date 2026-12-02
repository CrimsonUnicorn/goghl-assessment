// Task 6.6 (pulled forward): WebSocket client. The conversation list (6.3)
// and conversation view (6.4) both need live frames, so this is built now
// rather than left until 6.6 — 6.6 just gets to point back here once it
// comes up.
export interface Frame {
  seq: number;
  type: string;
  [key: string]: unknown;
}

type FrameHandler = (frame: Frame) => void;

const INITIAL_RETRY_MS = 500;
const MAX_RETRY_MS = 10_000;

/**
 * Connect to `GET /ws?workspace=<id>`, re-connecting with `?after=<lastSeq>`
 * on drop (exponential backoff, capped) so a reconnect replays exactly what
 * was missed instead of starting from scratch or losing frames.
 *
 * Returns a cleanup function — call it to close the socket and stop
 * reconnecting (e.g. on unmount or workspace switch).
 */
export function connectWorkspaceSocket(workspace: string, onFrame: FrameHandler): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = INITIAL_RETRY_MS;
  let lastSeq = 0;

  function connect() {
    if (closed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const params = new URLSearchParams({ workspace });
    if (lastSeq > 0) params.set('after', String(lastSeq));
    socket = new WebSocket(`${protocol}://${window.location.host}/ws?${params.toString()}`);

    socket.onopen = () => {
      retryDelay = INITIAL_RETRY_MS; // reset backoff once a connection succeeds
    };

    socket.onmessage = (event) => {
      let frame: Frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return; // malformed frame: ignore rather than crash the socket handler
      }
      if (typeof frame.seq === 'number') lastSeq = Math.max(lastSeq, frame.seq);
      onFrame(frame);
    };

    socket.onclose = () => {
      if (closed) return;
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2);
    };

    socket.onerror = () => {
      socket?.close();
    };
  }

  connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    socket?.close();
  };
}
