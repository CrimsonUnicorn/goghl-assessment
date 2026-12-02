import { useEffect, useState } from 'react';
import {
  claimConversation,
  closeConversation,
  getMessages,
  reopenConversation,
  type ConversationDTO,
  type MessageDTO,
} from '../lib/api';
import { connectWorkspaceSocket, type Frame } from '../lib/ws';

// Task 6.4: messages oldest→newest, claim/close buttons.
export function ConversationView({
  workspace,
  conversation,
  me,
  onConversationUpdate,
}: {
  workspace: string;
  conversation: ConversationDTO;
  me: string;
  onConversationUpdate: (c: ConversationDTO) => void;
}) {
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const contact = conversation.contact;

    setLoading(true);
    setError(null);
    getMessages(workspace, contact)
      .then((page) => {
        if (!cancelled) setMessages(page.items); // already oldest-first from the server
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const disconnect = connectWorkspaceSocket(workspace, (frame: Frame) => {
      if (frame.contact !== contact) return; // not this conversation
      if (cancelled) return;

      if (frame.type === 'message.inbound' || frame.type === 'message.status') {
        // The frame only carries ids, not the full message/status text — just
        // re-fetch rather than guess the shape. Simple and always correct.
        getMessages(workspace, contact).then((page) => {
          if (!cancelled) setMessages(page.items);
        });
      } else if (frame.type === 'conversation.assigned') {
        onConversationUpdate({ ...conversation, assignee: frame.assignee as string });
      } else if (frame.type === 'conversation.closed') {
        onConversationUpdate({ ...conversation, status: 'closed' });
      } else if (frame.type === 'conversation.reopened') {
        onConversationUpdate({ ...conversation, status: 'open' });
      }
    });

    return () => {
      cancelled = true;
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace, conversation.contact]);

  async function handleClaim() {
    setBusy(true);
    setError(null);
    try {
      const result = await claimConversation(workspace, conversation.contact);
      onConversationUpdate(result.conversation);
      if (!result.ok) setError(`Already claimed by ${result.conversation.assignee}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'claim failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleStatus() {
    setBusy(true);
    setError(null);
    try {
      const updated =
        conversation.status === 'open'
          ? await closeConversation(workspace, conversation.contact)
          : await reopenConversation(workspace, conversation.contact);
      onConversationUpdate(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    } finally {
      setBusy(false);
    }
  }

  const youHoldIt = conversation.assignee === me;

  return (
    <div>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <div>
          <strong>{conversation.contact}</strong> — {conversation.status}
          {conversation.assignee ? ` — claimed by ${conversation.assignee}` : ' — unclaimed'}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button disabled={busy || youHoldIt} onClick={handleClaim}>
            {youHoldIt ? 'You hold this' : 'Claim'}
          </button>
          <button disabled={busy} onClick={handleToggleStatus}>
            {conversation.status === 'open' ? 'Close' : 'Reopen'}
          </button>
        </div>
      </header>

      {error && <p style={{ color: 'crimson' }}>{error}</p>}

      {loading ? (
        <p>Loading messages…</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {messages.map((m) => (
            <li key={m.message_id} style={{ textAlign: m.direction === 'out' ? 'right' : 'left', margin: '8px 0' }}>
              <span
                style={{
                  display: 'inline-block',
                  padding: '6px 10px',
                  borderRadius: 8,
                  background: m.direction === 'out' ? '#dbeafe' : '#f1f5f9',
                }}
              >
                {m.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
