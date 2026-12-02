import { Router } from 'express';
import { buildAuthorizeUrl, completeLogin, OidcError } from '../auth/oidc.js';
import { createSession, sessionSetCookieHeader } from '../auth/session.js';
import { config } from '../config.js';

export const authRouter = Router();

authRouter.get('/auth/login', async (_req, res) => {
  const { url } = await buildAuthorizeUrl();
  res.redirect(url);
});

authRouter.get('/auth/callback', async (req, res) => {
  const { code, state, error, error_description: desc } = req.query as Record<string, string | undefined>;
  if (error) return res.status(400).json({ error, error_description: desc });
  if (!code || !state) return res.status(400).json({ error: 'missing code or state' });

  try {
    const user = await completeLogin(code, state);
    const sid = await createSession(user);
    res.setHeader('Set-Cookie', sessionSetCookieHeader(sid));
    res.redirect(config.webOrigin);
  } catch (e) {
    const message = e instanceof OidcError ? e.message : 'login failed';
    res.status(400).json({ error: message });
  }
});
