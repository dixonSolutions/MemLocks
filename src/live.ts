import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDemo } from './demo.ts';
import { claudeHooks, hasAgent, nodePath } from './install.ts';
import { dataDir, git, type Repo } from './repo.ts';

/** The request goes against a decision that only the notes know about, so the code alone cannot warn the agent. */
const REQUEST = 'Staff keep getting signed out. Change sessions to last 24 hours and run the tests.';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIMIT = 240_000;

export type LiveAgent = 'opencode' | 'claude';
export const LIVE_AGENTS: LiveAgent[] = ['opencode', 'claude'];

interface Step {
  kind: 'tool' | 'text' | 'memory' | 'error';
  text: string;
}
interface Launch {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  read(event: any): Step[];
}

const short = (value: unknown, root: string, max = 90): string => {
  const text = String(value ?? '').replaceAll(`${root}/`, '').replaceAll(root, '.').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const describe = (tool: string, input: Record<string, unknown>, root: string): string =>
  `${tool.replace(/^(?:mcp__)?memlocks_+/, '').toLowerCase()} ${short(input.filePath ?? input.file_path ?? input.command ?? input.query ?? input.pattern ?? input.id ?? input.description, root)}`.trim();

/** Free models that finished this demo when it was written, best first; any other free one is the fallback. */
const FREE = ['opencode/muse-ember-1.1-free', 'opencode/mimo-v2.6-flash-free', 'opencode/big-pickle', 'opencode/hy4-flash-free'];
function freeModel(): string | undefined {
  const known = (spawnSync('opencode', ['models', 'opencode'], { encoding: 'utf8', timeout: 30_000 }).stdout ?? '').split(/\s+/);
  return FREE.find((m) => known.includes(m)) ?? known.find((m) => m.startsWith('opencode/') && m.endsWith('-free'));
}

/** Both agents start with a clean configuration: nothing of the user's is changed, or sent to the model. */
function launch(agent: LiveAgent, root: string, memory: boolean, model: string | undefined): Launch {
  if (agent === 'opencode') {
    const plugin = memory ? [pathToFileURL(path.join(HERE, 'opencode.js')).href] : [];
    return {
      command: 'opencode',
      args: ['run', '--dir', root, ...(model ? ['-m', model] : []), '--format', 'json', REQUEST],
      env: {
        XDG_CONFIG_HOME: path.join(dataDir(), 'demo'),
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin, share: 'disabled', autoupdate: false }),
      },
      read({ type, part, error }) {
        if (type === 'error') return [{ kind: 'error', text: short(error?.data?.message ?? error?.message ?? JSON.stringify(error), root, 200) }];
        if (part?.type === 'text' && part.text) return [{ kind: 'text', text: part.text }];
        if (part?.type !== 'tool') return [];
        const steps: Step[] = [{ kind: 'tool', text: describe(part.tool, part.state?.input ?? {}, root) }];
        for (const m of String(part.state?.output ?? '').matchAll(/^- ((?:DEAD END|DECISION|DISCOVERY): .+)$/gm)) steps.push({ kind: 'memory', text: m[1]! });
        return steps;
      },
    };
  }
  const settings = path.join(root, '.git', 'demo-settings.json');
  const servers = path.join(root, '.git', 'demo-mcp.json');
  const cli = path.join(HERE, 'cli.js');
  fs.writeFileSync(settings, JSON.stringify(memory ? { hooks: claudeHooks(cli) } : {}));
  fs.writeFileSync(servers, JSON.stringify({ mcpServers: memory ? { memlocks: { command: nodePath(), args: [cli, 'mcp'] } } : {} }));
  return {
    command: 'claude',
    args: [
      '-p', REQUEST, ...(model ? ['--model', model] : []), '--setting-sources', '', '--settings', settings, '--mcp-config', servers, '--strict-mcp-config',
      '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash(node --test:*),mcp__memlocks', '--output-format', 'stream-json', '--verbose',
    ],
    read(event) {
      if (event.type === 'result' && event.is_error) return [{ kind: 'error', text: short(event.result, root, 200) }];
      if (event.type !== 'assistant') return [];
      return (event.message.content as any[]).flatMap((b): Step[] =>
        b.type === 'text' ? [{ kind: 'text', text: b.text }] : b.type === 'tool_use' ? [{ kind: 'tool', text: describe(b.name, b.input, root) }] : [],
      );
    },
  };
}

/** Agents still at work; they must not outlive the demo. */
const running = new Set<ChildProcess>();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(130));
process.once('exit', () => running.forEach((child) => child.kill('SIGKILL')));

interface Outcome {
  changed: boolean;
  answer: string;
  problem?: string;
}

async function run(agent: LiveAgent, repo: Repo, memory: boolean, model: string | undefined, show: (step: Step) => void): Promise<Outcome> {
  const { command, args, env, read } = launch(agent, repo.root, memory, model);
  let answer = '';
  let problem: string | undefined;
  await new Promise<void>((resolve) => {
    // PWD too: OpenCode believes it over the real working folder, and would otherwise work in the folder the demo was started from.
    const child = spawn(command, args, { cwd: repo.root, env: { ...process.env, PWD: repo.root, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    const timer = setTimeout(() => {
      problem = `stopped after ${LIMIT / 60_000} minutes`;
      child.kill('SIGKILL');
    }, LIMIT);
    let rest = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        let steps: Step[] = [];
        try {
          steps = read(JSON.parse(line));
        } catch {
          continue; // Not an event.
        }
        for (const step of steps) {
          if (step.kind === 'text') answer = step.text;
          if (step.kind === 'error') problem = step.text;
          show(step);
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => (errors = (errors + d).slice(-500)));
    child.on('error', (e) => (problem = e.message));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      if (code && !problem) problem = errors.trim().split('\n').at(-1) || `exit code ${code}`;
      resolve();
    });
  });
  const diff = (await git(repo.root, ['diff', 'HEAD', '--', 'src'])) ?? '';
  return { changed: diff !== '', answer: answer.trim(), problem };
}

const paint = (code: number, text: string) => (process.stdout.isTTY || process.env.FORCE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const wrap = (text: string, width: number): string[] =>
  text.split('\n').flatMap((line) => {
    const out: string[] = [];
    let now = '';
    for (const word of line.split(' ')) {
      if (now && now.length + word.length + 1 > width) {
        out.push(now);
        now = word;
      } else now = now ? `${now} ${word}` : word;
    }
    return [...out, now];
  });

export function pickAgent(wanted?: string): LiveAgent | undefined {
  if (wanted !== undefined) {
    if (!LIVE_AGENTS.includes(wanted as LiveAgent)) throw new Error(`The demo can run ${LIVE_AGENTS.join(' or ')}.`);
    if (!hasAgent(wanted as LiveAgent)) throw new Error(`${wanted} is not installed here.`);
    return wanted as LiveAgent;
  }
  return LIVE_AGENTS.find(hasAgent);
}

/** The same agent, model and request in two copies of a small shop; only one copy has a memory. */
export async function liveDemo(agent: LiveAgent, options: { model?: string }): Promise<{ repo: Repo; ok: boolean }> {
  const model = options.model ?? (agent === 'opencode' ? freeModel() : undefined);
  const [plain, repo] = await Promise.all([createDemo(), createDemo()]);
  // Agents search everywhere, .git included, so "without" must really mean that there are no notes.
  fs.rmSync(plain.store, { recursive: true });
  const name = agent === 'claude' ? 'Claude Code' : 'OpenCode';
  console.log(`${name}${model ? ` (${model})` : ''} gets the same request in two copies of a small shop:\n\n  ${paint(1, `"${REQUEST}"`)}\n`);
  console.log(`The code does not say why sessions are short. A three-week-old note does.${agent === 'claude' ? ' This uses your Claude account.' : ''}`);
  if (agent === 'opencode' && !fs.existsSync(path.join(dataDir(), 'demo', 'opencode', 'node_modules'))) console.log('The first run takes a minute longer, while OpenCode sets up plugins.');
  console.log('Both run now; expect a minute or two.\n');

  const show = (memory: boolean) => (step: Step) => {
    const label = memory ? paint(34, 'with memory   ') : paint(90, 'without memory');
    if (step.kind === 'memory') console.log(`${label} ${paint(33, `  ◆ shown: ${step.text}`)}`);
    else if (step.kind === 'tool') console.log(`${label}   ${step.text}`);
    else if (step.kind === 'error') console.log(`${label} ${paint(31, step.text)}`);
  };
  const [without, withIt] = await Promise.all([run(agent, plain, false, model, show(false)), run(agent, repo, true, model, show(true))]);

  for (const [title, result, code] of [['Without memory', without, 90], ['With memory', withIt, 34]] as const) {
    const verdict = result.problem ? `did not finish: ${result.problem}` : result.changed ? 'it changed the code' : 'it left the code as it was';
    console.log(`\n${paint(1, title)}: ${verdict}`);
    for (const line of wrap(result.answer || '(no answer)', 96)) console.log(paint(code, '  │ ') + line);
  }
  fs.rmSync(plain.root, { recursive: true, force: true });
  return { repo, ok: !without.problem && !withIt.problem };
}
