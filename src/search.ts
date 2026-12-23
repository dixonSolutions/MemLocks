import { isLive, localDay, mainBody, type Note, type NoteType } from './note.ts';
import { scopeScore } from './scope.ts';

const STOP = new Set(
  ('a an and are as at be but by can could did do does for from get had has have how i if in into is it its just like make me my no not of on ' +
    'or our please should so some that the their them then there these they this to use used using want was we were what when where which why will ' +
    'with would you your fix add new now all any let lets also need').split(' '),
);

/** Words of a text: accents folded, camelCase and paths split, common endings dropped. */
export function tokenize(input: string): string[] {
  const out: string[] = [];
  for (const word of input.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[\p{L}\p{N}]+/gu) ?? []) {
    const parts = word.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    for (const part of parts.length > 1 ? [...parts, word] : parts) {
      const low = part.toLowerCase();
      if (low.length < 2 || STOP.has(low)) continue;
      out.push(stem(low));
    }
  }
  return out;
}

function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) return undouble(word.slice(0, -3));
  if (word.length > 4 && word.endsWith('ied')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('ed')) return undouble(word.slice(0, -2));
  if (word.length > 4 && /(?:ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) return trimE(word.slice(0, -1));
  return trimE(word);
}
const undouble = (w: string) => (/([^aeiouls])\1$/.test(w) ? w.slice(0, -1) : w);
const trimE = (w: string) => (w.length > 4 && w.endsWith('e') ? w.slice(0, -1) : w);

export interface SearchOptions {
  query?: string;
  /** Repo-relative file: only notes about it. */
  file?: string;
  type?: NoteType;
  /** Dates (YYYY-MM-DD), inclusive, compared with the note's last update. */
  since?: string;
  until?: string;
  /** Also return retired, superseded and expired notes. */
  all?: boolean;
  limit?: number;
  now?: Date;
}

export interface Hit<T extends Note = Note> {
  note: T;
  score: number;
  /** Distinct query words found. */
  matched: number;
  /** How closely the note's scope matches `file` (0 when no file was asked for). */
  scope: number;
}

const HALF_LIFE_DAYS = 90;

/** Decisions and pinned notes stay true until someone changes them; what was observed about code fades, but never below half. */
export function recency(note: Note, now = new Date()): number {
  if (note.pinned || note.type === 'decision') return 1;
  const days = Math.max(0, (now.getTime() - Date.parse(note.updated)) / 86_400_000);
  return 0.5 + 0.5 * 2 ** (-days / HALF_LIFE_DAYS);
}

interface Words {
  tf: Map<string, number>;
  length: number;
}
const known = new WeakMap<Note, Words>();

/** Weighted word counts of a note, kept as long as the parsed note itself. */
function wordsOf(note: Note): Words {
  const had = known.get(note);
  if (had) return had;
  const words: Words = { tf: new Map(), length: 0 };
  const field = (value: string, weight: number) => {
    for (const t of tokenize(value)) {
      words.tf.set(t, (words.tf.get(t) ?? 0) + weight);
      words.length += weight;
    }
  };
  field(note.title, 3);
  field(note.tags.join(' '), 3);
  field(note.scope.join(' '), 1);
  field(mainBody(note), 1);
  known.set(note, words);
  return words;
}

/** BM25 over title, tags, scope and body, then weighted by age. Without a query, newest first (closest scope first for a file). */
export function search<T extends Note>(notes: T[], options: SearchOptions): Hit<T>[] {
  const now = options.now ?? new Date();
  const candidates: { note: T; scope: number }[] = [];
  for (const note of notes) {
    if (!options.all && !isLive(note, now)) continue;
    if (options.type && note.type !== options.type) continue;
    const day = localDay(note.updated);
    if ((options.since && day < options.since) || (options.until && day > options.until)) continue;
    const scope = options.file ? scopeScore(options.file, note.scope) : 0;
    if (options.file && !scope) continue;
    candidates.push({ note, scope });
  }
  const limit = options.limit ?? 10;
  const terms = [...new Set(tokenize(options.query ?? ''))];
  if (!terms.length) {
    if (options.query?.trim()) return [];
    return candidates
      .sort((a, b) => b.scope - a.scope || b.note.updated.localeCompare(a.note.updated))
      .slice(0, limit)
      .map(({ note, scope }) => ({ note, score: recency(note, now), matched: 0, scope }));
  }

  const docs = candidates.map(({ note, scope }) => ({ note, scope, ...wordsOf(note) }));
  const average = docs.reduce((sum, d) => sum + d.length, 0) / (docs.length || 1);
  const idf = new Map(
    terms.map((t) => {
      const df = docs.reduce((n, d) => n + (d.tf.has(t) ? 1 : 0), 0);
      return [t, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))];
    }),
  );
  const hits: Hit<T>[] = [];
  for (const doc of docs) {
    let score = 0;
    let matched = 0;
    for (const t of terms) {
      const f = doc.tf.get(t);
      if (!f) continue;
      matched++;
      score += (idf.get(t)! * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * doc.length) / average));
    }
    if (matched) {
      hits.push({ note: doc.note, matched, scope: doc.scope, score: score * (0.5 + (0.5 * matched) / terms.length) * recency(doc.note, now) });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
