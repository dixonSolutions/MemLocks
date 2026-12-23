import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { find } from './find.ts';
import { brief, full, headline } from './format.ts';
import { runHook, type HookInput } from './hook.ts';
import { finishedLocks, activeLocks } from './locks.ts';
import { NOTE_TYPES } from './note.ts';
import { enabledRepos, findRepo, relativeTo, type Repo } from './repo.ts';
import { commitsSince, getNote, NoteError, saveNote, updateNote } from './store.ts';

const INSTRUCTIONS = `MemLocks is the project's shared memory: dated markdown notes in the repository's .git folder, read and written by every agent and session that works here.

Search before work that someone may have tried before (a bug, an odd failure, a design choice). Notes about a file also appear on their own when the file is opened.

Save when you learn something the code does not show:
- decision: what was chosen, over what, and why
- discovery: how something really behaves, with the evidence
- dead-end: what was tried, how it failed, and what to do instead
One fact per note, with the files it is about in scope. Save it when you learn it, not at the end. Do not save what the code, git history or docs already say, progress reports, or secrets.

A note is evidence from its date, not today's truth. When you find one is wrong, retire or supersede it; when you check one and it holds, confirm it (memory_update).`;

function pickRepo(repo: string | undefined, hint?: string): Repo {
  const from = repo ?? (hint && path.isAbsolute(hint) ? hint : undefined) ?? process.cwd();
  const found = findRepo(from);
  if (found?.enabled) return found;
  const known = enabledRepos();
  const list = known.length ? ` MemLocks is on in: ${known.join(', ')}. Pass one as repo if you meant it.` : '';
  if (found) throw new NoteError(`MemLocks is not turned on in ${found.root}. The user can turn it on there with: memlocks init.${list}`);
  throw new NoteError(`${from} is not inside a git repository.${list}`);
}

const repoField = z.string().optional().describe("The project's folder. Needed only when the session was not started inside it.");
const typeField = z.enum(NOTE_TYPES);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date like 2026-12-24');

const reply = (text: string) => ({ content: [{ type: 'text' as const, text }] });
/** Turns a refusal into a readable tool error instead of a protocol error. */
const guard = <A>(run: (args: A) => Promise<string>) => async (args: A) => {
  try {
    return reply(await run(args));
  } catch (error) {
    return { ...reply(error instanceof Error ? error.message : String(error)), isError: true };
  }
};

export function createServer(): McpServer {
  const server = new McpServer({ name: 'memlocks', version: __VERSION__ }, { instructions: INSTRUCTIONS });
  const author = () => server.server.getClientVersion()?.name;

  server.registerTool(
    'memory_search',
    {
      title: 'Search project memory',
      description: 'Finds notes by words, file, type or date. Results are ranked by relevance and age. Without a query it lists the newest. Finished agent-locks (past work) are included when there is room.',
      inputSchema: {
        query: z.string().optional().describe('Words to look for: names, error text, a topic.'),
        file: z.string().optional().describe('Only notes about this file (path in the repo, or absolute).'),
        type: typeField.optional(),
        since: day.optional().describe('Updated on or after this day.'),
        until: day.optional().describe('Updated on or before this day.'),
        include_old: z.boolean().optional().describe('Also show retired, superseded and expired notes.'),
        limit: z.number().int().min(1).max(50).optional().describe('Default 8.'),
        repo: repoField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ query, file, type, since, until, include_old, limit, repo: where }) => {
      const repo = pickRepo(where, file);
      const rel = file && path.isAbsolute(file) ? (relativeTo(repo, file) ?? file) : file;
      const { notes, locks } = find(repo, { query, file: rel, type, since, until, all: include_old, limit: limit ?? 8 });
      if (!notes.length && !locks.length) return 'No notes match.';
      const commits = await Promise.all(notes.map((h) => commitsSince(repo, h.note)));
      return [
        ...notes.map((h, i) => brief(h.note, { max: 400, commits: commits[i] })),
        ...(locks.length ? ['Past work (finished agent-locks):', ...locks.map((h) => `- ${headline(h.note)} [id ${h.note.id}]`)] : []),
      ].join('\n');
    }),
  );

  server.registerTool(
    'memory_get',
    {
      title: 'Read a note',
      description: 'One note in full, with its files, dates, history and whether its files changed since it was written. Also reads lock:… ids from search results.',
      inputSchema: { id: z.string(), repo: repoField },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ id, repo: where }) => {
      const repo = pickRepo(where);
      if (id.startsWith('lock:')) {
        const lock = [...activeLocks(repo), ...finishedLocks(repo)].find((l) => l.id === id);
        if (!lock) throw new NoteError(`There is no lock "${id}".`);
        return full(lock);
      }
      const note = getNote(repo, id);
      return full(note, await commitsSince(repo, note));
    }),
  );

  server.registerTool(
    'memory_save',
    {
      title: 'Save a note',
      description: 'Writes one dated note for every later session. Give the title as the finding itself ("Redis token cache breaks logout"), not a topic ("Auth notes").',
      inputSchema: {
        type: typeField,
        title: z.string().min(1).max(160),
        body: z.string().min(1).max(8000).describe('Markdown. What is true, why, and the evidence (error text, command, measurement). For a dead end: what to do instead.'),
        scope: z.array(z.string()).describe('Files it is about, as globs from the repo folder. The note appears when one is opened, so be narrow. [] if it is about no file.'),
        tags: z.array(z.string()).optional(),
        pinned: z.boolean().optional().describe('Show at the start of every session. Only for what every session must know.'),
        expires: day.optional().describe('Last day it applies, for freezes and temporary workarounds.'),
        supersedes: z.string().optional().describe('Id of the note this one replaces.'),
        force: z.boolean().optional().describe('Save although a very similar note exists.'),
        repo: repoField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    guard(async ({ repo: where, ...input }) => {
      const repo = pickRepo(where, input.scope.find((s) => path.isAbsolute(s)));
      const note = await saveNote(repo, { ...input, author: author() });
      return `Saved ${note.id}${note.scope.length ? `; it appears when ${note.scope.join(', ')} is opened` : ''}.${note.supersedes ? ` ${note.supersedes} is now superseded.` : ''}`;
    }),
  );

  server.registerTool(
    'memory_update',
    {
      title: 'Update a note',
      description: 'Corrects, extends, confirms or retires a note. Every change adds a dated line to its history. Use supersedes on memory_save when the new finding contradicts the old one.',
      inputSchema: {
        id: z.string(),
        confirmed: z.boolean().optional().describe('You checked it against the code today and it still holds.'),
        status: z.enum(['active', 'retired']).optional().describe('retired: no longer true or useful. Needs a reason.'),
        reason: z.string().optional().describe('Why it changed, for the history.'),
        append: z.string().max(4000).optional().describe('Adds a paragraph.'),
        body: z.string().max(8000).optional().describe('Replaces the text (history is kept).'),
        title: z.string().max(160).optional(),
        type: typeField.optional(),
        scope: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        pinned: z.boolean().optional(),
        expires: z.union([day, z.literal('')]).optional().describe('Empty removes the date.'),
        repo: repoField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    guard(async ({ id, repo: where, ...change }) => {
      const note = await updateNote(pickRepo(where), id, change);
      return `Updated ${note.id} (${note.status}).`;
    }),
  );

  // Called by the agent program itself, not the model. Values arrive as filled-in templates; one the event did not have
  // comes as an empty string, null, or the template unchanged.
  const field = z.unknown().optional();
  server.registerTool(
    'memory_hook',
    {
      title: 'Hook endpoint',
      description: "Internal: MemLocks' own hooks call this. Not for agents.",
      inputSchema: {
        agent: z.enum(['claude', 'codex']),
        hook_event_name: z.string(),
        session_id: field, agent_id: field, cwd: field, prompt: field, stop_hook_active: field,
        tool_name: field, file_path: field, notebook_path: field, command: field, code: field, repo: field,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ agent, stop_hook_active, file_path, notebook_path, command, code, repo, ...rest }) => {
      const given = (v: unknown) => (typeof v === 'string' && v !== '' && !/^\$\{[\w.]+\}$/.test(v) ? v : undefined);
      const texts = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, given(v)]));
      try {
        const input = { ...texts(rest), stop_hook_active: String(stop_hook_active) === 'true', tool_input: texts({ file_path, notebook_path, command, code, repo }) } as HookInput;
        return reply(JSON.stringify((await runHook(input, agent)) ?? {}));
      } catch {
        return reply('{}'); // A hook must never get in the agent's way.
      }
    },
  );
  return server;
}

export async function serve(): Promise<void> {
  await createServer().connect(new StdioServerTransport());
}
