'use strict';

// Local web app that runs Python / MicroPython code on this machine.
// Zero dependencies: uses only Node.js built-ins (Node >= 18).
//
// SECURITY: this server executes arbitrary code with YOUR user's permissions.
// It binds to 127.0.0.1 by default and rejects cross-site / DNS-rebinding
// requests. Do not expose it to a network you don't fully trust.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { createWorkspace } = require('./lib/workspace');
const { detectAgents, createAgentManager } = require('./lib/agents');
const { createMcpHandler } = require('./lib/mcp');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_CODE_BYTES = 1024 * 1024; // 1 MB of source
const MAX_STDIN_BYTES = 1024 * 1024; // 1 MB of stdin
const MAX_BODY_BYTES = 3 * MAX_CODE_BYTES + 64 * 1024; // JSON escaping headroom
const MAX_OUTPUT_BYTES = 1024 * 1024; // per stream
const TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS) || 10_000;
const MAX_CONCURRENT_RUNS = 4;

// Candidate executables per runtime; first one found wins.
const RUNTIMES = {
  python: {
    name: 'Python',
    candidates: [process.env.PYTHON_BIN, 'python3', 'python'].filter(Boolean),
    versionArgs: ['--version'],
    env: { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  },
  micropython: {
    name: 'MicroPython',
    candidates: [process.env.MICROPYTHON_BIN, 'micropython'].filter(Boolean),
    versionArgs: ['-c', 'import sys; print("MicroPython " + ".".join(str(x) for x in sys.implementation.version[:3]))'],
    env: {},
    // The MicroPython unix port echoes input() lines when stdin is a pipe and
    // prints uncaught tracebacks to stdout. This wrapper fixes both.
    runner: `import builtins, sys
def _input(prompt=""):
    if prompt:
        sys.stdout.write(str(prompt))
    line = sys.stdin.readline()
    if not line:
        raise EOFError
    return line[:-1] if line.endswith("\\n") else line
builtins.input = _input
del _input
sys.argv[:] = ["main.py"]
try:
    with open("main.py") as _f:
        _src = _f.read()
    _code = compile(_src, "main.py", "exec")
    del _f, _src
    exec(_code, {"__name__": "__main__", "__file__": "main.py"})
except SystemExit:
    raise
except BaseException as _e:
    import io
    _buf = io.StringIO()
    sys.print_exception(_e, _buf)
    sys.stderr.write("".join(
        l for l in _buf.getvalue().splitlines(True) if "_webpy_runner.py" not in l))
    sys.exit(1)
`,
  },
};

// ---------- runtime detection ----------

function probe(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      const text = `${stdout}${stderr}`.trim().split('\n')[0];
      resolve(text || 'unknown version');
    });
  });
}

const detected = {}; // id -> { bin, version } | null

async function detectRuntimes() {
  for (const [id, rt] of Object.entries(RUNTIMES)) {
    detected[id] = null;
    for (const bin of rt.candidates) {
      const version = await probe(bin, rt.versionArgs);
      if (version) {
        detected[id] = { bin, version };
        break;
      }
    }
  }
}

// ---------- code execution ----------

let activeRuns = 0;

function runCode(runtimeId, code, stdin) {
  return new Promise(async (resolve, reject) => {
    const rt = RUNTIMES[runtimeId];
    const found = detected[runtimeId];
    let dir;
    try {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'webpy-'));
      await fsp.writeFile(path.join(dir, 'main.py'), code, 'utf8');
      let entry = 'main.py';
      if (rt.runner) {
        entry = '_webpy_runner.py';
        await fsp.writeFile(path.join(dir, entry), rt.runner, 'utf8');
      }

      const started = process.hrtime.bigint();
      const child = spawn(found.bin, [entry], {
        cwd: dir,
        env: { ...process.env, ...rt.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32', // own process group so we can kill children too
        windowsHide: true,
      });

      const out = { stdout: [], stderr: [] };
      const size = { stdout: 0, stderr: 0 };
      let truncated = false;
      let timedOut = false;
      let finished = false;

      const killTree = () => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
      };

      const collect = (stream) => (chunk) => {
        const room = MAX_OUTPUT_BYTES - size[stream];
        if (room <= 0) { truncated = true; killTree(); return; }
        const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
        out[stream].push(piece);
        size[stream] += piece.length;
        if (piece.length < chunk.length) { truncated = true; killTree(); }
      };
      child.stdout.on('data', collect('stdout'));
      child.stderr.on('data', collect('stderr'));

      const timer = setTimeout(() => { timedOut = true; killTree(); }, TIMEOUT_MS);

      const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});

      child.on('error', (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        reject(err);
      });

      // When the main program exits, kill any background processes it left in
      // its group; otherwise they would hold stdout/stderr open until timeout.
      child.on('exit', () => killTree());

      child.on('close', (exitCode, signal) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        resolve({
          stdout: Buffer.concat(out.stdout).toString('utf8'),
          stderr: Buffer.concat(out.stderr).toString('utf8'),
          exitCode,
          signal,
          timedOut,
          truncated,
          durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
        });
      });

      // Feed stdin, then close it so input() gets EOF instead of hanging.
      child.stdin.on('error', () => {}); // ignore EPIPE if the program exits early
      child.stdin.end(stdin || '');
    } catch (err) {
      if (dir) fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      reject(err);
    }
  });
}

// ---------- HTTP helpers ----------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > limit) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => (tooLarge ? reject(Object.assign(new Error('Request body too large'), { status: 413 }))
      : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1).toLowerCase();
  return hostHeader.split(':')[0].toLowerCase();
}

// Block DNS-rebinding and cross-origin requests when bound to loopback.
function isRequestAllowed(req) {
  const bindIsLoopback = LOCAL_HOSTNAMES.has(HOST) || HOST === '::1';
  if (bindIsLoopback && !LOCAL_HOSTNAMES.has(hostnameOf(req.headers.host))) return false;
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch { return false; }
  } else if (origin === 'null') {
    return false;
  }
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return sendJson(res, 400, { error: 'Bad path' }); }
  if (rel.endsWith('/')) rel += 'index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize('/' + rel));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }
  let stat;
  try { stat = await fsp.stat(filePath); } catch { stat = null; }
  if (!stat || !stat.isFile()) return sendJson(res, 404, { error: 'Not found' });
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

// ---------- routes ----------

async function handleRun(req, res) {
  const ctype = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') return sendJson(res, 415, { error: 'Content-Type must be application/json' });

  let payload;
  try {
    payload = JSON.parse(await readBody(req, MAX_BODY_BYTES));
  } catch (err) {
    if (err.status === 413) return sendJson(res, 413, { error: 'Request too large (code and stdin are limited to 1 MB each)' });
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  if (!payload || typeof payload !== 'object') return sendJson(res, 400, { error: 'Invalid JSON body' });

  const { runtime, code, stdin = '' } = payload;
  if (typeof runtime !== 'string' || !Object.hasOwn(RUNTIMES, runtime)) {
    return sendJson(res, 400, { error: `Unknown runtime. Use one of: ${Object.keys(RUNTIMES).join(', ')}` });
  }
  if (typeof code !== 'string') return sendJson(res, 400, { error: '"code" must be a string' });
  if (typeof stdin !== 'string') return sendJson(res, 400, { error: '"stdin" must be a string' });
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) return sendJson(res, 413, { error: 'Code is larger than 1 MB' });
  if (Buffer.byteLength(stdin, 'utf8') > MAX_STDIN_BYTES) return sendJson(res, 413, { error: 'stdin is larger than 1 MB' });
  if (!detected[runtime]) {
    return sendJson(res, 503, { error: `${RUNTIMES[runtime].name} is not installed on the server` });
  }
  if (activeRuns >= MAX_CONCURRENT_RUNS) return sendJson(res, 429, { error: 'Too many programs running; try again shortly' });

  activeRuns++;
  try {
    const result = await runCode(runtime, code, stdin);
    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, 500, { error: `Failed to start ${RUNTIMES[runtime].name}: ${err.message}` });
  } finally {
    activeRuns--;
  }
}

function handleWorkspaceGet(workspace, res) {
  sendJson(res, 200, { ...workspace.getDoc(), lock: workspace.getLock() });
}

async function handleWorkspacePut(workspace, req, res) {
  const ctype = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') return sendJson(res, 415, { error: 'Content-Type must be application/json' });
  let payload;
  try {
    payload = JSON.parse(await readBody(req, MAX_BODY_BYTES));
  } catch (err) {
    if (err.status === 413) return sendJson(res, 413, { error: 'Request too large' });
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  if (!payload || typeof payload !== 'object') return sendJson(res, 400, { error: 'Invalid JSON body' });
  const patch = {};
  for (const key of ['code', 'runtime', 'filename']) {
    if (payload[key] !== undefined) patch[key] = payload[key];
  }
  if (Object.keys(patch).length === 0) return sendJson(res, 400, { error: 'Nothing to update' });
  const result = workspace.setDoc(patch, 'user');
  if (!result.ok) {
    if (result.error === 'locked') {
      const lock = workspace.getLock();
      return sendJson(res, 409, { error: `The workspace is locked by ${lock ? lock.label : 'an agent'}` });
    }
    return sendJson(res, result.error.includes('1 MB') ? 413 : 400, { error: result.error });
  }
  sendJson(res, 200, { rev: result.rev });
}

function sseData(event) {
  if (event.type === 'doc') return { ...event.doc, actor: event.actor ?? null };
  const { type, ...rest } = event;
  return rest;
}

function handleEvents(workspace, req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  send('doc', { ...workspace.getDoc(), actor: null });
  send('lock', { lock: workspace.getLock() });
  const unsubscribe = workspace.subscribe((event) => send(event.type, sseData(event)));
  const heartbeat = setInterval(() => res.write(': hb\n\n'), 25_000);
  req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
}

function runtimesSummary() {
  return Object.entries(RUNTIMES).map(([id, rt]) => ({
    id,
    name: rt.name,
    version: detected[id] ? detected[id].version : null,
    available: Boolean(detected[id]),
  }));
}

function handleRuntimes(res) {
  sendJson(res, 200, { runtimes: runtimesSummary() });
}

// Shared by /api/run's handler and the MCP run_script tool.
async function runScript({ runtime, code, stdin = '' }) {
  if (!Object.hasOwn(RUNTIMES, runtime)) throw new Error('Unknown runtime');
  if (!detected[runtime]) throw new Error(`${RUNTIMES[runtime].name} is not installed on the server`);
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) throw new Error('Code is larger than 1 MB');
  if (activeRuns >= MAX_CONCURRENT_RUNS) throw new Error('Too many programs running; try again shortly');
  activeRuns++;
  try {
    return await runCode(runtime, code, stdin);
  } finally {
    activeRuns--;
  }
}

async function handleAgentPrompt(agents, req, res) {
  const ctype = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') return sendJson(res, 415, { error: 'Content-Type must be application/json' });
  let payload;
  try {
    payload = JSON.parse(await readBody(req, 256 * 1024));
  } catch (err) {
    return sendJson(res, err.status === 413 ? 413 : 400, { error: err.status === 413 ? 'Prompt too large' : 'Invalid JSON body' });
  }
  const { cli, prompt } = payload || {};
  if (typeof cli !== 'string' || typeof prompt !== 'string' || !prompt.trim()) {
    return sendJson(res, 400, { error: '"cli" and a non-empty "prompt" are required' });
  }
  const result = await agents.prompt({ cli, prompt });
  if (!result.ok && result.error === 'unavailable') return sendJson(res, 503, { error: 'That CLI is not installed on the server' });
  if (!result.ok && (result.error === 'busy' || result.error === 'locked')) {
    return sendJson(res, 423, { error: 'The workspace is busy with another agent; try again when it finishes' });
  }
  sendJson(res, 200, result);
}

function createApp({ workspace = createWorkspace(), agents } = {}) {
  agents = agents || createAgentManager({ workspace, detected: {} });
  const mcp = createMcpHandler({ workspace, runScript, runtimesSummary });
  return http.createServer(async (req, res) => {
    try {
      if (!isRequestAllowed(req)) return sendJson(res, 403, { error: 'Forbidden origin/host' });
      const { pathname } = new URL(req.url, 'http://localhost');

      if (pathname === '/api/runtimes') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
        return handleRuntimes(res);
      }
      if (pathname === '/api/run') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        return await handleRun(req, res);
      }
      if (pathname === '/api/workspace') {
        if (req.method === 'GET' || req.method === 'HEAD') return handleWorkspaceGet(workspace, res);
        if (req.method === 'PUT') return await handleWorkspacePut(workspace, req, res);
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      if (pathname === '/api/events') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
        return handleEvents(workspace, req, res);
      }
      if (pathname === '/api/agents') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
        return sendJson(res, 200, { agents: agents.list() });
      }
      if (pathname === '/api/agent/prompt') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        return await handleAgentPrompt(agents, req, res);
      }
      if (pathname === '/api/agent/reset') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        agents.reset();
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/mcp') {
        if (req.method === 'DELETE') return mcp.handleDelete(req, res, sendJson);
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed. MCP messages go over POST.' });
        const ctype = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ctype !== 'application/json') return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        let payload;
        try {
          payload = JSON.parse(await readBody(req, MAX_BODY_BYTES));
        } catch (err) {
          const status = err.status === 413 ? 413 : 400;
          return sendJson(res, status, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }
        return await mcp.handlePost(req, res, payload, sendJson);
      }
      if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
      return await serveStatic(req, res, pathname);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.destroy();
    }
  });
}

module.exports = { createApp, detectRuntimes, runCode };

if (require.main === module) {
  Promise.all([detectRuntimes(), detectAgents()]).then(([, agentBins]) => {
    for (const [id, info] of Object.entries(detected)) {
      console.log(`  ${RUNTIMES[id].name.padEnd(12)} ${info ? `${info.version} (${info.bin})` : 'NOT FOUND'}`);
    }
    for (const [id, info] of Object.entries(agentBins)) {
      console.log(`  ${id.padEnd(12)} ${info ? `${info.version} (${info.bin})` : 'not found'}`);
    }
    const workspace = createWorkspace();
    const agents = createAgentManager({
      workspace,
      detected: agentBins,
      timeoutMs: Number(process.env.AGENT_TIMEOUT_MS) || 300_000,
    });
    createApp({ workspace, agents }).listen(PORT, HOST, () => {
      const shown = HOST.includes(':') ? `[${HOST}]` : HOST;
      console.log(`\nwebpy running at http://${shown}:${PORT}`);
    });
  });
}
