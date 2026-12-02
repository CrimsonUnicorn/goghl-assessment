import { parseCookie, stringifySetCookie } from 'cookie';
import type { IncomingMessage } from 'node:http';
import { config } from '../config.js';
import { id } from '../lib/ids.js';
import { getRedis } from '../redis.js';

export type Workspace = { id: string; role: 'admin' | 'agent' };
export type SessionUser = { sub: string; name?: string; email?: string; workspaces: Workspace[] };

const KEY = (sid: string) => `session:${sid}`;

// Sessions live in Redis, not memory: any copy of the server behind the load
// balancer must be able to read a session another copy created.
export async function createSession(user: SessionUser): Promise<string> {
  const sid = id('sess');
  await getRedis().set(KEY(sid), JSON.stringify(user), 'EX', config.session.ttlSeconds);
  return sid;
}

export async function getSession(sid: string | undefined): Promise<SessionUser | null> {
  if (!sid) return null;
  const raw = await getRedis().get(KEY(sid));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SessionUser;
  } catch {
    return null;
  }
}

export async function destroySession(sid: string | undefined): Promise<void> {
  if (!sid) return;
  await getRedis().del(KEY(sid));
}

export function readSidFromRequest(req: Pick<IncomingMessage, 'headers'>): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  return parseCookie(header)[config.session.cookieName];
}

export function sessionSetCookieHeader(sid: string): string {
  const url = new URL(config.webOrigin);
  return stringifySetCookie({
    name: config.session.cookieName,
    value: sid,
    httpOnly: true,
    sameSite: 'lax',
    secure: url.protocol === 'https:',
    path: '/',
    maxAge: config.session.ttlSeconds,
  });
}

export function clearedSessionCookieHeader(): string {
  return stringifySetCookie({ name: config.session.cookieName, value: '', httpOnly: true, path: '/', maxAge: 0 });
}
