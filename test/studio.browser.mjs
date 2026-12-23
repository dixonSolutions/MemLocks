// Drives Studio in a real browser on a made-up shop: node test/studio.browser.mjs [folder for screenshots] [chromium to use]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { createShop } from './shop.ts';

const shots = path.resolve(process.argv[2] ?? 'test-results');
fs.mkdirSync(shots, { recursive: true });
const { root } = await createShop();
const child = spawn(process.execPath, [path.resolve('dist/cli.js'), 'studio', '--no-open', '--repo', root]);
const out = await new Promise((resolve, reject) => {
  let text = '';
  child.stdout.on('data', (d) => /http:\/\/\S+/.test((text += d)) && resolve(text));
  child.on('exit', () => reject(new Error(text)));
});
const link = /http:\/\/\S+/.exec(out)[0];
const notes = path.join(root, '.git/memlocks/notes');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const problems = [];
  const open = async (options) => {
    const page = await (await browser.newContext({ deviceScaleFactor: 2, ...options })).newPage();
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    await page.goto(link);
    await page.getByRole('heading', { name: 'Every session' }).waitFor();
    return page;
  };
  const page = await open({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  assert(!page.url().includes('t='), 'the token leaves the address bar');
  await page.getByRole('button', { name: /Caching userFor/ }).click();
  await page.getByRole('heading', { name: 'Caching userFor() results breaks sign-out' }).waitFor();
  await page.screenshot({ path: `${shots}/light.png` });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400); // colours fade over
  await page.screenshot({ path: `${shots}/dark.png` });
  await page.emulateMedia({ colorScheme: 'light' });

  // The stale mark arrives after the list.
  await page.getByText('1 commit since').waitFor();

  // File view: what an agent is shown.
  await page.getByRole('radio', { name: 'File' }).click();
  await page.getByLabel('File path').fill('src/price.js');
  await page.getByText('Shown when this file is opened').waitFor();
  assert.equal(await page.locator('[id^=row-]').count(), 1);
  await page.getByRole('button', { name: /whole cents/ }).click();
  await page.screenshot({ path: `${shots}/file.png` });
  await page.getByRole('button', { name: 'Still true' }).click();
  await page.getByText('checked, still true').waitFor();
  await page.getByText('1 commit since').waitFor({ state: 'detached' });

  // New note, from the keyboard, then a twin.
  await page.getByRole('radio', { name: 'Words' }).click();
  await page.getByLabel('Search words').fill('');
  await page.getByRole('heading', { name: 'Every session' }).waitFor();
  await page.locator('body').click({ position: { x: 1200, y: 700 } });
  await page.keyboard.press('n');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Dead end' }).click();
  await dialog.getByLabel('The finding').fill('Rounding each line loses cents');
  await dialog.getByLabel('What is true').fill('Use `total()`.\n\n<img src=x onerror=alert(1)>\n\n- one\n- **two**');
  await dialog.getByLabel('Files it is about').fill('src/price.js');
  await page.screenshot({ path: `${shots}/new.png` });
  await dialog.getByRole('button', { name: 'Save note' }).click();
  await page.getByRole('heading', { name: 'Rounding each line loses cents' }).waitFor();
  assert.equal(await page.locator('main img').count(), 0, 'a note cannot add HTML');
  assert.equal(fs.readdirSync(notes).filter((n) => n.includes('rounding-each-line')).length, 1);
  await page.getByRole('button', { name: 'New note' }).click();
  await dialog.getByLabel('The finding').fill('Rounding each line loses cents');
  await dialog.getByLabel('What is true').fill('Again');
  await dialog.getByRole('button', { name: 'Save note' }).click();
  await dialog.getByRole('alert').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // A change made on disk shows up by itself.
  const file = fs.readdirSync(notes).find((n) => n.includes('rounding-each-line'));
  fs.writeFileSync(path.join(notes, file), fs.readFileSync(path.join(notes, file), 'utf8').replace('# Rounding each line', '# Rounding every line'));
  await page.getByRole('heading', { name: 'Rounding every line loses cents' }).waitFor();

  // Retire, find it among the old ones, bring it back.
  await page.getByRole('button', { name: 'Retire' }).click();
  await dialog.getByLabel('Why it no longer').fill('total() replaced');
  await dialog.getByRole('button', { name: 'Retire' }).click();
  await page.getByText('Agents no longer see it').waitFor();
  assert.equal(await page.getByRole('button', { name: /Rounding every line/ }).count(), 0);
  await page.getByLabel(/Replaced and retired/).click();
  await page.getByRole('button', { name: /Rounding every line/ }).waitFor();
  await page.screenshot({ path: `${shots}/old.png` });
  await page.getByRole('button', { name: 'Make active again' }).click();
  await page.getByRole('button', { name: 'Still true' }).waitFor();

  // Arrow keys and search.
  await page.getByLabel('Search words').fill('sign-out cache');
  await page.getByText('Best match first').waitFor();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('heading', { name: /Caching userFor/ }).waitFor();

  const phone = await open({ viewport: { width: 390, height: 800 }, colorScheme: 'dark', hasTouch: true, isMobile: true });
  await phone.screenshot({ path: `${shots}/phone-list.png` });
  await phone.getByRole('button', { name: /Caching userFor/ }).click();
  await phone.screenshot({ path: `${shots}/phone-note.png` });
  assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling');
  await phone.getByRole('button', { name: 'All notes' }).click();
  await phone.getByRole('heading', { name: 'Every session' }).waitFor();
  assert.deepEqual(problems.filter((p) => !p.includes('400')), []);
  console.log('Studio works. Screenshots:', shots);
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
}
