export type NoteType = 'decision' | 'discovery' | 'dead-end';
export interface Note {
  id: string;
  type: NoteType;
  status: 'active' | 'superseded' | 'retired';
  title: string;
  body: string;
  scope: string[];
  tags: string[];
  created: string;
  updated: string;
  expires?: string;
  expired: boolean;
  pinned: boolean;
  commit?: string;
  author?: string;
  supersedes?: string;
  superseded_by?: string;
  /** Commits that touched the note's files since it was written; null while unknown. */
  stale: number | null;
}
export interface State {
  project: string;
  store: string;
  notes: Note[];
  broken: { file: string; reason: string }[];
  locks: { id: string; title: string; agent: string | null; updated: string }[];
}

// The token arrives in the link and then leaves the address bar, so it does not end up in history or a shared screenshot.
const params = new URLSearchParams(location.search);
const token = params.get('t') ?? sessionStorage.getItem('memlocks-token') ?? '';
if (params.has('t')) {
  sessionStorage.setItem('memlocks-token', token);
  history.replaceState(null, '', location.pathname + location.hash);
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers: { 'x-memlocks-token': token, 'content-type': 'application/json' } });
  } catch {
    throw new Error('Studio has stopped. Start it again with memlocks studio.');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status}).`);
  return data as T;
}

export const getState = () => call<State>('/api/state');
export const searchWords = (q: string) =>
  call<{ notes: string[]; locks: { id: string; title: string; updated: string }[] }>(`/api/search?q=${encodeURIComponent(q)}`);
export const notesForFile = (path: string) => call<{ notes: string[] }>(`/api/file?path=${encodeURIComponent(path)}`);
export const createNote = (note: object) => call<Note>('/api/notes', { method: 'POST', body: JSON.stringify(note) });
export const changeNote = (id: string, change: object) => call<Note>(`/api/notes/${id}`, { method: 'PATCH', body: JSON.stringify(change) });

export function onChange(run: () => void): () => void {
  const events = new EventSource(`/api/events?t=${encodeURIComponent(token)}`);
  events.onmessage = run;
  return () => events.close();
}

export function localDay(when: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(when)) return when;
  const d = new Date(when);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

export function age(when: string): string {
  const days = Math.round((Date.parse(localDay(new Date().toISOString())) - Date.parse(localDay(when))) / 86_400_000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 60) return `${days} days ago`;
  return days < 730 ? `${Math.round(days / 30.4)} months ago` : `${Math.round(days / 365)} years ago`;
}
