import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { findRepo, type Repo } from '../src/repo.ts';

const made: string[] = [];
export function tempDir(name = 'x'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `memlocks-test-${name}-`)));
  made.push(dir);
  return dir;
}
afterAll(() => made.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

process.env.MEMLOCKS_HOME = tempDir('home');

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function commitFile(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', `change ${file}`);
}

export function makeRepo(on = true): Repo {
  const root = tempDir('repo');
  git(root, 'init', '-q', '-b', 'main');
  commitFile(root, 'src/auth/login.ts', 'export const a = 1;\n');
  commitFile(root, 'src/pay.ts', 'export const b = 1;\n');
  if (on) fs.mkdirSync(path.join(root, '.git/memlocks/notes'), { recursive: true });
  return findRepo(root)!;
}

export const daysAgo = (n: number): Date => new Date(Date.now() - n * 86_400_000);
