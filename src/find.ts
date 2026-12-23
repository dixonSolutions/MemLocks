import type { Note } from './note.ts';
import type { Repo } from './repo.ts';
import { finishedLocks } from './locks.ts';
import { search, type Hit, type SearchOptions } from './search.ts';
import { loadConfig, loadNotes } from './store.ts';

/** Notes first; finished agent-locks fill what is left of the limit, because they say what was done, seldom what was learned. */
export function find(repo: Repo, options: SearchOptions & { locks?: boolean }): { notes: Hit<Note>[]; locks: Hit<Note>[] } {
  const limit = options.limit ?? 10;
  const notes = search(loadNotes(repo).notes, options);
  const wantLocks = options.locks !== false && !options.type && notes.length < limit && loadConfig(repo).locks;
  // Finished locks carry a "done" status, so they need `all` to be considered.
  const locks = wantLocks ? search<Note>(finishedLocks(repo), { ...options, all: true, limit: Math.min(5, limit - notes.length) }) : [];
  return { notes, locks };
}
