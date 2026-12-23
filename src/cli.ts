#!/usr/bin/env node
import { parseArgs } from 'node:util';
import type { Agent, HookInput } from './hook.ts';

const HELP = `memlocks ${__VERSION__}: project memory for coding agents, as dated markdown in your repo's .git

  memlocks init                 turn memory on in this repo and connect Claude Code, Codex and OpenCode
                                  --no-claude, --no-codex, --no-opencode, --repo-only
                                  --node PATH (when agents run where node has another path)
  memlocks demo                 watch a real agent do the same task with and without memory, in a made-up project
                                  --agent opencode|claude, --model NAME, --studio to browse it afterwards,
                                  --tour to only show what agents are told
  memlocks studio               browse and edit notes in the browser (--port N, --no-open)
  memlocks search [words]       --file PATH --type decision|discovery|dead-end --since DATE --until DATE
                                  --all --limit N --json
  memlocks show ID
  memlocks add TYPE "TITLE"     --body TEXT (or pipe it in) --scope GLOB and --tag T (repeatable)
                                  --pin --expires DATE --supersedes ID --force
                                  --date DATE (when it was learned, if not today)
  memlocks confirm ID           checked today, still true
  memlocks retire ID "WHY"
  memlocks sync [REMOTE]        save the notes to refs/memlocks/notes; with a remote, also merge and push them
  memlocks config [KEY VALUE]   capture on|off, locks on|off, maxNotes N
  memlocks doctor               check the setup
  memlocks uninstall            disconnect the agents (your notes stay)

  --repo PATH works with every command.`;

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'hook') return hook((process.argv[3] as Agent) ?? 'claude');
  if (command === 'mcp') return (await import('./mcp.ts')).serve();
  if (command === '--version' || command === '-v') return console.log(__VERSION__);
  if (!command || ['help', '--help', '-h'].includes(command)) return console.log(HELP);

  const { commands } = await import('./commands.ts');
  if (!Object.hasOwn(commands, command)) throw new Error(`There is no command "${command}". Run memlocks help.`);
  const text = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  const many = { type: 'string', multiple: true } as const;
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    allowPositionals: true,
    options: {
      repo: text, body: text, scope: many, tag: many, pin: flag, expires: text, supersedes: text, force: flag,
      file: text, type: text, since: text, until: text, date: text, all: flag, json: flag, limit: text,
      port: text, 'no-open': flag, studio: flag, tour: flag, agent: text, model: text, 'no-claude': flag, 'no-codex': flag, 'no-opencode': flag, 'repo-only': flag, node: text,
      help: { ...flag, short: 'h' },
    },
  });
  if (values.help) return console.log(HELP);
  await commands[command as keyof typeof commands](positionals, values);
}

/** A hook must never get in the agent's way: whatever goes wrong, it stays silent and lets the tool run. */
async function hook(agent: Agent): Promise<void> {
  try {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    const { runHook } = await import('./hook.ts');
    const out = await runHook(JSON.parse(raw) as HookInput, agent);
    if (out) process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
  } catch (error) {
    if (process.env.MEMLOCKS_DEBUG) process.stderr.write(`memlocks: ${(error as Error).stack}\n`);
  }
}

main().catch((error: Error) => {
  process.stderr.write(`memlocks: ${error.message}\n`);
  process.exitCode = 1;
});
