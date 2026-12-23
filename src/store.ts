import fs from 'node:fs';
import path from 'node:path';
import { addHistory, findSecret, isLive, localDay, parseNote, serializeNote, slugify, type Note, type NoteStatus, type NoteType } from './note.ts';
import { git, readJson, relativeTo, writeAtomic, type Repo } from './repo.ts';
import { normalizeScope } from './scope.ts';
import { tokenize } from './search.ts';

const CACHE_VERSION = 1;
interface CacheEntry<T> { m: number; s: number; v?: T; e?: string }
/** The same results inside a long-running process (MCP server, Studio). Callers must not change the parsed values. */
const memory = new Map<string, Record<string, CacheEntry<unknown>>>();

/**
 * Parses every markdown file of a folder, reusing earlier results for files whose time and size did not change.
 * The markdown stays the only source of truth: the cache can be deleted at any time.
 */
export function loadFolder<T>(dir: string, cacheFile: string, parse: (id: string, raw: string) => T): { items: T[]; broken: { file: string; reason: string }[] } {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  } catch {
    return { items: [], broken: [] };
  }
  let before = memory.get(cacheFile) as Record<string, CacheEntry<T>> | undefined;
  if (!before) {
    const cached = readJson<{ version?: number; files?: Record<string, CacheEntry<T>> }>(cacheFile, {});
    before = (cached.version === CACHE_VERSION && cached.files) || {};
  }
  const files: Record<string, CacheEntry<T>> = {};
  let changed = Object.keys(before).length !== names.length;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      const old = before[name];
      if (old && old.m === stat.mtimeMs && old.s === stat.size) {
        files[name] = old;
        continue;
      }
      changed = true;
      const entry: CacheEntry<T> = { m: stat.mtimeMs, s: stat.size };
      try {
        entry.v = parse(name.slice(0, -3), fs.readFileSync(file, 'utf8'));
      } catch (error) {
        entry.e = error instanceof Error ? error.message.split('\n')[0]! : String(error);
      }
      files[name] = entry;
    } catch {
      // Removed between listing and reading.
    }
  }
  memory.set(cacheFile, files);
  if (changed) {
    try {
      writeAtomic(cacheFile, JSON.stringify({ version: CACHE_VERSION, files }));
    } catch {
      // A read-only store still works, only slower.
    }
  }
  const entries = Object.entries(files);
  return {
    items: entries.flatMap(([, e]) => (e.v ? [e.v] : [])),
    broken: entries.flatMap(([name, e]) => (e.e ? [{ file: path.join(dir, name), reason: e.e }] : [])),
  };
}

const notesDir = (repo: Repo) => path.join(repo.store, 'notes');
export const noteFile = (repo: Repo, id: string): string => path.join(notesDir(repo), `${id}.md`);

export function loadNotes(repo: Repo): { notes: Note[]; broken: { file: string; reason: string }[] } {
  const { items, broken } = loadFolder(notesDir(repo), path.join(repo.store, '.cache', 'notes.json'), parseNote);
  return { notes: items, broken };
}

export class NoteError extends Error {}

export function getNote(repo: Repo, id: string): Note {
  const clean = id.replace(/\.md$/, '');
  if (!/^[\w-]+$/.test(clean)) throw new NoteError(`"${id}" is not a note id.`);
  let raw: string;
  try {
    raw = fs.readFileSync(noteFile(repo, clean), 'utf8');
  } catch {
    throw new NoteError(`There is no note "${clean}". Use search to find its id.`);
  }
  return parseNote(clean, raw);
}

export interface NewNote {
  type: NoteType;
  title: string;
  body: string;
  scope?: string[];
  tags?: string[];
  pinned?: boolean;
  expires?: string;
  supersedes?: string;
  author?: string;
  /** Save even when a very similar note exists. */
  force?: boolean;
  now?: Date;
}

/** Globs may be given as absolute paths; they are stored from the repo's top folder so every checkout can use them. */
function cleanScope(repo: Repo, scope: string[]): string[] {
  return [
    ...new Set(
      scope.filter((s) => s.trim()).map((s) => {
        if (!path.isAbsolute(s)) return normalizeScope(s);
        const rel = relativeTo(repo, s);
        if (!rel) throw new NoteError(`${s} is outside ${repo.root}.`);
        return normalizeScope(rel);
      }),
    ),
  ];
}

function checkText(fields: { title?: string; body?: string; tags?: string[]; expires?: string }): void {
  const secret = findSecret([fields.title, fields.body, ...(fields.tags ?? [])].filter(Boolean).join('\n'));
  if (secret) throw new NoteError(`Not saved: the text looks like it holds ${secret}. Describe where the value is kept instead of writing it down.`);
  if (fields.expires && !/^\d{4}-\d{2}-\d{2}$/.test(fields.expires)) throw new NoteError('expires must be a date like 2027-01-31.');
}

/** A live note that says nearly the same thing, by shared words in the title. */
export function findSimilar(notes: Note[], title: string, now = new Date()): Note | undefined {
  const words = new Set(tokenize(title));
  if (words.size < 2) return undefined;
  return notes.find((note) => {
    if (!isLive(note, now)) return false;
    const other = new Set(tokenize(note.title));
    const shared = [...words].filter((w) => other.has(w)).length;
    return shared / (words.size + other.size - shared) >= 0.7;
  });
}

export async function saveNote(repo: Repo, input: NewNote): Promise<Note> {
  const now = input.now ?? new Date();
  const title = input.title.replace(/\s+/g, ' ').trim();
  if (!title) throw new NoteError('A note needs a title.');
  if (!input.body.trim()) throw new NoteError('A note needs a body: what is true, and how you know.');
  checkText({ ...input, title });
  const scope = cleanScope(repo, input.scope ?? []);
  const old = input.supersedes ? getNote(repo, input.supersedes) : undefined;
  if (!old && !input.force) {
    const twin = findSimilar(loadNotes(repo).notes, title, now);
    if (twin) {
      throw new NoteError(
        `Not saved: "${twin.title}" (${twin.id}) already says something very close. Update that note, pass supersedes: "${twin.id}" to replace it, or force: true if they really differ.`,
      );
    }
  }
  const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z');
  const base = `${localDay(now)}-${slugify(title)}`;
  // A finding from an earlier day belongs to the code of that day, so changes made since then count.
  const past = Date.now() - now.getTime() > 3_600_000;
  const then = past && (await git(repo.root, ['rev-list', '-1', '--abbrev-commit', '--abbrev=12', `--before=${now.toISOString()}`, 'HEAD'], { timeout: 3000 }));
  const commit = then || (await git(repo.root, ['rev-parse', '--short=12', 'HEAD'], { timeout: 3000 }));
  const note: Note = {
    id: base,
    type: input.type,
    status: 'active',
    title,
    body: input.body.trim(),
    scope,
    tags: [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))],
    created: stamp,
    updated: stamp,
    expires: input.expires || undefined,
    pinned: input.pinned ?? false,
    commit: commit ?? undefined,
    author: input.author,
    supersedes: old?.id,
  };
  // "wx" makes creation atomic, so two agents saving the same title at once get two files, not one lost note.
  for (let n = 1; ; n++) {
    note.id = n === 1 ? base : `${base}-${n}`;
    try {
      fs.writeFileSync(noteFile(repo, note.id), serializeNote(note), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (old) {
    write(repo, { ...old, status: 'superseded', superseded_by: note.id, updated: stamp, body: addHistory(old.body, `replaced by ${note.id}`, now) });
  }
  return note;
}

export interface NoteChange {
  title?: string;
  body?: string;
  /** Adds a paragraph instead of replacing the body. */
  append?: string;
  type?: NoteType;
  scope?: string[];
  tags?: string[];
  pinned?: boolean;
  /** Empty string removes the date. */
  expires?: string;
  status?: Extract<NoteStatus, 'active' | 'retired'>;
  /** The note was checked against today's code and still holds. */
  confirmed?: boolean;
  /** Why it changed; kept in the history. */
  reason?: string;
  now?: Date;
}

export async function updateNote(repo: Repo, id: string, change: NoteChange): Promise<Note> {
  const now = change.now ?? new Date();
  const note = getNote(repo, id);
  checkText({ title: change.title, body: [change.body, change.append, change.reason].filter(Boolean).join('\n'), tags: change.tags, expires: change.expires });
  if (change.status === 'retired' && !change.reason?.trim()) throw new NoteError('Say why the note is retired (reason).');
  const did: string[] = [];
  if (change.title?.trim() && change.title.trim() !== note.title) {
    did.push(`renamed from "${note.title}"`);
    note.title = change.title.replace(/\s+/g, ' ').trim();
  }
  const history = /\n*^## History$[\s\S]*/m.exec(note.body)?.[0] ?? '';
  const main = note.body.slice(0, note.body.length - history.length).trim();
  if (change.body !== undefined) {
    const next = change.body.split(/^## History$/m)[0]!.trim();
    if (!next) throw new NoteError('A note needs a body.');
    if (next !== main) did.push('rewritten');
    note.body = next + history;
  }
  if (change.append?.trim()) {
    did.push('added to');
    note.body = `${(change.body !== undefined ? change.body.trim() : main)}\n\n${change.append.trim()}${history}`;
  }
  if (change.type && change.type !== note.type) {
    did.push(`type changed from ${note.type}`);
    note.type = change.type;
  }
  if (change.scope) note.scope = cleanScope(repo, change.scope);
  if (change.tags) note.tags = [...new Set(change.tags.map((t) => t.trim()).filter(Boolean))];
  if (change.pinned !== undefined) note.pinned = change.pinned;
  if (change.expires !== undefined) note.expires = change.expires || undefined;
  if (change.status && change.status !== note.status) {
    did.push(change.status === 'retired' ? 'retired' : 'made active again');
    note.status = change.status;
    if (change.status === 'active') note.superseded_by = undefined;
  }
  if (change.confirmed) did.push('checked, still true');
  if (change.confirmed || change.body !== undefined || change.append) {
    note.commit = (await git(repo.root, ['rev-parse', '--short=12', 'HEAD'], { timeout: 3000 })) ?? note.commit;
  }
  if (did.length || change.reason) note.body = addHistory(note.body, [did.join(', '), change.reason].filter(Boolean).join(': '), now);
  note.updated = now.toISOString().replace(/\.\d+Z$/, 'Z');
  write(repo, note);
  return note;
}

function write(repo: Repo, note: Note): void {
  writeAtomic(noteFile(repo, note.id), serializeNote(note));
}

/**
 * How many commits touched the note's files since it was written: 0 means the code is as the note saw it, null means
 * git could not tell (no commit recorded, history rewritten, or too slow).
 */
export async function commitsSince(repo: Repo, note: Pick<Note, 'commit' | 'scope'>, timeout = 1500): Promise<number | null> {
  if (!note.commit || !/^[0-9a-f]{7,40}$/.test(note.commit) || !note.scope.length) return null;
  const out = await git(repo.root, ['rev-list', '--count', '--max-count=100', `${note.commit}..HEAD`, '--', ...note.scope.map((s) => `:(top,glob)${normalizeScope(s)}`)], { timeout });
  return out === null ? null : Number(out);
}

export interface Config {
  /** Ask once, at the end of a session that changed files and saved nothing, whether something is worth keeping. */
  capture: boolean;
  /** Read agent-locks' folder: warn about active locks and make finished ones searchable. */
  locks: boolean;
  /** Most notes shown for one file. */
  maxNotes: number;
}
export const DEFAULT_CONFIG: Config = { capture: true, locks: true, maxNotes: 3 };
export const configFile = (repo: Repo): string => path.join(repo.store, 'config.json');
export const loadConfig = (repo: Repo): Config => ({ ...DEFAULT_CONFIG, ...readJson<Partial<Config>>(configFile(repo), {}) });
