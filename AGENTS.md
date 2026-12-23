# MemLocks

TypeScript, no runtime dependencies (everything is bundled into `dist`). `src/` is the CLI, MCP server, hooks and OpenCode plugin; `studio/` is the Svelte + shadcn-svelte page.

- A hook must never break or slow the agent: no output on failure, no new process on frequent events.
- Notes are the only source of truth. Everything in `.cache` and `.state` can be deleted at any time.
- `test/dist.test.ts` and `test/studio.browser.mjs` run the built package, so build first.
- Test notes and fixtures are made up. No personal paths, names or keys in this public repo.
