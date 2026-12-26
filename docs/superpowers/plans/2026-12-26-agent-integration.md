# Agent Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Claude Code / Codex / OpenCode write and revise the WebPy script, from a UI assistant panel (Mode A) or over MCP from the terminal (Mode B), one agent at a time.

**Architecture:** Server-held document + lease lock in `lib/workspace.js`, broadcast to the browser over SSE. Mode A spawns CLIs headlessly (`lib/agents.js`); Mode B is a hand-rolled MCP streamable-HTTP endpoint (`lib/mcp.js`). `server.js` wires everything; `public/agent.js` adds the assistant panel.

**Tech Stack:** Node ≥18 built-ins only (zero npm deps), `node:test`, vanilla JS frontend.

**Spec:** `docs/superpowers/specs/2026-12-26-agent-integration-design.md`

## Global Constraints

- Zero npm dependencies; Node built-ins only; Node ≥ 18.
- All new routes sit behind the existing `isRequestAllowed` check; loopback-only posture unchanged.
- Code/stdin stay ≤ 1 MB; runs keep the existing timeout/kill/concurrency guards.
- Lease timeout 120 000 ms (`LEASE_MS`); Mode A timeout 300 000 ms (env `AGENT_TIMEOUT_MS`).
- Lock owners: `'user'` (implicit), `'assistant'` (Mode A), `'mcp:<sessionId>'` (Mode B).
- UI styling follows the existing design language in `public/style.css`.
- `npm test` = `node --test test/`.

## Review Focus

1. Agent deletes `main.py` or writes > 1 MB → previous code kept, error surfaced. (test in Task 4)
2. MCP `write_script` while the assistant is running → clean tool error, no crash. (test in Task 6)
3. SSE reconnect → new connection immediately receives current doc + lock. (test in Task 2)
4. CLI exits non-zero / times out → lock released, error status sent, follow-ups still work. (test in Task 4)
5. User PUT while locked → 409 and no silent data loss; editor read-only banner. (test Task 2; manual Task 5)

---

### Task 1: Workspace module (document + lease lock + pub/sub)

**Files:** Create `lib/workspace.js`, `test/workspace.test.js`. Modify `package.json` (add `"test": "node --test test/"`). Also `git init` + baseline commit of the existing project first.

**Interfaces — Produces:**
```js
createWorkspace({ leaseMs = 120_000, now = Date.now } = {}) → {
  getDoc(): { filename, runtime, code, rev },
  setDoc(patch, owner): { ok:true, rev } | { ok:false, error },  // patch {code?, runtime?, filename?}
  tryAcquire(owner, label): boolean,
  renew(owner): boolean,
  release(owner): void,
  getLock(): null | { owner, label, since },
  subscribe(listener): () => void,   // listener(event)
  emit(event): void,                 // forwarded to all listeners
}
```
Internal events emitted automatically: `{type:'doc', doc, actor}` on setDoc, `{type:'lock', lock}` on acquire/release/expiry. Initial doc: the welcome sample from `index.html`, runtime `'python'`, filename `'main.py'`, rev 0. setDoc validates: code string ≤ 1 MB, runtime ∈ {python, micropython}, filename a plain `*.py`/`*.txt` basename. setDoc by any owner other than the lock holder fails `{ok:false, error:'locked'}` while a live lease exists (user edits count as owner `'user'`). Lease expires `leaseMs` after last acquire/renew/setDoc by holder, checked lazily.

- [ ] Step 1: `git init`, commit existing project as baseline.
- [ ] Step 2: Write failing tests in `test/workspace.test.js`: `initial doc has welcome code and rev 0` · `setDoc bumps rev and emits doc event` · `setDoc rejects oversized code` · `setDoc rejects unknown runtime` · `user setDoc fails while assistant holds lock` · `tryAcquire fails for second owner, succeeds after release` · `lease expires after leaseMs (injected now())` · `unsubscribe stops events`.
- [ ] Step 3: Run `npm test` → FAIL (module missing).
- [ ] Step 4: Implement `lib/workspace.js` per interface.
- [ ] Step 5: `npm test` → PASS. Commit.

### Task 2: Workspace HTTP API + SSE

**Files:** Modify `server.js`. Create `test/http.test.js`.

**Interfaces — Consumes:** Task 1. **Produces:** `server.js` exports `{ createApp, detectRuntimes, runCode }` where `createApp({ workspace })` returns an `http.Server` (not listening); entry-point behavior (`detect → listen`) runs only under `require.main === module`. Routes added:
- `GET /api/workspace` → `{ filename, runtime, code, rev, lock }`.
- `PUT /api/workspace` JSON `{code?, runtime?}` as owner `'user'` → `{rev}` | 409 `{error}` when locked | 400/413 on validation.
- `GET /api/events` → SSE. On connect, immediately send `doc` then `lock` events; then forward every workspace event as `event: <type>\ndata: <json>\n\n`; comment heartbeat every 25 s; cleanup on close.

SSE event vocabulary (fixed here, consumed by Tasks 3–6): `doc {filename,runtime,code,rev,actor}` · `lock {lock}` · `agent-log {text}` · `agent-status {state:'running'|'done'|'error', cli, message?}` · `run-result {origin, result}`.

- [ ] Step 1: Refactor `server.js` to exportable `createApp({workspace})`; verify `node server.js` still serves (manual curl).
- [ ] Step 2: Write failing tests: `GET workspace returns doc` · `PUT updates code and bumps rev` · `PUT while locked → 409` · `PUT bad runtime → 400` · `SSE connect receives current doc and lock first` · `PUT is followed by SSE doc event`.
- [ ] Step 3: `npm test` → new tests FAIL.
- [ ] Step 4: Implement routes + SSE hub.
- [ ] Step 5: `npm test` → PASS. Commit.

### Task 3: Browser sync (load, push, follow, lock banner)

**Files:** Modify `public/app.js`, `public/index.html`, `public/style.css`.

**Interfaces — Consumes:** Task 2 routes + SSE vocabulary. **Produces:** `window.webpy = { getDoc(), setCode(code, {filename}), setRuntime(id), showRunResult(result, originLabel), setLock(lock), logAgent(text), setAgentStatus(status) }` for `public/agent.js` (Task 5); `app.js` owns the EventSource and dispatches by event type.

- [ ] Step 1: On boot, `GET /api/workspace` → populate editor/runtime/filename; open EventSource; reopen → server resends state (Task 2 guarantees).
- [ ] Step 2: Debounced (400 ms) `PUT` of user edits and runtime changes; skip applying our own echo (compare code string before replacing).
- [ ] Step 3: `doc` events from other actors replace editor content (preserve scroll), repaint, announce via `#file-announcement`.
- [ ] Step 4: `lock` events: when held by non-user, editor `readOnly`, run/open/clear disabled, banner in toolbar area showing the holder label; released → restore. `run-result` events: render through existing `showResult` with an "agent ran this" notice line.
- [ ] Step 5: Manual verification: two browser tabs mirror edits; `curl -X PUT` shows up live; `curl /api/events` streams while typing. Commit.

### Task 4: Mode A — CLI detection + headless assistant sessions

**Files:** Create `lib/agents.js`, `test/agents.test.js`. Modify `server.js` (routes + wiring).

**Interfaces — Consumes:** Task 1 workspace. **Produces:**
```js
detectAgents() → Promise<{ claude: {bin,version}|null, codex: …, opencode: … }>
createAgentManager({ workspace, detected, timeoutMs = 300_000, scratchDir }) → {
  list(): [{ id, name, version, available, busy }],
  prompt({ cli, prompt }): Promise<{ ok, exitCode?, error? }>,   // emits agent-log / agent-status / doc events
  reset(): void,    // wipes scratch dir + conversation continuity
  isBusy(): boolean,
}
```
Routes: `GET /api/agents` → `{agents: list()}` · `POST /api/agent/prompt` `{cli, prompt}` → result JSON (423 when busy/locked, 503 when CLI unavailable) · `POST /api/agent/reset` → `{ok:true}`. Env overrides `CLAUDE_BIN`/`CODEX_BIN`/`OPENCODE_BIN`; detection via `--version` probe (reuse probe pattern).

Per-CLI argv (first / follow-up), cwd = scratch dir:
- claude: `-p <prompt> --permission-mode acceptEdits` / + `--continue`
- codex: `exec --skip-git-repo-check --sandbox workspace-write <prompt>` / `exec resume --last …same flags… <prompt>`
- opencode: `run <prompt>` / `run --continue <prompt>`

Prompt wrapper (exact copy):
```
You are working in a scratch directory that contains one file, main.py.
It is a <Python 3|MicroPython> script. Apply the request below by editing
main.py in place. Keep it a single self-contained script; do not create or
edit any other files. Do not run interactive commands.

Request: <prompt>
```
Flow per prompt: refuse if busy or `tryAcquire('assistant')` fails → write doc code to scratch `main.py` → spawn (detached, piped) → stream stdout+stderr chunks as `agent-log` → on exit/timeout kill tree → read back `main.py` (missing or > 1 MB ⇒ keep old code, `agent-status` error) → `setDoc(…, 'assistant')` → `release('assistant')` → `agent-status` done/error. Timeout kills process group.

- [ ] Step 1: Write failing tests using a fake CLI (shell script fixture that appends `# edited by fake` to `main.py`): `detectAgents finds fake claude via env override, missing codex → null` · `prompt() updates doc, emits running→done, releases lock` · `follow-up uses continue argv (capture argv via fake script writing args to a file)` · `non-zero exit → ok:false, lock released, doc unchanged` · `timeout kills and releases (fake sleeps, timeoutMs=200)` · `prompt while MCP lock held → error 'locked'` · `main.py deleted by fake → old code kept, error status`.
- [ ] Step 2: `npm test` → FAIL.
- [ ] Step 3: Implement `lib/agents.js`; wire routes in `server.js`.
- [ ] Step 4: `npm test` → PASS. Commit.

### Task 5: Assistant panel UI

**Files:** Modify `public/index.html`, `public/style.css`. Create `public/agent.js`.

**Interfaces — Consumes:** Task 3 `window.webpy`, Task 4 routes, SSE `agent-log`/`agent-status`.

- [ ] Step 1: Add `<details>` panel "AI assistant" under the stdin panel: CLI `<select>` (populated from `/api/agents`; unavailable CLIs disabled, "not installed" suffix), prompt `<textarea>`, Send + Reset session buttons, status line, scrolling `<pre>` transcript. Hidden entirely when no CLI is installed; style to match stdin panel.
- [ ] Step 2: `agent.js`: send → POST `/api/agent/prompt`, disable send while running, append prompt + log lines + final status to transcript (autoscroll); Reset → POST `/api/agent/reset` + clear transcript. Surface 423/503 errors inline.
- [ ] Step 3: End-to-end manual check with the fake CLI on PATH (`CLAUDE_BIN=test/fixtures/fake-claude node server.js`): prompt → log streams → editor updates → lock banner during run. Then once with the real `claude` if installed. Commit.

### Task 6: Mode B — MCP endpoint

**Files:** Create `lib/mcp.js`, `test/mcp.test.js`. Modify `server.js` (route `/mcp`, inject deps).

**Interfaces — Consumes:** Task 1 workspace; `server.js` provides `runScript({runtime, code, stdin})` (wraps existing availability + concurrency guards + `runCode`) and `runtimesSummary()`. **Produces:** `createMcpHandler({ workspace, runScript, runtimesSummary }) → { handle(req, res, bodyText) }` mounted at `POST /mcp` (GET → 405, DELETE + `Mcp-Session-Id` → release lock, 200).

JSON-RPC over POST, plain-JSON responses; protocolVersion `'2025-06-18'`; `initialize` → capabilities `{tools:{}}`, serverInfo `{name:'webpy'}`, new `Mcp-Session-Id` response header (crypto.randomUUID); notifications → 202 empty; `ping` → `{}`; unknown method → -32601. Tools (lock owner `mcp:<sessionId>`, lease renewed each call):
- `read_workspace` {} → text JSON `{filename, runtime, code, rev, runtimes, lock}` (never blocked).
- `write_script` `{code, runtime?}` → acquires/renews lease, `setDoc`; locked by others → tool `isError` "workspace is busy: <label>".
- `run_script` `{stdin?}` → runs current doc, returns run result JSON, emits `run-result {origin:'mcp'}`; same lock rule.

- [ ] Step 1: Write failing tests (HTTP against `createApp`): `initialize returns session id + protocol version` · `tools/list lists 3 tools with schemas` · `write_script updates doc + browser-visible doc event` · `write_script while assistant lock held → isError busy` · `run_script executes python and returns stdout` (skip when python3 missing) · `second session write while first holds lease → busy; succeeds after DELETE /mcp` · `notification → 202`.
- [ ] Step 2: `npm test` → FAIL.
- [ ] Step 3: Implement `lib/mcp.js`; wire into `server.js`.
- [ ] Step 4: `npm test` → PASS. Commit.

### Task 7: README, registration instructions, final verification

**Files:** Modify `README.md`.

- [ ] Step 1: Document both modes; env vars (`AGENT_TIMEOUT_MS`, `*_BIN`); exclusivity rule; MCP registration:
  - `claude mcp add --transport http webpy http://127.0.0.1:3000/mcp`
  - `codex mcp add webpy --url http://127.0.0.1:3000/mcp` (+ config.toml alternative)
  - opencode.json `{"mcp":{"webpy":{"type":"remote","url":"http://127.0.0.1:3000/mcp"}}}`
- [ ] Step 2: Full `npm test` pass; manual smoke: server up, browser open, MCP `initialize`+`write_script` via curl appears live in editor; real-CLI assistant prompt if `claude` installed. Verify flags against installed CLI versions (`claude --help`, `codex exec --help`, `opencode run --help`) and correct Task 4 argv if they drifted.
- [ ] Step 3: Commit.
