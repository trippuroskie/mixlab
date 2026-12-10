// Drives Mix mode only through the agent tool registry (web/mix/tools.js), as an agent would.
// Run from the repo root: deno run -A tests/tools_test.js
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8794, DBG = 9342;
const shotArg = Deno.args.indexOf("--shot");
const SHOT = shotArg >= 0 ? Deno.args[shotArg + 1] : null;

const server = new Deno.Command("uv", { args: ["run", "mixlab", "ui", "--port", String(PORT), "--no-open"], stdout: "null", stderr: "null" }).spawn();
const profile = await Deno.makeTempDir();
const chrome = new Deno.Command(CHROME, {
  args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--window-size=1440,1100", "about:blank"],
  stdout: "null", stderr: "null",
}).spawn();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, info) => results.push(`${ok ? "PASS" : "FAIL"} ${name}${info != null ? " — " + JSON.stringify(info) : ""}`);

try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/projects`)).ok) break; } catch { /* starting */ } await sleep(500); }
  let targets;
  for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json(); if (targets.length) break; } catch { /* starting */ } await sleep(200); }
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => (ws.onopen = r));
  let id = 0;
  const pending = new Map(), errors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map(a => a.value || a.description).join(" "));
  };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expr => {
    const r = await send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
    return r.result.result.value;
  };
  const waitFor = async (expr, ms = 60000) => {
    for (let t = 0; t < ms; t += 250) { if (await evaluate(expr)) return true; await sleep(250); }
    return false;
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await waitFor(`return document.querySelectorAll(".library-row").length > 1`);

  const call = (name, args = {}) => evaluate(`return await document.querySelector("stem-mix-view").tools.call(${JSON.stringify(name)}, ${JSON.stringify(args)})`);

  // The registry describes itself.
  const listed = await evaluate(`return document.querySelector("stem-mix-view").tools.list()`);
  check("every tool has a name, description and object schema", listed.length >= 15 && listed.every(t => t.name && t.description.length > 20 && t.inputSchema.type === "object"), listed.map(t => t.name));
  const bad = await Promise.all([call("set_crossfader", { value: 2 }), call("play", {}), call("play", { deck: "C" }), call("nope"), call("set_eq", { deck: "A", treble: 1 })]);
  check("bad arguments come back as clear errors, not crashes", bad.every(r => !r.ok && r.error), bad.map(r => r.error));

  // Load two songs from Studio: the app switches itself to Mix.
  const tracks = (await call("list_tracks")).tracks.filter(t => t.kind === "single" && t.bpm);
  const pick = ["murmur_tooth_lars_moston_antidote_chris_luno_remix_125bpm", "arutani_we_don_t_know_rezident_remix_125bpm"];
  const ids = pick.every(p => tracks.some(t => t.project_id === p)) ? pick : [tracks[0].project_id, tracks[1].project_id];
  const la = await call("load_track", { deck: "A", project_id: ids[0] });
  const lb = await call("load_track", { deck: "B", project_id: ids[1] });
  const mixing = await evaluate(`return document.querySelector("stem-mixer-app").classList.contains("mixing")`);
  check("load_track loads both decks and brings up Mix mode", la.ok && lb.ok && mixing && la.deck.title && lb.deck.bpm > 40, { A: la.deck?.title, B: lb.deck?.title, mixing });

  // Start A, then have B come in on the next bar, synced, drums only.
  await call("seek", { deck: "A", bar: 9 });
  await call("play", { deck: "A" });
  await sleep(1200);
  await evaluate(`const v = document.querySelector("stem-mix-view"); window.__fired = []; v.tools.addEventListener("action", e => window.__fired.push({ text: e.detail, aBeat: v.decks[0].barBeat })); return 1`);
  const sync = await call("sync", { deck: "B", on: true });
  const stems = await call("set_stems", { deck: "B", mute: { vocals: true, melody: true, bass: true, drums: false } });
  const sched = await call("play", { deck: "B", at: "next_bar" });
  check("play at next_bar is scheduled on deck A's grid", sync.ok && sync.B_sync && stems.ok && sched.ok && sched.scheduled?.fires_at?.startsWith("deck A bar"), { sync, sched });
  await sleep(2600);
  const fired = await evaluate(`return window.__fired`);
  const start = fired.find(f => f.text.startsWith("Play deck B"));
  const offBeats = start ? Math.abs(start.aBeat - Math.round(start.aBeat / 4) * 4) : null;
  const st = await call("get_state");
  const B = st.decks[1];
  check("deck B starts on beat 1 of the bar (within 25 ms)", start && offBeats * 0.48 * 1000 <= 25 && B.playing, { aBeatAtStart: start?.aBeat, offMs: offBeats != null ? Math.round(offBeats * 480) : null });
  check("get_state reports position, sync, sections and stems", B.bar > 0 && B.beat_in_bar >= 1 && B.sync && Math.abs(B.sync_error_ms) <= 15 && B.stems.drums.audible && !B.stems.vocals.audible && st.decks[0].sections.length > 0 && st.mixer.crossfader === 0.5, { A: { bar: st.decks[0].bar, section: st.decks[0].section, next: st.decks[0].next_section }, B: { bar: B.bar, sync_error_ms: B.sync_error_ms, stems: B.stems } });

  // A fade runs in the browser over N beats.
  const fade = await call("set_crossfader", { value: 1, beats: 4 });
  await sleep(950);
  const mid = (await call("get_state")).mixer.crossfader;
  await sleep(1400);
  const end = (await call("get_state")).mixer.crossfader;
  check("a 4-beat crossfade moves smoothly and finishes in about 4 beats", fade.ok && mid > 0.6 && mid < 0.9 && end === 1, { mid, end });
  await call("set_crossfader", { value: 0.5 });

  // EQ fade on a phrase, then a person grabs the knob: the agent lets go.
  await call("set_eq", { deck: "A", low: -1, beats: 16 });
  await sleep(500);
  await evaluate(`document.querySelector('.mx-knob[data-band="lo"][data-ch="0"]').focus(); return 1`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await sleep(300);
  const afterTouch = await call("get_state");
  const low1 = afterTouch.mixer.A.low;
  await sleep(600);
  const low2 = (await call("get_state")).mixer.A.low;
  check("touching a knob by hand stops the agent's fade on it", afterTouch.fading.length === 0 && low1 === low2 && low1 > -1, { fading: afterTouch.fading, low1, low2 });
  await call("set_eq", { deck: "A", low: 0 });

  // Loops and seeks on the grid, scheduled actions can be cancelled, past bars are refused.
  const loop = await call("set_loop", { deck: "A", beats: 4, at: "next_bar" });
  await sleep(2300);
  const looped = (await call("get_state")).decks[0].loop;
  await call("set_loop", { deck: "A", beats: 0 });
  check("set_loop at next_bar loops 4 beats starting on a bar", loop.ok && loop.scheduled && looped?.beats === 4 && `deck A bar ${looped.start_bar} beat 1` === loop.scheduled.fires_at, { loop, looped });
  const far = await call("set_filter", { deck: "B", value: 0.5, at: { in_beats: 64 } });
  const cancelled = await call("cancel_scheduled", { id: far.scheduled.id });
  const past = await call("seek", { deck: "B", bar: 1, at: { bar: 1 } });
  check("scheduled actions can be cancelled and past bars are refused", cancelled.cancelled === 1 && !past.ok && /already passed/.test(past.error), { cancelled, past: past.error });
  const sec = st.decks[1].sections.find(s => s.bar > 4);
  const seek = sec ? await call("seek", { deck: "B", section: sec.label, from_bar: sec.bar }) : { ok: false };
  await sleep(300);
  const nowB = (await call("get_state")).decks[1];
  check("seek by section name lands on that section", seek.ok && nowB.section?.label === sec.label, { wanted: sec, got: nowB.section });

  await call("pause", { deck: "A" });
  await call("pause", { deck: "B" });
  check("no page errors", errors.length === 0, errors.slice(0, 5));
  ws.close();
} catch (err) {
  results.push(`FAIL test crashed — ${err.message}`);
} finally {
  chrome.kill();
  server.kill();
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
console.log(results.join("\n"));
if (results.some(r => r.startsWith("FAIL"))) Deno.exit(1);
