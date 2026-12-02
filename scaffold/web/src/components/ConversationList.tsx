import { useEffect, useState } from 'react';
import { listConversations, type ConversationDTO } from '../lib/api';
import { connectWorkspaceSocket, type Frame } from '../lib/ws';

// Frame types that can change what the list shows or how it's ordered.
// `message.status` (reply status transitions) doesn't affect this view.
const LIST_AFFECTING_TYPES = new Set(['message.inbound', 'conversation.assigned', 'conversation.closed', 'conversation.reopened']);

// Task 6.3: poll `/api/conversations` once on mount/workspace change, then
// keep it live over the WebSocket. Rather than hand-merging individual WS
// frames into local state (easy to get subtly wrong — ordering, pagination,
// a frame for a conversation not yet in the loaded page), a relevant frame
// just triggers a fresh fetch of the first page. Simpler, and correct by
// construction since it reuses the exact same paginated/sorted read the
// initial load uses.
export function ConversationList({
  workspace,
  selected,
  onSelect,
}: {
  workspace: string;
  selected: string | null;
  onSelect: (conversation: ConversationDTO) => void;
}) {
  const [items, setItems] = useState<ConversationDTO[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    function refresh() {
      listConversations(workspace).then((page) => {
        if (!cancelled) setItems(page.items);
      });
    }

    setLoading(true);
    listConversations(workspace)
      .then((page) => {
        if (!cancelled) setItems(page.items);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const disconnect = connectWorkspaceSocket(workspace, (frame: Frame) => {
      if (LIST_AFFECTING_TYPES.has(frame.type)) refresh();
    });

    return () => {
      cancelled = true;
      disconnect();
    };
  }, [workspace]);

  if (loading) return <p>Loading conversations…</p>;
  if (items.length === 0) return <p>No conversations yet.</p>;

  return (
    <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {items.map((c) => (
        <li key={c.contact}>
          <button
            onClick={() => onSelect(c)}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              padding: '8px',
              background: c.contact === selected ? '#eef2ff' : 'transparent',
              border: 'none',
              borderBottom: '1px solid #ddd',
              cursor: 'pointer',
            }}
          >
            <strong>{c.contact}</strong> — {c.status}
            {c.assignee ? ` — claimed by ${c.assignee}` : ''}
          </button>
        </li>
      ))}
    </ul>
  );
}
