# PROTOCOL.md — Private notes encryption

Task 8.1. Scope: how private notes on a conversation are encrypted, what the
server stores, who can read them, and — explicitly — what this does **not**
protect against.

## Summary

Notes are encrypted entirely in the browser before they ever leave it. The
server stores and transmits ciphertext only; it never has the key, the
passphrase, or the plaintext, and could not decrypt a note even if fully
compromised (source code, database, and all).

## Who holds the key

- A **passphrase is shared out-of-band** between agents on a workspace —
  Slack, in person, a password manager, whatever the team already uses.
  It is never typed into, sent to, or stored by this application's server.
- Each agent's browser derives an AES-256-GCM key from that passphrase via
  **PBKDF2** (100,000 iterations, SHA-256), with a salt scoped to the
  workspace id (`switchboard-notes:<workspace>`). The salt is not secret —
  PBKDF2 salts don't need to be — it just needs to be the same for every
  agent so they all derive the same key from the same passphrase.
- The derived key never leaves the browser and is never persisted; it's
  recomputed from the passphrase on demand. The passphrase itself is kept in
  `localStorage`, scoped per workspace, purely for agent convenience (so you
  don't retype it every page load) — see the attacks section for what that
  trades away.
- Implementation: `scaffold/web/src/lib/crypto.ts`, using the browser's
  Web Crypto API (`crypto.subtle`) directly — no crypto library dependency.

## What's stored server-side

Per note, in the `notes` Mongo collection (`scaffold/server/src/services/notes.ts`):

```
{
  _id: "<workspace>|<contact>|<timestamp>|<random>",
  workspace, contact,       // which conversation
  authorSub,                // the IdP identity of whoever wrote it
  ciphertext,                // base64, AES-256-GCM output (includes the auth tag)
  iv,                        // base64, 96-bit, fresh per note
  createdAt,
}
```

That's it. No key, no passphrase, no plaintext, anywhere in the database,
logs, or the `/__grader/snapshot` output (notes aren't part of the graded
snapshot shape). The same ciphertext is also broadcast over the WebSocket
(`note.created`) for live updates — broadcasting ciphertext is harmless,
since it's exactly as opaque in transit as it is at rest.

## Three attacks this does not stop

1. **A malicious or careless agent who knows the passphrase can read (and
   exfiltrate) every note** — past and future — for that workspace. There is
   no per-agent access control once the passphrase is shared; it's a single
   shared secret, not individual keys. Revoking one agent's access means
   rotating the passphrase for the whole team and silently orphaning every
   note written under the old one (anyone who still has the old passphrase
   cached can still read old notes).

2. **Metadata is not hidden.** Anyone who can read the `notes` collection —
   including the server operator, or anyone who gets a database dump —
   still learns *who* wrote a note, *when*, and *for which conversation*,
   even though they can't read *what it says*. Traffic/authorship analysis
   ("agent X wrote three notes about this customer at 2am") is not
   protected, only content is.

3. **No forward secrecy.** If the passphrase leaks later — an ex-employee
   remembers it, it's found in a leaked browser backup or `localStorage`
   dump, or just guessed (PBKDF2 slows brute-forcing, it doesn't prevent a
   weak passphrase from eventually being found) — every note ever written,
   including old ones already synced to every agent's browser and sitting
   in the database, becomes retroactively readable. There's no per-note key
   rotation or deletion of old key material; one key (derived from one
   passphrase) covers the whole workspace's history.

## Honest tradeoffs, not fixed here

- Storing the passphrase in `localStorage` (rather than re-prompting every
  session, or using a stronger per-agent key-wrapping scheme) is a usability
  choice. It means malware or an XSS bug in this origin could exfiltrate the
  passphrase directly — the same caveat that applies to the session cookie,
  but worse, since the cookie alone can't decrypt anything.
- A single shared passphrase is the simplest thing that works for a small
  team; a real system would give each agent their own keypair and wrap a
  per-conversation (or per-workspace) key for each of them, so revocation
  doesn't require rotating a secret everyone memorized.
