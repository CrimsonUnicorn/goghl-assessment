import type { Workspace } from '../lib/api';

// Task 6.2: pick which workspace is "active". Options come straight from
// the `workspaces` claim on `/api/me` — never a separate lookup, since
// that claim is also what the server checks membership against.
export function WorkspaceSwitcher({
  workspaces,
  value,
  onChange,
}: {
  workspaces: Workspace[];
  value: string;
  onChange: (workspace: string) => void;
}) {
  if (workspaces.length === 0) {
    return <span>No workspaces</span>;
  }

  return (
    <label>
      Workspace:{' '}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {workspaces.map((w) => (
          <option key={w.id} value={w.id}>
            {w.id} ({w.role})
          </option>
        ))}
      </select>
    </label>
  );
}
