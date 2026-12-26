'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp, detectRuntimes } = require('../server');
const { createWorkspace } = require('../lib/workspace');

async function startApp(workspace) {
  const app = createApp({ workspace });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  return { base, close: () => new Promise((resolve) => { app.closeAllConnections?.(); app.close(resolve); }) };
}

let nextId = 1;
async function rpc(base, method, params, sessionId) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) }),
  });
  return { response, body: response.status === 202 ? null : await response.json() };
}

async function initSession(base, clientName = 'test-client') {
  const { response, body } = await rpc(base, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0' },
  });
  return { sessionId: response.headers.get('mcp-session-id'), body };
}

function callTool(base, sessionId, name, args = {}) {
  return rpc(base, 'tools/call', { name, arguments: args }, sessionId);
}

test('initialize returns session id and protocol version', async () => {
  const { base, close } = await startApp(createWorkspace());
  try {
    const { sessionId, body } = await initSession(base);
    assert.ok(sessionId, 'Mcp-Session-Id header present');
    assert.equal(body.result.protocolVersion, '2025-06-18');
    assert.deepEqual(body.result.capabilities, { tools: {} });
    assert.equal(body.result.serverInfo.name, 'webpy');
  } finally { await close(); }
});

test('tools/list lists 3 tools with schemas', async () => {
  const { base, close } = await startApp(createWorkspace());
  try {
    const { sessionId } = await initSession(base);
    const { body } = await rpc(base, 'tools/list', undefined, sessionId);
    const names = body.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['read_workspace', 'run_script', 'write_script']);
    for (const tool of body.result.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.inputSchema.type, 'object');
    }
  } finally { await close(); }
});

test('write_script updates doc and emits browser-visible doc event', async () => {
  const workspace = createWorkspace();
  const events = [];
  workspace.subscribe((event) => events.push(event));
  const { base, close } = await startApp(workspace);
  try {
    const { sessionId } = await initSession(base, 'claude-code');
    const { body } = await callTool(base, sessionId, 'write_script', { code: 'print("mcp")\n', runtime: 'micropython' });
    assert.notEqual(body.result.isError, true);
    assert.equal(workspace.getDoc().code, 'print("mcp")\n');
    assert.equal(workspace.getDoc().runtime, 'micropython');
    const docEvent = events.find((event) => event.type === 'doc');
    assert.ok(docEvent && docEvent.actor.startsWith('mcp:'));
    assert.equal(workspace.getLock().label, 'claude-code (MCP)');
  } finally { await close(); }
});

test('write_script while assistant lock held returns isError busy', async () => {
  const workspace = createWorkspace();
  workspace.tryAcquire('assistant', 'Claude Code (assistant)');
  const { base, close } = await startApp(workspace);
  try {
    const { sessionId } = await initSession(base);
    const { body } = await callTool(base, sessionId, 'write_script', { code: 'x = 1\n' });
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /busy.*Claude Code \(assistant\)/);
    assert.equal(workspace.getDoc().rev, 0);
  } finally { await close(); }
});

test('run_script executes python and returns stdout', async (t) => {
  await detectRuntimes();
  const workspace = createWorkspace();
  const events = [];
  workspace.subscribe((event) => events.push(event));
  const { base, close } = await startApp(workspace);
  try {
    const { sessionId } = await initSession(base);
    await callTool(base, sessionId, 'write_script', { code: 'import sys\nprint("ran via mcp", file=sys.stdout)\n', runtime: 'python' });
    const { body } = await callTool(base, sessionId, 'run_script', {});
    if (body.result.isError && /not installed/.test(body.result.content[0].text)) return t.skip('python3 missing');
    assert.notEqual(body.result.isError, true);
    const run = JSON.parse(body.result.content[0].text);
    assert.equal(run.stdout, 'ran via mcp\n');
    assert.equal(run.exitCode, 0);
    const runEvent = events.find((event) => event.type === 'run-result');
    assert.equal(runEvent.origin, 'mcp');
    assert.equal(runEvent.result.exitCode, 0);
  } finally { await close(); }
});

test('second session blocked while first holds lease, freed by DELETE', async () => {
  const workspace = createWorkspace();
  const { base, close } = await startApp(workspace);
  try {
    const first = await initSession(base, 'first');
    const second = await initSession(base, 'second');
    await callTool(base, first.sessionId, 'write_script', { code: 'a = 1\n' });
    const blocked = await callTool(base, second.sessionId, 'write_script', { code: 'b = 2\n' });
    assert.equal(blocked.body.result.isError, true);
    const del = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'Mcp-Session-Id': first.sessionId } });
    assert.equal(del.status, 200);
    const freed = await callTool(base, second.sessionId, 'write_script', { code: 'b = 2\n' });
    assert.notEqual(freed.body.result.isError, true);
    assert.equal(workspace.getDoc().code, 'b = 2\n');
  } finally { await close(); }
});

test('notification returns 202 with empty body', async () => {
  const { base, close } = await startApp(createWorkspace());
  try {
    const { sessionId } = await initSession(base);
    const headers = { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId };
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(response.status, 202);
  } finally { await close(); }
});

test('unknown method returns -32601', async () => {
  const { base, close } = await startApp(createWorkspace());
  try {
    const { sessionId } = await initSession(base);
    const { body } = await rpc(base, 'resources/list', undefined, sessionId);
    assert.equal(body.error.code, -32601);
  } finally { await close(); }
});
