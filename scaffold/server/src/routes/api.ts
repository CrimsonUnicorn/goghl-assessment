import { Router } from 'express';
import { requireSession, requireWorkspaceMember } from '../auth/middleware.js';
import { claim, getMessages, listConversations, setStatus } from '../services/conversations.js';

export const apiRouter = Router();

apiRouter.get('/api/me', requireSession, (req, res) => {
  res.json({ sub: req.user!.sub, workspaces: req.user!.workspaces });
});

// Task 3.2: inbox listing, newest activity first, cursor-paginated.
// 401 (no session) / 403 (not a member) handled by requireWorkspaceMember.
apiRouter.get('/api/conversations', requireWorkspaceMember, async (req, res) => {
  const workspace = req.query.workspace as string;
  const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
  const limit = Number(req.query.limit ?? 50) || 50;
  const page = await listConversations(workspace, { cursor, limit });
  res.json(page);
});

// Task 3.3: message history for one conversation, oldest-first, cursor-paginated.
// 401/403 handled by requireWorkspaceMember (workspace comes from the query string).
apiRouter.get('/api/conversations/:contact/messages', requireWorkspaceMember, async (req, res) => {
  const workspace = req.query.workspace as string;
  const contact = req.params.contact;
  const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
  const limit = Number(req.query.limit ?? 50) || 50;
  const page = await getMessages(workspace, contact, { cursor, limit });
  res.json(page);
});

// Task 3.4/3.6: claim this contact's conversation. 200 for the winner (new
// claim or the current holder re-claiming), 409 if someone else holds it.
apiRouter.post('/api/conversations/:contact/claim', requireWorkspaceMember, async (req, res) => {
  const workspace = req.query.workspace as string;
  const contact = req.params.contact;
  const agent = req.user!.sub;
  const result = await claim(workspace, contact, agent);
  res.status(result.status === 'conflict' ? 409 : 200).json(result.conversation);
});

// Task 3.5: close/reopen. 404 if the conversation doesn't exist yet.
apiRouter.post('/api/conversations/:contact/close', requireWorkspaceMember, async (req, res) => {
  const workspace = req.query.workspace as string;
  const conversation = await setStatus(workspace, req.params.contact, 'closed');
  if (!conversation) return res.status(404).json({ error: 'conversation not found' });
  res.json(conversation);
});

apiRouter.post('/api/conversations/:contact/reopen', requireWorkspaceMember, async (req, res) => {
  const workspace = req.query.workspace as string;
  const conversation = await setStatus(workspace, req.params.contact, 'open');
  if (!conversation) return res.status(404).json({ error: 'conversation not found' });
  res.json(conversation);
});
