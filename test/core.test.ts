import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitFile, daysAgo, git, makeRepo, tempDir } from './helpers.ts';
import { find } from '../src/find.ts';
import { activeLocks, finishedLocks } from '../src/locks.ts';
import { age, findSecret, localDay, parseNote, serializeNote, slugify } from '../src/note.ts';
import { enabledRepos, enableRepo, findRepo, relativeTo } from '../src/repo.ts';
import { scopeScore } from '../src/scope.ts';
import { search, tokenize } from '../src/search.ts';
import { commitsSince, getNote, loadNotes, noteFile, saveNote, updateNote } from '../src/store.ts';

describe('repo', () => {
  it('gives every worktree the same store and stays out of git status', async () => {
    const repo = makeRepo();
    const other = path.join(tempDir('wt'), 'linked');
    git(repo.root, 'worktree', 'add', '-q', other, '-b', 'side');
    const linked = findRepo(path.join(other, 'src/auth/not-yet.ts'))!;
    expect(linked.store).toBe(repo.store);
    expect(linked.root).toBe(other);
    const note = await saveNote(linked, { type: 'discovery', title: 'From the worktree', body: 'x', scope: [path.join(other, 'src/pay.ts')] });
    expect(getNote(repo, note.id).scope).toEqual(['src/pay.ts']);
    expect(git(repo.root, 'status', '--porcelain')).toBe('');
  });

  it('agrees with git about where a repo is, submodules included', () => {
    const inner = makeRepo(false);
    const outer = makeRepo(false);
    git(outer.root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.root, 'lib/inner');
    const found = findRepo(path.join(outer.root, 'lib/inner/src'))!;
    expect(found.root).toBe(path.join(outer.root, 'lib/inner'));
    expect(found.commonDir).toBe(fs.realpathSync(git(found.root, 'rev-parse', '--path-format=absolute', '--git-common-dir')));
    expect(findRepo(tempDir('plain'))).toBeNull();
  });

  it('lists only repos that still exist', () => {
    const repo = enableRepo(makeRepo(false));
    expect(enabledRepos()).toContain(repo.root);
    fs.rmSync(repo.root, { recursive: true });
    expect(enabledRepos()).not.toContain(repo.root);
  });

  it('knows what is outside', () => {
    const repo = makeRepo();
    expect(relativeTo(repo, path.join(repo.root, 'src/pay.ts'))).toBe('src/pay.ts');
    expect(relativeTo(repo, '/etc/passwd')).toBeNull();
  });
});

describe('notes', () => {
  it('survive a round trip, awkward text included', () => {
    const note = parseNote(
      'n',
      '---\ntype: dead-end\ncreated: 2026-12-01T10:00:00Z\nscope: [ "src/**" ]\ntags: [a]\npinned: true\nexpires: 2027-01-01\n---\n# A: "quoted" #title\n\nBody\n\n---\n\n# not the title\n',
    );
    expect(note).toMatchObject({ title: 'A: "quoted" #title', pinned: true, expires: '2027-01-01', updated: '2026-12-01T10:00:00Z' });
    expect(parseNote('n', serializeNote(note))).toEqual(note);
  });

  it('say what is wrong with a broken file and keep reading the rest', async () => {
    const repo = makeRepo();
    await saveNote(repo, { type: 'decision', title: 'Good one here', body: 'x' });
    fs.writeFileSync(noteFile(repo, 'bad'), 'no front matter');
    fs.writeFileSync(noteFile(repo, 'worse'), '---\ntype: [\n---\n# x');
    const { notes, broken } = loadNotes(repo);
    expect(notes).toHaveLength(1);
    expect(broken.map((b) => path.basename(b.file))).toEqual(['bad.md', 'worse.md']);
  });

  it('show an edit made by hand at once, cache or not', async () => {
    const repo = makeRepo();
    const { id } = await saveNote(repo, { type: 'decision', title: 'Use tabs', body: 'x' });
    loadNotes(repo);
    const file = noteFile(repo, id);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('# Use tabs', '# Use spaces instead'));
    expect(loadNotes(repo).notes[0]!.title).toBe('Use spaces instead');
  });

  it('refuse twins and secrets, and replace on request', async () => {
    const repo = makeRepo();
    const first = await saveNote(repo, { type: 'dead-end', title: 'Redis token cache breaks logout', body: 'x' });
    await expect(saveNote(repo, { type: 'dead-end', title: 'Redis token caching breaks logouts', body: 'y' })).rejects.toThrow(first.id);
    await expect(saveNote(repo, { type: 'discovery', title: 'Key', body: `token ghp_${'a1'.repeat(20)}` })).rejects.toThrow('GitHub token');
    const next = await saveNote(repo, { type: 'decision', title: 'Token cache works with events', body: 'z', supersedes: first.id });
    expect(getNote(repo, first.id)).toMatchObject({ status: 'superseded', superseded_by: next.id });
    expect(search(loadNotes(repo).notes, { query: 'token cache' }).map((h) => h.note.id)).toEqual([next.id]);
  });

  it('do not mistake ordinary text for secrets', () => {
    for (const text of ['the password: ask the owner', 'secret = <SECRET_NAME_1>', 'api_key: set it in .env', 'password=${DB_PASSWORD_1}']) {
      expect(findSecret(text)).toBeNull();
    }
    expect(findSecret('password = hunter2hunter2')).toBeTruthy();
  });

  it('keep both when two agents save the same title at once', async () => {
    const repo = makeRepo();
    const input = { type: 'discovery' as const, title: 'Same title', body: 'x', force: true };
    const saved = await Promise.all([saveNote(repo, input), saveNote(repo, input), saveNote(repo, input)]);
    expect(new Set(saved.map((n) => n.id)).size).toBe(3);
    expect(loadNotes(repo).notes).toHaveLength(3);
  });

  it('record every change in the history', async () => {
    const repo = makeRepo();
    const { id } = await saveNote(repo, { type: 'discovery', title: 'Slow query', body: 'First text' });
    await updateNote(repo, id, { append: 'More' });
    await updateNote(repo, id, { body: 'Second text', reason: 'measured again' });
    await updateNote(repo, id, { append: 'Tail', body: 'Third text' });
    await expect(updateNote(repo, id, { status: 'retired' })).rejects.toThrow('why');
    const note = await updateNote(repo, id, { status: 'retired', reason: 'index added' });
    expect(note.body).toMatch(/^Third text\n\nTail\n\n## History\n(- .+\n){3}- .*retired: index added$/);
    expect(parseNote(id, fs.readFileSync(noteFile(repo, id), 'utf8'))).toEqual(note);
  });

  it('get readable ids', () => {
    expect(slugify("Yesterday's build: déjà vu!")).toBe('yesterdays-build-deja-vu');
    expect(slugify('A second Playwright run in the same checkout breaks the first one')).toBe('a-second-playwright-run-in-the-same-checkout-breaks-the');
    expect(slugify('x'.repeat(90))).toHaveLength(60);
    expect(slugify('東京')).toBe('note');
  });

  it('cannot be reached through a path', () => {
    expect(() => getNote(makeRepo(), '../../config')).toThrow('not a note id');
  });
});

describe('dates', () => {
  it('use the calendar day of the reader', () => {
    const late = new Date(2026, 11, 24, 0, 30);
    expect(localDay(late)).toBe('2026-12-24');
    expect(age(late.toISOString(), new Date(2026, 11, 24, 23, 0))).toBe('today');
    expect(age(new Date(2026, 11, 23, 23, 50).toISOString(), late)).toBe('yesterday');
  });

  it('filter, fade and expire', async () => {
    const repo = makeRepo();
    const add = (title: string, days: number, extra = {}) =>
      saveNote(repo, { type: 'discovery', title, body: 'queue worker restart', now: daysAgo(days), force: true, ...extra });
    const old = await add('Queue one', 200);
    const fresh = await add('Queue two', 1);
    const gone = await add('Queue three', 3, { expires: localDay(daysAgo(1)) });
    const { notes } = loadNotes(repo);
    const ids = (options: Parameters<typeof search>[1]) => search(notes, options).map((h) => h.note.id);
    expect(ids({ query: 'queue' })).toEqual([fresh.id, old.id]);
    expect(ids({ query: 'queue', all: true })).toContain(gone.id);
    expect(ids({ since: localDay(daysAgo(10)) })).toEqual([fresh.id]);
    expect(ids({ until: localDay(daysAgo(10)) })).toEqual([old.id]);
  });
});

describe('search', () => {
  it('splits identifiers and folds endings and accents', () => {
    expect(tokenize('userTokenCache')).toEqual(expect.arrayContaining(['user', 'token', 'cach']));
    expect(new Set(tokenize('caching caches cached cache')).size).toBe(1);
    expect(tokenize('déjà')).toEqual(['deja']);
  });

  it('puts the note about the subject before one that only mentions it', async () => {
    const repo = makeRepo();
    await saveNote(repo, { type: 'discovery', title: 'Build is slow on Mondays', body: 'Unrelated, though login was mentioned once.' });
    const hit = await saveNote(repo, { type: 'dead-end', title: 'Login redirect loops with SameSite=Strict', body: 'Use Lax.', scope: ['src/auth/**'] });
    const { notes } = loadNotes(repo);
    expect(search(notes, { query: 'why does the login redirect loop' })[0]!.note.id).toBe(hit.id);
    expect(search(notes, { query: 'kubernetes' })).toEqual([]);
  });
});

describe('scope', () => {
  it.each([
    ['src/pay.ts', ['src/pay.ts'], 1000],
    ['src/auth/login.ts', ['src/auth'], 9],
    ['src/auth/login.ts', ['./src/auth/'], 10],
    ['src/auth/login.ts', ['src/**/*.ts'], 5],
    ['src/auth/login.ts', ['*.ts'], 1],
    ['src/auth/login.ts', ['**'], 1],
    ['src/auth/login.ts', ['src/{auth,pay}/*.ts'], 5],
    ['src/authority.ts', ['src/auth'], 0],
    ['src/pay.ts', ['src/auth/**'], 0],
    ['.github/ci.yml', ['.github/**'], 9],
  ])('%s against %j', (file, globs, score) => expect(scopeScore(file, globs)).toBe(score));
});

describe('staleness', () => {
  it('counts only commits that touched the note files', async () => {
    const repo = makeRepo();
    const note = await saveNote(repo, { type: 'discovery', title: 'About pay', body: 'x', scope: ['src/pay.ts'] });
    commitFile(repo.root, 'src/auth/login.ts', 'export const a = 2;\n');
    expect(await commitsSince(repo, note)).toBe(0);
    commitFile(repo.root, 'src/pay.ts', 'export const b = 2;\n');
    expect(await commitsSince(repo, note)).toBe(1);
    expect(await commitsSince(repo, await updateNote(repo, note.id, { confirmed: true }))).toBe(0);
    expect(await commitsSince(repo, { ...note, commit: 'deadbeefdead' })).toBeNull();
    expect(await commitsSince(repo, { ...note, commit: '--output=x' })).toBeNull();
  });
});

describe('a note dated in the past', () => {
  it('belongs to the commit of that day', async () => {
    const repo = makeRepo();
    fs.appendFileSync(path.join(repo.root, 'src/pay.ts'), '// old\n');
    git(repo.root, 'add', '-A');
    const tree = git(repo.root, 'write-tree');
    const dated = (date: string, parent?: string) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', date], {
        cwd: repo.root, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
      }).trim();
    const first = dated('2026-10-01T00:00:00Z');
    git(repo.root, 'reset', '-q', '--hard', dated('2026-11-10T00:00:00Z', first));
    commitFile(repo.root, 'src/pay.ts', 'changed\n');
    const note = await saveNote(repo, { type: 'discovery', title: 'Old finding', body: 'x', scope: ['src/pay.ts'], now: new Date('2026-11-01T00:00:00Z') });
    expect(first.startsWith(note.commit!)).toBe(true);
    expect(await commitsSince(repo, note)).toBe(1);
  });
});

describe('agent-locks', () => {
  it('are read, not written, and rank after notes', async () => {
    const repo = makeRepo();
    const dir = path.join(repo.commonDir, 'agents-locks');
    fs.mkdirSync(path.join(dir, 'done'), { recursive: true });
    const lock = (status: string, title: string) =>
      `---\nid: >-\n  x\nagent_id: abc\nparent_agent_id: null\nstatus: ${status}\ncreated: 2026-12-20T10-00-00\nupdated: 2026-12-20T11-00-00\nscope:\n  - src/pay.ts\n---\n# ${title}\n\n- [x] refund path\n\n## Notes\n- Rounded per line\n`;
    fs.writeFileSync(path.join(dir, 'a.md'), lock('active', 'Working on pay'));
    fs.writeFileSync(path.join(dir, 'done', 'b.md'), lock('done', 'Refund rounding'));
    expect(activeLocks(repo)).toMatchObject([{ title: 'Working on pay', agent: 'abc', updated: '2026-12-20T11:00:00Z' }]);
    expect(finishedLocks(repo)).toHaveLength(1);
    await saveNote(repo, { type: 'decision', title: 'Refund in cents', body: 'x' });
    const got = find(repo, { query: 'refund' });
    expect(got.notes).toHaveLength(1);
    expect(got.locks[0]!.note.id).toBe('lock:b');
  });
});
