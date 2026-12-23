# MemLocks

Project memory for coding agents. Decisions, discoveries and dead ends are kept as dated markdown inside your repo's `.git`, and Claude Code, Codex and OpenCode are shown the right note when they open the file it is about.

![Two real OpenCode sessions get the same request. Without memory the agent changes sessions to 24 hours and reports success. With MemLocks it stops, because an earlier decision says shop tablets are shared, and asks.](docs/demo.gif)

Both sides are real OpenCode sessions with the same free model and the same request, "Staff keep getting signed out. Change sessions to last 24 hours and run the tests", played at 4x speed. Nothing in the code says why sessions are short. A note from three weeks earlier does.

Run it yourself. It works in a temp folder and changes none of your settings:

```bash
memlocks demo
```

With OpenCode it uses a free model; with Claude Code (`--agent claude`) it uses your account. Agents do not answer the same way every time.

## Install

You need Node 20 or newer, git, and Claude Code, Codex or OpenCode.

```bash
npm install -g https://github.com/dixonSolutions/MemLocks/releases/latest/download/memlocks.tgz
```

Then, in each project that should have a memory:

```bash
memlocks init
```

That creates the store, registers the MCP server and adds the hooks for the agents you have. Start a new session to use it. Codex runs new hooks only after you approve them: open `codex`, type `/hooks` and trust the memlocks ones.

`init` changes your user settings (`~/.claude/settings.json`, `~/.codex/hooks.json`), keeps a copy beside each as `*.before-memlocks`, adds one plugin file for OpenCode (`~/.config/opencode/plugins/memlocks.js`), and does nothing in repos where you have not run it. If your agents run in a container where `node` has another path, add `--node /path/there`. `memlocks doctor` checks the setup. `memlocks uninstall` removes everything except your notes.

To update, run both commands again.

To see what agents are told, without running one: `memlocks demo --tour --studio`.

## How it works

**Storage.** One markdown file per note in `.git/memlocks/notes/`. Every worktree of a repo shares that folder, git never commits it, and you can edit the files by hand.

```markdown
---
type: dead-end
status: active
scope:
  - src/session.js
created: 2026-12-18T01:15:00Z
updated: 2026-12-18T01:15:00Z
commit: a38a09ce90d4
author: claude-code
---
# Caching userFor() results breaks sign-out

Tried a 60 s cache in front of userFor()...
```

**When agents see notes.**

| Moment | What they get |
| --- | --- |
| Session starts | Pinned notes, and the titles of the newest others |
| You send a prompt | Up to 3 notes that clearly match it, usually none |
| A file is opened or edited | Up to 3 notes about that file, dead ends first, once per session |
| The session ends after edits with nothing saved | One question: is there something worth keeping? (not in OpenCode) |

**Dates matter.** Discoveries and dead ends lose rank with age (half-life 90 days, never below half); decisions and pinned notes do not. A note can have a last day. Each one remembers the commit it was written at, so when its files change the agent is told "3 commits have touched these files since, so check it against the code".

**Old notes are replaced, not lost.** A new note can supersede an old one, a wrong one is retired with a reason, and every change adds a line to the note's history.

**Tools for the agent**, over MCP: `memory_search`, `memory_get`, `memory_save`, `memory_update`. A fifth, `memory_hook`, is what the hooks call. Saving refuses text that looks like a password or key, and a near copy of an existing note.

## Studio

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/studio-dark.png">
  <img alt="MemLocks Studio: a dated list of notes beside the text of a dead end" src="docs/studio-light.png">
</picture>

`memlocks studio` opens a local page to read, search, write, confirm and retire notes. Switch the search to **File** and type a path to see what an agent would be shown for it. It listens on your machine only and needs the link it prints.

## Command line

```bash
memlocks search refund rounding --since 2026-12-01
memlocks add dead-end "Batching refunds loses cents" --scope src/pay.ts --body "Rounded per batch. Round per line."
memlocks confirm 2026-12-18-batching-refunds-loses-cents
memlocks config capture off
```

`memlocks help` lists everything.

## Backup and sharing

`.git` is not part of a push, so notes exist only on your machine until you say otherwise. `memlocks sync` saves them to a separate git ref, `refs/memlocks/notes`, with its own history. `memlocks sync origin` also merges what others pushed there and pushes yours. When a note was changed on both sides the later change wins, and the other stays in the ref's history. Anyone who can read the remote can read the notes.

## With agent-locks

[agent-locks](https://github.com/luohoa97/agent-locks) lets agents claim files while they work, in the same shared `.git` folder. If a repo uses it, MemLocks makes finished locks searchable as past work and warns an agent that edits a file under another agent's active lock. It only reads them. Turn this off with `memlocks config locks off`.

## Speed and size

Measured on a desktop PC with 1,000 notes and 1,000 finished locks: a hook answers in about 12 ms and a search in 14 ms, because both run in the MCP server that is already open. In repos without MemLocks a hook takes about 1 ms. The package has no runtime dependencies and unpacks to about 1.2 MB, Studio included.

Search is by keyword (BM25), not embeddings: it needs no model, key or network, and it will miss a note that shares no words with the question.

## Where the ideas come from

- [agent-locks](https://github.com/luohoa97/agent-locks): plain markdown in the shared git folder.
- [Letta](https://docs.letta.com/letta-code/memfs): a small part of memory always in view, the rest fetched when needed, with git underneath.
- [OpenClaw](https://docs.openclaw.ai/concepts/memory): dated notes that fade, evergreen facts that do not, and saving before context is compacted.
- [The MCP reference memory server](https://github.com/modelcontextprotocol/servers/tree/main/src/memory): one fact per entry, linked to others.

## Develop

```bash
npm install
npm run build
npm test
node test/studio.browser.mjs   # Studio in a real browser; needs: npx playwright install chromium
python3 scripts/recording/record.py take.json && node scripts/recording/replay.mjs take.json docs/demo.gif 4
```

Tested on Linux and macOS with Claude Code 2.1, Codex 0.179 and OpenCode 1.19. Windows has not been tried yet.

MIT
