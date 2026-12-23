import { parse, stringify } from 'yaml';

export const NOTE_TYPES = ['decision', 'discovery', 'dead-end'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];
export type NoteStatus = 'active' | 'superseded' | 'retired';

export interface Note {
  id: string;
  type: NoteType;
  status: NoteStatus;
  title: string;
  /** Markdown after the title, history included. */
  body: string;
  /** Files the note is about, as globs from the repo's top folder. */
  scope: string[];
  tags: string[];
  /** ISO timestamps, UTC. */
  created: string;
  updated: string;
  /** Last day the note applies (YYYY-MM-DD). */
  expires?: string;
  /** Shown at the start of every session. */
  pinned: boolean;
  /** HEAD when the note was written or last confirmed; used to tell whether the code has moved on. */
  commit?: string;
  author?: string;
  supersedes?: string;
  superseded_by?: string;
}

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]).map(String).filter(Boolean);
const text = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : String(v));

/** Reads a note file. Throws with a plain reason when a person's edit broke it; `memlocks doctor` reports those. */
export function parseNote(id: string, raw: string): Note {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) throw new Error('no front matter (the block between --- lines at the top)');
  const meta = (parse(match[1]!) ?? {}) as Record<string, unknown>;
  const type = String(meta.type) as NoteType;
  if (!NOTE_TYPES.includes(type)) throw new Error(`type must be one of ${NOTE_TYPES.join(', ')}`);
  const created = text(meta.created);
  if (!created || Number.isNaN(Date.parse(created))) throw new Error('created must be a date');
  const updated = text(meta.updated);
  const content = match[2]!.replace(/\r\n/g, '\n').trim();
  const heading = /^# (.+)(?:\n|$)/.exec(content);
  return {
    id,
    type,
    status: meta.status === 'retired' || meta.status === 'superseded' ? meta.status : 'active',
    title: heading?.[1]?.trim() ?? id,
    body: (heading ? content.slice(heading[0].length) : content).trim(),
    scope: list(meta.scope),
    tags: list(meta.tags),
    created,
    updated: updated && !Number.isNaN(Date.parse(updated)) ? updated : created,
    expires: text(meta.expires)?.slice(0, 10),
    pinned: meta.pinned === true,
    commit: text(meta.commit),
    author: text(meta.author),
    supersedes: text(meta.supersedes),
    superseded_by: text(meta.superseded_by),
  };
}

export function serializeNote(note: Note): string {
  const { id: _id, title, body, tags, pinned, ...rest } = note;
  const meta = Object.fromEntries(
    Object.entries({ ...rest, tags: tags.length ? tags : undefined, pinned: pinned || undefined }).filter(([, v]) => v !== undefined),
  );
  return `---\n${stringify(meta, { lineWidth: 0 })}---\n# ${title}\n\n${body.trim()}\n`;
}

/** Adds a dated line to the note's history, so a change never hides what the note used to say. */
export function addHistory(body: string, line: string, now: Date): string {
  const entry = `- ${localDay(now)}: ${line.replace(/\s+/g, ' ').trim()}`;
  return /^## History$/m.test(body) ? `${body.trimEnd()}\n${entry}` : `${body.trimEnd()}\n\n## History\n${entry}`;
}

/** The body without its history: what an agent needs first. */
export const mainBody = (note: Pick<Note, 'body'>): string => note.body.split(/^## History$/m)[0]!.trim();

export function isExpired(note: Pick<Note, 'expires'>, now = new Date()): boolean {
  return !!note.expires && note.expires < localDay(now);
}

/** Notes that may be shown to an agent on their own: still true as far as anyone has said. */
export const isLive = (note: Note, now = new Date()): boolean => note.status === 'active' && !isExpired(note, now);

/** The calendar day of a timestamp where the reader is: a note written just after midnight is today's, not yesterday's. */
export function localDay(when: string | Date): string {
  if (typeof when === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(when)) return when;
  const d = new Date(when);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

export function age(iso: string, now = new Date()): string {
  const days = Math.round((Date.parse(localDay(now)) - Date.parse(localDay(iso))) / 86_400_000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 60) return `${days} days ago`;
  if (days < 730) return `${Math.round(days / 30.4)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

export const slugify = (title: string): string =>
  title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^(.{20,60})-.*$/, (all, head: string) => (all.length > 60 ? head : all)).slice(0, 60) || 'note';

const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, 'an AWS access key'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/, 'a GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, 'a GitLab token'],
  [/\bsk-[A-Za-z0-9_-]{20,}/, 'an API key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\b(?:password|passwd|pwd|secret|api[_-]?key)\s*[=:]\s*["']?(?=[^\s"']*\d)[^\s"'<>{}$]{10,}/i, 'a password or key'],
];

/** Names the kind of secret found in `value`, or null. Notes are plain files that get shown to agents and may be synced. */
export function findSecret(value: string): string | null {
  return SECRETS.find(([re]) => re.test(value))?.[1] ?? null;
}
