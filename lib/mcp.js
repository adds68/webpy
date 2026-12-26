'use strict';

// Mode B: a minimal MCP streamable-HTTP endpoint (JSON-RPC over POST with
// plain JSON responses). Tools let a terminal agent read the workspace,
// write the script, and run it, under the shared workspace lease.

const crypto = require('node:crypto');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'read_workspace',
    description: 'Read the current WebPy workspace: the script, its runtime, available runtimes, and who (if anyone) holds the edit lock. The user sees this workspace live in their browser.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'write_script',
    description: 'Replace the Python/MicroPython script in the WebPy editor. The user watches the change live. Fails while another agent holds the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The complete new script (max 1 MB)' },
        runtime: { type: 'string', enum: ['python', 'micropython'], description: 'Optionally switch the runtime' },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_script',
    description: 'Run the current workspace script with its selected runtime and return stdout/stderr/exit code. The result also appears in the user’s browser.',
    inputSchema: {
      type: 'object',
      properties: { stdin: { type: 'string', description: 'Text fed to the program’s standard input' } },
      additionalProperties: false,
    },
  },
];

function createMcpHandler({ workspace, runScript, runtimesSummary }) {
  const sessions = new Map(); // id -> { label }

  const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
  const toolError = (message) => ({ ...text(message), isError: true });

  function sessionOf(req) {
    const id = req.headers['mcp-session-id'];
    return { id: id || 'anon', info: sessions.get(id) || { label: 'Terminal agent (MCP)' } };
  }

  function acquireOr(owner, label) {
    if (workspace.tryAcquire(owner, label)) return null;
    const holder = workspace.getLock();
    return toolError(`The workspace is busy: ${holder ? holder.label : 'another agent'} is using it. Try again when it finishes.`);
  }

  async function callTool(req, name, args) {
    const { id, info } = sessionOf(req);
    const owner = `mcp:${id}`;
    if (name === 'read_workspace') {
      return text({ ...workspace.getDoc(), runtimes: runtimesSummary(), lock: workspace.getLock() });
    }
    if (name === 'write_script') {
      if (typeof args.code !== 'string') return toolError('"code" must be a string.');
      const busy = acquireOr(owner, info.label);
      if (busy) return busy;
      const patch = { code: args.code, ...(args.runtime !== undefined ? { runtime: args.runtime } : {}) };
      const result = workspace.setDoc(patch, owner);
      if (!result.ok) return toolError(result.error);
      return text(`Wrote the script (rev ${result.rev}). The user can see it in their editor.`);
    }
    if (name === 'run_script') {
      const busy = acquireOr(owner, info.label);
      if (busy) return busy;
      const doc = workspace.getDoc();
      let run;
      try {
        run = await runScript({ runtime: doc.runtime, code: doc.code, stdin: typeof args.stdin === 'string' ? args.stdin : '' });
      } catch (err) {
        return toolError(err.message);
      }
      workspace.emit({ type: 'run-result', origin: 'mcp', result: run });
      return text(run);
    }
    return null; // unknown tool
  }

  async function handlePost(req, res, payload, sendJson) {
    if (!payload || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    const { id, method, params = {} } = payload;
    const reply = (result) => sendJson(res, 200, { jsonrpc: '2.0', id, result });
    const fail = (code, message) => sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } });

    if (id === undefined || id === null) { // notification
      res.writeHead(202).end();
      return;
    }
    if (method === 'initialize') {
      const sessionId = crypto.randomUUID();
      const clientName = params.clientInfo && typeof params.clientInfo.name === 'string' ? params.clientInfo.name : null;
      sessions.set(sessionId, { label: clientName ? `${clientName} (MCP)` : 'Terminal agent (MCP)' });
      const requested = PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
      res.setHeader('Mcp-Session-Id', sessionId);
      return reply({
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'webpy', version: '1.0.0' },
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: TOOLS });
    if (method === 'tools/call') {
      const name = params.name;
      if (typeof name !== 'string' || !TOOLS.some((tool) => tool.name === name)) {
        return fail(-32602, `Unknown tool: ${name}`);
      }
      const result = await callTool(req, name, params.arguments || {});
      return reply(result);
    }
    return fail(-32601, `Method not found: ${method}`);
  }

  function handleDelete(req, res, sendJson) {
    const id = req.headers['mcp-session-id'];
    if (id) {
      workspace.release(`mcp:${id}`);
      sessions.delete(id);
    }
    sendJson(res, 200, { ok: true });
  }

  return { handlePost, handleDelete };
}

module.exports = { createMcpHandler, TOOLS };
