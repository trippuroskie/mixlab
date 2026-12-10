// End-to-end: run `mixlab mcp` as an agent would (JSON-RPC over stdio), open the page in
// headless Chrome, and mix through MCP tool calls relayed by the browser bridge.
// Run from the repo root: deno run -A tests/mcp_test.js
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8797, DBG = 9343;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, info) => results.push(`${ok ? "PASS" : "FAIL"} ${name}${info != null ? " — " + JSON.stringify(info) : ""}`);

// ---- MCP client over the child's stdio ----
const mcp = new Deno.Command("uv", { args: ["run", "mixlab", "mcp", "--port", String(PORT)], stdin: "piped", stdout: "piped", stderr: "null" }).spawn();
const writer = mcp.stdin.getWriter();
const waiting = new Map();
let nextId = 1;
(async () => {
  let buf = "";
  for await (const chunk of mcp.stdout.pipeThrough(new TextDecoderStream())) {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  }
})();
const rpc = (method, params) => new Promise(resolve => {
  const id = nextId++;
  waiting.set(id, resolve);
  writer.write(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
});
const tool = async (name, args = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  if (r.error) return { ok: false, error: r.error.message };
  return JSON.parse(r.result.content[0].text);
};

let chrome, profile;
try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  writer.write(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"));
  const listed = (await rpc("tools/list", {})).result.tools;
  const names = listed.map(t => t.name);
  check("initialize and tools/list offer the mixer and library tools", init.result.serverInfo.name === "mixlab" && init.result.instructions.includes("next_bar") &&
    ["open_mixer", "extract_song", "spotify_recent_likes", "get_state", "play", "set_eq", "set_crossfader"].every(n => names.includes(n)) && listed.every(t => t.inputSchema?.type === "object"), names);

  const before = await tool("get_state");
  check("mixer tools explain how to open the page when none is open", !before.ok && /open_mixer/.test(before.error), before.error);

  // Open the app (in Studio) in headless Chrome, as the user's browser would be.
  profile = await Deno.makeTempDir();
  chrome = new Deno.Command(CHROME, {
    args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--window-size=1440,1100", `http://127.0.0.1:${PORT}/`],
    stdout: "null", stderr: "null",
  }).spawn();
  let status;
  for (let i = 0; i < 60; i++) { status = await tool("mixer_status"); if (status.mixers_open) break; await sleep(250); }
  check("the open page connects to the bridge", status.mixers_open === 1, status);
  const setup = await (await fetch(`http://127.0.0.1:${PORT}/api/agent/setup`)).json();
  check("the Connect panel gets this checkout's command, the agent's name and the tool list",
    status.agent?.client === "test" && setup.command === "uv" && setup.args.includes("--directory") && setup.args.includes(String(PORT)) &&
    setup.tools.length === names.length, { agent: status.agent, args: setup.args, tools: setup.tools.length, listed: names.length });

  // Mix through MCP.
  const tracks = (await tool("list_tracks")).tracks.filter(t => t.kind === "single" && t.bpm);
  const pick = ["murmur_tooth_lars_moston_antidote_chris_luno_remix_125bpm", "arutani_we_don_t_know_rezident_remix_125bpm"];
  const ids = pick.every(p => tracks.some(t => t.project_id === p)) ? pick : [tracks[0].project_id, tracks[1].project_id];
  const la = await tool("load_track", { deck: "A", project_id: ids[0] });
  const lb = await tool("load_track", { deck: "B", project_id: ids[1] });
  await tool("seek", { deck: "A", bar: 9 });
  await tool("play", { deck: "A" });
  await sleep(1000);
  await tool("sync", { deck: "B", on: true });
  const sched = await tool("play", { deck: "B", at: "next_bar" });
  await sleep(2500);
  const st = await tool("get_state");
  check("an agent loads, syncs and starts both decks on the bar over MCP", la.ok && lb.ok && sched.scheduled && st.decks.every(d => d.playing) && Math.abs(st.decks[1].sync_error_ms) <= 15,
    { A: st.decks[0].title, B: st.decks[1].title, fires_at: sched.scheduled?.fires_at, sync_error_ms: st.decks[1].sync_error_ms });

  // Background tab: animation frames stop; the worker clock must keep sync and schedules going.
  const targets = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => (ws.onopen = r));
  let cid = 0; const cdp = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); cdp.get(m.id)?.(m); };
  const evaluate = expr => new Promise(r => { const i = ++cid; cdp.set(i, m => r(m.result?.result?.value)); ws.send(JSON.stringify({ id: i, method: "Runtime.evaluate", params: { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true } })); });
  await evaluate(`const v = document.querySelector("stem-mix-view"); window.requestAnimationFrame = () => 0; cancelAnimationFrame(v._frame); return 1`);
  const bgFade = await tool("set_crossfader", { value: 0.8, beats: 2, at: "next_bar" });
  await sleep(3500);
  const bg = await tool("get_state");
  check("with animation frames stopped (hidden tab), scheduled fades still run and sync holds", bgFade.scheduled && bg.mixer.crossfader === 0.8 && Math.abs(bg.decks[1].sync_error_ms) <= 15,
    { crossfader: bg.mixer.crossfader, sync_error_ms: bg.decks[1].sync_error_ms });

  // The exported schemas the MCP server serves must match the live registry.
  const agentUi = await evaluate(`const b = document.querySelector(".agent-btn"); for (let i = 0; i < 40 && !b.classList.contains("live"); i++) await new Promise(r => setTimeout(r, 250)); b.click(); await new Promise(r => setTimeout(r, 600)); const d = document.querySelector(".agent-dialog"); const out = { live: b.classList.contains("live"), open: d.open, status: d.querySelector(".agent-status span").textContent, code: d.querySelector(".agent-code pre").textContent }; d.close(); return out`);
  check("the header Agent button shows the connected agent and opens setup with a ready command", agentUi.live && agentUi.open && /^test connected/.test(agentUi.status) && agentUi.code.startsWith("claude mcp add mixlab -- uv --directory"), agentUi);
  const live = await evaluate(`return JSON.stringify(document.querySelector("stem-mix-view").tools.list())`);
  const file = JSON.stringify(JSON.parse(await Deno.readTextFile("web/mix/tools.schema.json")));
  check("web/mix/tools.schema.json matches the tools in the page", live === file, live === file ? null : "run: node tests/export_tool_schemas.mjs");

  const unknown = await rpc("tools/call", { name: "nope", arguments: {} });
  const badArgs = await tool("set_volume", { deck: "A", value: 5 });
  check("unknown tools and bad arguments fail cleanly", unknown.error && !badArgs.ok && /≤ 1/.test(badArgs.error), { unknown: unknown.error?.message, badArgs: badArgs.error });
  await tool("pause", { deck: "A" });
  await tool("pause", { deck: "B" });
  ws.close();
} catch (err) {
  results.push(`FAIL test crashed — ${err.stack || err.message}`);
} finally {
  chrome?.kill();
  try { writer.close(); } catch { /* closed */ }
  mcp.kill();
  if (profile) await Deno.remove(profile, { recursive: true }).catch(() => {});
}
console.log(results.join("\n"));
if (results.some(r => r.startsWith("FAIL"))) Deno.exit(1);
Deno.exit(0);
