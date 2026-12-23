import path from 'node:path';
import { parse } from 'yaml';
import type { Note } from './note.ts';
import type { Repo } from './repo.ts';
import { loadFolder } from './store.ts';

/**
 * agent-locks (github.com/luohoa97/agent-locks) keeps work claims as markdown in the same shared .git folder. MemLocks
 * only reads them: finished ones are a dated record of past work, active ones say who is in a file right now.
 */
export interface Lock extends Note {
  lock: true;
  agent: string | null;
}

function parseLock(id: string, raw: string): Lock {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) throw new Error('no front matter');
  const meta = (parse(match[1]!) ?? {}) as Record<string, unknown>;
  const iso = (v: unknown) => String(v ?? '').replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})$/, '$1:$2:$3Z');
  const created = iso(meta.created);
  if (Number.isNaN(Date.parse(created))) throw new Error('no created date');
  const content = match[2]!.trim();
  const updated = iso(meta.updated);
  return {
    lock: true,
    agent: meta.agent_id ? String(meta.agent_id) : null,
    id: `lock:${id}`,
    type: 'discovery',
    status: meta.status === 'done' ? 'retired' : 'active',
    title: /^# (.+)$/m.exec(content)?.[1]?.trim() ?? id,
    body: content.replace(/^# .+\n*/, '').trim(),
    scope: Array.isArray(meta.scope) ? meta.scope.map(String) : [],
    tags: [],
    created,
    updated: Number.isNaN(Date.parse(updated)) ? created : updated,
    pinned: false,
  };
}

const folder = (repo: Repo) => path.join(repo.commonDir, 'agents-locks');

export const activeLocks = (repo: Repo): Lock[] =>
  loadFolder(folder(repo), path.join(repo.store, '.cache', 'locks-active.json'), parseLock).items.filter((l) => l.status === 'active');

export const finishedLocks = (repo: Repo): Lock[] =>
  loadFolder(path.join(folder(repo), 'done'), path.join(repo.store, '.cache', 'locks-done.json'), parseLock).items;
