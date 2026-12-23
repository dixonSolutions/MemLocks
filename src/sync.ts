import fs from 'node:fs';
import path from 'node:path';
import { parseNote } from './note.ts';
import { git, writeAtomic, type Repo } from './repo.ts';
import { NoteError } from './store.ts';

/** Notes are kept on this ref: a normal git history of their own that no branch, checkout or `git push` touches. */
export const REF = 'refs/memlocks/notes';
const FETCHED = 'refs/memlocks/fetched';
// Works without a configured git user, and keeps people's email addresses out of what is pushed.
const IDENTITY = ['-c', 'user.name=memlocks', '-c', 'user.email=memlocks@localhost'];

async function must(cwd: string, args: string[], opts: Parameters<typeof git>[2] = {}): Promise<string> {
  const out = await git(cwd, args, { timeout: 60_000, ...opts });
  if (out === null) throw new NoteError(`git ${args.slice(0, 2).join(' ')} failed.`);
  return out;
}

/** Commits the notes as they are now. Uses its own index file, so the working tree, index and HEAD are untouched. */
async function snapshot(repo: Repo, message: string, merged?: string): Promise<string | null> {
  const dir = path.join(repo.store, 'notes');
  const index = path.join(repo.store, `.index-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
    const parent = await git(repo.root, ['rev-parse', '--verify', '-q', REF]);
    if (!names.length && !parent) return null;
    let lines = '';
    if (names.length) {
      const paths = names.map((n) => path.join(dir, n)).join('\n') + '\n';
      const hashes = (await must(repo.root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: paths })).split('\n');
      lines = names.map((n, i) => `100644 ${hashes[i]}\tnotes/${n}`).join('\n') + '\n';
    }
    await must(repo.root, ['read-tree', '--empty'], { env });
    await must(repo.root, ['update-index', '--add', '--index-info'], { env, input: lines });
    const tree = await must(repo.root, ['write-tree'], { env });
    if (parent && !merged && (await git(repo.root, ['rev-parse', `${parent}^{tree}`])) === tree) return parent;
    if (merged && (await git(repo.root, ['rev-parse', `${merged}^{tree}`])) === tree) {
      // Theirs already holds everything of ours: move to it. A merge commit here would have two machines merging forever.
      if (!parent || (await git(repo.root, ['merge-base', '--is-ancestor', parent, merged])) !== null) {
        await must(repo.root, ['update-ref', REF, merged, ...(parent ? [parent] : [])]);
        return merged;
      }
    }
    const parents = [...new Set([parent, merged].filter((p): p is string => !!p))].flatMap((p) => ['-p', p]);
    const commit = await must(repo.root, [...IDENTITY, 'commit-tree', tree, ...parents, '-m', message]);
    await must(repo.root, ['update-ref', REF, commit, ...(parent ? [parent] : [])]);
    return commit;
  } finally {
    fs.rmSync(index, { force: true });
  }
}

export interface SyncResult {
  commit: string | null;
  received: number;
  pushed: boolean;
}

/** Takes in one note from the remote. For a note changed on both sides the later update wins; the ref's history keeps the other. */
function takeIn(repo: Repo, id: string, text: string): boolean {
  const file = path.join(repo.store, 'notes', `${id}.md`);
  let incoming;
  try {
    incoming = parseNote(id, text);
  } catch {
    return false; // Written by hand or by another version; leave it on the ref.
  }
  if (fs.existsSync(file)) {
    const mine = fs.readFileSync(file, 'utf8');
    if (mine === text) return false;
    try {
      if (parseNote(id, mine).updated >= incoming.updated) return false;
    } catch {
      // The local file no longer reads, so one that does is better.
    }
  }
  writeAtomic(file, text);
  return true;
}

/** Saves the notes to the ref. With a remote, also merges what others pushed there and pushes the result. */
export async function sync(repo: Repo, remote?: string): Promise<SyncResult> {
  const local = await snapshot(repo, 'memlocks: snapshot');
  if (!remote) return { commit: local, received: 0, pushed: false };
  for (let attempt = 1; ; attempt++) {
    const listed = await git(repo.root, ['ls-remote', remote, REF], { timeout: 60_000 });
    if (listed === null) throw new NoteError(`Could not reach the remote "${remote}".`);
    let received = 0;
    let theirs: string | undefined;
    if (listed) {
      await must(repo.root, ['fetch', '-q', '--no-tags', remote, `+${REF}:${FETCHED}`]);
      theirs = await must(repo.root, ['rev-parse', FETCHED]);
      for (const name of (await must(repo.root, ['ls-tree', '--name-only', theirs, 'notes/'])).split('\n')) {
        // Names come from a remote: accept plain note files only.
        const id = /^notes\/([\w-]+)\.md$/.exec(name)?.[1];
        if (id && takeIn(repo, id, `${await must(repo.root, ['cat-file', 'blob', `${theirs}:${name}`])}\n`)) received++;
      }
    }
    const known = !!theirs && !!local && (await git(repo.root, ['merge-base', '--is-ancestor', theirs, REF])) !== null;
    const commit = await snapshot(repo, theirs && !known ? 'memlocks: merge' : 'memlocks: snapshot', known ? undefined : theirs);
    if (!commit || commit === theirs) return { commit, received, pushed: false };
    const pushed = await git(repo.root, ['push', '-q', remote, `${REF}:${REF}`], { timeout: 60_000 });
    if (pushed !== null) return { commit, received, pushed: true };
    // Someone else pushed in between: take theirs in and try again.
    if (attempt >= 3) throw new NoteError(`Saved locally, but pushing to "${remote}" was refused.`);
  }
}
