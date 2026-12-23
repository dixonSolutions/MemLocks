// Replays a recording in two real terminals (xterm.js) and films them: replay.mjs TAKE.json OUT.gif [speed] [chromium]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const [take, out, speedArg, executablePath] = process.argv.slice(2);
const speed = Number(speedArg) || 5;
const FPS = 8;
const HOLD = 5; // Seconds the last picture stays.
const { cols, rows, sides } = JSON.parse(fs.readFileSync(take, 'utf8'));
const frames = fs.mkdtempSync(path.join(path.dirname(path.resolve(out)), 'frames-'));
const lib = path.resolve('node_modules/@xterm/xterm');
const end = Math.max(...sides.map((s) => s.log.at(-1)[0]));

const browser = await chromium.launch({ executablePath });
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 760 } });
  await page.setContent(`<style>
    body { margin: 0; padding: 20px; background: #0e1520; color: #e8ecf2; font: 600 19px system-ui, sans-serif; display: inline-flex; gap: 20px }
    h2 { font: inherit; margin: 0 0 10px; display: flex; gap: 10px; align-items: center } h2::before { content: ''; width: 11px; height: 11px; border-radius: 50%; background: #7b8798 }
    section:last-child h2::before { background: #6aa9ef } section > div { border-radius: 8px; overflow: hidden; padding: 8px; background: #0a0a0a }
    .xterm-viewport { overflow: hidden !important }
  </style>${sides.map((s, i) => `<section><h2>${s.memory ? 'With MemLocks' : 'Without memory'}</h2><div id="t${i}"></div></section>`).join('')}`);
  await page.addStyleTag({ path: `${lib}/css/xterm.css` });
  await page.addScriptTag({ path: `${lib}/lib/xterm.js` });
  await page.evaluate(
    ({ cols, rows, count }) => {
      window.terms = Array.from({ length: count }, (_, i) => {
        const term = new window.Terminal({ cols, rows, fontSize: 13, fontFamily: 'DejaVu Sans Mono, monospace', theme: { background: '#0a0a0a' }, cursorInactiveStyle: 'none', allowProposedApi: true });
        term.open(document.getElementById(`t${i}`));
        return term;
      });
    },
    { cols, rows, count: sides.length },
  );
  const at = sides.map(() => 0);
  let n = 0;
  for (let t = 0; t <= end + speed / FPS; t += speed / FPS) {
    const due = sides.map((s, i) => {
      const chunk = [];
      while (at[i] < s.log.length && s.log[at[i]][0] <= t) chunk.push(s.log[at[i]++][1]);
      return chunk;
    });
    await page.evaluate(
      (all) =>
        Promise.all(
          all.map((chunks, i) => new Promise((done) => window.terms[i].write(Uint8Array.from(chunks.map((c) => atob(c)).join(''), (c) => c.charCodeAt(0)), done))),
        ).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))),
      due,
    );
    await page.locator('body').screenshot({ path: path.join(frames, `${String(n++).padStart(5, '0')}.png`) });
  }
  const last = path.join(frames, `${String(n - 1).padStart(5, '0')}.png`);
  fs.copyFileSync(last, out.replace(/\.gif$/, '-end.png'));
  const filter = `tpad=stop_mode=clone:stop_duration=${HOLD},split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`;
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-framerate', String(FPS), '-i', path.join(frames, '%05d.png'), '-vf', filter, out], { encoding: 'utf8' });
  if (r.error || r.status) throw new Error(r.stderr || String(r.error));
  console.log(`${out}: ${n} pictures, ${(fs.statSync(out).size / 1e6).toFixed(1)} MB, ${(n / FPS + HOLD).toFixed(0)} s at ${speed}x`);
} finally {
  await browser.close();
  fs.rmSync(frames, { recursive: true, force: true });
}
