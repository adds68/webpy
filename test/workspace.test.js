'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkspace } = require('../lib/workspace');

test('initial doc has welcome code and rev 0', () => {
  const ws = createWorkspace();
  const doc = ws.getDoc();
  assert.equal(doc.filename, 'main.py');
  assert.equal(doc.runtime, 'python');
  assert.equal(doc.rev, 0);
  assert.match(doc.code, /# Welcome to WebPy/);
});

test('setDoc bumps rev and emits doc event', () => {
  const ws = createWorkspace();
  const events = [];
  ws.subscribe((event) => events.push(event));
  const result = ws.setDoc({ code: 'print(1)\n' }, 'user');
  assert.deepEqual(result, { ok: true, rev: 1 });
  assert.equal(ws.getDoc().code, 'print(1)\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'doc');
  assert.equal(events[0].actor, 'user');
  assert.equal(events[0].doc.rev, 1);
});

test('setDoc rejects oversized code', () => {
  const ws = createWorkspace();
  const result = ws.setDoc({ code: 'x'.repeat(1024 * 1024 + 1) }, 'user');
  assert.equal(result.ok, false);
  assert.match(result.error, /1 MB/);
  assert.equal(ws.getDoc().rev, 0);
});

test('setDoc rejects unknown runtime', () => {
  const ws = createWorkspace();
  const result = ws.setDoc({ runtime: 'ruby' }, 'user');
  assert.equal(result.ok, false);
  assert.equal(ws.getDoc().runtime, 'python');
});

test('setDoc rejects bad filename', () => {
  const ws = createWorkspace();
  for (const filename of ['../evil.py', 'a/b.py', 'main.exe', '']) {
    assert.equal(ws.setDoc({ filename }, 'user').ok, false, filename);
  }
  assert.equal(ws.setDoc({ filename: 'script.py' }, 'user').ok, true);
});

test('user setDoc fails while assistant holds lock', () => {
  const ws = createWorkspace();
  assert.equal(ws.tryAcquire('assistant', 'Assistant'), true);
  const result = ws.setDoc({ code: 'print(2)\n' }, 'user');
  assert.deepEqual(result, { ok: false, error: 'locked' });
  assert.equal(ws.setDoc({ code: 'print(3)\n' }, 'assistant').ok, true);
});

test('tryAcquire fails for second owner, succeeds after release', () => {
  const ws = createWorkspace();
  const events = [];
  ws.subscribe((event) => events.push(event));
  assert.equal(ws.tryAcquire('assistant', 'Assistant'), true);
  assert.equal(ws.tryAcquire('mcp:abc', 'Claude Code (MCP)'), false);
  assert.equal(ws.tryAcquire('assistant', 'Assistant'), true); // re-entrant
  ws.release('mcp:abc'); // not the holder: no-op
  assert.equal(ws.getLock().owner, 'assistant');
  ws.release('assistant');
  assert.equal(ws.getLock(), null);
  assert.equal(ws.tryAcquire('mcp:abc', 'Claude Code (MCP)'), true);
  const lockEvents = events.filter((event) => event.type === 'lock');
  assert.equal(lockEvents.at(-1).lock.owner, 'mcp:abc');
});

test('lease expires after leaseMs (injected now())', () => {
  let clock = 1000;
  const ws = createWorkspace({ leaseMs: 50, now: () => clock });
  assert.equal(ws.tryAcquire('mcp:abc', 'MCP'), true);
  clock += 49;
  assert.equal(ws.tryAcquire('assistant', 'Assistant'), false);
  assert.equal(ws.renew('mcp:abc'), true); // renew pushes expiry out
  clock += 49;
  assert.equal(ws.getLock().owner, 'mcp:abc');
  clock += 2;
  assert.equal(ws.getLock(), null); // expired lazily
  assert.equal(ws.tryAcquire('assistant', 'Assistant'), true);
  assert.equal(ws.renew('mcp:abc'), false);
});

test('lease expiry is pushed to subscribers without polling', async () => {
  const ws = createWorkspace({ leaseMs: 30 });
  const events = [];
  ws.subscribe((event) => events.push(event));
  ws.tryAcquire('mcp:x', 'MCP');
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.ok(events.some((event) => event.type === 'lock' && event.lock === null),
    'lock release event arrives with no reads');
});

test('doc carries a stable bootId', () => {
  const ws = createWorkspace();
  const { bootId } = ws.getDoc();
  assert.equal(typeof bootId, 'string');
  assert.ok(bootId.length >= 8);
  ws.setDoc({ code: 'x = 1\n' }, 'user');
  assert.equal(ws.getDoc().bootId, bootId);
  assert.notEqual(createWorkspace().getDoc().bootId, bootId);
});

test('ordinary filenames are accepted, path-ish ones rejected', () => {
  const ws = createWorkspace();
  for (const filename of ['foo (1).py', "bob's.py", 'résumé.py', 'a+b.py', 'notes.TXT']) {
    assert.equal(ws.setDoc({ filename }, 'user').ok, true, filename);
  }
  for (const filename of ['.hidden.py', 'a\\b.py', `${'x'.repeat(130)}.py`, 'x.exe', 'a/b.py', '']) {
    assert.equal(ws.setDoc({ filename }, 'user').ok, false, filename);
  }
});

test('unsubscribe stops events', () => {
  const ws = createWorkspace();
  const events = [];
  const unsubscribe = ws.subscribe((event) => events.push(event));
  ws.emit({ type: 'agent-log', text: 'hi' });
  unsubscribe();
  ws.emit({ type: 'agent-log', text: 'bye' });
  assert.equal(events.length, 1);
  assert.equal(events[0].text, 'hi');
});
