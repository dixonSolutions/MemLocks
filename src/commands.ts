import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { find } from './find.ts';
import { brief, full, headline } from './format.ts';
import type { Agent } from './install.ts';
import { NOTE_TYPES, type NoteType } from './note.ts';
import { enableRepo, findRepo, relativeTo, writeAtomic, type Repo } from './repo.ts';
import { commitsSince, configFile, DEFAULT_CONFIG, getNote, loadConfig, loadNotes, saveNote, updateNote } from './store.ts';

export interface Options {
  repo?: string;
  body?: string;
  scope?: string[];
  tag?: string[];
  pin?: boolean;
  expires?: string;
  supersedes?: string;
  force?: boolean;
  file?: string;
  type?: string;
  since?: string;
  until?: string;
  date?: string;
  all?: boolean;
  json?: boolean;
  limit?: string;
  port?: string;
  studio?: boolean;
  tour?: boolean;
  agent?: string;
  model?: string;
  'no-open'?: boolean;
  'no-claude'?: boolean;
  'no-codex'?: boolean;
  'no-opencode'?: boolean;
  'repo-only'?: boolean;
  node?: string;
}

const AGENTS: [Agent, string][] = [
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
];

function anyRepo(options: Options): Repo {
  const from = path.resolve(options.repo ?? process.cwd());
  const repo = findRepo(from);
  if (!repo) throw new Error(`${from} is not inside a git repository.`);
  return repo;
}

function enabledRepo(options: Options): Repo {
  const repo = anyRepo(options);
  if (!repo.enabled) throw new Error(`MemLocks is not on in ${repo.root}. Turn it on with: memlocks init`);
  return repo;
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new Error(`${what} is missing. Run memlocks help.`);
  return value;
}

function typeOf(value: string | undefined): NoteType | undefined {
  if (value !== undefined && !NOTE_TYPES.includes(value as NoteType)) throw new Error(`The type must be ${NOTE_TYPES.join(', ')}.`);
  return value as NoteType | undefined;
}

function dateOf(value: string | undefined): string | undefined {
  if (value !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`"${value}" is not a date like 2026-12-24.`);
  return value;
}

async function openStudio(repo: Repo, options: Options): Promise<void> {
  const { startStudio } = await import('./studio.ts');
  const studio = await startStudio(repo, { port: options.port ? Number(options.port) : undefined });
  console.log(`Studio for ${path.basename(repo.root)}: ${studio.url}\nStop it with Ctrl+C.`);
  if (!options['no-open']) {
    const openers: Partial<Record<NodeJS.Platform, [string, string[]]>> = {
      darwin: ['open', [studio.url]],
      win32: ['cmd', ['/c', 'start', '', studio.url]],
    };
    const [command, args] = openers[process.platform] ?? ['xdg-open', [studio.url]];
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {}); // No browser here: the link is printed above.
    child.unref();
  }
  await new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void studio.close().then(resolve));
  });
}

export const commands = {
  async init(_: string[], options: Options): Promise<void> {
    const repo = enableRepo(anyRepo(options));
    console.log(`✓ Memory is on in ${repo.root}\n  ${path.join(repo.store, 'notes')} (shared by every worktree, never committed)`);
    if (options['repo-only']) return;
    const install = await import('./install.ts');
    const agents = AGENTS.filter(([a]) => !options[`no-${a}`] && install.hasAgent(a));
    if (!agents.length) {
      console.log('  Found no Claude Code, Codex or OpenCode. Install one and run memlocks init again.');
      return;
    }
    install.installApp();
    if (options.node) install.chooseNode(options.node);
    for (const [agent, name] of agents) {
      const result = install.wire(agent);
      if (result.mcp) console.log(`✓ ${name}: MCP server and hooks connected (${result.hooks})`);
      else {
        console.log(`✗ ${name}: hooks connected, but adding the MCP server failed: ${result.problem}`);
        process.exitCode = 1;
      }
      if (agent === 'codex') console.log('  Codex runs new hooks only after you approve them: open codex, type /hooks and trust the memlocks ones.');
    }
    console.log('\nStart a new agent session to use it. See what is stored with: memlocks studio');
  },

  async uninstall(): Promise<void> {
    const install = await import('./install.ts');
    for (const [agent, name] of AGENTS) if (install.unwire(agent)) console.log(`✓ Disconnected ${name}`);
    install.removeApp();
    console.log('✓ Removed the installed copy. Your notes are still in each repo, in .git/memlocks/notes.');
  },

  async doctor(_: string[], options: Options): Promise<void> {
    const install = await import('./install.ts');
    const line = (ok: boolean, text: string) => {
      if (!ok) process.exitCode = 1;
      console.log(`${ok ? '✓' : '✗'} ${text}`);
    };
    const repo = findRepo(path.resolve(options.repo ?? process.cwd()));
    line(!!repo?.enabled, repo ? `memory is ${repo.enabled ? 'on' : 'off (memlocks init)'} in ${repo.root}` : 'not inside a git repository');
    if (repo?.enabled) {
      const { notes, broken } = loadNotes(repo);
      line(!broken.length, `${notes.length} notes readable${broken.length ? `, ${broken.length} not:` : ''}`);
      for (const b of broken) console.log(`    ${b.file}: ${b.reason}`);
    }
    const version = install.appVersion();
    line(version === __VERSION__, `installed copy: ${version ?? 'none'}${version === __VERSION__ ? '' : ` (this is ${__VERSION__}; run memlocks init)`}`);
    for (const [agent, name] of AGENTS) {
      if (!install.hasAgent(agent)) {
        console.log(`- ${name}: not installed`);
        continue;
      }
      const hooks = install.hooksState(agent);
      line(hooks === 'ok', `${name}: hooks ${hooks}`);
      line(install.mcpRegistered(agent), `${name}: MCP server`);
      if (agent === 'codex' && hooks === 'ok') console.log('    Codex also needs your approval of the hooks (/hooks inside codex); that cannot be checked from here.');
    }
  },

  async search(words: string[], options: Options): Promise<void> {
    const repo = enabledRepo(options);
    const file = options.file && (relativeTo(repo, path.resolve(options.file)) ?? options.file);
    const { notes, locks } = find(repo, {
      query: words.join(' ') || undefined,
      file,
      type: typeOf(options.type),
      since: dateOf(options.since),
      until: dateOf(options.until),
      all: options.all,
      limit: Number(options.limit) || 10,
    });
    if (options.json) {
      console.log(JSON.stringify([...notes, ...locks].map((h) => ({ score: Number(h.score.toFixed(3)), ...h.note })), null, 2));
      return;
    }
    if (!notes.length && !locks.length) return console.log('No notes match.');
    const commits = await Promise.all(notes.map((h) => commitsSince(repo, h.note)));
    notes.forEach((h, i) => console.log(brief(h.note, { max: 300, commits: commits[i] })));
    if (locks.length) console.log(['Past work (finished agent-locks):', ...locks.map((h) => `- ${headline(h.note)} [id ${h.note.id}]`)].join('\n'));
  },

  async show([id]: string[], options: Options): Promise<void> {
    const repo = enabledRepo(options);
    const note = getNote(repo, need(id, 'The note id'));
    console.log(full(note, await commitsSince(repo, note)));
  },

  async add([type, ...title]: string[], options: Options): Promise<void> {
    const repo = enabledRepo(options);
    const kind = typeOf(need(type, 'The type'))!;
    const body = options.body ?? (process.stdin.isTTY ? undefined : fs.readFileSync(0, 'utf8'));
    // Noon, so the day stays the same for readers in nearby time zones.
    const learned = dateOf(options.date) ? new Date(`${options.date}T12:00:00`) : undefined;
    if (learned && learned.getTime() > Date.now() + 86_400_000) throw new Error('--date is in the future.');
    const note = await saveNote(repo, {
      type: kind,
      title: need(title.join(' '), 'The title'),
      body: need(body?.trim(), 'The text (--body, or pipe it in)'),
      scope: options.scope,
      tags: options.tag,
      pinned: options.pin,
      expires: options.expires,
      supersedes: options.supersedes,
      force: options.force,
      now: learned,
      author: 'cli',
    });
    console.log(`Saved ${note.id}`);
  },

  async confirm([id]: string[], options: Options): Promise<void> {
    const note = await updateNote(enabledRepo(options), need(id, 'The note id'), { confirmed: true });
    console.log(`Confirmed ${note.id}`);
  },

  async retire([id, ...why]: string[], options: Options): Promise<void> {
    const note = await updateNote(enabledRepo(options), need(id, 'The note id'), { status: 'retired', reason: why.join(' ') });
    console.log(`Retired ${note.id}`);
  },

  async sync([remote]: string[], options: Options): Promise<void> {
    const { sync, REF } = await import('./sync.ts');
    const result = await sync(enabledRepo(options), remote);
    if (!result.commit) return console.log('There are no notes yet.');
    const shared = remote ? `; ${result.received} received, ${result.pushed ? 'pushed' : 'nothing to push'}` : '';
    console.log(`Saved to ${REF} (${result.commit.slice(0, 10)})${shared}`);
  },

  async config([key, value]: string[], options: Options): Promise<void> {
    const repo = enabledRepo(options);
    const config = loadConfig(repo);
    if (key === 'maxNotes') {
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < 0 || n > 10) throw new Error('maxNotes is a number from 0 to 10.');
      config.maxNotes = n;
    } else if (key === 'capture' || key === 'locks') {
      if (value !== 'on' && value !== 'off') throw new Error(`${key} is on or off.`);
      config[key] = value === 'on';
    } else if (key) {
      throw new Error(`Settings are ${Object.keys(DEFAULT_CONFIG).join(', ')}.`);
    }
    if (key) writeAtomic(configFile(repo), JSON.stringify(config, null, 2) + '\n');
    for (const [k, v] of Object.entries(config)) console.log(`${k} ${typeof v === 'boolean' ? (v ? 'on' : 'off') : v}`);
  },

  async studio(_: string[], options: Options): Promise<void> {
    await openStudio(enabledRepo(options), options);
  },

  async demo(_: string[], options: Options): Promise<void> {
    const { liveDemo, pickAgent } = await import('./live.ts');
    const agent = options.tour ? undefined : pickAgent(options.agent);
    let repo: Repo;
    if (agent) {
      const result = await liveDemo(agent, { model: options.model });
      repo = result.repo;
      if (!result.ok) {
        console.log('\nAn agent did not finish. Try another model with --model, or see what agents are told, without running one: memlocks demo --tour');
        process.exitCode = 1;
      }
    } else {
      if (!options.tour) console.log('Found neither OpenCode nor Claude Code, so this shows what an agent would be told.\n');
      const { tour } = await import('./demo.ts');
      repo = await tour((line) => console.log(line));
    }
    if (options.studio) {
      console.log('');
      await openStudio(repo, options);
      return;
    }
    console.log(`\nLook around:  memlocks studio --repo ${repo.root}\nUse it:       run memlocks init in your own repo\nThe demo shop is a temp folder; delete it whenever you like.`);
  },
};
