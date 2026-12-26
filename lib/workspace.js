'use strict';

// Server-held workspace document plus a single lease-style lock.
// Owners: 'user' (browser edits), 'assistant' (Mode A), 'mcp:<session>' (Mode B).

const MAX_CODE_BYTES = 1024 * 1024;
const RUNTIME_IDS = new Set(['python', 'micropython']);
const FILENAME_RE = /^[\w .-]+\.(py|txt)$/i;

const DEFAULT_CODE = `# Welcome to WebPy
import sys


def greet(name):
    return "Hello, {}!".format(name)


print(greet("world"))
print("Runtime:", sys.implementation.name)`;

function createWorkspace({ leaseMs = 120_000, now = Date.now } = {}) {
  const doc = { filename: 'main.py', runtime: 'python', code: DEFAULT_CODE, rev: 0 };
  const listeners = new Set();
  let lock = null; // { owner, label, since, lastActive }

  function emit(event) {
    for (const listener of listeners) {
      try { listener(event); } catch { /* a bad listener never breaks the rest */ }
    }
  }

  function expireIfStale() {
    if (lock && now() - lock.lastActive > leaseMs) {
      lock = null;
      emit({ type: 'lock', lock: null });
    }
  }

  function getLock() {
    expireIfStale();
    return lock ? { owner: lock.owner, label: lock.label, since: lock.since } : null;
  }

  function tryAcquire(owner, label) {
    expireIfStale();
    if (lock && lock.owner !== owner) return false;
    const fresh = !lock;
    lock = { owner, label: label || owner, since: lock ? lock.since : now(), lastActive: now() };
    if (fresh) emit({ type: 'lock', lock: getLock() });
    return true;
  }

  function renew(owner) {
    expireIfStale();
    if (!lock || lock.owner !== owner) return false;
    lock.lastActive = now();
    return true;
  }

  function release(owner) {
    expireIfStale();
    if (!lock || lock.owner !== owner) return;
    lock = null;
    emit({ type: 'lock', lock: null });
  }

  function setDoc(patch, owner) {
    expireIfStale();
    if (lock && lock.owner !== owner) return { ok: false, error: 'locked' };
    if (patch.code !== undefined) {
      if (typeof patch.code !== 'string') return { ok: false, error: 'code must be a string' };
      if (Buffer.byteLength(patch.code, 'utf8') > MAX_CODE_BYTES) {
        return { ok: false, error: 'code is larger than 1 MB' };
      }
    }
    if (patch.runtime !== undefined && !RUNTIME_IDS.has(patch.runtime)) {
      return { ok: false, error: 'unknown runtime' };
    }
    if (patch.filename !== undefined &&
        (typeof patch.filename !== 'string' || !FILENAME_RE.test(patch.filename))) {
      return { ok: false, error: 'filename must be a plain .py or .txt name' };
    }
    if (patch.code !== undefined) doc.code = patch.code;
    if (patch.runtime !== undefined) doc.runtime = patch.runtime;
    if (patch.filename !== undefined) doc.filename = patch.filename;
    doc.rev++;
    if (lock && lock.owner === owner) lock.lastActive = now();
    emit({ type: 'doc', doc: { ...doc }, actor: owner });
    return { ok: true, rev: doc.rev };
  }

  return {
    getDoc: () => ({ ...doc }),
    setDoc,
    tryAcquire,
    renew,
    release,
    getLock,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit,
  };
}

module.exports = { createWorkspace, MAX_CODE_BYTES };
