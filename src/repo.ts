import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export interface Repo {
  /** Top folder of the checkout (a linked worktree has its own). */
  root: string;
  /** The .git directory every worktree of the repository shares. */
  commonDir: string;
  /** Where the notes live: <commonDir>/memlocks */
  store: string;
  /** True once `memlocks init` has created the store. */
  enabled: boolean;
}

/**
 * Finds the repository that holds `from` by reading .git directly. No git process is started, because the hooks run
 * on every tool call. `from` may be a file or folder that does not exist yet.
 */
export function findRepo(from: string): Repo | null {
  let dir = path.resolve(from);
  for (;;) {
    const commonDir = commonDirOf(path.join(dir, '.git'));
    if (commonDir) {
      const store = path.join(commonDir, 'memlocks');
      return { root: dir, commonDir, store, enabled: fs.existsSync(path.join(store, 'notes')) };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function commonDirOf(dotGit: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return fs.existsSync(path.join(dotGit, 'HEAD')) ? real(dotGit) : null;
  // A linked worktree (or submodule): .git is a file that points at the real directory.
  const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
  if (!gitDir) return null;
  const absolute = path.resolve(path.dirname(dotGit), gitDir);
  try {
    return real(path.resolve(absolute, fs.readFileSync(path.join(absolute, 'commondir'), 'utf8').trim()));
  } catch {
    return fs.existsSync(absolute) ? real(absolute) : null;
  }
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Path of `file` inside the repo with forward slashes, or null when it is outside it. */
export function relativeTo(repo: Repo, file: string): string | null {
  for (const [root, target] of [[repo.root, file], [real(repo.root), real(file)]] as const) {
    const rel = path.relative(root, target);
    if (rel === '') return '.';
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  return null;
}

/** Runs git and returns stdout, or null when it fails or takes too long. */
export function git(cwd: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      { cwd, timeout: opts.timeout ?? 10_000, maxBuffer: 64 * 1024 * 1024, env: opts.env ?? process.env },
      (error, stdout) => resolve(error ? null : stdout.trimEnd()),
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}

/** Per-user folder: the installed app, the list of repos with MemLocks on, and which repo a session last touched. */
export function dataDir(): string {
  if (process.env.MEMLOCKS_HOME) return process.env.MEMLOCKS_HOME;
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'memlocks');
}

/** Writes through a temp file and rename, so a reader never sees half a file. */
export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

const registryFile = () => path.join(dataDir(), 'repos.json');

/** Repos where `memlocks init` ran and the store still exists. */
export function enabledRepos(): string[] {
  return readJson<string[]>(registryFile(), []).filter((root) => findRepo(root)?.enabled);
}

export function enableRepo(repo: Repo): Repo {
  fs.mkdirSync(path.join(repo.store, 'notes'), { recursive: true });
  writeAtomic(registryFile(), JSON.stringify([...new Set([...enabledRepos(), repo.root])].sort(), null, 2) + '\n');
  return { ...repo, enabled: true };
}
