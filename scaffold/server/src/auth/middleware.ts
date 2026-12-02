import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { getSession, readSidFromRequest, type SessionUser } from './session.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

// Attaches req.user if a valid session cookie is present. Does not reject —
// use requireSession for that. Handy for routes that behave differently when
// signed in vs anonymous.
export async function loadSession(req: Request, _res: Response, next: NextFunction) {
  const sid = readSidFromRequest(req);
  req.user = (await getSession(sid)) ?? undefined;
  next();
}

export function requireSession(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  next();
}

// Looks for the workspace id in query, params or body (in that order) and
// checks the signed-in user is a member of it. 403 if signed in but not a
// member, 401 if not signed in at all (loadSession must run first).
export function requireWorkspaceMember(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  const workspace = (req.query.workspace as string | undefined) ?? req.params.workspace ?? req.body?.workspace;
  const membership = req.user.workspaces.find((w) => w.id === workspace);
  if (!membership) return res.status(403).json({ error: 'not a member of that workspace' });
  next();
}

// Gates the /__grader/* endpoints. Wrong or missing token -> 401, never a
// hint about what the right one looks like.
export function requireGraderToken(req: Request, res: Response, next: NextFunction) {
  if (req.header('x-grader-token') !== config.graderToken) return res.status(401).json({ error: 'unauthorized' });
  next();
}
