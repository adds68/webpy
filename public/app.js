'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const runtime = $('runtime');
  const run = $('run');
  const code = $('code');
  const stdin = $('stdin');
  const panel = $('editor-panel');
  const viewport = $('code-viewport');
  const gutter = panel.querySelector('.gutter');
  const numbers = $('line-numbers');
  const syntax = $('syntax-layer');
  const activeLine = $('active-line');
  const filePicker = $('file-picker');
  const outputScroll = $('output-scroll');
  const clear = $('clear-output');
  const shortcuts = $('shortcuts');
  const runSpinner = run.querySelector('.spinner');
  const runIcon = run.querySelector('.run-icon');
  const empty = $('empty-state');
  const MAX_BYTES = 1024 * 1024;
  const HIGHLIGHT_LIMIT = 48_000;
  const MAX_HIGHLIGHTS = 3500;
  const state = { runtimes: [], loading: false, running: false, hasResult: false, lock: null };
  const encoder = new TextEncoder();
  let desiredRuntime = '';
  let putTimer = 0;
  let pendingPatch = null;

  function setConnection(text, tone) {
    $('connection-text').textContent = text;
    $('connection').dataset.tone = tone;
  }

  function setStatus(text, tone = 'neutral', exit = '', duration = '') {
    $('run-status').dataset.tone = tone;
    $('status-text').textContent = text;
    $('exit-details').textContent = exit;
    $('exit-details').hidden = !exit;
    $('duration-text').textContent = duration;
    $('duration').hidden = !duration;
  }

  function availableRuntime() {
    return state.runtimes.find((entry) => entry.available && entry.id === runtime.value);
  }

  function updateControls() {
    const locked = Boolean(state.lock);
    runtime.disabled = state.loading || state.running || state.runtimes.length === 0 || locked;
    run.disabled = state.loading || state.running || !availableRuntime() || locked;
    clear.disabled = state.running || !state.hasResult || locked;
    $('open-file').disabled = locked;
    code.readOnly = locked;
    run.classList.toggle('is-running', state.running);
    runIcon.toggleAttribute('hidden', state.running);
    runSpinner.hidden = !state.running;
    $('run-label').textContent = state.running ? 'Running…' : 'Run code';
    $('output-body').setAttribute('aria-busy', String(state.running));
  }

  function idleStatus() {
    if (state.loading) setStatus('Checking runtime');
    else if (availableRuntime()) setStatus('Ready to run', 'good');
    else setStatus('No runtime available', 'warn');
  }

  async function requestJSON(url, options = {}) {
    let response;
    try {
      response = await fetch(url, options);
    } catch {
      setConnection('Server offline', 'bad');
      throw new Error('Could not reach the local server. Check that it is running, then try again.');
    }

    let data;
    try {
      data = await response.json();
    } catch {
      setConnection('Server error', 'warn');
      throw new Error(`The server sent an unreadable response (HTTP ${response.status}). Try again.`);
    }
    setConnection('Server online', 'good');
    if (!response.ok) {
      const message = typeof data?.error === 'string' && data.error.trim();
      throw new Error(message || `The request failed (HTTP ${response.status}). Try again.`);
    }
    return data;
  }

  function showMessage(id, text) {
    $(id).hidden = !text;
    $(`${id}-text`).textContent = text;
  }

  function versionLabel(entry) {
    if (!entry.available) return `${entry.name} — not installed on server`;
    const version = entry.version?.trim();
    if (!version) return `${entry.name} — version unknown`;
    return version.toLowerCase().startsWith(entry.name.toLowerCase()) ? version : `${entry.name} ${version}`;
  }

  function isRuntime(entry) {
    return entry && typeof entry.id === 'string' && typeof entry.name === 'string' &&
      typeof entry.available === 'boolean' && (typeof entry.version === 'string' || entry.version === null);
  }

  async function loadRuntimes() {
    if (state.loading || state.running) return;
    const previous = desiredRuntime || runtime.value;
    state.loading = true;
    runtime.replaceChildren(new Option('Loading runtimes…', ''));
    showMessage('runtime-notice', '');
    setConnection('Checking server', 'neutral');
    updateControls();
    if (!state.hasResult) idleStatus();
    try {
      const data = await requestJSON('/api/runtimes', { cache: 'no-store' });
      if (!Array.isArray(data?.runtimes) || !data.runtimes.every(isRuntime)) {
        throw new Error('The server did not return a valid runtime list.');
      }
      state.runtimes = data.runtimes;
      const options = state.runtimes.map((entry) => {
        const option = new Option(versionLabel(entry), entry.id);
        option.disabled = !entry.available;
        return option;
      });
      const first = state.runtimes.find((entry) => entry.available);
      if (!first) options.unshift(new Option('No runtime available', ''));
      runtime.replaceChildren(...options);
      runtime.value = state.runtimes.find((entry) => entry.available && entry.id === previous)?.id || first?.id || '';
      if (!first) showMessage('runtime-notice', 'No runtime is available. Install Python or MicroPython on the server, restart it, and retry.');
    } catch (error) {
      state.runtimes = [];
      runtime.replaceChildren(new Option('Runtimes unavailable', ''));
      showMessage('runtime-notice', error.message);
    } finally {
      state.loading = false;
      updateControls();
      if (!state.hasResult) idleStatus();
    }
  }

  function clearStreams() {
    $('streams').hidden = true;
    for (const name of ['stdout', 'stderr']) {
      $(`${name}-section`).hidden = true;
      $(name).textContent = '';
    }
    $('run-notices').hidden = true;
    $('run-notices').replaceChildren();
    outputScroll.scrollTop = 0;
    outputScroll.scrollLeft = 0;
  }

  function setEmpty(kind, title, description) {
    empty.dataset.kind = kind;
    $('empty-title').textContent = title;
    $('empty-description').textContent = description;
    empty.querySelector('.console-art').style.display = kind === 'running' ? 'none' : '';
    empty.querySelector('.spinner').hidden = kind !== 'running';
    empty.hidden = false;
  }

  function clearOutput() {
    if (state.running) return;
    clearStreams();
    state.hasResult = false;
    setEmpty('idle', 'No output yet', 'Run your code to see the results here.');
    idleStatus();
    updateControls();
  }

  function showRunProblem(title, description) {
    clearStreams();
    state.hasResult = true;
    setEmpty('error', title, description);
    setStatus('Run failed', 'bad');
    updateControls();
  }

  function isRunResult(result) {
    return result && typeof result.stdout === 'string' && typeof result.stderr === 'string' &&
      (Number.isInteger(result.exitCode) || result.exitCode === null) &&
      (typeof result.signal === 'string' || result.signal === null) &&
      Number.isFinite(result.durationMs) && result.durationMs >= 0 &&
      typeof result.timedOut === 'boolean' && typeof result.truncated === 'boolean';
  }

  function showResult(result, originLabel) {
    clearStreams();
    if (originLabel) result = { ...result, originNotice: `${originLabel} ran this program.` };
    const hasOutput = result.stdout !== '' || result.stderr !== '';
    empty.hidden = hasOutput;
    $('streams').hidden = !hasOutput;
    for (const name of ['stdout', 'stderr']) {
      $(name).textContent = result[name];
      $(`${name}-section`).hidden = result[name] === '';
    }
    if (!hasOutput) setEmpty('quiet', 'No output', 'The program did not write to stdout or stderr.');

    const messages = [];
    if (result.originNotice) messages.push(result.originNotice);
    if (result.timedOut) messages.push('Program timed out (10s limit).');
    if (result.truncated) messages.push('Output was truncated at the server’s output limit.');
    if (messages.length) {
      $('run-notices').replaceChildren(...messages.map((text) => {
        const notice = document.createElement('p');
        notice.textContent = text;
        return notice;
      }));
      $('run-notices').hidden = false;
    }

    const exit = result.exitCode === null ? 'Exit code: —' : `Exit code: ${result.exitCode}`;
    const details = result.signal ? `${exit} · Signal: ${result.signal}` : exit;
    const duration = `${Math.round(result.durationMs)} ms`;
    if (result.timedOut) setStatus('Timed out', 'warn', details, duration);
    else if (result.truncated) setStatus('Truncated', 'warn', details, duration);
    else if (result.signal) setStatus('Stopped', 'bad', details, duration);
    else if (result.exitCode !== 0) setStatus('Failed', 'bad', details, duration);
    else setStatus('Finished', 'good', details, duration);
    state.hasResult = true;
  }

  async function runProgram() {
    if (state.running || state.loading || !availableRuntime()) return;
    const payload = { runtime: runtime.value, code: code.value, stdin: stdin.value };
    if (encoder.encode(payload.code).length > MAX_BYTES) {
      showRunProblem('Code is too large', 'Reduce the source to 1 MB or less, then run it again.');
      return;
    }
    if (encoder.encode(payload.stdin).length > MAX_BYTES) {
      showRunProblem('Standard input is too large', 'Reduce the input to 1 MB or less, then run the code again.');
      return;
    }
    state.running = true;
    state.hasResult = false;
    updateControls();
    clearStreams();
    setEmpty('running', 'Running program', 'Waiting for the local interpreter to finish.');
    setStatus('Running…', 'busy');
    try {
      const result = await requestJSON('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!isRunResult(result)) throw new Error('The server did not return a valid run result. Try running the program again.');
      showResult(result);
    } catch (error) {
      showRunProblem('Could not run code', error.message);
    } finally {
      state.running = false;
      updateControls();
    }
  }

  // Highlight small buffers only. The input always remains a native textarea;
  // large files switch to plain text and keep the same editing behavior.
  const tokens = /(#[^\n]*)|("""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[^\n]|[^"\\\n])*"?|'(?:\\[^\n]|[^'\\\n])*'?)|\b(False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|match|case)\b|\b(\d+(?:\.\d+)?)\b|\b[A-Za-z_]\w*(?=[ \t]*\()/g;
  let lineStarts = [0];
  let paintFrame = 0;
  let compact = false;
  let cachedGutter = '';
  let scrollFrame = 0;
  let lineHeight = 25;
  let padY = 19;

  function plainText() {
    viewport.classList.remove('is-highlighted');
    syntax.replaceChildren();
  }

  function paintSource(value) {
    if (value.length > HIGHLIGHT_LIMIT) { plainText(); return; }
    const fragment = document.createDocumentFragment();
    let end = 0;
    let count = 0;
    for (const match of value.matchAll(tokens)) {
      if (++count > MAX_HIGHLIGHTS) { plainText(); return; }
      const text = match[0];
      if (match.index > end) fragment.append(value.slice(end, match.index));
      const node = document.createElement('span');
      const kind = match[1] ? 'comment' : match[2] ? 'string' : match[3] ? 'keyword' : match[4] ? 'number' : 'call';
      node.className = `tk-${kind}`;
      node.textContent = text;
      fragment.append(node);
      end = match.index + text.length;
    }
    // Keep a final empty line measurable, just as it is in a textarea.
    fragment.append(value.slice(end), '\u200b');
    syntax.replaceChildren(fragment);
    viewport.classList.add('is-highlighted');
  }

  function updateCursor() {
    const offset = code.selectionDirection === 'backward' ? code.selectionStart : code.selectionEnd;
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (lineStarts[middle] <= offset) low = middle; else high = middle;
    }
    $('cursor-position').textContent = `Ln ${low + 1}, Col ${Math.max(1, offset - lineStarts[low] + 1)}`;
    activeLine.hidden = document.activeElement !== code || code.selectionStart !== code.selectionEnd;
    if (!activeLine.hidden) activeLine.style.transform = `translateY(${low * lineHeight - code.scrollTop}px)`;
  }

  function syncScroll() {
    scrollFrame = 0;
    if (viewport.classList.contains('is-highlighted')) {
      syntax.style.width = `${code.clientWidth}px`;
      syntax.style.height = `${code.clientHeight}px`;
      syntax.scrollTop = code.scrollTop;
      syntax.scrollLeft = code.scrollLeft;
    }
    if (compact) {
      const first = Math.max(0, Math.floor((code.scrollTop - padY) / lineHeight));
      const stop = Math.min(lineStarts.length, first + Math.ceil(code.clientHeight / lineHeight) + 4);
      const key = `${first}:${stop}`;
      if (key !== cachedGutter) {
        numbers.textContent = Array.from({ length: stop - first }, (_, i) => String(first + 1 + i)).join('\n');
        cachedGutter = key;
      }
      numbers.style.transform = `translateY(${first * lineHeight - code.scrollTop}px)`;
    } else {
      numbers.style.transform = `translateY(${-code.scrollTop}px)`;
    }
    updateCursor();
  }

  function scheduleScroll() {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(syncScroll);
  }

  function renderEditor() {
    paintFrame = 0;
    const value = code.value;
    lineStarts = [0];
    for (let i = value.indexOf('\n'); i !== -1; i = value.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    compact = lineStarts.length > 500;
    cachedGutter = '';
    gutter.classList.toggle('is-compact', compact);
    if (!compact) numbers.textContent = lineStarts.map((_, i) => String(i + 1)).join('\n');
    panel.style.setProperty('--number-width', `${String(lineStarts.length).length + 2.2}ch`);
    paintSource(value);
    syncScroll();
  }

  function schedulePaint() {
    if (!paintFrame) paintFrame = requestAnimationFrame(renderEditor);
  }

  function measureEditor() {
    const style = getComputedStyle(code);
    lineHeight = Number.parseFloat(style.lineHeight) || 25;
    padY = Number.parseFloat(style.paddingTop) || 19;
    scheduleScroll();
  }

  // ---------- server-held workspace sync ----------

  function actorLabel(actor) {
    if (actor === 'assistant') return 'The assistant';
    if (typeof actor === 'string' && actor.startsWith('mcp:')) return 'A terminal agent';
    return 'Another tab';
  }

  let putInflight = null;

  function sendPatch() {
    const body = pendingPatch;
    pendingPatch = null;
    if (!body) return Promise.resolve();
    putInflight = (async () => {
      try {
        const response = await fetch('/api/workspace', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        // Locked or offline: keep the edits and retry when the lock lifts.
        if (response.status === 409) pendingPatch = { ...body, ...pendingPatch };
      } catch {
        pendingPatch = { ...body, ...pendingPatch };
      } finally {
        putInflight = null;
      }
    })();
    return putInflight;
  }

  function queuePut(patch) {
    pendingPatch = { ...pendingPatch, ...patch };
    clearTimeout(putTimer);
    putTimer = setTimeout(sendPatch, 400);
  }

  // Push any unsent edits now; agents read the server copy, not the textarea.
  async function flushEdits() {
    clearTimeout(putTimer);
    if (putInflight) await putInflight;
    if (pendingPatch) await sendPatch();
    if (putInflight) await putInflight;
  }

  function setCode(value, { filename } = {}) {
    const scrollTop = code.scrollTop;
    const scrollLeft = code.scrollLeft;
    code.value = value;
    code.scrollTop = scrollTop;
    code.scrollLeft = scrollLeft;
    if (filename) { $('filename').textContent = filename; $('filename').title = filename; }
    renderEditor();
  }

  function setRuntime(id) {
    desiredRuntime = id;
    if ([...runtime.options].some((option) => option.value === id)) runtime.value = id;
    updateControls();
    if (!state.hasResult) idleStatus();
  }

  let knownBootId = '';

  function applyRemoteDoc(data) {
    if (data.bootId) {
      // A restarted server is at rev 0 with the welcome sample; our buffer is
      // the real document. Push it instead of letting it be overwritten.
      const restarted = knownBootId && data.bootId !== knownBootId;
      knownBootId = data.bootId;
      if (restarted && data.rev === 0 && typeof data.code === 'string' && data.code !== code.value) {
        queuePut({ code: code.value, runtime: runtime.value });
        return;
      }
    }
    if (data.runtime && data.runtime !== runtime.value) setRuntime(data.runtime);
    if (data.filename) { $('filename').textContent = data.filename; $('filename').title = data.filename; }
    if (typeof data.code === 'string' && data.code !== code.value) {
      setCode(data.code);
      if (data.actor && data.actor !== 'user') {
        $('file-announcement').textContent = `${actorLabel(data.actor)} updated the code.`;
      }
    }
  }

  function setLock(lock) {
    state.lock = lock || null;
    $('lock-banner').hidden = !state.lock;
    if (state.lock) $('lock-banner-text').textContent = `${state.lock.label} is working in this workspace — the editor is read-only until it finishes.`;
    else if (pendingPatch) queuePut({}); // retry edits refused while locked
    updateControls();
    window.webpy?.onLockChange?.(state.lock);
  }

  window.webpy = {
    getDoc: () => ({ filename: $('filename').textContent, runtime: runtime.value, code: code.value }),
    setCode,
    setRuntime,
    showRunResult(result, originLabel) {
      if (!isRunResult(result)) return;
      showResult(result, originLabel);
      updateControls();
    },
    setLock,
    flushEdits,
    logAgent: () => {},      // replaced by agent.js
    setAgentStatus: () => {}, // replaced by agent.js
  };

  async function initWorkspace() {
    try {
      const doc = await requestJSON('/api/workspace', { cache: 'no-store' });
      if (typeof doc.code === 'string') applyRemoteDoc({ ...doc, actor: null });
      setLock(doc.lock);
    } catch { /* server offline; connection badge already updated */ }
    const events = new EventSource('/api/events');
    events.addEventListener('doc', (event) => applyRemoteDoc(JSON.parse(event.data)));
    events.addEventListener('lock', (event) => setLock(JSON.parse(event.data).lock));
    events.addEventListener('run-result', (event) => {
      const { result, origin } = JSON.parse(event.data);
      window.webpy.showRunResult(result, origin === 'mcp' ? 'A terminal agent' : 'The assistant');
    });
    events.addEventListener('agent-log', (event) => window.webpy.logAgent(JSON.parse(event.data).text));
    events.addEventListener('agent-status', (event) => window.webpy.setAgentStatus(JSON.parse(event.data)));
    events.addEventListener('open', () => setConnection('Server online', 'good'));
    events.addEventListener('error', () => setConnection('Reconnecting…', 'warn'));
  }

  code.addEventListener('input', () => queuePut({ code: code.value }));
  code.addEventListener('input', schedulePaint);
  code.addEventListener('scroll', scheduleScroll, { passive: true });
  for (const type of ['click', 'keyup', 'select', 'focus', 'blur']) code.addEventListener(type, scheduleScroll);
  document.addEventListener('selectionchange', () => { if (document.activeElement === code) scheduleScroll(); });
  if (typeof ResizeObserver === 'function') new ResizeObserver(measureEditor).observe(viewport);
  else window.addEventListener('resize', measureEditor);
  code.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Tab' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      if (code.readOnly) return; // setRangeText would bypass the agent lock
      code.setRangeText('    ', code.selectionStart, code.selectionEnd, 'end');
      code.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (event.key === 'Escape') {
      event.preventDefault();
      $('stdin-toggle').focus();
    }
  });

  let fileRead = 0;
  async function openFile(file) {
    const read = ++fileRead;
    if (!file) return;
    if (file.size > MAX_BYTES) {
      showMessage('file-notice', 'This file is larger than 1 MB. Choose a smaller .py or .txt file.');
      return;
    }
    if (!/\.(py|txt)$/i.test(file.name)) {
      showMessage('file-notice', 'This file type is not supported. Choose a .py or .txt file.');
      return;
    }
    try {
      const value = await file.text();
      if (read !== fileRead) return;
      code.value = value;
      code.setSelectionRange(0, 0);
      code.scrollTop = code.scrollLeft = 0;
      $('filename').textContent = file.name;
      $('filename').title = file.name;
      queuePut({ code: value, filename: file.name });
      showMessage('file-notice', '');
      $('file-announcement').textContent = `Opened ${file.name} in the editor.`;
      code.focus({ preventScroll: true });
      schedulePaint();
    } catch {
      if (read === fileRead) showMessage('file-notice', 'Could not read that file. Try choosing it again.');
    }
  }

  $('open-file').addEventListener('click', () => filePicker.click());
  filePicker.addEventListener('change', () => {
    const file = filePicker.files[0];
    filePicker.value = '';
    if (file) openFile(file);
  });
  $('dismiss-notice').addEventListener('click', () => { showMessage('file-notice', ''); $('open-file').focus(); });

  const dropOverlay = panel.querySelector('.drop-overlay');
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  let dragDepth = 0;
  const resetDrop = () => { dragDepth = 0; dropOverlay.hidden = true; };
  panel.addEventListener('dragenter', (event) => {
    if (!hasFiles(event) || state.lock) return;
    event.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  });
  panel.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) resetDrop();
  });
  panel.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  panel.addEventListener('drop', (event) => {
    resetDrop();
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (state.lock) showMessage('file-notice', `${state.lock.label} holds the workspace — drop the file again when it finishes.`);
    else if (files.length > 1) showMessage('file-notice', 'Open one file at a time. Drop a single .py or .txt file.');
    else openFile(files[0]);
  });
  // A missed drop should not navigate away and discard the source buffer.
  document.addEventListener('dragover', (event) => {
    if (hasFiles(event) && !panel.contains(event.target)) { event.preventDefault(); event.dataTransfer.dropEffect = 'none'; }
  });
  document.addEventListener('drop', (event) => {
    if (hasFiles(event)) { event.preventDefault(); resetDrop(); }
  });
  document.addEventListener('dragend', resetDrop);

  stdin.addEventListener('input', () => {
    const value = stdin.value;
    let lines = value ? 1 : 0;
    for (let i = value.indexOf('\n'); i !== -1; i = value.indexOf('\n', i + 1)) lines++;
    if (value.endsWith('\n')) lines--;
    $('stdin-summary').textContent = lines ? `${lines} ${lines === 1 ? 'line' : 'lines'}` : 'Optional';
  });
  runtime.addEventListener('change', () => { desiredRuntime = runtime.value; queuePut({ runtime: runtime.value }); updateControls(); if (!state.hasResult) idleStatus(); });
  run.addEventListener('click', runProgram);
  $('retry-runtimes').addEventListener('click', loadRuntimes);
  clear.addEventListener('click', () => { clearOutput(); outputScroll.focus({ preventScroll: true }); });

  const appleKeyboard = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  document.querySelector('[data-run-key]').textContent = appleKeyboard ? '⌘ ↵' : 'Ctrl ↵';
  $('modifier-key').textContent = appleKeyboard ? '⌘' : 'Ctrl';
  run.title = `Run code (${appleKeyboard ? 'Command' : 'Ctrl'} + Enter)`;
  document.addEventListener('keydown', (event) => {
    if (!shortcuts.open && !event.isComposing && (event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) runProgram();
    }
  });
  $('shortcuts-open').addEventListener('click', () => shortcuts.showModal());
  shortcuts.addEventListener('click', (event) => {
    if (event.target !== shortcuts) return;
    const box = shortcuts.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) shortcuts.close();
  });

  measureEditor();
  renderEditor();
  initWorkspace().finally(loadRuntimes);
})();
