import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitFile, makeRepo, tempDir } from './helpers.ts';
import { filesOf, runHook, type Agent, type HookInput } from '../src/hook.ts';
import { configFile, saveNote } from '../src/store.ts';
import type { Repo } from '../src/repo.ts';

let n = 0;
const session = () => `s${++n}`;
async function told(input: HookInput, agent: Agent = 'claude'): Promise<string> {
  const out = (await runHook(input, agent)) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } } | null;
  if (out?.hookSpecificOutput) expect(out.hookSpecificOutput.hookEventName).toBe(input.hook_event_name);
  return out?.hookSpecificOutput?.additionalContext ?? '';
}
const read = (repo: Repo, file: string, id: string, extra: HookInput = {}): HookInput => ({
  hook_event_name: 'PreToolUse', session_id: id, cwd: repo.root, tool_name: 'Read', tool_input: { file_path: path.join(repo.root, file) }, ...extra,
});
const deadEnd = (repo: Repo) =>
  saveNote(repo, { type: 'dead-end', title: 'Caching breaks sign-out', body: 'Tokens stay valid. Leave it uncached.', scope: ['src/auth/**'] });

describe('opening a file', () => {
  it('shows its notes once per session, and again to a subagent or a new session', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    const id = session();
    const first = await told(read(repo, 'src/auth/login.ts', id));
    expect(first).toContain('DEAD END: Caching breaks sign-out');
    expect(first).toContain('Leave it uncached');
    expect(await told(read(repo, 'src/auth/login.ts', id))).toBe('');
    expect(await told(read(repo, 'src/auth/login.ts', id, { agent_id: 'sub' }))).toContain('Caching breaks');
    expect(await told(read(repo, 'src/auth/login.ts', session()))).toContain('Caching breaks');
  });

  it('says nothing about other files, whole-repo notes, or repos without MemLocks', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    await saveNote(repo, { type: 'decision', title: 'Applies to everything', body: 'x', scope: ['**'] });
    const id = session();
    await told({ hook_event_name: 'SessionStart', session_id: id, cwd: repo.root, source: 'startup' });
    expect(await told(read(repo, 'src/pay.ts', id))).toBe('');
    expect(await runHook(read(makeRepo(false), 'src/pay.ts', session()), 'claude')).toBeNull();
  });

  it('puts dead ends first, keeps to the limit and says how to see the rest', async () => {
    const repo = makeRepo();
    for (const word of ['alpha', 'bravo', 'charlie']) await saveNote(repo, { type: 'discovery', title: `Finding ${word}`, body: 'x', scope: ['src/auth/login.ts'] });
    await deadEnd(repo);
    const text = (await told(read(repo, 'src/auth/login.ts', session()))).split('written by earlier sessions:')[1]!;
    expect(text.indexOf('DEAD END')).toBeLessThan(text.indexOf('DISCOVERY'));
    expect(text.match(/^- /gm)).toHaveLength(3);
    expect(text).toContain('1 more');
  });

  it('warns when the code moved on', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    commitFile(repo.root, 'src/auth/login.ts', 'export const a = 3;\n');
    expect(await told(read(repo, 'src/auth/login.ts', session()))).toContain('1 commit has touched these files since');
  });

  it('works when the session started above the repo, for later events too', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    await saveNote(repo, { type: 'discovery', title: 'Refund webhook arrives twice', body: 'Match on the event id.' });
    const id = session();
    const cwd = tempDir('above');
    expect(await told({ hook_event_name: 'SessionStart', session_id: id, cwd })).toBe('');
    const text = await told(read(repo, 'src/auth/login.ts', id, { cwd }));
    expect(text).toContain(`pass repo: "${repo.root}"`);
    expect(text).toContain('Caching breaks');
    expect(await told({ hook_event_name: 'UserPromptSubmit', session_id: id, cwd, prompt: 'the refund webhook fires twice, why?' })).toContain('Refund webhook arrives twice');
  });

  it('shows a note once when hooks run at the same moment', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    const id = session();
    const all = await Promise.all(Array.from({ length: 6 }, () => told(read(repo, 'src/auth/login.ts', id))));
    expect(all.filter((t) => t.includes('Leave it uncached'))).toHaveLength(1);
  });
});

describe('finding files in commands', () => {
  it('reads shell commands and Codex patches', () => {
    const repo = makeRepo();
    const files = (command: string, cwd = repo.root) => filesOf({ tool_name: 'Bash', cwd, tool_input: { command } }).files.map((f) => path.relative(repo.root, f));
    expect(files("sed -n '1,80p' src/pay.ts | head")).toEqual(['src/pay.ts']);
    expect(files(`cd ${repo.root} && cat "src/auth/login.ts" src/pay.ts`, '/')).toEqual(['src/auth/login.ts', 'src/pay.ts']);
    expect(files(`cd "${repo.root}/src" && cat pay.ts`, '/')).toEqual(['src/pay.ts']);
    expect(files('echo hello; curl https://a.b/src/pay.ts')).toEqual([]);
    const patch = '*** Begin Patch\n*** Update File: src/pay.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+x\n*** End Patch';
    const got = filesOf({ tool_name: 'apply_patch', cwd: repo.root, tool_input: { command: patch } });
    expect(got.edits).toBe(true);
    expect(got.files.map((f) => path.relative(repo.root, f))).toEqual(['src/pay.ts', 'src/new.ts']);
  });
});

describe('prompts', () => {
  it('bring up a note they are about and stay quiet otherwise', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    await saveNote(repo, { type: 'discovery', title: 'Refund webhook arrives twice', body: 'Stripe retries after 10 s. Match on the event id.' });
    const ask = (prompt: string) => told({ hook_event_name: 'UserPromptSubmit', session_id: session(), cwd: repo.root, prompt });
    expect(await ask('Customers get two refunds, is the webhook called twice?')).toContain('Refund webhook arrives twice');
    expect(await ask('rename the settings page and make the button blue')).toBe('');
    expect(await ask('ok do it')).toBe('');
    expect(await ask('In src/pay.ts, does the total for this session return the right text? Run it and save what you learn.')).toBe('');
  });
});

describe('ending a session', () => {
  const edit = (repo: Repo, file: string, id: string) => read(repo, file, id, { tool_name: 'Edit' });
  const stop = (repo: Repo, id: string, extra: HookInput = {}): HookInput => ({ hook_event_name: 'Stop', session_id: id, cwd: repo.root, ...extra });

  it('asks once, only after real edits, in the form each agent expects', async () => {
    const repo = makeRepo();
    const id = session();
    expect(await runHook(stop(repo, id), 'claude')).toBeNull();
    await runHook(edit(repo, 'src/pay.ts', id), 'claude');
    await runHook(edit(repo, 'src/auth/login.ts', id), 'claude');
    expect(await runHook(stop(repo, id, { stop_hook_active: true }), 'claude')).toBeNull();
    expect(await told(stop(repo, id))).toContain('memory_save');
    expect(await runHook(stop(repo, id), 'claude')).toBeNull();
    const other = session();
    await runHook(edit(repo, 'src/pay.ts', other), 'codex');
    await runHook(edit(repo, 'src/auth/login.ts', other), 'codex');
    expect(await runHook(stop(repo, other), 'codex')).toMatchObject({ decision: 'block' });
  });

  it('does not ask when something was saved or capture is off', async () => {
    const repo = makeRepo();
    const id = session();
    for (const file of ['src/pay.ts', 'src/auth/login.ts']) await runHook(edit(repo, file, id), 'claude');
    await runHook({ hook_event_name: 'PreToolUse', session_id: id, cwd: repo.root, tool_name: 'mcp__memlocks__memory_save', tool_input: {} }, 'claude');
    expect(await runHook(stop(repo, id), 'claude')).toBeNull();
    fs.writeFileSync(configFile(repo), '{"capture":false}');
    const quiet = session();
    for (const file of ['src/pay.ts', 'src/auth/login.ts']) await runHook(edit(repo, file, quiet), 'claude');
    expect(await runHook(stop(repo, quiet), 'claude')).toBeNull();
  });

  it('tells a compacted session its notes again', async () => {
    const repo = makeRepo();
    await deadEnd(repo);
    const id = session();
    await told(read(repo, 'src/auth/login.ts', id));
    expect(await told({ hook_event_name: 'SessionStart', session_id: id, cwd: repo.root, source: 'compact' })).toContain('just compacted');
    expect(await told(read(repo, 'src/auth/login.ts', id))).toContain('Caching breaks');
  });
});

describe('agent-locks', () => {
  it('warns on an edit under another agent claim, not on its own', async () => {
    const repo = makeRepo();
    const dir = path.join(repo.commonDir, 'agents-locks');
    fs.mkdirSync(dir);
    const lock = (agent: string, title: string) =>
      `---\nid: x\nagent_id: ${agent}\nstatus: active\ncreated: 2026-12-20T10-00-00\nupdated: 2026-12-20T11-00-00\nscope: [src/pay.ts]\n---\n# ${title}\n`;
    fs.writeFileSync(path.join(dir, 'a.md'), lock('someone', 'Refund rework'));
    fs.writeFileSync(path.join(dir, 'b.md'), lock('abcd1234', 'My own claim'));
    const id = 'abcd1234-0000-4000-8000-000000000000';
    expect(await told(read(repo, 'src/pay.ts', id))).not.toContain('Refund rework');
    const text = await told(read(repo, 'src/pay.ts', id, { tool_name: 'Edit' }));
    expect(text).toContain('Refund rework');
    expect(text).not.toContain('My own claim');
  });
});
