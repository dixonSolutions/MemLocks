// The package bundles its dependencies, so their licences travel with it: writes dist/THIRD-PARTY-NOTICES.txt.
import fs from 'node:fs';
import path from 'node:path';

const meta = JSON.parse(fs.readFileSync('dist/metafile-esm.json', 'utf8'));
fs.rmSync('dist/metafile-esm.json');
const names = new Set(
  Object.keys(meta.inputs).flatMap((file) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(file)?.[1] ?? []),
);
// Studio is built by Vite, which leaves no such list.
for (const name of ['svelte', 'bits-ui', '@lucide/svelte', 'clsx', 'tailwind-merge', 'tailwind-variants', 'tailwindcss', 'tw-animate-css', '@internationalized/date']) names.add(name);
const parts = [];
for (const name of [...names].sort()) {
  const dir = path.join('node_modules', name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const file = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  parts.push(`${name} ${pkg.version} (${pkg.license})\n\n${file ? fs.readFileSync(path.join(dir, file), 'utf8').trim() : 'See the package on npmjs.com.'}`);
}
parts.push('shadcn-svelte components (MIT)\n\nCopyright (c) huntabyte and shadcn-svelte contributors. https://github.com/huntabyte/shadcn-svelte/blob/main/LICENSE.md');
fs.writeFileSync('dist/THIRD-PARTY-NOTICES.txt', parts.join(`\n\n${'-'.repeat(78)}\n\n`) + '\n');
console.log(`Licences of ${names.size} bundled packages written.`);
