'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('../server');
const { createWorkspace } = require('../lib/workspace');

async function startApp(workspace) {
  const app = createApp({ workspace });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  return { app, base, close: () => new Promise((resolve) => { app.closeAllConnections?.(); app.close(resolve); }) };
}

async function putJson(base, path, body) {
  return fetch(base + path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Reads SSE events from `path` until `count` events arrive.
async function readSse(base, path, count, act) {
  const controller = new AbortController();
  const response = await fetch(base + path, { signal: controller.signal, headers: { Accept: 'text/event-stream' } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  if (act) await act();
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const type = block.match(/^event: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (type && data) events.push({ type, data: JSON.parse(data) });
    }
  }
  controller.abort();
  return events;
}

test('GET workspace returns doc', async () => {
  const { base, close } = await startApp(createWorkspace());
  try {
    const response = await fetch(`${base}/api/workspace`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.filename, 'main.py');
    assert.equal(body.runtime, 'python');
    assert.equal(body.rev, 0);
    assert.equal(body.lock, null);
    assert.match(body.code, /Welcome to WebPy/);
  } finally { await close(); }
});

test('PUT updates code and bumps rev', async () => {
  const workspace = createWorkspace();
  const { base, close } = await startApp(workspace);
  try {
    const response = await putJson(base, '/api/workspace', { code: 'print(42)\n', runtime: 'micropython' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { rev: 1 });
    assert.equal(workspace.getDoc().code, 'print(42)\n');
    assert.equal(workspace.getDoc().runtime, 'micropython');
  } finally { await close(); }
});

test('PUT while locked returns 409', async () => {
  const workspace = createWorkspace();
  workspace.tryAcquire('assistant', 'Assistant');
  const { base, close } = await startApp(workspace);
  try {
    const response = await putJson(base, '/api/workspace', { code: 'x = 1\n' });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /Assistant/);
    assert.equal(workspace.getDoc().rev, 0);
  } finally { await close(); }
});

test('PUT bad runtime returns 400', async () => {
  const { base, close } = await startApp(createWorkspace());
  try {
    const response = await putJson(base, '/api/workspace', { runtime: 'ruby' });
    assert.equal(response.status, 400);
  } finally { await close(); }
});

test('SSE connect receives current doc and lock first', async () => {
  const workspace = createWorkspace();
  workspace.setDoc({ code: 'print("pre")\n' }, 'user');
  workspace.tryAcquire('assistant', 'Assistant');
  const { base, close } = await startApp(workspace);
  try {
    const events = await readSse(base, '/api/events', 2);
    assert.equal(events[0].type, 'doc');
    assert.equal(events[0].data.code, 'print("pre")\n');
    assert.equal(events[0].data.rev, 1);
    assert.equal(events[1].type, 'lock');
    assert.equal(events[1].data.lock.owner, 'assistant');
  } finally { await close(); }
});

test('workspace GET and SSE doc events carry bootId', async () => {
  const workspace = createWorkspace();
  const { base, close } = await startApp(workspace);
  try {
    const body = await (await fetch(`${base}/api/workspace`)).json();
    assert.equal(typeof body.bootId, 'string');
    const events = await readSse(base, '/api/events', 2);
    assert.equal(events[0].type, 'doc');
    assert.equal(events[0].data.bootId, body.bootId);
  } finally { await close(); }
});

test('PUT is followed by SSE doc event', async () => {
  const workspace = createWorkspace();
  const { base, close } = await startApp(workspace);
  try {
    const events = await readSse(base, '/api/events', 3, async () => {
      await putJson(base, '/api/workspace', { code: 'print("live")\n' });
    });
    const doc = events.at(-1);
    assert.equal(doc.type, 'doc');
    assert.equal(doc.data.code, 'print("live")\n');
    assert.equal(doc.data.actor, 'user');
  } finally { await close(); }
});
