import { randomBytes } from 'node:crypto';

// Short, sortable-ish, collision-resistant ids with a readable prefix, e.g.
// id('sess') -> "sess_9f1a3c2b4e5d6f7a".
export function id(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}
