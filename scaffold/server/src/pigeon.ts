import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

// ---------------------------------------------------------------- webhooks in

export type SignatureCheck = { ok: true } | { ok: false; reason: 'malformed' | 'mismatch' | 'stale' };

/**
 * Verify `x-pigeon-signature: t=<unix seconds>,v1=<hex>` against the raw
 * request body. Must run against the exact bytes Pigeon sent — re-serializing
 * parsed JSON before hashing would break this. See PIGEON.md.
 */
export function verifyPigeonSignature(header: string | undefined, rawBody: Buffer, secret = config.pigeon.webhookSecret, toleranceSeconds = config.webhook.toleranceSeconds): SignatureCheck {
  if (!header) return { ok: false, reason: 'malformed' };
  const m = /^t=(\d+),v1=([0-9a-f]+)$/.exec(header.trim());
  if (!m) return { ok: false, reason: 'malformed' };
  const [, tStr, sig] = m;
  const t = Number(tStr);
  const expectedHex = createHmac('sha256', secret).update(`${t}.${rawBody.toString('utf8')}`).digest('hex');
  const expected = Buffer.from(expectedHex, 'hex');
  const got = Buffer.from(sig, 'hex');
  const matches = expected.length === got.length && timingSafeEqual(expected, got);
  if (!matches) return { ok: false, reason: 'mismatch' };
  const ageSeconds = Math.abs(Date.now() / 1000 - t);
  if (ageSeconds > toleranceSeconds) return { ok: false, reason: 'stale' };
  return { ok: true };
}

// --------------------------------------------------------------- sending out

export type SendResult =
  | { outcome: 'accepted'; providerId: string }
  | { outcome: 'rate_limited'; retryAfterSeconds: number }
  | { outcome: 'unavailable' } // 503, timeout, or connection error
  | { outcome: 'rejected'; status: number; body: unknown }; // workspace unknown locally, 4xx from Pigeon, etc.

/**
 * A single attempt to hand a message to Pigeon. Idempotent by `clientRef`:
 * Pigeon itself deduplicates on the `Idempotency-Key` header, returning the
 * original response for a repeated key instead of sending twice.
 *
 * This is a single HTTP attempt — the retry/backoff loop that makes replies
 * durable across rate limits, outages and server restarts lives in the
 * outbox worker (see the reply/outbox module).
 */
export async function sendPigeonMessage(workspace: string, to: string, text: string, clientRef: string, timeoutMs = 8000): Promise<SendResult> {
  const apiKey = config.pigeon.apiKeys[workspace];
  if (!apiKey) return { outcome: 'rejected', status: 400, body: { error: 'unknown workspace' } };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'idempotency-key': clientRef,
      },
      body: JSON.stringify({ to, text, client_ref: clientRef }),
      signal: ctl.signal,
    });
    if (res.status === 429) {
      const retryAfterSeconds = Number(res.headers.get('retry-after') ?? '2') || 2;
      return { outcome: 'rate_limited', retryAfterSeconds };
    }
    if (res.status === 503) return { outcome: 'unavailable' };
    if (res.status >= 200 && res.status < 300) {
      const body = (await res.json().catch(() => ({}))) as { id?: string };
      return { outcome: 'accepted', providerId: body.id ?? clientRef };
    }
    const body = await res.json().catch(() => ({}));
    return { outcome: 'rejected', status: res.status, body };
  } catch {
    // timeout or connection error: Pigeon may still have accepted the
    // message and be slow to answer (PIGEON.md). Treat as transient, not a
    // confirmed failure — the caller must retry with the same clientRef,
    // which Pigeon's Idempotency-Key makes safe.
    return { outcome: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}
