import picomatch from 'picomatch';

/** Cleans a glob: forward slashes, no leading ./, and a folder means everything inside it. */
export function normalizeScope(glob: string): string {
  const clean = glob.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (clean === '' || clean === '.') return '**';
  return clean.endsWith('/') ? `${clean}**` : clean;
}

const compiled = new Map<string, (file: string) => boolean>();

/**
 * How closely `file` matches the globs: 0 is no match, a whole-repo glob scores 1, longer fixed prefixes score more and
 * naming the file itself scores most. Lets a note about one file come before a note about its folder.
 */
export function scopeScore(file: string, globs: string[]): number {
  let best = 0;
  for (const raw of globs) {
    const glob = normalizeScope(raw);
    if (glob === file) return 1000;
    const wild = glob.search(/[*?[\]{}()!]/);
    const prefix = wild === -1 ? glob : glob.slice(0, wild);
    // Cheap check first: with a thousand finished locks, compiling every glob would be most of the hook's time.
    if (wild === -1) {
      if (file.startsWith(`${glob}/`)) best = Math.max(best, 1 + glob.length);
      continue;
    }
    if (!file.startsWith(prefix) || 1 + prefix.length <= best) continue;
    let match = compiled.get(glob);
    if (!match) {
      match = picomatch(glob, { dot: true, basename: !glob.includes('/') && glob !== '**' });
      compiled.set(glob, match);
    }
    if (match(file)) best = Math.max(best, 1 + prefix.length);
  }
  return best;
}
