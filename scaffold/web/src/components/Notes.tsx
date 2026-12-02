import { useEffect, useState } from 'react';
import { addNote, listNotes, type NoteDTO } from '../lib/api';
import { decryptNote, encryptNote } from '../lib/crypto';
import { connectWorkspaceSocket, type Frame } from '../lib/ws';

const passphraseKey = (workspace: string) => `sb_notes_passphrase:${workspace}`;

interface DecryptedNote {
  note_id: string;
  authorSub: string;
  createdAt: string;
  text: string | null; // null = failed to decrypt (wrong/missing passphrase)
}

// Task 6.7 / 8.1: private notes UI. Plaintext never leaves the browser —
// see `lib/crypto.ts` and `PROTOCOL.md`. The passphrase is shared
// out-of-band between agents (not through this app) and kept only in this
// browser's `localStorage`, scoped per workspace.
export function Notes({ workspace, contact }: { workspace: string; contact: string }) {
  const [passphrase, setPassphrase] = useState(() => localStorage.getItem(passphraseKey(workspace)) ?? '');
  const [draft, setDraft] = useState('');
  const [notes, setNotes] = useState<DecryptedNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  async function decryptAll(raw: NoteDTO[]): Promise<DecryptedNote[]> {
    return Promise.all(
      raw.map(async (n) => ({
        note_id: n.note_id,
        authorSub: n.authorSub,
        createdAt: n.createdAt,
        text: passphrase ? await decryptNote(passphrase, workspace, n) : null,
      }))
    );
  }

  useEffect(() => {
    let cancelled = false;

    setLoading(true);
    listNotes(workspace, contact)
      .then(async (page) => {
        const decrypted = await decryptAll(page.items);
        if (!cancelled) setNotes(decrypted);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const disconnect = connectWorkspaceSocket(workspace, (frame: Frame) => {
      if (frame.type !== 'note.created' || frame.contact !== contact || cancelled) return;
      decryptNote(passphrase, workspace, { ciphertext: frame.ciphertext as string, iv: frame.iv as string }).then((text) => {
        if (cancelled) return;
        setNotes((prev) => [
          ...prev,
          { note_id: frame.note_id as string, authorSub: frame.authorSub as string, createdAt: frame.createdAt as string, text },
        ]);
      });
    });

    return () => {
      cancelled = true;
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace, contact, passphrase]);

  function savePassphrase(value: string) {
    setPassphrase(value);
    if (value) localStorage.setItem(passphraseKey(workspace), value);
    else localStorage.removeItem(passphraseKey(workspace));
  }

  async function handleAddNote(e: React.FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !passphrase || busy) return;
    setBusy(true);
    try {
      const { ciphertext, iv } = await encryptNote(passphrase, workspace, text);
      await addNote(workspace, contact, ciphertext, iv);
      setDraft('');
      // The server's own `note.created` broadcast (via the WS connection
      // above) will append it — no need to optimistically add it here too.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ border: '1px solid #ddd', borderRadius: 4, padding: 12, marginTop: 16 }}>
      <h3 style={{ marginTop: 0, fontSize: 14 }}>🔒 Private notes (end-to-end encrypted)</h3>

      <label style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
        Notes passphrase (shared with your team out-of-band, never sent to the server):{' '}
        <input
          type="password"
          value={passphrase}
          onChange={(e) => savePassphrase(e.target.value)}
          placeholder="enter passphrase to read/write notes"
          style={{ width: 220 }}
        />
      </label>

      {loading ? (
        <p>Loading notes…</p>
      ) : notes.length === 0 ? (
        <p style={{ color: '#6b7280' }}>No notes yet.</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 8px' }}>
          {notes.map((n) => (
            <li key={n.note_id} style={{ margin: '6px 0', fontSize: 13 }}>
              <strong>{n.authorSub}</strong>:{' '}
              {n.text !== null ? n.text : <em style={{ color: '#991b1b' }}>🔒 unable to decrypt (wrong or missing passphrase)</em>}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={handleAddNote} style={{ display: 'flex', gap: 8 }}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={passphrase ? 'Add a private note…' : 'Enter a passphrase first'}
          disabled={!passphrase || busy}
          style={{ flex: 1, padding: 6 }}
        />
        <button type="submit" disabled={!passphrase || !draft.trim() || busy}>
          Add note
        </button>
      </form>
    </div>
  );
}
