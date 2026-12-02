// Task 8.1 — client-side encryption for private notes. See `PROTOCOL.md`
// for the full threat model. Summary: a passphrase shared out-of-band
// (Slack, in person, whatever — never through this app) is turned into an
// AES-256-GCM key via PBKDF2, entirely in the browser via Web Crypto. The
// server never sees the passphrase, the derived key, or the plaintext —
// only `{ciphertext, iv}`.

const PBKDF2_ITERATIONS = 100_000;

// The salt doesn't need to be secret (that's the point of PBKDF2 — it just
// needs to be consistent so every agent derives the same key from the same
// passphrase). Scoping it to the workspace id means two workspaces that
// happen to reuse the same passphrase still get different keys.
function saltFor(workspace: string): Uint8Array {
  return new TextEncoder().encode(`switchboard-notes:${workspace}`);
}

async function deriveKey(passphrase: string, workspace: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltFor(workspace) as BufferSource, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function toBase64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function fromBase64(b64: string): BufferSource {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) as BufferSource;
}

export interface EncryptedNote {
  ciphertext: string; // base64
  iv: string; // base64
}

export async function encryptNote(passphrase: string, workspace: string, plaintext: string): Promise<EncryptedNote> {
  const key = await deriveKey(passphrase, workspace);
  const iv = crypto.getRandomValues(new Uint8Array(12)); // AES-GCM: 96-bit IV, must never repeat under the same key
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  return { ciphertext: toBase64(ciphertext), iv: toBase64(iv.buffer as ArrayBuffer) };
}

// Returns `null` if decryption fails (wrong passphrase, or genuinely
// corrupted data) — AES-GCM's auth tag makes this detectable rather than
// silently returning garbage.
export async function decryptNote(passphrase: string, workspace: string, note: EncryptedNote): Promise<string | null> {
  try {
    const key = await deriveKey(passphrase, workspace);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(note.iv) },
      key,
      fromBase64(note.ciphertext)
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}
