import express from 'express';
import { createServer } from 'node:http';
import { loadSession } from './auth/middleware.js';
import { config } from './config.js';
import { ensureIndexes } from './db.js';
import { attachRealtime } from './realtime/ws.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { graderRouter } from './routes/grader.js';
import { webhookRouter } from './routes/webhook.js';
import { startOutboxWorker } from './services/outbox.js';

const app = express();

// CORS for the dev frontend (and anything else at WEB_ORIGIN), with cookies.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', config.webOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Headers', 'content-type,x-grader-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Capture the raw bytes alongside the parsed body: the Pigeon webhook
// signature is computed over the raw request body, not a re-serialization
// of the parsed JSON.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody: Buffer }).rawBody = buf;
    },
  })
);

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.use(loadSession);
app.use(authRouter);
app.use(apiRouter);
app.use(webhookRouter);
app.use(graderRouter);

// Central error handler: a body we can't parse is a client mistake (400),
// never a 5xx — matters most for the public, unauthenticated webhook.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'body' in (err as object)) {
    return res.status(400).json({ error: 'invalid json' });
  }
  next(err);
});

// A plain http server, so WebSockets can attach to the same port.
const server = createServer(app);
attachRealtime(server);

ensureIndexes()
  .catch((err) => console.error('failed to ensure Mongo indexes', err))
  .finally(() => {
    // Task 4.4: resumes any `queued` reply left behind by a rate limit,
    // outage, or (once Task 7.3 adds startup recovery) a crash.
    startOutboxWorker();
    server.listen(config.port, () => {
      console.log(`server on http://localhost:${config.port}`);
    });
  });
