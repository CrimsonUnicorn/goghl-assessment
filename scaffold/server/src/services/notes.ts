import { getDb } from '../db.js';
import { appendEvent } from '../realtime/events.js';

// Task 8.1 — private, end-to-end encrypted notes.
//
// The server is deliberately kept dumb here: it stores and returns
// `{ciphertext, iv}` and never sees, derives, or touches a decryption key.
// All encryption/decryption happens client-side (`web/src/lib/crypto.ts`).
// See `PROTOCOL.md` for the full threat model (key holder, what's stored,
// attacks this doesn't stop).
export interface NoteDoc {
  _id: string;
  workspace: string;
  contact: string;
  authorSub: string; // who wrote it — metadata, not content; see PROTOCOL.md
  ciphertext: string; // base64
  iv: string; // base64
  createdAt: Date;
}

export interface NoteDTO {
  note_id: string;
  authorSub: string;
  ciphertext: string;
  iv: string;
  createdAt: Date;
}

function toDTO(doc: NoteDoc): NoteDTO {
  return { note_id: doc._id, authorSub: doc.authorSub, ciphertext: doc.ciphertext, iv: doc.iv, createdAt: doc.createdAt };
}

export async function addNote(
  workspace: string,
  contact: string,
  authorSub: string,
  ciphertext: string,
  iv: string
): Promise<NoteDTO> {
  const db = await getDb();
  const doc: NoteDoc = {
    _id: `${workspace}|${contact}|${Date.now()}|${Math.random().toString(36).slice(2)}`,
    workspace,
    contact,
    authorSub,
    ciphertext,
    iv,
    createdAt: new Date(),
  };
  await db.collection<NoteDoc>('notes').insertOne(doc);

  // Broadcasting the ciphertext itself is fine — it's already opaque to
  // anyone without the passphrase, same as storing it is.
  await appendEvent(workspace, 'note.created', { contact, note_id: doc._id, authorSub, ciphertext, iv, createdAt: doc.createdAt });

  return toDTO(doc);
}

export async function listNotes(workspace: string, contact: string): Promise<NoteDTO[]> {
  const db = await getDb();
  const docs = await db
    .collection<NoteDoc>('notes')
    .find({ workspace, contact })
    .sort({ createdAt: 1 })
    .toArray();
  return docs.map(toDTO);
}
