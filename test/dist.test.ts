// These run the built package (dist), the way agents and people do. Build it first.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { git, makeRepo, tempDir } from './helpers.ts';
import { getNote, loadNotes, noteFile, saveNote, updateNote } from '../src/store.ts';
import type { Repo } from '../src/repo.ts';

const CLI = path.resolve('dist/cli.js');
const cli = (cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: string } = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input: options.input ?? '', env: { ...process.env, ...options.env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

describe('mcp server', () => {
  async function connect(cwd: string) {
    const client = new Client({ name: 'test-agent', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd, env: process.env as Record<string, string> }));
    const call = async (name: string, args: object) => {
      const r = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as { isError?: boolean; content: { text: string }[] };
      return { text: r.content[0]!.text, error: !!r.isError };
    };
    return { client, call };
  }

  it('saves, finds, reads and retires a note over stdio', async () => {
    const repo = makeRepo();
    const { client, call } = await connect(repo.root);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['memory_get', 'memory_hook', 'memory_save', 'memory_search', 'memory_update']);
    expect(client.getInstructions()).toContain('dead-end');
    const saved = await call('memory_save', { type: 'dead-end', title: 'Batching refunds loses cents', body: 'Rounded per batch.', scope: ['src/pay.ts'] });
    const id = /Saved ([\w-]+)/.exec(saved.text)![1]!;
    expect(getNote(repo, id)).toMatchObject({ author: 'test-agent', scope: ['src/pay.ts'] });
    expect((await call('memory_search', { query: 'refund cents' })).text).toContain(id);
    expect((await call('memory_search', { file: path.join(repo.root, 'src/pay.ts') })).text).toContain('Batching refunds');
    expect((await call('memory_get', { id })).text).toContain('its files have not changed since');
    expect(await call('memory_update', { id, status: 'retired' })).toMatchObject({ error: true });
    await call('memory_update', { id, status: 'retired', reason: 'fixed' });
    expect((await call('memory_search', { query: 'refund' })).text).toBe('No notes match.');
    expect((await call('memory_search', { query: 'refund', include_old: true })).text).toContain('[retired]');
    await client.close();
  });

  it('answers hooks, whatever the templates turned into', async () => {
    const repo = makeRepo();
    await saveNote(repo, { type: 'dead-end', title: 'Batching loses cents', body: 'x', scope: ['src/pay.ts'] });
    const { client, call } = await connect(tempDir('elsewhere'));
    const base = { agent: 'claude', hook_event_name: 'PreToolUse', cwd: '/', tool_name: 'Read', notebook_path: '${tool_input.notebook_path}', command: '', code: null };
    const read = await call('memory_hook', { ...base, session_id: 'h1', agent_id: '${agent_id}', file_path: path.join(repo.root, 'src/pay.ts') });
    expect(JSON.parse(read.text).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', additionalContext: expect.stringContaining('Batching loses cents') });
    expect(await call('memory_hook', { ...base, session_id: 'h1', file_path: '${tool_input.file_path}' })).toEqual({ text: '{}', error: false });
    await client.close();
  });

  it('explains itself when the repo is unclear', async () => {
    const repo = makeRepo();
    const off = makeRepo(false);
    const { client, call } = await connect(tempDir('outside'));
    expect(await call('memory_search', { query: 'x' })).toMatchObject({ error: true, text: expect.stringContaining('not inside a git repository') });
    expect(await call('memory_search', { query: 'x', repo: off.root })).toMatchObject({ error: true, text: expect.stringContaining('memlocks init') });
    expect((await call('memory_save', { repo: repo.root, type: 'decision', title: 'Works from outside', body: 'x', scope: [] })).error).toBe(false);
    expect(loadNotes(repo).notes).toHaveLength(1);
    await client.close();
  });
});

describe('command line', () => {
  it('adds, searches, filters and shows', () => {
    const repo = makeRepo();
    expect(cli(repo.root, ['add', 'discovery', 'Dates are UTC in the API', '--scope', 'src/**'], { input: 'Seen in the response.\n' }).out).toContain('Saved');
    const [note] = JSON.parse(cli(repo.root, ['search', 'dates', '--json']).out);
    expect(note).toMatchObject({ title: 'Dates are UTC in the API', body: 'Seen in the response.' });
    expect(cli(path.join(repo.root, 'src'), ['search', '--file', 'pay.ts']).out).toContain('Dates are UTC');
    expect(cli(repo.root, ['search', '--until', '2020-01-01']).out).toContain('No notes match');
    expect(cli(repo.root, ['show', note.id]).out).toContain('Seen in the response.');
    expect(cli(repo.root, ['add', 'decision', 'Learned a while ago', '--body', 'x', '--date', '2026-11-02']).out).toContain('Saved 2026-11-02-learned-a-while-ago');
    expect(cli(repo.root, ['nonsense'])).toMatchObject({ code: 1, err: expect.stringContaining('no command "nonsense"') });
    expect(cli(repo.root, ['search', '--since', 'last week'])).toMatchObject({ code: 1, err: expect.stringContaining('not a date') });
  });

  it('never lets a hook fail or print noise', () => {
    const repo = makeRepo();
    for (const input of ['', 'not json', '{}', '{"hook_event_name":"PreToolUse","tool_input":null}', '{"hook_event_name":"PreToolUse","tool_input":{"command":42}}']) {
      expect(cli(repo.root, ['hook', 'claude'], { input })).toEqual({ code: 0, out: '', err: '' });
    }
  });

  it('runs the demo', () => {
    const { out, code } = cli(tempDir('demo'), ['demo', '--tour']);
    expect(code).toBe(0);
    expect(out).toContain('DEAD END: Caching userFor() results breaks sign-out');
    expect(out).toContain('Item prices are whole cents');
    const root = /memory in (.+)/.exec(out)![1]!;
    execFileSync(process.execPath, ['--test'], { cwd: root });
    fs.rmSync(root, { recursive: true });
  });
});

describe('opencode plugin', () => {
  it('adds the server, and notes to the prompt and to what tools return', async () => {
    const repo = makeRepo();
    await saveNote(repo, { type: 'dead-end', title: 'Batching refunds loses cents', body: 'Round per line.', scope: ['src/pay.ts'] });
    const { MemLocks } = await import(pathToFileURL(path.resolve('dist/opencode.js')).href);
    const hooks = await MemLocks({ directory: repo.root });
    const config: { mcp?: Record<string, { command: string[] }> } = { mcp: { other: { command: ['x'] } } };
    await hooks.config(config);
    expect(config.mcp!.memlocks!.command.slice(1)).toEqual([CLI, 'mcp']);
    expect(config.mcp!.other).toBeDefined();

    const parts: { type: string; text: string; synthetic?: boolean }[] = [{ type: 'text', text: 'why do batched refunds lose cents?' }];
    await hooks['chat.message']({ sessionID: 'o1' }, { message: { id: 'm' }, parts });
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatchObject({ synthetic: true, sessionID: 'o1', messageID: 'm', text: expect.stringContaining('Batching refunds loses cents') });

    const after = async (sessionID: string, tool: string, args: object) => {
      const output = { output: 'file text' };
      await hooks['tool.execute.after']({ tool, sessionID, args }, output);
      return output.output;
    };
    expect(await after('o2', 'read', { filePath: path.join(repo.root, 'src/pay.ts') })).toMatch(/^file text\n\n<project-memory>[\s\S]*Round per line/);
    expect(await after('o2', 'read', { filePath: path.join(repo.root, 'src/pay.ts') })).toBe('file text');
    expect(await after('o3', 'bash', { command: 'cat src/pay.ts' })).toContain('Round per line');
    expect(await after('o4', 'webfetch', { url: 'https://example.com/src/pay.ts' })).toBe('file text');
    await hooks.event({ event: { type: 'session.compacted', properties: { sessionID: 'o2' } } });
    expect(await after('o2', 'read', { filePath: path.join(repo.root, 'src/pay.ts') })).toContain('Round per line');
  });
});

describe('install', () => {
  // Stand-ins for the two agents that record how they were called.
  function machine() {
    const home = tempDir('user');
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['claude', 'codex', 'opencode']) {
      fs.writeFileSync(
        path.join(bin, name),
        `#!/bin/sh\necho "${name} $*" >> "${home}/calls"\ncase "$1 $2" in\n"mcp add") echo "$*" > "${home}/${name}.mcp";;\n"mcp get") cat "${home}/${name}.mcp" 2>/dev/null;;\n"mcp remove") rm -f "${home}/${name}.mcp";;\nesac\n`,
        { mode: 0o755 },
      );
    }
    fs.mkdirSync(path.join(home, '.claude'));
    const env = { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, MEMLOCKS_HOME: path.join(home, 'memlocks'), CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', XDG_CONFIG_HOME: '' };
    return { home, env, settings: path.join(home, '.claude/settings.json'), codex: path.join(home, '.codex/hooks.json'), opencode: path.join(home, '.config/opencode/plugins/memlocks.js') };
  }

  it.skipIf(process.platform === 'win32')('connects every agent, can be repeated, and uninstalls without a trace', async () => {
    const { home, env, settings, codex, opencode } = machine();
    const mine = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-own-hook' }] }] } };
    fs.writeFileSync(settings, JSON.stringify(mine));
    const repo = makeRepo(false);
    const first = cli(repo.root, ['init'], { env });
    expect(first.code, first.err + first.out).toBe(0);
    const once = fs.readFileSync(settings, 'utf8');
    expect(JSON.parse(once)).toMatchObject({ model: 'opus', hooks: { Stop: [mine.hooks.Stop[0], { hooks: [{ type: 'mcp_tool', server: 'memlocks', tool: 'memory_hook' }] }] } });
    expect(JSON.parse(fs.readFileSync(codex, 'utf8')).hooks.PreToolUse).toHaveLength(2);
    expect(Object.keys(await import(pathToFileURL(opencode).href))).toEqual(['MemLocks']);
    cli(repo.root, ['init'], { env });
    expect(fs.readFileSync(settings, 'utf8')).toBe(once);
    const relay = path.join(home, 'node-relay');
    fs.writeFileSync(relay, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    expect(cli(repo.root, ['init', '--node', path.join(home, 'nothing')], { env })).toMatchObject({ code: 1, err: expect.stringContaining('does not run') });
    expect(cli(repo.root, ['init', '--node', relay], { env }).code).toBe(0);
    expect(fs.readFileSync(settings, 'utf8')).toContain(relay);
    expect(fs.readFileSync(path.join(home, 'claude.mcp'), 'utf8')).toContain(relay);
    expect(cli(repo.root, ['doctor'], { env })).toMatchObject({ code: 0, out: expect.not.stringContaining('✗') });

    // The exact command that was written must work from any folder.
    fs.writeFileSync(noteFile(repo, 'n'), '---\ntype: decision\ncreated: 2026-12-01\nscope: [src/pay.ts]\n---\n# Hello from the hook\n\nx\n');
    const command = JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.SessionStart[0].hooks[0].command as string;
    const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'i', cwd: repo.root, source: 'startup' });
    const ran = spawnSync('sh', ['-c', command], { input, encoding: 'utf8', cwd: '/', env: { ...process.env, ...env } });
    expect(ran.stdout).toContain('Hello from the hook');

    expect(cli(repo.root, ['uninstall'], { env }).code).toBe(0);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual(mine);
    expect(fs.existsSync(codex)).toBe(false);
    expect(fs.existsSync(opencode)).toBe(false);
    expect(fs.existsSync(path.join(home, 'memlocks/app'))).toBe(false);
    expect(loadNotes(repo).notes).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('leaves broken settings alone', () => {
    const { env, settings } = machine();
    fs.writeFileSync(settings, '{ "model": ');
    expect(cli(makeRepo(false).root, ['init', '--no-codex'], { env })).toMatchObject({ code: 1, err: expect.stringContaining('not valid JSON') });
    expect(fs.readFileSync(settings, 'utf8')).toBe('{ "model": ');
  });
});

describe('sync', () => {
  function pair(): [Repo, Repo] {
    const one = makeRepo();
    const two = makeRepo();
    const hub = tempDir('hub');
    git(hub, 'init', '-q', '--bare');
    for (const r of [one, two]) git(r.root, 'remote', 'add', 'origin', hub);
    return [one, two];
  }

  it('carries notes both ways and lets the later change win', async () => {
    const [one, two] = pair();
    const a = await saveNote(one, { type: 'decision', title: 'From one', body: 'a' });
    const b = await saveNote(two, { type: 'decision', title: 'From two', body: 'b' });
    const head = git(one.root, 'rev-parse', 'HEAD');
    for (const r of [one, two, one]) expect(cli(r.root, ['sync', 'origin'])).toMatchObject({ code: 0 });
    for (const r of [one, two]) expect(loadNotes(r).notes.map((n) => n.id).sort()).toEqual([a.id, b.id].sort());
    await updateNote(two, a.id, { append: 'older change', now: new Date(Date.now() + 1000) });
    await updateNote(one, a.id, { append: 'newer change', now: new Date(Date.now() + 5000) });
    for (const r of [two, one, two]) expect(cli(r.root, ['sync', 'origin'])).toMatchObject({ code: 0 });
    for (const r of [one, two]) expect(getNote(r, a.id).body).toContain('newer change');
    expect(git(one.root, 'log', '-p', '--all', '-m')).toContain('older change');
    expect(git(one.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(one.root, 'status', '--porcelain')).toBe('');
    expect(cli(one.root, ['sync', 'origin']).out).toContain('nothing to push');
  });

  it('keeps a local history without a remote and reports one that is missing', async () => {
    const repo = makeRepo();
    const { id } = await saveNote(repo, { type: 'decision', title: 'Kept', body: 'first' });
    cli(repo.root, ['sync']);
    fs.rmSync(noteFile(repo, id));
    cli(repo.root, ['sync']);
    expect(git(repo.root, 'show', `refs/memlocks/notes~1:notes/${id}.md`)).toContain('first');
    expect(cli(repo.root, ['sync', 'nowhere'])).toMatchObject({ code: 1, err: expect.stringContaining('Could not reach') });
  });
});

describe('studio', () => {
  async function studio(repo: Repo) {
    const child = spawn(process.execPath, [CLI, 'studio', '--no-open'], { cwd: repo.root, env: process.env });
    const link = await new Promise<string>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (d) => {
        out += d;
        const url = /http:\/\/\S+/.exec(out)?.[0];
        if (url) resolve(url);
      });
      child.on('exit', () => reject(new Error(out)));
    });
    const url = new URL(link);
    const call = (method: string, target: string, body?: object, headers: Record<string, string> = { 'x-memlocks-token': url.searchParams.get('t')! }) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: url.port, method, path: target, headers }, (res) => {
          let text = '';
          res.on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode!, text }));
        });
        req.on('error', reject);
        req.end(body && JSON.stringify(body));
      });
    return { call, url, stop: () => new Promise((r) => (child.on('exit', r), child.kill('SIGTERM'))) };
  }

  it('serves the app and edits notes, but only to the holder of the link', async () => {
    const repo = makeRepo();
    const { call, url, stop } = await studio(repo);
    const page = await call('GET', '/', undefined, {});
    expect(page.text).toContain('<div id="app">');
    expect((await call('GET', /src="([^"]+\.js)"/.exec(page.text)![1]!, undefined, {})).status).toBe(200);
    expect((await call('GET', '/api/state', undefined, {})).status).toBe(401);
    expect((await call('GET', '/api/state', undefined, { 'x-memlocks-token': url.searchParams.get('t')!, host: 'evil.example' })).status).toBe(403);
    expect((await call('GET', '/../cli.js', undefined, {})).status).toBe(404);
    expect((await call('GET', '/%2e%2e/cli.js', undefined, {})).status).toBe(404);

    const made = JSON.parse((await call('POST', '/api/notes', { type: 'decision', title: 'From the studio', body: 'x', scope: ['src/pay.ts'] })).text);
    expect(getNote(repo, made.id).author).toBe('studio');
    expect((await call('PATCH', `/api/notes/${made.id}`, { pinned: true })).status).toBe(200);
    expect(JSON.parse((await call('GET', '/api/state')).text).notes[0]).toMatchObject({ pinned: true, expired: false });
    expect(JSON.parse((await call('GET', '/api/file?path=src/pay.ts')).text).notes).toEqual([made.id]);
    expect(JSON.parse((await call('GET', '/api/search?q=studio')).text).notes).toEqual([made.id]);
    expect((await call('POST', '/api/notes', { type: 'wrong', title: 'x', body: 'x' })).status).toBe(400);
    await stop();
  });
});
