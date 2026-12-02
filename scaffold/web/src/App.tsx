import { useEffect, useState } from 'react';
import { getMe, type Me } from './lib/api';

const shell: React.CSSProperties = { font: '16px system-ui', maxWidth: 560, margin: '80px auto' };

// Task 6.1: login gate. `/api/me` tells us whether there's a valid session;
// `401` (returned as `null` by `getMe`) means "log in", anything else means
// go to `/auth/login`, which redirects to the mock IdP and lands back on
// `/auth/callback` (server-side), which sets the session cookie and bounces
// the browser back here — at which point `/api/me` succeeds.
export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getMe()
      .then(setMe)
      .finally(() => setLoading(false));
  }, []);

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
      <h1>Switchboard</h1>
      <p>
        Signed in as <code>{me.sub}</code>
      </p>
      <p>Workspaces: {me.workspaces.map((w) => `${w.id} (${w.role})`).join(', ') || 'none'}</p>
    </main>
  );
}
