// The higher-level agent tools: suggestions, set order, blend plans, run_plan, wait_until, Up next.
// Run from the repo root: deno run -A tests/agent_test.js
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8795, DBG = 9344;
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
  const state = async () => (await call("get_state"));

  const tracks = (await call("list_tracks")).tracks.filter(t => t.kind === "single" && t.bpm);
  const singles = (await call("list_tracks")).tracks.filter(t => t.kind !== "mashup");
  const pick = ["murmur_tooth_lars_moston_antidote_chris_luno_remix_125bpm", "arutani_we_don_t_know_rezident_remix_125bpm"];
  const ids = pick.every(p => tracks.some(t => t.project_id === p)) ? pick : [tracks[0].project_id, tracks[1].project_id];
  await call("load_track", { deck: "A", project_id: ids[0] });

  // What the agent changes glows; what the user changes does not.
  await call("set_eq", { deck: "A", mid: -0.5, beats: 8 });
  const glowKnob = await evaluate(`return document.querySelector('.mx-knob[data-band="mid"][data-ch="0"]').classList.contains("agent-touch")`);
  await call("set_stems", { deck: "A", mute: { vocals: true } });
  const glowStem = await evaluate(`return document.querySelector('.mx-deck[data-deck="0"] .mx-stem-btn[data-stem="0"]').classList.contains("agent-touch")`);
  await call("set_eq", { deck: "A", mid: 0 });
  await call("set_stems", { deck: "A", mute: { vocals: false } });
  await sleep(1600);
  await evaluate(`document.querySelector('.mx-deck[data-deck="0"] .mx-stem-btn[data-stem="1"]').click(); return 1`);
  const userGlow = await evaluate(`return document.querySelector('.mx-deck[data-deck="0"] .mx-stem-btn[data-stem="1"]').classList.contains("agent-touch")`);
  await evaluate(`document.querySelector('.mx-deck[data-deck="0"] .mx-stem-btn[data-stem="1"]').click(); return 1`);
  const faded = await evaluate(`return document.querySelectorAll(".agent-touch").length`);
  check("controls the agent changes glow, then fade; the user's own clicks don't", glowKnob && glowStem && !userGlow && faded === 0, { glowKnob, glowStem, userGlow, stillLit: faded });

  // Suggestions and set order.
  const sug = await call("suggest_next", { deck: "A", limit: 5 });
  const s0 = sug.suggestions?.[0];
  check("suggest_next ranks songs with key, tempo, style and reason", sug.ok && sug.suggestions.length === 5 && s0.camelot && s0.reason && s0.style &&
    !sug.suggestions.some(s => s.project_id === ids[0]) && sug.suggestions.every((s, k, a) => !k || a[k - 1].score >= s.score), sug.suggestions?.map(s => [s.title, s.score, s.reason]));
  const set = await call("plan_set", {});
  check("plan_set orders every single with a reason per transition", set.ok && set.order.length === singles.length && set.order.slice(1).every(o => o.from_previous?.reason), { total: set.total_score, first: set.order?.slice(0, 4).map(o => [o.camelot, o.bpm]) });

  // Explicit echo and reset.
  await call("echo_out", { deck: "A", stems: "vocals", on: true });
  const e1 = (await state()).decks[0].echo_out;
  await call("echo_out", { deck: "A", stems: "vocals", on: true });
  const e2 = (await state()).decks[0].echo_out;
  await call("set_eq", { deck: "A", low: -1, high: 0.5 });
  await call("set_stems", { deck: "A", mute: { bass: true } });
  await call("reset_deck", { deck: "A" });
  const r = await state();
  check("echo_out on is idempotent and reset_deck returns to neutral", e1 === "vocals" && e2 === "vocals" && r.decks[0].echo_out === null && r.mixer.A.low === 0 && r.mixer.A.high === 0 && r.decks[0].stems.bass.audible, { e1, e2, after: r.decks[0].echo_out, mixer: r.mixer.A });

  // run_plan is atomic: one bad step and nothing is scheduled.
  await call("seek", { deck: "A", bar: 9 });
  await call("play", { deck: "A" });
  await sleep(800);
  const badPlan = await call("run_plan", { steps: [{ tool: "set_filter", args: { deck: "A", value: 0.3, at: "next_bar" } }, { tool: "set_eq", args: { deck: "A", treble: 1 } }] });
  const afterBad = await state();
  const goodPlan = await call("run_plan", { label: "test", steps: [{ tool: "set_filter", args: { deck: "A", value: 0.3, at: "next_bar", clock: "A" } }, { tool: "set_filter", args: { deck: "A", value: 0, at: { in_beats: 8 } } }] });
  const cancel = await call("cancel_scheduled", { plan: goodPlan.plan?.id });
  const clocked = await call("set_filter", { deck: "B", value: 0.2, at: "next_bar", clock: "A" });
  await call("cancel_scheduled", {});
  check("run_plan checks every step first; plans cancel as a unit; clock is echoed", !badPlan.ok && afterBad.scheduled.length === 0 && goodPlan.ok && goodPlan.plan.steps_left === 2 && cancel.cancelled === 2 && clocked.scheduled?.clock === "A",
    { bad: badPlan.error, good: goodPlan.plan, cancel, clock: clocked.scheduled });

  // A whole blend in one call: B loads, preps, and comes in on deck A's grid.
  await evaluate(`const v = document.querySelector("stem-mix-view"); window.__fired = []; v.tools.addEventListener("action", e => { const [a, b] = v.decks, ctx = v.engine.ctx; const lead = b.pendingStart != null ? Math.max(0, b.pendingStart - ctx.currentTime) : 0; window.__fired.push({ text: e.detail, aBeat: a.barBeat + lead * a.rate / a.beatSec, bBass: b.stemAudible(2) }); }); return 1`);
  const blend = await call("blend", { project_id: ids[1], style: "blend", bars: 4, start: "next_bar" });
  const prepped = (await state()).decks[1];
  check("blend loads the free deck, preps it drums-only and synced, and returns a plan", blend.ok && blend.plan?.from === "A" && blend.plan.to === "B" && prepped.project_id === ids[1] &&
    prepped.sync && prepped.stems.drums.audible && !prepped.stems.bass.audible && !prepped.stems.vocals.audible && prepped.bar === 1, { plan: blend.plan, fit: blend.fit, error: blend.error, B: { bar: prepped.bar, sync: prepped.sync } });
  const waited = await call("wait_until", { plan: blend.plan?.id, timeout_sec: 40 });
  const fired = await evaluate(`return window.__fired`);
  const start = fired.find(f => f.text.startsWith("Deck B drums in"));
  const swap = fired.find(f => f.text.startsWith("Bass swap"));
  const S = (blend.plan.start_bar - 1) * 4;
  const after = await state();
  check("the blend runs on the beat: drums at the start bar, bass swap half way, A stops and resets", waited.reached && start && Math.abs(start.aBeat - S) < 0.06 && swap && Math.abs(swap.aBeat - (S + 8)) < 0.06 &&
    !after.decks[0].playing && after.decks[1].playing && after.decks[1].stems.bass.audible && after.decks[1].stems.vocals.audible && after.mixer.A.volume === 1 && after.decks[0].echo_out === null,
    { why: waited.why, start: start?.aBeat, swap: swap?.aBeat, S, A: after.decks[0].playing, B: after.decks[1].stems });

  // Not enough song left: refused up front.
  const end = await call("seek", { deck: "B", seconds: Math.max(0, after.decks[1].position_sec + after.decks[1].remaining_sec - 12) });
  await sleep(300);
  const tooLate = await call("blend", { project_id: ids[0], style: "blend", bars: 16 });
  check("a blend that cannot fit before the song ends is refused", end.ok && !tooLate.ok && /Not enough/.test(tooLate.error), tooLate.error);

  // The Up next card: shown by an agent, answered by the user, read with wait_until.
  await call("seek", { deck: "B", bar: 9 });
  const shown = await call("show_up_next", { project_id: ids[0], reason: "Back to where we started" });
  await sleep(400);
  const card = await evaluate(`const c = document.querySelector(".mx-upnext"); const r = c.getBoundingClientRect(); return { hidden: c.hidden, title: c.querySelector(".mx-upnext-title").textContent, key: c.querySelector(".mx-upnext-key").textContent, right: innerWidth - r.right, bottom: innerHeight - r.bottom, time: c.querySelector(".mx-upnext-time").textContent }`);
  check("show_up_next puts a card in the bottom right with a countdown", shown.ok && !card.hidden && card.title && card.key && card.right < 40 && card.bottom < 40 && /ends in/.test(card.time), card);
  const answer = call("wait_until", { up_next_response: true, timeout_sec: 10 });
  await sleep(300);
  await evaluate(`document.querySelector(".mx-upnext-load").click(); return 1`);
  const ans = await answer;
  await waitFor(`return document.querySelector("stem-mix-view").decks[0].track?.id === ${JSON.stringify(ids[0])}`, 20000);
  check("the user's choice on the card reaches the agent (Load loads the free deck)", ans.reached && ans.up_next?.response === "load" && (await state()).up_next === null, ans);

  // auto_mix schedules a blend at the mix-out point; dismissing cancels it.
  const auto = await call("show_up_next", { project_id: ids[0], auto_mix: true, style: "fade", bars: 8 });
  const edited = await call("edit_transition", { plan: auto.plan?.id, style: "blend", bars: 4 });
  const editor = await evaluate(`await new Promise(r => setTimeout(r, 300)); const e = document.querySelector(".mx-xedit"); return { hidden: e.hidden, style: e.querySelector(".mx-xedit-style").value, bars: e.querySelector(".mx-xedit-bars").value }`);
  const planObj = await evaluate(`const t = document.querySelector("stem-mix-view").tools; const p = t.plans.find(x => x.status === "scheduled"); return { curves: Object.keys(p?.curves?.inc || {}), upNextPlan: t.upNext?.plan, id: p?.id }`);
  check("edit_transition replaces the plan; the editor and curves follow it", edited.ok && edited.plan.style === "blend" && edited.plan.id !== auto.plan.id && planObj.id === edited.plan.id && planObj.upNextPlan === edited.plan.id &&
    planObj.curves.includes("drums") && !editor.hidden && editor.style === "blend" && editor.bars === "4", { edited: edited.plan ?? edited.error, editor, planObj });
  const autoState = await state();
  await evaluate(`document.querySelector(".mx-upnext-close").click(); return 1`);
  const dismissed = await state();
  check("auto_mix schedules the blend at mix_out and dismissing cancels it", auto.ok && auto.plan?.status === "scheduled" && autoState.up_next?.plan === edited.plan?.id && dismissed.up_next === null && dismissed.scheduled.length === 0,
    { plan: auto.plan, error: auto.error, left: dismissed.scheduled });

  // Near the end of a lone playing song, the page suggests the next one by itself.
  const b = (await state()).decks[1];
  await call("seek", { deck: "B", seconds: b.position_sec + b.remaining_sec - 80 });
  await evaluate(`document.querySelector("stem-mix-view").tools._dismissed.clear(); return 1`);
  const auto2 = await waitFor(`return !document.querySelector(".mx-upnext").hidden`, 5000);
  const s2 = await state();
  check("a local suggestion appears with under 90 s left", auto2 && s2.up_next?.project_id && s2.up_next.project_id !== s2.decks[1].project_id, s2.up_next);
  await call("hide_up_next");
  if (SHOT) { await call("show_up_next", { project_id: ids[0], reason: "Same key, +0% tempo: keeps the groove" }); await sleep(400); const shot = await send("Page.captureScreenshot", { format: "png" }); await Deno.writeFile(SHOT, Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0))); }

  // Saved transitions: the last finished blend can be saved, and blend replays a saved pair.
  const lastBlend = (await state()).last_blend;
  const savedLast = await call("save_transition", {});
  const listed = await call("list_transitions");
  check("save_transition saves the last finished blend", lastBlend?.style === "blend" && savedLast.ok && savedLast.transition.from === ids[0] && savedLast.transition.to === ids[1] &&
    savedLast.transition.bars === 4 && listed.transitions.some(t => t.from === ids[0] && t.to === ids[1]), { lastBlend, saved: savedLast.transition ?? savedLast.error });
  await call("seek", { deck: "B", bar: 17 });
  const pair = await call("save_transition", { from_project: ids[1], to_project: ids[0], style: "melt", bars: 8, start_bar: 41, mix_in_bar: 5 });
  const replay = await call("blend", {});
  check("blend replays the saved transition for the pair", pair.ok && replay.ok && replay.used_saved && replay.plan.style === "melt" && replay.plan.start_bar === 41 && replay.mix_in_bar === 5,
    { used: replay.used_saved, plan: replay.plan, error: replay.error });
  await call("cancel_scheduled", {});
  await call("delete_transition", { from_project: ids[0], to_project: ids[1] });
  await call("delete_transition", { from_project: ids[1], to_project: ids[0] });
  const leftover = (await call("list_transitions")).transitions.filter(t => ids.includes(t.from) && ids.includes(t.to));
  check("delete_transition forgets pairs", leftover.length === 0, leftover);

  // Auto DJ: takes the queued song near the end of the playing one and schedules the mix itself.
  const nextId = singles.find(t => !ids.includes(t.project_id) && t.bpm)?.project_id;
  const q = await call("queue", { set: [nextId] });
  const qb = await evaluate(`return document.querySelector('.library-row[data-project="${nextId}"] .queue-add')?.textContent`);
  const bNow = (await state()).decks[1];
  await call("seek", { deck: "B", seconds: bNow.position_sec + bNow.remaining_sec - 95 });
  const dj = await call("auto_dj", { on: true });
  const armed = await waitFor(`const t = document.querySelector("stem-mix-view").tools; return t.upNext?.plan && t.plans.some(p => p.status === "scheduled")`, 15000);
  const djState = await state();
  const cardLabel = await evaluate(`return document.querySelector(".mx-upnext-label").textContent`);
  check("Auto DJ picks the queued song near the end and schedules the blend", q.ok && qb === "1" && dj.ok && armed && djState.up_next?.project_id === nextId && djState.plans.some(p => p.status === "scheduled" && p.to === "A") && djState.auto_dj.queue.length === 0 && /Auto DJ/.test(cardLabel),
    { queueBadge: qb, up_next: djState.up_next, plans: djState.plans, error: dj.error });
  const off = await call("auto_dj", { on: false });
  const offState = await state();
  check("turning Auto DJ off cancels its pending mix", off.ok && !offState.auto_dj.on && offState.up_next === null && !offState.plans.some(p => p.status === "scheduled"), { plans: offState.plans });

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
