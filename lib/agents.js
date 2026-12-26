'use strict';

// Mode A: run coding-agent CLIs (Claude Code, Codex, OpenCode) headlessly
// against a scratch copy of the workspace script.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { MAX_CODE_BYTES } = require('./workspace');

const AGENT_CLIS = {
  claude: {
    name: 'Claude Code',
    envVar: 'CLAUDE_BIN',
    bin: 'claude',
    argv: (prompt, cont) => cont
      ? ['-p', prompt, '--continue', '--permission-mode', 'acceptEdits']
      : ['-p', prompt, '--permission-mode', 'acceptEdits'],
  },
  codex: {
    name: 'Codex',
    envVar: 'CODEX_BIN',
    bin: 'codex',
    argv: (prompt, cont) => cont
      ? ['exec', 'resume', '--last', '--skip-git-repo-check', '--sandbox', 'workspace-write', prompt]
      : ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', prompt],
  },
  opencode: {
    name: 'OpenCode',
    envVar: 'OPENCODE_BIN',
    bin: 'opencode',
    // A pinned session id is created on first use and continued after;
    // --continue would resume the user's most recent session globally.
    argv: (prompt, cont, sessionKey) => ['run', '--session', sessionKey, prompt],
  },
};

function probe(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      resolve(`${stdout}${stderr}`.trim().split('\n')[0] || 'unknown version');
    });
  });
}

// An explicit env override is the only candidate when set; otherwise the bare name.
async function detectAgents() {
  const detected = {};
  for (const [id, cli] of Object.entries(AGENT_CLIS)) {
    const override = process.env[cli.envVar];
    // Resolve path-like overrides now: later spawns run from a different cwd.
    const bin = override ? (override.includes(path.sep) ? path.resolve(override) : override) : cli.bin;
    const version = await probe(bin);
    detected[id] = version ? { bin, version } : null;
  }
  return detected;
}

function buildPrompt(userPrompt, runtimeId) {
  const runtimeName = runtimeId === 'micropython' ? 'MicroPython' : 'Python 3';
  return `You are working in a scratch directory that contains one file, main.py.
It is a ${runtimeName} script. Apply the request below by editing
main.py in place. Keep it a single self-contained script; do not create or
edit any other files. Do not run interactive commands.

Request: ${userPrompt}`;
}

function createAgentManager({ workspace, detected, timeoutMs = 300_000, scratchDir }) {
  const scratch = scratchDir || path.join(os.tmpdir(), `webpy-assistant-${process.pid}`);
  const hadPrompt = {}; // cli id -> true once a session exists (continuity)
  let sessionKey = `webpy-${crypto.randomUUID()}`;
  let busy = false;

  const status = (state, cli, message) =>
    workspace.emit({ type: 'agent-status', state, cli, ...(message ? { message } : {}) });

  function list() {
    return Object.entries(AGENT_CLIS).map(([id, cli]) => ({
      id,
      name: cli.name,
      version: detected[id] ? detected[id].version : null,
      available: Boolean(detected[id]),
      busy,
    }));
  }

  async function prompt({ cli, prompt: userPrompt }) {
    const spec = AGENT_CLIS[cli];
    if (!spec || !detected[cli]) return { ok: false, error: 'unavailable' };
    if (busy) return { ok: false, error: 'busy' };
    if (!workspace.tryAcquire('assistant', `${spec.name} (assistant)`)) {
      return { ok: false, error: 'locked' };
    }
    busy = true;
    const renewTimer = setInterval(() => workspace.renew('assistant'), 30_000);
    status('running', cli);
    try {
      await fsp.mkdir(scratch, { recursive: true });
      const doc = workspace.getDoc();
      await fsp.writeFile(path.join(scratch, 'main.py'), doc.code, 'utf8');

      const argv = spec.argv(buildPrompt(userPrompt, doc.runtime), Boolean(hadPrompt[cli]), sessionKey);
      const outcome = await new Promise((resolve) => {
        const child = spawn(detected[cli].bin, argv, {
          cwd: scratch,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
        let timedOut = false;
        const killTree = () => {
          try {
            if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
        };
        const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
        const forward = (chunk) => workspace.emit({ type: 'agent-log', text: chunk.toString('utf8') });
        child.stdout.on('data', forward);
        child.stderr.on('data', forward);
        child.on('error', (err) => { clearTimeout(timer); resolve({ spawnError: err }); });
        child.on('exit', () => killTree()); // reap any children the agent left behind
        child.on('close', (exitCode) => { clearTimeout(timer); resolve({ exitCode, timedOut }); });
      });
      // Continuity only once a run has succeeded: a failed first run usually
      // left no session, and --continue/resume would then fail every time.
      if (!outcome.spawnError && !outcome.timedOut && outcome.exitCode === 0) hadPrompt[cli] = true;

      if (outcome.spawnError) {
        status('error', cli, `Could not start ${spec.name}: ${outcome.spawnError.message}`);
        return { ok: false, error: `could not start ${spec.name}` };
      }
      if (outcome.timedOut) {
        status('error', cli, `${spec.name} timed out after ${Math.round(timeoutMs / 1000)}s.`);
        return { ok: false, error: 'timed out', exitCode: outcome.exitCode };
      }

      let newCode = null;
      try { newCode = await fsp.readFile(path.join(scratch, 'main.py'), 'utf8'); } catch { /* missing */ }
      if (outcome.exitCode !== 0) {
        status('error', cli, `${spec.name} exited with code ${outcome.exitCode}.`);
        return { ok: false, error: `exited with code ${outcome.exitCode}`, exitCode: outcome.exitCode };
      }
      if (newCode === null) {
        status('error', cli, 'The agent removed main.py; keeping the previous code.');
        return { ok: false, error: 'main.py missing after run', exitCode: outcome.exitCode };
      }
      if (Buffer.byteLength(newCode, 'utf8') > MAX_CODE_BYTES) {
        status('error', cli, 'The agent wrote more than 1 MB; keeping the previous code.');
        return { ok: false, error: 'result larger than 1 MB', exitCode: outcome.exitCode };
      }
      if (newCode !== doc.code) workspace.setDoc({ code: newCode }, 'assistant');
      status('done', cli);
      return { ok: true, exitCode: outcome.exitCode };
    } catch (err) {
      status('error', cli, err.message);
      return { ok: false, error: err.message };
    } finally {
      clearInterval(renewTimer);
      busy = false;
      workspace.release('assistant');
    }
  }

  function reset() {
    if (busy) return;
    for (const key of Object.keys(hadPrompt)) delete hadPrompt[key];
    sessionKey = `webpy-${crypto.randomUUID()}`;
    fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }

  return { list, prompt, reset, isBusy: () => busy };
}

module.exports = { detectAgents, createAgentManager, AGENT_CLIS };
