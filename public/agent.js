'use strict';

// Assistant panel (Mode A): prompt an installed coding-agent CLI; the server
// runs it headlessly and the edited script lands in the editor via SSE.

(() => {
  const $ = (id) => document.getElementById(id);
  const panel = $('assistant-panel');
  const select = $('agent-cli');
  const promptBox = $('agent-prompt');
  const send = $('agent-send');
  const sendLabel = $('agent-send-label');
  const spinner = send.querySelector('.spinner');
  const sendIcon = send.querySelector('.icon');
  const statusText = $('agent-status-text');
  const summary = $('assistant-summary');
  const transcript = $('agent-transcript');
  const MAX_TRANSCRIPT = 200_000;
  let running = false;
  let mcpHolds = false;

  function setStatus(text, isError) {
    statusText.textContent = text;
    statusText.classList.toggle('is-error', Boolean(isError));
  }

  function updateControls() {
    const blocked = running || mcpHolds;
    send.disabled = blocked || !select.value;
    select.disabled = running;
    $('agent-reset').disabled = blocked;
    sendLabel.textContent = running ? 'Working…' : 'Ask agent';
    spinner.hidden = !running;
    sendIcon.toggleAttribute('hidden', running);
    summary.textContent = mcpHolds ? 'In use over MCP' : running ? 'Working…' : 'Idle';
  }

  function append(text) {
    transcript.hidden = false;
    transcript.textContent = (transcript.textContent + text).slice(-MAX_TRANSCRIPT);
    transcript.scrollTop = transcript.scrollHeight;
  }

  async function loadAgents() {
    let data;
    try {
      const response = await fetch('/api/agents', { cache: 'no-store' });
      data = await response.json();
    } catch { return; }
    const agents = Array.isArray(data?.agents) ? data.agents : [];
    if (!agents.some((agent) => agent.available)) return; // panel stays hidden
    select.replaceChildren(...agents.map((agent) => {
      const option = new Option(agent.available ? agent.name : `${agent.name} — not installed`, agent.id);
      option.disabled = !agent.available;
      return option;
    }));
    select.value = agents.find((agent) => agent.available).id;
    panel.hidden = false;
    updateControls();
  }

  async function sendPrompt() {
    const prompt = promptBox.value.trim();
    if (!prompt || running) return;
    running = true;
    updateControls();
    setStatus('Starting…');
    append(`\n▶ You: ${prompt}\n`);
    try {
      await window.webpy.flushEdits?.(); // the agent reads the server copy
      const response = await fetch('/api/agent/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: select.value, prompt }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setStatus(result.error || `Request failed (HTTP ${response.status})`, true);
        append(`✖ ${result.error || `HTTP ${response.status}`}\n`);
      } else if (result.ok) {
        promptBox.value = '';
        setStatus('Done — the script is in the editor.');
      } else {
        setStatus(result.error || 'The agent failed.', true);
        append(`✖ ${result.error || 'failed'}\n`);
      }
    } catch {
      setStatus('Could not reach the local server.', true);
    } finally {
      running = false;
      updateControls();
    }
  }

  async function resetSession() {
    try { await fetch('/api/agent/reset', { method: 'POST' }); } catch { return; }
    transcript.textContent = '';
    transcript.hidden = true;
    setStatus('Session reset — the next prompt starts fresh.');
  }

  window.webpy.logAgent = (text) => append(text);
  window.webpy.setAgentStatus = ({ state, message }) => {
    if (state === 'running') setStatus('The agent is working…');
    else if (state === 'done') setStatus('Done — the script is in the editor.');
    else if (state === 'error') setStatus(message || 'The agent failed.', true);
    if (message) append(`✖ ${message}\n`);
  };
  window.webpy.onLockChange = (lock) => {
    mcpHolds = Boolean(lock && String(lock.owner).startsWith('mcp:'));
    updateControls();
  };

  send.addEventListener('click', sendPrompt);
  $('agent-reset').addEventListener('click', resetSession);
  promptBox.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      sendPrompt();
    }
  });
  loadAgents();
})();
