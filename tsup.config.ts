import { defineConfig } from 'tsup';
import pkg from './package.json' with { type: 'json' };

// Everything is bundled, so the published package has no runtime dependencies. Splitting keeps the hook path small:
// it never loads the MCP SDK.
export default defineConfig({
  entry: { cli: 'src/cli.ts', opencode: 'src/opencode.ts' },
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  splitting: true,
  minify: true,
  metafile: true,
  clean: false,
  noExternal: [/.*/],
  define: { __VERSION__: JSON.stringify(pkg.version) },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
