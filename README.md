# MemLocks

Shared project memory for coding agents. When an agent learns something the code does not show, it writes a short dated note. When any later agent opens the file that note is about, it is shown the note.

It works with Claude Code, Codex and OpenCode, and the notes are plain markdown inside your repo's `.git`.

## Why

Every agent session starts from zero. It can read the code, but not the reasons behind it: why a value is what it is, what was already tried, what looked right and broke. So agents repeat each other's failed attempts and undo decisions they never heard of.

An example. Your shop's code says that sessions last 30 minutes. Staff complain, and you ask an agent for 24 hours. The code gives no reason not to, so the agent changes it, the tests pass, and it reports success. Three weeks earlier, though, a session had found that the shop's tablets are shared, and that with 24-hour sessions the next person ordered as the last one.

With MemLocks, that earlier session left a note about `src/session.js`. The new agent opens the file and gets this along with it:

```
MemLocks notes about src/session.js, written by earlier sessions:
- DECISION: Sessions last 30 minutes, not 24 hours (2026-12-03, 21 days ago)
  Shop tablets are shared between staff. A 24-hour session let the next person order as the last one.
```

Now it can tell you about the conflict and ask, instead of bringing the problem back.

## How it works

**1. An agent saves what it learned.** There are three kinds of note, one finding each:

| Kind | What it records | Example |
| --- | --- | --- |
| Decision | What was chosen, and why | Sessions last 30 minutes, because tablets are shared |
| Discovery | How something really behaves | The refund webhook arrives twice; match on the event id |
| Dead end | What was tried, how it failed, what to do instead | Caching user lookups keeps signed-out users signed in |

Agents save notes with a tool while they work. If a session changed files and saved nothing, it is asked once at the end whether something is worth keeping (not in OpenCode). You can write notes too.

**2. The note is a file.** It says which files it is about, when it was written and at which commit:

```markdown
---
type: decision
status: active
scope:
  - src/session.js
created: 2026-12-03T01:15:00Z
updated: 2026-12-03T01:15:00Z
commit: a38a09ce90d4
author: codex-mcp-client
---
# Sessions last 30 minutes, not 24 hours

Shop tablets are shared between staff. A 24-hour session let the next person order as the last one.
```

It lives in `.git/memlocks/notes/`. Every worktree and every agent on your machine shares that folder, and git never commits it, so it stays out of your branches and pull requests.

**3. Later agents are shown it at the right moment.** They do not have to remember to search:

| Moment | What the agent gets |
| --- | --- |
| Session starts | Notes you pinned, and the titles of the newest others |
| You send a prompt | Up to 3 notes that clearly match it, usually none |
| It opens or edits a file | Up to 3 notes about that file, dead ends first, once per session |

It can also search all notes by words, file, kind or date.

**4. Notes are kept honest.** An old note can be wrong, and a wrong note is worse than none. So:

- Every note shows its date. Discoveries and dead ends slowly lose rank as they age.
- When a note's files have changed since it was written, the agent is told how many commits touched them and to check the note against the code.
- A note can be confirmed, replaced by a newer one, or retired with a reason. Nothing is lost: each change adds a line to its history.
- A note can have a last day, for freezes and temporary workarounds.
- Text that looks like a password or key is refused, and so is a near copy of an existing note.

MemLocks informs agents. It does not stop them, and they can still ignore a note.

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
```

Tested on Linux and macOS with Claude Code 2.1, Codex 0.179 and OpenCode 1.19. Windows has not been tried yet.

MIT
