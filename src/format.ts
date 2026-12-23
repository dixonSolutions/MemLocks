import { age, isExpired, localDay, mainBody, type Note } from './note.ts';

const LABEL = { 'dead-end': 'DEAD END', decision: 'DECISION', discovery: 'DISCOVERY' } as const;

export const clip = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max).replace(/\s+\S*$/, '')} …`);

/** "DEAD END: title (2026-12-20, 4 days ago)" */
export function headline(note: Note, now = new Date()): string {
  // A finished lock is not a retired note: it is simply done.
  if (note.id.startsWith('lock:')) return `PAST WORK: ${note.title} (${localDay(note.updated)}, ${age(note.updated, now)})`;
  const state = note.status !== 'active' ? ` [${note.status}${note.superseded_by ? ` by ${note.superseded_by}` : ''}]` : isExpired(note, now) ? ' [expired]' : '';
  return `${LABEL[note.type]}: ${note.title} (${localDay(note.updated)}, ${age(note.updated, now)})${state}`;
}

export function staleText(commits: number | null | undefined): string {
  if (!commits) return '';
  return `${commits >= 100 ? '100+ commits have' : commits === 1 ? '1 commit has' : `${commits} commits have`} touched these files since, so check it against the code`;
}

/** A note as a few indented lines, for hooks and search results. */
export function brief(note: Note, options: { max?: number; commits?: number | null; now?: Date } = {}): string {
  const body = clip(mainBody(note).replace(/\n{2,}/g, '\n'), options.max ?? 500);
  const foot = [`id ${note.id}`, note.expires && `until ${note.expires}`, staleText(options.commits)].filter(Boolean).join(' · ');
  return [`- ${headline(note, options.now)}`, ...body.split('\n').filter(Boolean).map((l) => `  ${l}`), `  [${foot}]`].join('\n');
}

export function full(note: Note, commits?: number | null): string {
  const facts = [
    `id: ${note.id}`,
    note.scope.length && `files: ${note.scope.join(', ')}`,
    note.tags.length && `tags: ${note.tags.join(', ')}`,
    `written ${localDay(note.created)}${note.author ? ` by ${note.author}` : ''}${note.commit ? ` at ${note.commit}` : ''}`,
    note.pinned && 'pinned',
    note.expires && `until ${note.expires}`,
    note.supersedes && `replaces ${note.supersedes}`,
    commits === 0 ? 'its files have not changed since' : staleText(commits),
  ].filter(Boolean);
  return `${headline(note)}\n${facts.join('\n')}\n\n${note.body}`;
}
