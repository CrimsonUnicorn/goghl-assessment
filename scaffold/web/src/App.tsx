import { useEffect, useState } from 'react';
import { ConversationList } from './components/ConversationList';
import { ConversationView } from './components/ConversationView';
import { WorkspaceSwitcher } from './components/WorkspaceSwitcher';
import { getMe, type ConversationDTO, type Me } from './lib/api';

const shell: React.CSSProperties = { font: '16px system-ui', maxWidth: 720, margin: '40px auto' };

const LAST_WORKSPACE_KEY = 'sb_last_workspace';

// Task 6.1: login gate. `/api/me` tells us whether there's a valid session;
// `401` (returned as `null` by `getMe`) means "log in", anything else means
// go to `/auth/login`, which redirects to the mock IdP and lands back on
// `/auth/callback` (server-side), which sets the session cookie and bounces
// the browser back here — at which point `/api/me` succeeds.
export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [workspace, setWorkspace] = useState<string>('');
  const [selected, setSelected] = useState<ConversationDTO | null>(null);

  useEffect(() => {
    getMe()
      .then((user) => {
        setMe(user);
        if (user && user.workspaces.length > 0) {
          // Task 6.2: default to whichever workspace was active last time,
          // falling back to the first one this user is a member of.
          const remembered = localStorage.getItem(LAST_WORKSPACE_KEY);
          const initial = user.workspaces.find((w) => w.id === remembered)?.id ?? user.workspaces[0].id;
          setWorkspace(initial);
        }
      })
      .finally(() => setLoading(false));
  }, []);

  function selectWorkspace(id: string) {
    setWorkspace(id);
    setSelected(null); // the previously selected conversation belongs to a different workspace
    localStorage.setItem(LAST_WORKSPACE_KEY, id);
  }

  if (loading) {
    return <main style={shell}>Loading…</main>;
  }

  if (!me) {
    return (
      <main style={shell}>
        <h1>Switchboard</h1>
        <button onClick={() => (window.location.href = '/auth/login')}>Log in</button>
      </main>
    );
  }

  return (
    <main style={shell}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ margin: 0 }}>Switchboard</h1>
        <WorkspaceSwitcher workspaces={me.workspaces} value={workspace} onChange={selectWorkspace} />
      </header>
      <p>
        Signed in as <code>{me.sub}</code>
      </p>
      {workspace && (
        <div style={{ display: 'flex', gap: 24, marginTop: 16 }}>
          <div style={{ flex: '0 0 280px', border: '1px solid #ddd', borderRadius: 4 }}>
            <ConversationList workspace={workspace} selected={selected?.contact ?? null} onSelect={setSelected} />
          </div>
          <div style={{ flex: 1 }}>
            {selected ? (
              <ConversationView workspace={workspace} conversation={selected} me={me.sub} onConversationUpdate={setSelected} />
            ) : (
              <p>Pick a conversation.</p>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
