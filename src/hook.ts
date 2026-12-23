import fs from 'node:fs';
import path from 'node:path';
import { brief, headline } from './format.ts';
import { isLive, mainBody, type Note } from './note.ts';
import { dataDir, findRepo, readJson, relativeTo, writeAtomic, type Repo } from './repo.ts';
import { scopeScore } from './scope.ts';
import { search, tokenize } from './search.ts';
import { commitsSince, loadConfig, loadNotes } from './store.ts';
import { activeLocks } from './locks.ts';

export type Agent = 'claude' | 'codex';

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  /** Set inside a Claude subagent, which has its own context and so needs its own "already shown" list. */
  agent_id?: string;
  cwd?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  stop_hook_active?: boolean;
}

const EDIT_TOOLS = /^(?:Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/;
const MAX_CONTEXT = 6000;

/** What the session has already been told, as marker files: hooks run in parallel, and creating a file is atomic. */
class Session {
  private dir: string;
  constructor(repo: Repo, key: string) {
    this.dir = path.join(repo.store, '.state', key);
  }
  /** True the first time it is called with this name in this session. */
  first(name: string): boolean {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, encodeURIComponent(name).slice(0, 200)), '', { flag: 'wx' });
      return true;
    } catch (error) {
      // When the store cannot be written, showing a note twice is better than never.
      return (error as NodeJS.ErrnoException).code !== 'EEXIST';
    }
  }
  has(name: string): boolean {
    return fs.existsSync(path.join(this.dir, encodeURIComponent(name).slice(0, 200)));
  }
  count(prefix: string): number {
    try {
      return fs.readdirSync(this.dir).filter((n) => n.startsWith(encodeURIComponent(prefix))).length;
    } catch {
      return 0;
    }
  }
  forget(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

const keyOf = (input: HookInput) => [input.session_id || 'unknown', input.agent_id].filter(Boolean).join('.').replace(/[^\w.-]/g, '_');

// Sessions often start above the repos they work in, so remember which one a session last touched.
const lastRepoFile = (input: HookInput) => path.join(dataDir(), 'sessions', `${keyOf(input)}.json`);
function repoOf(input: HookInput): Repo | null {
  const here = findRepo(input.cwd || process.cwd());
  if (here?.enabled) return here;
  const last = readJson<{ root?: string }>(lastRepoFile(input), {}).root;
  const repo = last ? findRepo(last) : null;
  return repo?.enabled ? repo : null;
}

/** Files a tool call names. Shell commands and patches are read for paths that exist. */
export function filesOf(input: HookInput): { files: string[]; edits: boolean } {
  const args = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  const direct = args.file_path ?? args.notebook_path;
  if (typeof direct === 'string') return { files: [path.resolve(cwd, direct)], edits: EDIT_TOOLS.test(input.tool_name ?? '') };
  const command = args.command ?? args.code ?? args.input;
  if (typeof command !== 'string') return { files: [], edits: false };
  const patched = [...command.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => path.resolve(cwd, m[1]!.trim()));
  if (patched.length) return { files: patched, edits: true };
  const files = new Set<string>();
  let base = cwd;
  // Only the start of long scripts: paths come early, and every candidate costs a file check.
  for (const m of command.slice(0, 4000).matchAll(/"([^"\n]+)"|'([^'\n]+)'|([^\s"'`;|&<>()]+)/g)) {
    const word = (m[1] ?? m[2] ?? m[3]!).replace(/^~(?=\/)/, process.env.HOME ?? '~');
    if (word.length > 300 || word.startsWith('-') || !/[./]/.test(word) || word.includes('://')) continue;
    const full = path.resolve(base, word);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile()) files.add(full);
      else if (/\bcd\s+["']?$/.test(command.slice(0, m.index + (m[3] ? 0 : 1)))) base = full;
    } catch {
      // Not a path.
    }
    if (files.size >= 8) break;
  }
  return { files: [...files], edits: false };
}

const TOOLS_HINT = 'Tools: memory_search, memory_get, memory_save, memory_update.';

function intro(repo: Repo, session: Session, notes: Note[]): string {
  if (!session.first('intro')) return '';
  const live = notes.filter((n) => isLive(n)).sort((a, b) => b.updated.localeCompare(a.updated));
  const lines = [
    `MemLocks holds this project's memory: ${live.length} dated note${live.length === 1 ? '' : 's'} on decisions, discoveries and dead ends in ${path.basename(repo.root)}. ` +
      `Notes about a file appear when it is opened. ${TOOLS_HINT} From outside the repo folder, pass repo: "${repo.root}".`,
  ];
  const pinned = live.filter((n) => n.pinned).slice(0, 8);
  for (const note of pinned) {
    session.first(`note:${note.id}`);
    lines.push(brief(note, { max: 400 }));
  }
  const recent = live.filter((n) => !n.pinned).slice(0, 6);
  if (recent.length) lines.push('Latest titles:', ...recent.map((n) => `- ${headline(n)} [id ${n.id}]`));
  return lines.join('\n');
}

const TYPE_ORDER = { 'dead-end': 0, decision: 1, discovery: 2 } as const;

async function aboutFiles(repo: Repo, session: Session, input: HookInput, files: string[], edits: boolean, notes: Note[]): Promise<string> {
  const config = loadConfig(repo);
  const inside = files.map((f) => relativeTo(repo, f)).filter((f): f is string => !!f && f !== '.');
  if (!inside.length) return '';
  const best = (globs: string[]) => Math.max(...inside.map((f) => scopeScore(f, globs)));
  const picked = notes
    .filter((n) => isLive(n))
    .map((note) => ({ note, score: best(note.scope) }))
    // A whole-repo note is not about this file; the session start and search cover those.
    .filter(({ note, score }) => score > 1 && !session.has(`note:${note.id}`))
    .sort((a, b) => TYPE_ORDER[a.note.type] - TYPE_ORDER[b.note.type] || b.score - a.score || b.note.updated.localeCompare(a.note.updated));
  const show = picked.slice(0, config.maxNotes).filter(({ note }) => session.first(`note:${note.id}`));
  const parts: string[] = [];
  if (show.length) {
    const commits = await Promise.all(show.map(({ note }) => commitsSince(repo, note, 700)));
    const name = inside.length === 1 ? inside[0] : 'these files';
    parts.push(`MemLocks notes about ${name}, written by earlier sessions:`, ...show.map(({ note }, i) => brief(note, { commits: commits[i] })));
    const rest = picked.length - Math.min(picked.length, config.maxNotes);
    if (rest > 0) parts.push(`${rest} more: memory_search with file: "${inside[0]}".`);
  }
  if (edits && config.locks) {
    const own = (input.session_id ?? '').slice(0, 8);
    for (const lock of activeLocks(repo)) {
      if (lock.agent && own && (lock.agent.startsWith(own) || input.session_id === lock.agent)) continue;
      if (best(lock.scope) > 1 && session.first(`lock:${lock.id}`)) {
        parts.push(`Active agent-locks claim on this file: "${lock.title}" (${lock.agent ?? 'agent unknown'}, updated ${lock.updated.slice(0, 16).replace('T', ' ')} UTC). If it is not this session's own claim, another agent is working here.`);
      }
    }
  }
  return parts.join('\n');
}

/** Notes a prompt asks about. Strict on purpose: an unrelated note costs attention on every turn that follows. */
function aboutPrompt(session: Session, prompt: string, notes: Note[]): string {
  const words = new Set(tokenize(prompt.slice(0, 2000)));
  // Two words in common with the title or tags. File paths and body text do not count: "src" and "session" are everywhere.
  const related = (note: Note) => [...new Set(tokenize(`${note.title} ${note.tags.join(' ')}`))].filter((w) => words.has(w)).length >= 2;
  const hits = search(notes, { query: prompt.slice(0, 2000), limit: 8 }).filter((h) => related(h.note) && !session.has(`note:${h.note.id}`));
  const top = hits[0]?.score ?? 0;
  const show = hits.filter((h) => h.score >= top * 0.6 && h.score >= 2).slice(0, 3).filter((h) => session.first(`prompt:${h.note.id}`));
  if (!show.length) return '';
  // A short note was just shown whole, so opening its file need not repeat it.
  for (const h of show) if (mainBody(h.note).length <= 280) session.first(`note:${h.note.id}`);
  return ['MemLocks notes that may bear on this request:', ...show.map((h) => brief(h.note, { max: 280 }))].join('\n');
}

/** Handles one hook call and returns what to print, or null for nothing. */
export async function runHook(input: HookInput, agent: Agent): Promise<object | string | null> {
  const event = input.hook_event_name ?? '';
  const say = (additionalContext: string) =>
    additionalContext ? { hookSpecificOutput: { hookEventName: event, additionalContext: additionalContext.slice(0, MAX_CONTEXT) } } : null;

  if (event === 'PreToolUse') {
    const { files, edits } = filesOf(input);
    if (/memlocks.*memory_(?:save|update)$/.test(input.tool_name ?? '')) {
      const repo = (typeof input.tool_input?.repo === 'string' && findRepo(input.tool_input.repo)) || repoOf(input);
      if (repo?.enabled) new Session(repo, keyOf(input)).first('saved');
      return null;
    }
    const byRepo = new Map<string, { repo: Repo; files: string[] }>();
    for (const file of files) {
      const repo = findRepo(path.dirname(file));
      if (!repo?.enabled || file.startsWith(repo.commonDir + path.sep)) continue;
      const entry = byRepo.get(repo.root) ?? { repo, files: [] };
      entry.files.push(file);
      byRepo.set(repo.root, entry);
    }
    const parts: string[] = [];
    for (const { repo, files: own } of byRepo.values()) {
      const session = new Session(repo, keyOf(input));
      const { notes } = loadNotes(repo);
      if (!findRepo(input.cwd || process.cwd())?.enabled && readJson<{ root?: string }>(lastRepoFile(input), {}).root !== repo.root) {
        writeAtomic(lastRepoFile(input), JSON.stringify({ root: repo.root }));
      }
      if (edits) for (const file of own) session.first(`edit:${file}`);
      parts.push(intro(repo, session, notes), await aboutFiles(repo, session, input, own, edits, notes));
    }
    return say(parts.filter(Boolean).join('\n\n'));
  }

  const repo = repoOf(input);
  if (!repo) return null;
  const session = new Session(repo, keyOf(input));

  if (event === 'SessionStart' || event === 'SubagentStart') {
    cleanUp(repo);
    // After a compaction or /clear the model no longer has what it was shown.
    if (['compact', 'clear', 'forget'].includes(input.source ?? '')) session.forget();
    if (input.source === 'forget') return null;
    const text = intro(repo, session, loadNotes(repo).notes);
    const nudge = input.source === 'compact' && loadConfig(repo).capture
      ? '\nThe conversation was just compacted. If the summary holds a decision, discovery or dead end that is not saved yet, memory_save keeps it.'
      : '';
    return say(text + nudge);
  }
  if (event === 'UserPromptSubmit') return say(aboutPrompt(session, input.prompt ?? '', loadNotes(repo).notes));
  if (event === 'PreCompact') {
    // Claude Code adds this text to its instructions for the summary; Codex ignores it.
    return agent === 'claude' ? 'Keep in the summary every decision, discovery and dead end from this session that was not saved with memory_save, with its reason and evidence.' : null;
  }
  if (event === 'Stop') {
    if (input.stop_hook_active || !loadConfig(repo).capture || session.has('saved')) return null;
    if (session.count('edit:') < 2 || !session.first('asked')) return null;
    const ask =
      'MemLocks: this session changed files and saved no note. If it turned up something the code does not show (why an approach was chosen, a surprise, something that failed and why), ' +
      `save it with memory_save${findRepo(input.cwd || process.cwd())?.enabled ? '' : ` (repo: "${repo.root}")`}. If there is nothing worth keeping, finish as you were.`;
    return agent === 'codex' ? { decision: 'block', reason: ask } : say(ask);
  }
  return null;
}

/** Forgets sessions older than two weeks. */
function cleanUp(repo: Repo): void {
  const limit = Date.now() - 14 * 86_400_000;
  for (const dir of [path.join(repo.store, '.state'), path.join(dataDir(), 'sessions')]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        const target = path.join(dir, name);
        if (fs.statSync(target).mtimeMs < limit) fs.rmSync(target, { recursive: true, force: true });
      }
    } catch {
      // Nothing there yet.
    }
  }
}
