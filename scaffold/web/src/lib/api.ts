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

// --- Task 6.4: conversation view (messages, claim, close/reopen) -----------

export type ReplyStatus = 'queued' | 'sent' | 'delivered' | 'failed';
export interface MessageDTO {
  message_id: string;
  direction: 'in' | 'out';
  text: string;
  occurredAt: string;
  status?: ReplyStatus; // only present for outbound messages
}
export interface MessagePage {
  items: MessageDTO[];
  nextCursor: string | null;
}

export function getMessages(workspace: string, contact: string, opts: { cursor?: string } = {}): Promise<MessagePage> {
  const params = new URLSearchParams({ workspace });
  if (opts.cursor) params.set('cursor', opts.cursor);
  return request<MessagePage>(`/api/conversations/${encodeURIComponent(contact)}/messages?${params.toString()}`);
}

export interface ClaimResult {
  // `false` means someone else holds it (server answered 409) — not thrown
  // as an error, since it's an expected, meaningful outcome the UI should
  // show, not a failure.
  ok: boolean;
  conversation: ConversationDTO;
}

export async function claimConversation(workspace: string, contact: string): Promise<ClaimResult> {
  const params = new URLSearchParams({ workspace });
  const res = await fetch(`/api/conversations/${encodeURIComponent(contact)}/claim?${params.toString()}`, {
    method: 'POST',
    credentials: 'include',
  });
  if (res.status !== 200 && res.status !== 409) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? 'claim failed');
  }
  const conversation = (await res.json()) as ConversationDTO;
  return { ok: res.status === 200, conversation };
}

export function closeConversation(workspace: string, contact: string): Promise<ConversationDTO> {
  const params = new URLSearchParams({ workspace });
  return request<ConversationDTO>(`/api/conversations/${encodeURIComponent(contact)}/close?${params.toString()}`, { method: 'POST' });
}

export function reopenConversation(workspace: string, contact: string): Promise<ConversationDTO> {
  const params = new URLSearchParams({ workspace });
  return request<ConversationDTO>(`/api/conversations/${encodeURIComponent(contact)}/reopen?${params.toString()}`, { method: 'POST' });
}

// --- Task 6.5: reply composer ------------------------------------------------

export interface SendReplyResponse {
  client_ref: string;
  status: ReplyStatus;
}

// Caller supplies `clientRef` (generated client-side with `crypto.randomUUID()`
// so it exists before the request is even sent — needed for the optimistic
// bubble to be identifiable, and for a retried call to be provably the same
// send).
export function sendReply(workspace: string, contact: string, text: string, clientRef: string): Promise<SendReplyResponse> {
  const params = new URLSearchParams({ workspace });
  return request<SendReplyResponse>(`/api/conversations/${encodeURIComponent(contact)}/reply?${params.toString()}`, {
    method: 'POST',
    body: JSON.stringify({ text, client_ref: clientRef }),
  });
}

// --- Task 8.1: encrypted notes ------------------------------------------------
// The server only ever sees `{ciphertext, iv}` here — plaintext never
// leaves the browser. See PROTOCOL.md.

export interface NoteDTO {
  note_id: string;
  authorSub: string;
  ciphertext: string;
  iv: string;
  createdAt: string;
}
export interface NotePage {
  items: NoteDTO[];
}

export function listNotes(workspace: string, contact: string): Promise<NotePage> {
  const params = new URLSearchParams({ workspace });
  return request<NotePage>(`/api/conversations/${encodeURIComponent(contact)}/notes?${params.toString()}`);
}

export function addNote(workspace: string, contact: string, ciphertext: string, iv: string): Promise<NoteDTO> {
  const params = new URLSearchParams({ workspace });
  return request<NoteDTO>(`/api/conversations/${encodeURIComponent(contact)}/notes?${params.toString()}`, {
    method: 'POST',
    body: JSON.stringify({ ciphertext, iv }),
  });
}
