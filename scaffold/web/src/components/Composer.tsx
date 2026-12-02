import { useState } from 'react';
import { ApiError, sendReply, type ReplyStatus } from '../lib/api';

// Task 6.5: optimistic send with a local `client_ref`, status badge that
// tracks queued → sent → delivered|failed. The parent owns the actual
// message list (it already refetches on `message.status`/`message.inbound`
// WS frames for Task 6.4) — this component's own optimistic bubble is only
// a placeholder for the brief window between hitting send and that first
// refetch landing, so sending feels instant instead of waiting on a round
// trip. It's reconciled away once the parent's authoritative list includes
// this `client_ref` (outbox's `_id` *is* the `client_ref`, so the IDs line
// up exactly).
export interface OptimisticMessage {
  clientRef: string;
  text: string;
  status: ReplyStatus;
}

export function Composer({
  workspace,
  contact,
  onOptimisticSend,
  onSendSettled,
}: {
  workspace: string;
  contact: string;
  onOptimisticSend: (message: OptimisticMessage) => void;
  onSendSettled: (clientRef: string, status: ReplyStatus | 'error', error?: string) => void;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || sending) return;

    const clientRef = crypto.randomUUID();
    setText('');
    setSending(true);
    onOptimisticSend({ clientRef, text: trimmed, status: 'queued' });

    try {
      const result = await sendReply(workspace, contact, trimmed, clientRef);
      onSendSettled(clientRef, result.status);
    } catch (e) {
      onSendSettled(clientRef, 'error', e instanceof ApiError ? e.message : 'send failed');
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', gap: 8, marginTop: 12 }}>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Type a reply…"
        style={{ flex: 1, padding: 8 }}
        disabled={sending}
      />
      <button type="submit" disabled={sending || !text.trim()}>
        Send
      </button>
    </form>
  );
}

export function StatusBadge({ status }: { status: ReplyStatus | 'error' }) {
  const colors: Record<string, string> = {
    queued: '#92400e',
    sent: '#1e40af',
    delivered: '#166534',
    failed: '#991b1b',
    error: '#991b1b',
  };
  return (
    <span
      style={{
        fontSize: 11,
        marginLeft: 8,
        padding: '2px 6px',
        borderRadius: 999,
        background: '#f3f4f6',
        color: colors[status] ?? '#374151',
        textTransform: 'uppercase',
      }}
    >
      {status}
    </span>
  );
}
