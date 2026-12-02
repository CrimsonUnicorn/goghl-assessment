// Thin fetch wrapper for the Switchboard API. Every request includes
// cookies (`credentials: 'include'`) since auth is a session cookie, not a
// bearer token — this must work the same in dev (Vite proxy) and prod
// (same-origin or CORS-with-credentials).

export type Role = 'admin' | 'agent';
export interface Workspace {
  id: string;
  role: Role;
}
export interface Me {
  sub: string;
  workspaces: Workspace[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: init?.body ? { 'content-type': 'application/json', ...init.headers } : init?.headers,
    ...init,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? `${path} -> ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

// Task 6.1: who am I. Returns `null` on `401` (not logged in) instead of
// throwing — that's the expected "logged out" state, not an error.
export async function getMe(): Promise<Me | null> {
  try {
    return await request<Me>('/api/me');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

// --- Task 6.3: conversation list ---------------------------------------------

export type ConversationStatus = 'open' | 'closed';
export interface ConversationDTO {
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  lastActivityAt: string;
}
export interface ConversationPage {
  items: ConversationDTO[];
  nextCursor: string | null;
}

export function listConversations(workspace: string, opts: { cursor?: string } = {}): Promise<ConversationPage> {
  const params = new URLSearchParams({ workspace });
  if (opts.cursor) params.set('cursor', opts.cursor);
  return request<ConversationPage>(`/api/conversations?${params.toString()}`);
}
