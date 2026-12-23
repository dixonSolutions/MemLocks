import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findRepo, git, type Repo } from '../src/repo.ts';
import { saveNote, updateNote } from '../src/store.ts';

const FILES: Record<string, string> = {
  'package.json': '{ "name": "tiny-shop", "type": "module", "scripts": { "test": "node --test" } }\n',
  'src/session.js': `// Sessions for the shop. Tokens live in memory for 30 minutes.
const sessions = new Map();

export function signIn(user, now = Date.now()) {
  const token = Math.random().toString(36).slice(2);
  sessions.set(token, { user, expires: now + 30 * 60_000 });
  return token;
}

export function userFor(token, now = Date.now()) {
  const s = sessions.get(token);
  return s && s.expires > now ? s.user : null;
}

export function signOut(token) {
  sessions.delete(token);
}
`,
  'src/price.js': 'export const total = (items) => items.reduce((sum, i) => sum + i.cents * i.count, 0);\n',
  'test/session.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { signIn, signOut, userFor } from '../src/session.js';

test('a signed-out token stops working', () => {
  const t = signIn('ada');
  assert.equal(userFor(t), 'ada');
  signOut(t);
  assert.equal(userFor(t), null);
});
`,
};

/** A small repo with a few weeks of made-up memory, in a new temp folder. */
export async function createShop(): Promise<Repo> {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memlocks-test-'))), 'tiny-shop');
  for (const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  const commit = async (message: string) => {
    await git(root, ['add', '-A']);
    const who = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];
    await git(root, [...who, 'commit', '-qm', message]);
  };
  await git(root, ['init', '-q', '-b', 'main']);
  await commit('Tiny shop');
  const repo = findRepo(root);
  if (!repo) throw new Error('git is needed.');
  // Turned on here directly, so it never shows up in the user's list of repos.
  fs.mkdirSync(path.join(repo.store, 'notes'), { recursive: true });

  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
  const old = await saveNote(repo, {
    type: 'decision',
    title: 'Keep sessions for 24 hours',
    body: 'Fewer sign-ins during the beta.',
    scope: ['src/session.js'],
    author: 'claude-code',
    now: ago(40),
  });
  await saveNote(repo, {
    type: 'decision',
    title: 'Sessions last 30 minutes, not 24 hours',
    body: 'Shop tablets are shared between staff. A 24-hour session let the next person order as the last one.',
    scope: ['src/session.js'],
    tags: ['security'],
    supersedes: old.id,
    author: 'codex',
    now: ago(21),
  });
  await saveNote(repo, {
    type: 'dead-end',
    title: 'Caching userFor() results breaks sign-out',
    body: 'Tried a 60 s cache in front of userFor() to save lookups. A signed-out token kept working until the cache ran out, and test/session.test.js failed.\n\n**Instead:** leave userFor() uncached. The Map lookup takes under a microsecond, so there is nothing to win.',
    scope: ['src/session.js'],
    tags: ['cache', 'performance'],
    author: 'claude-code',
    now: ago(6),
  });
  await saveNote(repo, {
    type: 'discovery',
    title: 'Item prices are whole cents',
    body: 'cents is an integer. Dividing by 100 before adding gave 0.1 + 0.2 rounding errors on receipts. Format only when printing.',
    scope: ['src/price.js'],
    tags: ['money'],
    author: 'codex',
    now: ago(12),
  });
  const pinned = await saveNote(repo, {
    type: 'decision',
    title: 'Run the tests before every commit',
    body: 'There is no CI yet, so a red test reaches the shop.',
    pinned: true,
    author: 'studio',
    now: ago(30),
  });
  await updateNote(repo, pinned.id, { confirmed: true, now: ago(2) });
  fs.appendFileSync(path.join(root, 'src/price.js'), 'export const format = (cents) => `$${(cents / 100).toFixed(2)}`;\n');
  await commit('Format prices');
  return repo;
}
