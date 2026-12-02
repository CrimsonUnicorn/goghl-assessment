import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { id } from '../lib/ids.js';
import { getRedis } from '../redis.js';
import type { SessionUser } from './session.js';

type Discovery = { authorization_endpoint: string; token_endpoint: string; userinfo_endpoint: string };

let discovery: Discovery | undefined;

async function getDiscovery(): Promise<Discovery> {
  if (discovery) return discovery;
  const res = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  discovery = (await res.json()) as Discovery;
  return discovery;
}

const b64url = (buf: Buffer) => buf.toString('base64url');
const STATE_KEY = (state: string) => `oidc:state:${state}`;
const STATE_TTL_SECONDS = 300;

/**
 * Authorization code + PKCE (S256), start. The verifier/nonce are kept in
 * Redis (not a server-memory map, not a plain cookie) so the callback can
 * land on a *different* copy of the server behind the load balancer.
 */
export async function buildAuthorizeUrl(): Promise<{ url: string; state: string }> {
  const d = await getDiscovery();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = id('st');
  const nonce = id('nonce');
  await getRedis().set(STATE_KEY(state), JSON.stringify({ verifier, nonce }), 'EX', STATE_TTL_SECONDS);

  const url = new URL(d.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.oidc.clientId);
  url.searchParams.set('redirect_uri', config.oidc.redirectUri);
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return { url: url.toString(), state };
}

export class OidcError extends Error {}

/**
 * Finish the flow: exchange the code for tokens, verify it was issued for
 * the PKCE challenge we started, then fetch the user's profile + workspaces.
 */
export async function completeLogin(code: string, state: string): Promise<SessionUser> {
  const raw = await getRedis().get(STATE_KEY(state));
  if (!raw) throw new OidcError('unknown or expired state');
  await getRedis().del(STATE_KEY(state)); // single use
  const { verifier } = JSON.parse(raw) as { verifier: string; nonce: string };

  const d = await getDiscovery();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.oidc.redirectUri,
    client_id: config.oidc.clientId,
    client_secret: config.oidc.clientSecret,
    code_verifier: verifier,
  });
  const tokenRes = await fetch(d.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  if (!tokenRes.ok) throw new OidcError(`token endpoint answered ${tokenRes.status}`);
  const tokens = (await tokenRes.json()) as { access_token: string };

  const userRes = await fetch(d.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  if (!userRes.ok) throw new OidcError(`userinfo endpoint answered ${userRes.status}`);
  const profile = (await userRes.json()) as SessionUser;
  return { sub: profile.sub, name: profile.name, email: profile.email, workspaces: profile.workspaces ?? [] };
}
