# WebPy agent integration — design

Date: 2026-12-26. Status: approved implicitly ("just try to make it work");
decisions below are Claude's calls unless marked as Adam's.

## Intent

Let coding-agent CLIs (Claude Code, Codex, OpenCode) write and revise the
Python/MicroPython script in WebPy, two ways (Adam's ask):

- **Mode A — assistant in the UI:** a prompt panel in the browser. The server
  runs the chosen CLI headlessly; the generated script lands in the editor.
  Conversational: follow-up prompts continue the same agent session.
- **Mode B — MCP server:** the same server speaks MCP over HTTP at `/mcp`, so
  a terminal session of any of those agents gets tools to read the editor,
  write the script, and run it, with the browser following along live.

**Only one agent at once** (Adam's ask): a workspace lock. While a Mode A job
runs, MCP writes are refused; while an MCP session holds the lease, the UI
assistant and manual edits are refused.

## Goals / non-goals / anti-goals

- Goals: both modes working end-to-end against real CLIs; live browser sync;
  clear busy/lock states in the UI; zero new npm dependencies.
- Non-goals: multi-file projects, multiple browser users, auth, streaming
  token-by-token agent output (log lines are enough), agent self-testing
  loops in Mode A.
- Anti-goals: breaking the existing security posture (loopback-only, origin
  checks, 1 MB limits, kill-on-timeout) or the zero-dependency rule.

## Approaches considered

1. **UI prompt box only** — simplest, but Adam asked for terminal agents too.
2. **MCP only** — no in-browser assistant; rejected for the same reason.
3. **Both over a shared server-held document with a lock** — chosen (Adam:
   "a and b but only one at once").

## How (decided)

- **Server-held document.** The server owns `{filename, runtime, code, rev}`.
  Browser loads it on start, pushes user edits (debounced PUT), and follows a
  server-sent-events stream (`/api/events`) for doc/lock/agent/run events.
- **Lock = lease.** Owner string (`assistant` or `mcp:<session>`); renewed by
  activity; expires after 2 min idle so an abandoned terminal session can't
  wedge the UI. User edits are refused (HTTP 409) while locked; the editor
  goes read-only with a banner.
- **Mode A.** CLIs detected on PATH at startup (like runtimes). Each prompt:
  write current code to `main.py` in a persistent per-server scratch dir,
  spawn the CLI headlessly (claude `-p --permission-mode acceptEdits`,
  codex `exec --skip-git-repo-check --sandbox workspace-write`,
  opencode `run`), follow-ups use each CLI's continue flag, stream CLI output
  to the browser as log lines, read `main.py` back into the document.
  5-minute timeout, process-group kill, lock released on every exit path.
- **Mode B.** Hand-rolled MCP streamable-HTTP endpoint (JSON-RPC over POST,
  plain JSON responses) — no SDK. Tools: `read_workspace`, `write_script`,
  `run_script`. Run results are pushed to the browser output panel.
- **Structure.** New `lib/workspace.js`, `lib/agents.js`, `lib/mcp.js`;
  `server.js` stays the entry point and wires them. New `public/agent.js`
  for the assistant panel; `app.js` exposes a small `window.webpy` API.
  Tests with Node's built-in `node:test` (first tests in the project).

## Left to the builder

Exact CLI flags verified against installed versions at execution time; UI
styling details (match the existing design language); debounce intervals.
