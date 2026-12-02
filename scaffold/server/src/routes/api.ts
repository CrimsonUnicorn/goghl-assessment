import { Router } from 'express';
import { requireSession, requireWorkspaceMember } from '../auth/middleware.js';
import { getDb } from '../db.js';

export const apiRouter = Router();

apiRouter.get('/api/me', requireSession, (req, res) => {
  res.json({ sub: req.user!.sub, workspaces: req.user!.workspaces });
});

// Basic inbox listing: newest activity first. Claim/close, per-conversation
// message detail and real pagination are built out in Task 3.
apiRouter.get('/api/conversations', requireWorkspaceMember, async (req, res) => {
  const workspace = req.query.workspace as string;
  const limit = Math.min(100, Number(req.query.limit ?? 50) || 50);
  const db = await getDb();
  const conversations = await db
    .collection('conversations')
    .find({ workspace })
    .sort({ lastActivityAt: -1 })
    .limit(limit)
    .toArray();
  res.json(
    conversations.map((c) => ({
      contact: c.contact,
      assignee: c.assignee ?? null,
      status: c.status ?? 'open',
      lastActivityAt: c.lastActivityAt,
    }))
  );
});
