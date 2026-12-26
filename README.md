# WebPy

A local web app that runs Python and MicroPython code on this machine. You can paste code or open/drop a `.py` file — or have a coding agent write the script for you, two ways:

- **AI assistant in the page**: if Claude Code, Codex, or OpenCode is installed, an "AI assistant" panel appears. Describe the script; the server runs the CLI headlessly and the result lands in the editor. Follow-up prompts continue the same conversation ("Reset session" starts over).
- **MCP from your terminal**: the server speaks MCP at `http://127.0.0.1:3000/mcp`. A terminal agent session gets `read_workspace`, `write_script`, and `run_script` tools, and your browser shows every change live.

Only one agent works at a time: while one holds the workspace, the editor is read-only and the other door is refused. An idle agent's hold expires after 2 minutes.

## Connect a terminal agent (MCP)

```sh
claude mcp add --transport http webpy http://127.0.0.1:3000/mcp
codex mcp add webpy --url http://127.0.0.1:3000/mcp   # or [mcp_servers.webpy] url = "..." in ~/.codex/config.toml
```

OpenCode (`opencode.json`):

```json
{ "mcp": { "webpy": { "type": "remote", "url": "http://127.0.0.1:3000/mcp" } } }
```

Notes on the assistant panel: Claude Code runs with `--permission-mode acceptEdits` (file edits only). Codex runs via `codex exec --sandbox workspace-write`; its follow-ups use `codex exec resume --last`, which assumes you aren't running other `codex exec` sessions at the same time. OpenCode uses a private pinned session.

## Run

```sh
npm start            # or: node server.js
```

Then open http://127.0.0.1:3000.

It has no dependencies and needs Node 18 or newer. The server finds `python3`/`python` and `micropython` on your PATH when it starts. Runtimes it can't find appear in the UI as unavailable. Install MicroPython with `brew install micropython`.

## Configuration (env vars)

| Var | Default | |
|---|---|---|
| `PORT` | `3000` | |
| `HOST` | `127.0.0.1` | Keep this on loopback: the app runs arbitrary code |
| `PYTHON_BIN` | `python3` | Override the interpreter path |
| `MICROPYTHON_BIN` | `micropython` | |
| `RUN_TIMEOUT_MS` | `10000` | The program and its child processes are killed after this |
| `CLAUDE_BIN` / `CODEX_BIN` / `OPENCODE_BIN` | `claude` / `codex` / `opencode` | Agent CLI overrides; when set, the override is the only candidate |
| `AGENT_TIMEOUT_MS` | `300000` | An assistant prompt is killed after this |

## Limits & safety

- Code and stdin can be up to 1 MB each. Output is capped at 1 MB per stream, and a run stops at the cap. At most 4 runs at once.
- Each run happens in a fresh temp directory, which is deleted afterwards. Background processes started by your program are killed when it exits.
- There is **no sandbox**. Code runs with your user's permissions. The server only accepts requests from localhost and from its own origin, which blocks other websites and DNS-rebinding attacks. Don't expose it on a network.
