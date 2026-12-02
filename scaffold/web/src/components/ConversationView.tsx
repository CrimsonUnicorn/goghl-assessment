import { useEffect, useState } from 'react';
import {
  claimConversation,
  closeConversation,
  getMessages,
  reopenConversation,
  type ConversationDTO,
  type MessageDTO,
  type ReplyStatus,
} from '../lib/api';
import { connectWorkspaceSocket, type Frame } from '../lib/ws';
import { Composer, StatusBadge, type OptimisticMessage } from './Composer';
import { Notes } from './Notes';

type RenderItem = { key: string; text: string; direction: 'in' | 'out'; status?: ReplyStatus };

// Task 6.4: messages oldest→newest, claim/close buttons.
// Task 6.5: composer + optimistic send live in here too, since this is
// where the authoritative message list and the WS subscription already are.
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
  const [optimistic, setOptimistic] = useState<OptimisticMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Once the authoritative list (re-fetched after the server's own `queued`
  // broadcast) includes a `client_ref`, drop the optimistic stand-in for it
  // — outbox's `_id` *is* the `client_ref`, so `message_id` lines up exactly.
  useEffect(() => {
    setOptimistic((prev) => {
      if (prev.length === 0) return prev;
      const known = new Set(messages.map((m) => m.message_id));
      const next = prev.filter((o) => !known.has(o.clientRef));
      return next.length === prev.length ? prev : next;
    });
  }, [messages]);

  useEffect(() => {
    let cancelled = false;
    const contact = conversation.contact;

    setLoading(true);
    setError(null);
    setOptimistic([]); // switching conversations: any pending bubble belonged to the old one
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

  const renderItems: RenderItem[] = [
    ...messages.map((m) => ({ key: m.message_id, text: m.text, direction: m.direction, status: m.status })),
    ...optimistic.map((o) => ({ key: `optimistic:${o.clientRef}`, text: o.text, direction: 'out' as const, status: o.status })),
  ];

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
          {renderItems.map((item) => (
            <li key={item.key} style={{ textAlign: item.direction === 'out' ? 'right' : 'left', margin: '8px 0' }}>
              <span
                style={{
                  display: 'inline-block',
                  padding: '6px 10px',
                  borderRadius: 8,
                  background: item.direction === 'out' ? '#dbeafe' : '#f1f5f9',
                }}
              >
                {item.text}
                {item.status && <StatusBadge status={item.status} />}
              </span>
            </li>
          ))}
        </ul>
      )}

      {conversation.status === 'open' ? (
        <Composer
          workspace={workspace}
          contact={conversation.contact}
          onOptimisticSend={(message) => setOptimistic((prev) => [...prev, message])}
          onSendSettled={(clientRef, status, errMessage) => {
            setOptimistic((prev) => prev.map((o) => (o.clientRef === clientRef ? { ...o, status: status === 'error' ? 'failed' : status } : o)));
            if (status === 'error' && errMessage) setError(errMessage);
          }}
        />
      ) : (
        <p style={{ color: '#6b7280', marginTop: 12 }}>Conversation is closed — reopen it to reply.</p>
      )}

      <Notes workspace={workspace} contact={conversation.contact} />
    </div>
  );
}
