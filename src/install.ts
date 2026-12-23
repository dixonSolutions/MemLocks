import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Agent as HookAgent } from './hook.ts';
import { dataDir, readJson, writeAtomic } from './repo.ts';

/** OpenCode is connected by a plugin file, the others by hook settings and an MCP registration. */
export type Agent = HookAgent | 'opencode';

type HookEntry = { type?: string; command?: string; server?: string; tool?: string; [k: string]: unknown };
type HookGroup = { matcher?: string; hooks?: HookEntry[]; [k: string]: unknown };
type Settings = { hooks?: Record<string, HookGroup[]>; [k: string]: unknown };

export const appDir = (): string => path.join(dataDir(), 'app');
const appCli = () => path.join(appDir(), 'cli.js');

const claudeSettings = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
const codexHooks = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'hooks.json');
const hooksFile = (agent: HookAgent) => (agent === 'claude' ? claudeSettings() : codexHooks());

interface HookSpec {
  event: string;
  matcher?: string;
  fields?: string[];
}
const COMMON: HookSpec[] = [
  { event: 'UserPromptSubmit', fields: ['prompt'] },
  { event: 'PreToolUse', matcher: 'mcp__.*memory_(?:save|update)', fields: ['tool_name'] },
  { event: 'Stop', fields: ['stop_hook_active'] },
];
/**
 * Hooks with fields are answered by the MCP server that is running anyway, so the frequent ones start no process. The
 * others can fire before that server is connected and run a command instead. Each asks only for fields its tools always
 * have: Codex drops a hook when one is missing.
 */
const pluginFile = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode', 'plugins', 'memlocks.js');
const pluginText = () => `// Written by memlocks init; removed by memlocks uninstall.\nexport { MemLocks } from ${JSON.stringify(pathToFileURL(path.join(appDir(), 'opencode.js')).href)};\n`;

const HOOKS: Record<HookAgent, HookSpec[]> = {
  claude: [
    { event: 'SessionStart' },
    { event: 'SubagentStart' },
    { event: 'PreCompact' },
    { event: 'PreToolUse', matcher: 'Read|Edit|Write|MultiEdit', fields: ['tool_name', 'tool_input.file_path'] },
    { event: 'PreToolUse', matcher: 'NotebookEdit', fields: ['tool_name', 'tool_input.notebook_path'] },
    { event: 'PreToolUse', matcher: 'Bash', fields: ['tool_name', 'tool_input.command'] },
    { event: 'PreToolUse', matcher: 'mcp__.*(?:codemode|code_mode).*', fields: ['tool_name', 'tool_input.code'] },
    ...COMMON,
  ],
  codex: [{ event: 'SessionStart' }, { event: 'PreToolUse', matcher: 'Bash|apply_patch', fields: ['tool_name', 'tool_input.command'] }, ...COMMON],
};

function hookGroup(agent: HookAgent, { event, matcher, fields }: HookSpec, command = hookCommand(agent)): HookGroup {
  const group = (hook: HookEntry) => ({ ...(matcher ? { matcher } : {}), hooks: [hook] });
  if (!fields) return group({ type: 'command', command, timeout: 10 });
  const names = ['session_id', 'cwd', ...(agent === 'claude' ? ['agent_id'] : []), ...fields];
  const input = { agent, hook_event_name: event, ...Object.fromEntries(names.map((n) => [n.replace('tool_input.', ''), `\${${n}}`])) };
  return group({ type: 'mcp_tool', server: 'memlocks', tool: 'memory_hook', input, timeout: 10 });
}

const choiceFile = () => path.join(dataDir(), 'install.json');

/** For agents that run somewhere else than this shell, such as in a container where node has another path. */
export function chooseNode(file: string): void {
  if (!path.isAbsolute(file)) throw new Error('--node needs a full path.');
  if (!run(file, ['--version']).ok) throw new Error(`${file} does not run.`);
  writeAtomic(choiceFile(), JSON.stringify({ node: file }) + '\n');
}

/** The node to start: the chosen one, else `node` as found on PATH, not resolved: version managers and package managers move the real file on every upgrade. */
export function nodePath(): string {
  const chosen = readJson<{ node?: string }>(choiceFile(), {}).node;
  if (chosen) return chosen;
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || /node_modules|_npx|[\\/]te?mp[\\/]/.test(dir)) continue;
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return process.execPath;
}

export const hookCommand = (agent: HookAgent): string => `"${nodePath()}" "${appCli()}" hook ${agent}`;
const isOurs = (h: HookEntry) => (h.server === 'memlocks' && h.tool === 'memory_hook') || /memlocks[\\/]+app[\\/]+cli\.js"? hook /.test(h.command ?? '');

/** Copies the running program to a fixed folder, so hooks keep working whatever npm, npx or a version manager does. */
export function installApp(): void {
  const from = path.dirname(fileURLToPath(import.meta.url));
  if (path.resolve(from) === path.resolve(appDir())) return;
  const next = `${appDir()}.new-${process.pid}`;
  fs.rmSync(next, { recursive: true, force: true });
  fs.cpSync(from, next, { recursive: true });
  fs.writeFileSync(path.join(next, 'package.json'), JSON.stringify({ name: 'memlocks', version: __VERSION__, type: 'module' }));
  fs.rmSync(appDir(), { recursive: true, force: true });
  fs.renameSync(next, appDir());
}

export function removeApp(): void {
  fs.rmSync(choiceFile(), { force: true });
  fs.rmSync(appDir(), { recursive: true, force: true });
}

export const appVersion = (): string | null => readJson<{ version?: string }>(path.join(appDir(), 'package.json'), {}).version ?? null;

/** The hooks for one Claude run that uses the program at `cli` instead of an installed copy. */
export function claudeHooks(cli: string): Record<string, HookGroup[]> {
  const hooks: Record<string, HookGroup[]> = {};
  for (const spec of HOOKS.claude) (hooks[spec.event] ??= []).push(hookGroup('claude', spec, `"${nodePath()}" "${cli}" hook claude`));
  return hooks;
}

function readSettings(file: string): Settings {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Settings;
  } catch {
    throw new Error(`${file} is not valid JSON, so it was left alone. Fix it and run memlocks init again.`);
  }
}

function withoutOurs(settings: Settings): Settings {
  const hooks: Record<string, HookGroup[]> = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const kept = !Array.isArray(groups)
      ? groups
      : groups.flatMap((g) => {
          if (!g.hooks?.some(isOurs)) return [g];
          const rest = g.hooks.filter((h) => !isOurs(h));
          return rest.length ? [{ ...g, hooks: rest }] : [];
        });
    if (!Array.isArray(kept) || kept.length) hooks[event] = kept;
  }
  const { hooks: _old, ...others } = settings;
  return Object.keys(hooks).length ? { ...others, hooks } : others;
}

/** Changes only MemLocks' own entries; the first change keeps a copy of the original beside it. */
function editHooks(file: string, agent: HookAgent, add: boolean): boolean {
  const before = readSettings(file);
  const after = withoutOurs(before);
  if (add) {
    const hooks = { ...after.hooks };
    for (const spec of HOOKS[agent]) {
      hooks[spec.event] = [...(hooks[spec.event] ?? []), hookGroup(agent, spec)];
    }
    after.hooks = hooks;
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  // Settings are sometimes a link into a dotfiles folder: write the real file, not over the link.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  if (add && fs.existsSync(target) && !fs.existsSync(`${target}.before-memlocks`)) fs.copyFileSync(target, `${target}.before-memlocks`);
  writeAtomic(target, JSON.stringify(after, null, 2) + '\n');
  return true;
}

function run(command: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, shell: process.platform === 'win32' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

export const hasAgent = (agent: Agent): boolean => run(agent, ['--version']).ok;

export function mcpRegistered(agent: Agent): boolean {
  if (agent === 'opencode') return hooksState(agent) === 'ok'; // The plugin adds it.
  const got = run(agent, ['mcp', 'get', 'memlocks']);
  return got.ok && got.out.includes(appCli()) && got.out.includes(nodePath());
}

const mcpScope = (agent: HookAgent) => (agent === 'claude' ? ['--scope', 'user'] : []);

export interface WireResult {
  mcp: boolean;
  hooks: string;
  problem?: string;
}

export function wire(agent: Agent): WireResult {
  if (agent === 'opencode') {
    writeAtomic(pluginFile(), pluginText());
    return { mcp: true, hooks: pluginFile() };
  }
  let problem: string | undefined;
  let mcp = mcpRegistered(agent);
  if (!mcp) {
    run(agent, ['mcp', 'remove', ...mcpScope(agent), 'memlocks']);
    const added = run(agent, ['mcp', 'add', ...mcpScope(agent), 'memlocks', '--', nodePath(), appCli(), 'mcp']);
    mcp = added.ok;
    if (!added.ok) problem = added.out.split('\n')[0];
  }
  editHooks(hooksFile(agent), agent, true);
  return { mcp, hooks: hooksFile(agent), problem };
}

export function unwire(agent: Agent): boolean {
  if (agent === 'opencode') {
    const had = fs.existsSync(pluginFile());
    fs.rmSync(pluginFile(), { force: true });
    return had;
  }
  const file = hooksFile(agent);
  const changed = editHooks(file, agent, false);
  // A Codex hooks file that only ever held our entries is ours to remove.
  if (agent === 'codex' && changed && Object.keys(readSettings(file)).length === 0) fs.rmSync(file);
  if (hasAgent(agent)) run(agent, ['mcp', 'remove', ...mcpScope(agent), 'memlocks']);
  return changed;
}

export function hooksState(agent: Agent): 'ok' | 'missing' | 'outdated' {
  if (agent === 'opencode') {
    if (!fs.existsSync(pluginFile())) return 'missing';
    return fs.readFileSync(pluginFile(), 'utf8') === pluginText() && fs.existsSync(path.join(appDir(), 'opencode.js')) ? 'ok' : 'outdated';
  }
  const settings = readJson<Settings>(hooksFile(agent), {});
  const key = (group: HookGroup) => JSON.stringify(group);
  const groups = Object.values(settings.hooks ?? {}).flat().filter((g) => g?.hooks?.some(isOurs)).map(key);
  if (!groups.length) return 'missing';
  const wanted = HOOKS[agent].map((spec) => key(hookGroup(agent, spec)));
  return groups.length === wanted.length && wanted.every((w) => groups.includes(w)) && fs.existsSync(appCli()) ? 'ok' : 'outdated';
}
