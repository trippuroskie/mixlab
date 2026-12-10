// "Connect an agent" panel: one header button that shows whether a local agent (MCP client) is
// connected, and a dialog with copy-ready setup for the common agents, built from this checkout's
// real path (GET /api/agent/setup) so the commands work as pasted.

const PLUG = '<path d="M9 7V3m6 4V3M7 7h10v4a5 5 0 0 1-10 0Zm5 9v5"/>';
const COPY = '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>';
const CHECK = '<path d="m5 12 4 4L19 6"/>';
const svg = path => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const esc = text => String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const shellQuote = arg => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);

const PROMPTS = [
  "Open MixLab and play a 20-minute set from my library, mixing on the phrase.",
  "What's on the decks? Suggest the best next song and blend into it at the next chorus.",
  "Load the track I'm hearing onto deck A, then find something in a compatible key for deck B.",
];

// Fresh enough to count as "connected": the MCP server says hello on start and on every call.
const LIVE_SECONDS = 15 * 60;

export function setupAgentConnect(button) {
  const dialog = document.createElement("dialog");
  dialog.className = "agent-dialog";
  dialog.setAttribute("aria-labelledby", "agent-dialog-title");
  document.body.append(dialog);
  let setup = null;
  let tab = "claude";
  let timer = 0;

  const commands = () => {
    const args = setup.args.map(shellQuote).join(" ");
    const json = JSON.stringify({ mcpServers: { [setup.name]: { command: setup.command, args: setup.args } } }, null, 2);
    return {
      claude: {
        label: "Claude Code",
        steps: [
          { text: "Run this once in a terminal:", code: `claude mcp add ${setup.name} -- ${setup.command} ${args}` },
          { text: "Or open Claude Code inside this folder: the <code>.mcp.json</code> here registers MixLab for you." },
        ],
      },
      codex: {
        label: "Codex",
        steps: [{ text: "Run this once in a terminal:", code: `codex mcp add ${setup.name} -- ${setup.command} ${args}` }],
      },
      json: {
        label: "Desktop apps",
        steps: [
          { text: "Add this to the app's MCP config file, then restart the app:", code: json },
          { text: "Claude Desktop: <code>~/Library/Application Support/Claude/claude_desktop_config.json</code> · Cursor: <code>~/.cursor/mcp.json</code>. Desktop apps don't always see your shell's PATH: if it can't start, replace <code>uv</code> with the full path from <code>which uv</code>." },
        ],
      },
    };
  };

  const render = () => {
    const all = commands();
    const current = all[tab];
    dialog.innerHTML = `
      <form method="dialog" class="agent-card">
        <header class="agent-head">
          <span class="agent-mark">${svg(PLUG)}</span>
          <div><h2 id="agent-dialog-title">Connect your agent</h2>
            <p>MixLab includes a local MCP server. Add it to your coding agent once, then ask the agent to DJ: it loads songs, syncs, and schedules transitions in this window.</p></div>
          <button class="agent-close" value="close" aria-label="Close">×</button>
        </header>
        <div class="agent-status" aria-live="polite"><i></i><span>Checking…</span></div>
        <ol class="agent-steps">
          <li><h3>Add MixLab to your agent</h3>
            <div class="segments agent-tabs" role="tablist">${Object.entries(all).map(([id, c]) => `<button type="button" role="tab" data-tab="${id}" aria-selected="${id === tab}" class="${id === tab ? "selected" : ""}">${c.label}</button>`).join("")}</div>
            ${current.steps.map(step => `<p>${step.text}</p>${step.code ? `<div class="agent-code"><pre>${esc(step.code)}</pre><button type="button" class="agent-copy" data-copy="${esc(step.code)}" aria-label="Copy">${svg(COPY)}<span>Copy</span></button></div>` : ""}`).join("")}
          </li>
          <li><h3>Restart the agent</h3><p>Start a new session so it loads the server. It starts MixLab on port ${setup.port} if MixLab isn't already running, and uses this window if it's open.</p></li>
          <li><h3>Ask it to mix</h3>
            <ul class="agent-prompts">${PROMPTS.map(p => `<li><span>${esc(p)}</span><button type="button" class="agent-copy" data-copy="${esc(p)}" aria-label="Copy prompt">${svg(COPY)}</button></li>`).join("")}</ul>
          </li>
        </ol>
        ${setup.tools.length ? `<details class="agent-tools"><summary>${setup.tools.length} tools the agent gets</summary><ul>${setup.tools.map(t => `<li><code>${esc(t.name)}</code><span>${esc(t.description)}</span></li>`).join("")}</ul></details>` : ""}
        <p class="agent-foot">Needs <a href="https://docs.astral.sh/uv/" target="_blank" rel="noreferrer">uv</a>. Everything runs on this computer; the server only accepts connections from this machine and your local network.</p>
      </form>`;
    paintStatus(lastStatus);
  };

  let lastStatus = null;
  const paintStatus = status => {
    const live = status?.agent && status.agent.seconds_ago < LIVE_SECONDS;
    button.classList.toggle("live", Boolean(live));
    button.title = live ? `${status.agent.client} is connected` : "Connect a local agent (MCP)";
    const row = dialog.querySelector(".agent-status");
    if (!row) return;
    row.classList.toggle("live", Boolean(live));
    const ago = s => (s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`);
    row.querySelector("span").textContent = !status
      ? "Can't reach the MixLab server."
      : live ? `${status.agent.client} connected · last active ${ago(status.agent.seconds_ago)}`
      : status.agent ? `${status.agent.client} was connected ${ago(status.agent.seconds_ago)}. Restart the agent to reconnect.`
      : "No agent connected yet. Follow the steps below.";
  };

  const poll = async () => {
    try { lastStatus = await (await fetch("/api/agent/status")).json(); } catch { lastStatus = null; }
    paintStatus(lastStatus);
  };

  // Shown when the page can't get its setup, e.g. the MixLab server predates this panel.
  const renderError = () => {
    dialog.innerHTML = `
      <form method="dialog" class="agent-card">
        <header class="agent-head">
          <span class="agent-mark">${svg(PLUG)}</span>
          <div><h2 id="agent-dialog-title">Connect your agent</h2>
            <p>This MixLab server is older than the page, so it can't give the setup commands yet. Stop it and start it again, then reload this page:</p></div>
          <button class="agent-close" value="close" aria-label="Close">×</button>
        </header>
        <div class="agent-code"><pre>uv run mixlab ui</pre><button type="button" class="agent-copy" data-copy="uv run mixlab ui" aria-label="Copy">${svg(COPY)}<span>Copy</span></button></div>
      </form>`;
  };

  const open = async () => {
    if (!setup) {
      try {
        const response = await fetch("/api/agent/setup");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        setup = await response.json();
      } catch {
        renderError();
        dialog.showModal();
        return;
      }
    }
    render();
    dialog.showModal();
    poll();
    clearInterval(timer);
    timer = setInterval(poll, 2000);
  };

  dialog.addEventListener("close", () => { clearInterval(timer); timer = setInterval(poll, 20000); button.focus(); });
  dialog.addEventListener("click", async event => {
    if (event.target === dialog) return dialog.close(); // backdrop
    const tabButton = event.target.closest("[data-tab]");
    if (tabButton) { tab = tabButton.dataset.tab; render(); dialog.querySelector(`[data-tab="${tab}"]`).focus(); return; }
    const copy = event.target.closest(".agent-copy");
    if (!copy) return;
    try { await navigator.clipboard.writeText(copy.dataset.copy); } catch { return; }
    copy.classList.add("copied");
    copy.querySelector("svg").outerHTML = svg(CHECK);
    const label = copy.querySelector("span");
    if (label) label.textContent = "Copied";
    setTimeout(() => {
      copy.classList.remove("copied");
      copy.querySelector("svg").outerHTML = svg(COPY);
      if (label) label.textContent = "Copy";
    }, 1400);
  });

  button.innerHTML = `${svg(PLUG)}<span>Agent</span><i class="agent-dot" aria-hidden="true"></i>`;
  button.addEventListener("click", open);
  poll();
  timer = setInterval(poll, 20000);
  return { open, dialog };
}
