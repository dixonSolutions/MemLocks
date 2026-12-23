import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { find } from './find.ts';
import { activeLocks } from './locks.ts';
import { isExpired, NOTE_TYPES, type Note } from './note.ts';
import type { Repo } from './repo.ts';
import { scopeScore } from './scope.ts';
import { commitsSince, loadConfig, loadNotes, NoteError, saveNote, updateNote } from './store.ts';

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'studio');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};

const fields = {
  type: z.enum(NOTE_TYPES),
  title: z.string().min(1).max(160),
  body: z.string().min(1).max(20_000),
  scope: z.array(z.string()),
  tags: z.array(z.string()),
  pinned: z.boolean(),
  expires: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal('')]),
};
const NewNote = z.object({ ...fields, force: z.boolean() }).partial({ scope: true, tags: true, pinned: true, expires: true, force: true });
const Change = z.object({ ...fields, status: z.enum(['active', 'retired']), reason: z.string().max(500), confirmed: z.boolean() }).partial();

export interface Studio {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startStudio(repo: Repo, options: { port?: number } = {}): Promise<Studio> {
  const token = randomBytes(18).toString('base64url');
  const listeners = new Set<http.ServerResponse>();
  const stale = new Map<string, number | null>();
  let port = 0;

  const staleKey = (note: Note) => `${note.id}@${note.commit}@${note.scope.join()}`;
  const view = (note: Note) => ({ ...note, expired: isExpired(note), stale: stale.get(staleKey(note)) ?? null });
  const announce = () => listeners.forEach((res) => res.write('data: changed\n\n'));

  // Asking git about every note takes a moment, so the list is sent first and the answers follow.
  async function checkStale(): Promise<void> {
    const todo = loadNotes(repo).notes.filter((n) => n.status === 'active');
    let changed = false;
    const worker = async () => {
      for (let note = todo.pop(); note; note = todo.pop()) {
        const value = await commitsSince(repo, note, 5000);
        if (stale.get(staleKey(note)) !== value) changed = true;
        stale.set(staleKey(note), value);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (changed) announce();
  }

  const allowed = (given: string | null | undefined) => {
    const a = Buffer.from(given ?? '');
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (!allowed((req.headers['x-memlocks-token'] as string) ?? url.searchParams.get('t'))) {
      return send(401, { error: 'Open Studio with the link that memlocks studio printed.' });
    }
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/state') {
      const { notes, broken } = loadNotes(repo);
      const locks = loadConfig(repo).locks ? activeLocks(repo) : [];
      return send(200, {
        project: path.basename(repo.root),
        store: path.join(repo.store, 'notes'),
        notes: notes.map(view),
        broken: broken.map((b) => ({ file: path.basename(b.file), reason: b.reason })),
        locks: locks.map((l) => ({ id: l.id, title: l.title, agent: l.agent, updated: l.updated })),
      });
    }
    if (route === 'GET /api/search') {
      const { notes, locks } = find(repo, { query: url.searchParams.get('q') ?? '', all: true, limit: 60 });
      return send(200, {
        notes: notes.map((h) => h.note.id),
        locks: locks.map(({ note }) => ({ id: note.id, title: note.title, updated: note.updated })),
      });
    }
    if (route === 'GET /api/file') {
      const file = (url.searchParams.get('path') ?? '').trim().replace(/^\.\//, '');
      return send(200, { notes: file ? loadNotes(repo).notes.filter((n) => scopeScore(file, n.scope) > 1).map((n) => n.id) : [] });
    }
    if (route === 'GET /api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(': ok\n\n');
      listeners.add(res);
      req.on('close', () => listeners.delete(res));
      return;
    }
    const id = /^\/api\/notes\/([\w-]+)$/.exec(url.pathname)?.[1];
    if (route === 'POST /api/notes' || (req.method === 'PATCH' && id)) {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 100_000) return send(413, { error: 'Too long.' });
      }
      try {
        const body = JSON.parse(raw) as unknown;
        const note = id ? await updateNote(repo, id, Change.parse(body)) : await saveNote(repo, { ...NewNote.parse(body), author: 'studio' });
        return send(200, view(note));
      } catch (error) {
        if (error instanceof z.ZodError) return send(400, { error: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
        return send(error instanceof NoteError || error instanceof SyntaxError ? 400 : 500, { error: (error as Error).message });
      }
    }
    send(404, { error: 'Not found.' });
  }

  const server = http.createServer((req, res) => {
    // A page on another site can point its own name at 127.0.0.1; its Host header gives it away.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? '')) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).catch((error: Error) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      });
      return;
    }
    const file = path.join(ASSETS, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    if (!file.startsWith(ASSETS + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
  });

  const listen = (p: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  for (let p = options.port ?? 4747; ; p++) {
    try {
      await listen(p);
      break;
    } catch (error) {
      // A port the user asked for is theirs to choose; the default just moves on to the next free one.
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || options.port !== undefined || p > 4767) throw error;
    }
  }
  port = (server.address() as { port: number }).port;

  let timer: NodeJS.Timeout | undefined;
  const watcher = fs.watch(path.join(repo.store, 'notes'), () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      announce();
      void checkStale();
    }, 80);
  });
  void checkStale();

  return {
    url: `http://127.0.0.1:${port}/?t=${token}`,
    port,
    close: () =>
      new Promise((resolve) => {
        clearTimeout(timer);
        watcher.close();
        listeners.forEach((r) => r.end());
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
