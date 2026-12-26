'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { detectAgents, createAgentManager, AGENT_CLIS } = require('../lib/agents');
const { createWorkspace } = require('../lib/workspace');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude');

test.before(async () => { await fsp.chmod(FAKE, 0o755); });

async function makeManager({ timeoutMs } = {}) {
  const workspace = createWorkspace();
  const scratchDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'webpy-test-'));
  const events = [];
  workspace.subscribe((event) => events.push(event));
  const manager = createAgentManager({
    workspace,
    detected: { claude: { bin: FAKE, version: 'fake-claude 1.0.0' }, codex: null, opencode: null },
    timeoutMs,
    scratchDir,
  });
  return { workspace, manager, events, scratchDir };
}

function statuses(events) {
  return events.filter((event) => event.type === 'agent-status').map((event) => event.state);
}

test('detectAgents finds fake claude via env override, missing codex is null', async () => {
  process.env.CLAUDE_BIN = FAKE;
  process.env.CODEX_BIN = '/nonexistent-codex';
  process.env.OPENCODE_BIN = '/nonexistent-opencode';
  try {
    const detected = await detectAgents();
    assert.deepEqual(detected.claude, { bin: FAKE, version: 'fake-claude 1.0.0' });
    assert.equal(detected.codex, null);
    assert.equal(detected.opencode, null);
  } finally {
    delete process.env.CLAUDE_BIN;
    delete process.env.CODEX_BIN;
    delete process.env.OPENCODE_BIN;
  }
});

test('relative env override is stored as an absolute path', async () => {
  process.env.CLAUDE_BIN = path.relative(process.cwd(), FAKE);
  try {
    const detected = await detectAgents();
    assert.ok(detected.claude, 'fake claude detected via relative path');
    assert.ok(path.isAbsolute(detected.claude.bin), detected.claude.bin);
  } finally { delete process.env.CLAUDE_BIN; }
});

test('prompt() updates doc, emits running then done, releases lock', async () => {
  const { workspace, manager, events } = await makeManager();
  const result = await manager.prompt({ cli: 'claude', prompt: 'add a comment' });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.match(workspace.getDoc().code, /# edited by fake\n$/);
  assert.deepEqual(statuses(events), ['running', 'done']);
  assert.equal(workspace.getLock(), null);
  assert.ok(events.some((event) => event.type === 'agent-log' && /I edited main.py/.test(event.text)));
});

test('follow-up prompt uses continue argv', async () => {
  const { manager, scratchDir } = await makeManager();
  await manager.prompt({ cli: 'claude', prompt: 'first' });
  await manager.prompt({ cli: 'claude', prompt: 'second' });
  const log = (await fsp.readFile(path.join(scratchDir, 'args.log'), 'utf8')).trim().split('\n');
  assert.equal(log.length, 2);
  assert.match(log[0], /^-p\|/);
  assert.ok(!log[0].includes('--continue'));
  assert.ok(log[1].includes('--continue'));
  assert.ok(log[1].includes('--permission-mode|acceptEdits'));
});

test('opencode uses a pinned --session id, not --continue', async () => {
  assert.deepEqual(AGENT_CLIS.opencode.argv('p', false, 'sess-1'), ['run', '--session', 'sess-1', 'p']);
  assert.deepEqual(AGENT_CLIS.opencode.argv('p', true, 'sess-1'), ['run', '--session', 'sess-1', 'p']);
  const workspace = createWorkspace();
  const scratchDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'webpy-test-'));
  const manager = createAgentManager({
    workspace,
    detected: { claude: null, codex: null, opencode: { bin: FAKE, version: 'fake 1.0.0' } },
    scratchDir,
  });
  await manager.prompt({ cli: 'opencode', prompt: 'first' });
  await manager.prompt({ cli: 'opencode', prompt: 'second' });
  const log = (await fsp.readFile(path.join(scratchDir, 'args.log'), 'utf8')).trim().split('\n');
  const session = log[0].match(/--session\|([^|]+)\|/)?.[1];
  assert.ok(session, 'first call pins a session id');
  assert.ok(log[1].includes(`--session|${session}|`), 'follow-up reuses the same session id');
});

test('non-zero exit leaves doc unchanged, releases lock', async () => {
  const { workspace, manager, events } = await makeManager();
  const before = workspace.getDoc().code;
  process.env.FAKE_MODE = 'fail';
  try {
    const result = await manager.prompt({ cli: 'claude', prompt: 'break' });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 2);
  } finally { delete process.env.FAKE_MODE; }
  assert.equal(workspace.getDoc().code, before);
  assert.equal(statuses(events).at(-1), 'error');
  assert.equal(workspace.getLock(), null);
});

test('a failed first prompt does not poison follow-ups with --continue', async () => {
  const { manager, scratchDir } = await makeManager();
  process.env.FAKE_MODE = 'fail';
  try { await manager.prompt({ cli: 'claude', prompt: 'first' }); } finally { delete process.env.FAKE_MODE; }
  const second = await manager.prompt({ cli: 'claude', prompt: 'second' });
  assert.equal(second.ok, true);
  const third = await manager.prompt({ cli: 'claude', prompt: 'third' });
  assert.equal(third.ok, true);
  const log = (await fsp.readFile(path.join(scratchDir, 'args.log'), 'utf8')).trim().split('\n');
  assert.ok(!log[0].includes('--continue'), 'first run starts fresh');
  assert.ok(!log[1].includes('--continue'), 'retry after failure starts fresh');
  assert.ok(log[2].includes('--continue'), 'follow-up after success continues');
});

test('timeout kills the CLI and releases the lock', async () => {
  const { workspace, manager } = await makeManager({ timeoutMs: 200 });
  process.env.FAKE_MODE = 'sleep';
  const started = Date.now();
  try {
    const result = await manager.prompt({ cli: 'claude', prompt: 'hang' });
    assert.equal(result.ok, false);
    assert.match(result.error, /timed out/i);
  } finally { delete process.env.FAKE_MODE; }
  assert.ok(Date.now() - started < 5000);
  assert.equal(workspace.getLock(), null);
  assert.equal(manager.isBusy(), false);
});

test('prompt while MCP lock held returns locked error', async () => {
  const { workspace, manager } = await makeManager();
  workspace.tryAcquire('mcp:abc', 'Claude Code (MCP)');
  const result = await manager.prompt({ cli: 'claude', prompt: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'locked');
});

test('main.py deleted by agent keeps old code and reports error', async () => {
  const { workspace, manager, events } = await makeManager();
  const before = workspace.getDoc().code;
  process.env.FAKE_MODE = 'delete';
  try {
    const result = await manager.prompt({ cli: 'claude', prompt: 'self-destruct' });
    assert.equal(result.ok, false);
  } finally { delete process.env.FAKE_MODE; }
  assert.equal(workspace.getDoc().code, before);
  assert.equal(statuses(events).at(-1), 'error');
});

test('unavailable CLI returns unavailable', async () => {
  const { manager } = await makeManager();
  const result = await manager.prompt({ cli: 'codex', prompt: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'unavailable');
});
