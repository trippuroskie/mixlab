// End-to-end check of Mix mode in headless Chrome. Starts its own server on a spare port.
// Run from the repo root: deno run -A tests/mix_test.js [--shot out.png]
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8793, DBG = 9341;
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

  // Switch to Mix with the header toggle.
  await evaluate(`document.querySelector('[data-view="mix"]').click(); return 1`);
  const shown = await evaluate(`const a = document.querySelector("stem-mixer-app"); return { mixing: a.classList.contains("mixing"), studioHidden: a.querySelector(".studio-view").hidden, mixHidden: a.querySelector("stem-mix-view").hidden, hash: location.hash, deckButtons: [...document.querySelectorAll(".deck-load")].filter(e => e.offsetParent).length }`);
  check("header toggle shows Mix and hides Studio", shown.mixing && shown.studioHidden && !shown.mixHidden && shown.hash === "#mix" && shown.deckButtons > 1, shown);

  // Two single tracks with a beat grid, loaded with the A / B buttons.
  const ids = await evaluate(`const p = (await (await fetch("/api/projects")).json()).projects.filter(x => x.kind === "single" && x.downbeat != null); return [p[0].id, p[1].id]`);
  await evaluate(`document.querySelector('.library-row[data-project="${ids[0]}"] [data-deck="0"]').click(); document.querySelector('.library-row[data-project="${ids[1]}"] [data-deck="1"]').click(); return 1`);
  const loaded = await waitFor(`const v = document.querySelector("stem-mix-view"); return v.decks.length === 2 && v.decks.every(d => d.track)`, 120000);
  const info = await evaluate(`const v = document.querySelector("stem-mix-view"); return v.decks.map(d => ({ id: d.track?.id, bpm: d.track && +d.track.bpm.toFixed(3), downbeat: d.track && +d.track.downbeat.toFixed(3), stems: d.track?.roles, title: document.querySelector('.mx-deck[data-deck="' + d.i + '"] .mx-title strong').textContent }))`);
  check("A and B buttons load a project onto each deck with stems and a beat grid", loaded && info[0].id === ids[0] && info[1].id === ids[1] && info.every(d => d.bpm > 40 && d.stems.filter(Boolean).length >= 3), info);
  const marked = await evaluate(`return [...document.querySelectorAll(".deck-load button.selected")].map(b => b.closest(".library-row").dataset.project + ":" + b.dataset.deck)`);
  check("library marks which deck each song is on", marked.includes(`${ids[0]}:0`) && marked.includes(`${ids[1]}:1`), marked);

  // Play A, then sync B to it and play B: bars should line up.
  const peak = i => `const m = document.querySelector("stem-mix-view").engine.channels[${i}].meter; let pk = 0; for (let k = 0; k < 15; k++) { const b = new Float32Array(m.fftSize); m.getFloatTimeDomainData(b); for (const v of b) pk = Math.max(pk, Math.abs(v)); await new Promise(r => setTimeout(r, 30)); } return pk`;
  await evaluate(`const v = document.querySelector("stem-mix-view"); v.decks[0].seek(40); v.decks[1].seek(30); document.querySelector('.mx-deck[data-deck="0"] .mx-play').click(); return 1`);
  await sleep(1200);
  const playingA = await evaluate(peak(0));
  check("deck A plays through its channel", playingA > 0.02, { peak: playingA });
  await evaluate(`document.querySelector(".mx-autosync").click(); document.querySelector('.mx-deck[data-deck="1"] .mx-play').click(); return 1`);
  await sleep(3000);
  // Sample the phase error for a few seconds: it should stay tight without jumping.
  const syncProbe = `const [a, b] = document.querySelector("stem-mix-view").decks; const errs = []; const j0 = b.syncJumps; for (let k = 0; k < 20; k++) { errs.push(b.phaseError(a) * b.beatSec * 1000); await new Promise(r => setTimeout(r, 150)); } return { bSync: b.sync, aSync: a.sync, aBpm: +a.bpm.toFixed(2), bBpm: +b.bpm.toFixed(2), factor: b.tempoFactor(a), maxErrMs: Math.round(Math.max(...errs.map(Math.abs))), jumps: b.syncJumps - j0, playing: [a.playing, b.playing] }`;
  const sync = await evaluate(syncProbe);
  const syncShown = await evaluate(`return ["0", "1"].map(i => document.querySelector('.mx-deck[data-deck="' + i + '"] .mx-sync').classList.contains("selected"))`);
  check("only deck B's Sync button shows as on", !syncShown[0] && syncShown[1], syncShown);
  check("auto sync matches B's tempo to A and holds the beat within 15 ms without jumping", sync.bSync && sync.playing.every(Boolean) && Math.abs(sync.aBpm - sync.bBpm * sync.factor) < 0.1 && sync.maxErrMs <= 15 && sync.jumps === 0, sync);

  // A short loop on the leader used to make the follower jump every second.
  for (const beats of [2, 1]) {
    await evaluate(`document.querySelector('.mx-deck[data-deck="0"] [data-loop="${beats}"]').click(); return 1`);
    await sleep(1500);
    const looped = await evaluate(syncProbe);
    check(`a ${beats}-beat loop on the leader keeps the follower on the beat without repeated jumps`, looped.bSync && looped.maxErrMs <= 20 && looped.jumps <= 1, looped);
    await evaluate(`document.querySelector('.mx-deck[data-deck="0"] [data-loop="${beats}"]').click(); return 1`);
    await sleep(1200);
  }

  // Sync pressed on the playing deck while the other waits: the waiting deck follows.
  await evaluate(`const v = document.querySelector("stem-mix-view"); v.decks[1].pause(); v.decks[1].toggleSync(); return 1`);
  await evaluate(`document.querySelector('.mx-deck[data-deck="0"] .mx-sync').click(); return 1`);
  const press = await evaluate(`const [a, b] = document.querySelector("stem-mix-view").decks; return { aSync: a.sync, bSync: b.sync, aTempo: +a.tempoPct.toFixed(3) }`);
  check("Sync on the playing deck makes the waiting deck follow and leaves the playing tempo alone", !press.aSync && press.bSync && press.aTempo === 0, press);
  await evaluate(`document.querySelector('.mx-deck[data-deck="1"] .mx-play').click(); return 1`);
  await sleep(2500);
  const restart = await evaluate(syncProbe);
  check("starting the synced deck lands it on the beat", restart.maxErrMs <= 15, restart);

  // Side panel collapses and comes back.
  await evaluate(`document.querySelector(".panel-toggle").click(); return 1`);
  const collapsed = await evaluate(`const a = document.querySelector("#side-panel"); const ws = document.querySelector(".workspace"); return { hidden: a.hidden, cols: getComputedStyle(ws).gridTemplateColumns.split(" ").length, laneWidth: document.querySelector(".mx-beatview").clientWidth }`);
  await evaluate(`document.querySelector(".panel-toggle").click(); return 1`);
  const reopened = await evaluate(`return { hidden: document.querySelector("#side-panel").hidden, laneWidth: document.querySelector(".mx-beatview").clientWidth }`);
  check("the side panel collapses to give the mix the full width, and reopens", collapsed.hidden && collapsed.cols === 1 && !reopened.hidden && collapsed.laneWidth > reopened.laneWidth + 300, { collapsed, reopened });
  check("the big Mix mode title is gone", await evaluate(`return !document.querySelector(".mix-session") && !/Mix mode/i.test(document.querySelector("stem-mix-view").textContent)`), "");
  if (SHOT) {
    await evaluate(`document.querySelector('.mx-deck[data-deck="1"] [data-hot="0"]').click(); document.querySelector('.mx-deck[data-deck="0"] [data-loop="4"]').click(); return 1`);
    await sleep(400);
    const { data } = (await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).result;
    await Deno.writeFile(SHOT, Uint8Array.from(atob(data), c => c.charCodeAt(0)));
    await evaluate(`document.querySelector('.mx-deck[data-deck="0"] [data-loop="4"]').click(); return 1`);
  }

  // Stem track lanes under the decks.
  const lanes = await evaluate(`const g = document.querySelector('.mx-lane-group[data-deck="1"]'); const c = g.querySelector('.mx-lane[data-stem="3"] canvas'); const px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let lit = 0; for (let k = 3; k < px.length; k += 4) if (px[k] > 0) lit++; return { lanes: document.querySelectorAll(".mx-lane").length, empty: g.classList.contains("empty"), drumsLitPct: Math.round(lit / (px.length / 4) * 100) }`);
  check("each deck gets four stem lanes with a drawn waveform", lanes.lanes === 8 && !lanes.empty && lanes.drumsLitPct > 5, lanes);
  await evaluate(`document.querySelector('.mx-lane-group[data-deck="1"] [data-lsolo="3"]').click(); return 1`);
  const solo = await evaluate(`const v = document.querySelector("stem-mix-view"); const d = v.decks[1]; return { gains: d.stemGains(), deckButtonsOn: [...document.querySelectorAll('.mx-deck[data-deck="1"] [data-stem]')].map(b => b.classList.contains("on")), laneMuted: [...document.querySelectorAll('.mx-lane-group[data-deck="1"] .mx-lane')].map(l => l.classList.contains("muted")) }`);
  check("solo on B's drum lane leaves only drums playing, and the deck buttons follow", solo.gains.join() === "0,0,0,1" && solo.deckButtonsOn.join() === "false,false,false,true" && solo.laneMuted.join() === "true,true,true,false", solo);
  await evaluate(`document.querySelector('.mx-lane-group[data-deck="1"] [data-lsolo="3"]').click(); document.querySelector('.mx-deck[data-deck="1"] [data-stem="0"]').click(); return 1`);
  const mirror = await evaluate(`return document.querySelector('.mx-lane-group[data-deck="1"] [data-lmute="0"]').classList.contains("engaged")`);
  await evaluate(`document.querySelector('.mx-lane-group[data-deck="1"] [data-lmute="0"]').click(); return 1`);
  const back2 = await evaluate(`return document.querySelector('.mx-deck[data-deck="1"] [data-stem="0"]').classList.contains("on")`);
  check("muting on the deck shows on the lane and vice versa", mirror && back2, { laneMuteLit: mirror, deckVocalBackOn: back2 });

  // Stem buttons and crossfader shape what each channel outputs.
  const full = await evaluate(peak(1));
  await evaluate(`document.querySelectorAll('.mx-deck[data-deck="1"] [data-stem]').forEach(b => b.click()); return 1`);
  await sleep(600);
  const muted = await evaluate(peak(1));
  await evaluate(`document.querySelectorAll('.mx-deck[data-deck="1"] [data-stem]').forEach(b => b.click()); return 1`);
  check("muting all four stems on B silences it", full > 0.02 && muted < full * 0.05, { full, muted });
  await evaluate(`const x = document.querySelector(".mx-cross"); x.value = 0; x.dispatchEvent(new Event("input")); return 1`);
  await sleep(500);
  const xf = await evaluate(`const g = document.querySelector("stem-mix-view").engine.channels.map(c => +c.xf.gain.value.toFixed(3)); return g`);
  check("crossfader hard left cuts deck B", xf[0] > 0.9 && xf[1] < 0.01, xf);

  // Back to Studio stops the decks.
  await evaluate(`document.querySelector('[data-view="studio"]').click(); return 1`);
  const back = await evaluate(`const v = document.querySelector("stem-mix-view"); return { studio: !document.querySelector(".studio-view").hidden, decksStopped: v.decks.every(d => !d.playing) }`);
  check("switching back to Studio stops both decks", back.studio && back.decksStopped, back);
  if (SHOT) {
    await sleep(800);
    const { data } = (await send("Page.captureScreenshot", { format: "png" })).result;
    await Deno.writeFile(SHOT.replace(/\.png$/, "-studio.png"), Uint8Array.from(atob(data), c => c.charCodeAt(0)));
  }
  const covers = await evaluate(`const rows = [...document.querySelectorAll(".library-item[data-project]")]; return { rows: rows.length, slots: rows.filter(r => r.querySelector(".cover")).length, imgs: document.querySelectorAll(".library-item .cover img").length, mashupSplit: document.querySelectorAll(".library-item .cover img.second").length }`);
  check("every library song has a cover slot, with YouTube art for songs that have a video", covers.rows > 0 && covers.slots === covers.rows && covers.imgs >= covers.rows && covers.mashupSplit > 0, covers);
  // Library sort: BPM up, BPM down (second click), Key round the Camelot wheel, back to Recent.
  const order = () => evaluate(`return [...document.querySelectorAll(".library-group")].map(h => { const out = []; let n = h.nextElementSibling; while (n && n.classList.contains("library-row")) { const p = document.querySelector("stem-mixer-app")._libraryMeta.get(n.dataset.project); out.push({ bpm: p.bpm, key: n.querySelector(".key-badge")?.textContent ?? null }); n = n.nextElementSibling; } return out; })`);
  const sorted = (xs, f, dir = 1) => xs.filter(x => f(x) != null).every((x, i, a) => i === 0 || (f(x) - f(a[i - 1])) * dir >= 0);
  const wheel = x => (x.key ? parseInt(x.key) * 2 + (x.key.endsWith("B") ? 1 : 0) : null);
  const recent = await order();
  await evaluate(`document.querySelector('[data-sort="bpm"]').click(); return 1`);
  const up = await order();
  await evaluate(`document.querySelector('[data-sort="bpm"]').click(); return 1`);
  const down = await order();
  const label = await evaluate(`return document.querySelector('[data-sort="bpm"]').textContent`);
  await evaluate(`document.querySelector('[data-sort="key"]').click(); return 1`);
  const byKey = await order();
  await evaluate(`document.querySelector('[data-sort="recent"]').click(); return 1`);
  const resorted = await order();
  check("library sorts by BPM (click again reverses), by Camelot key, and back to recent",
    up.every(g => sorted(g, x => x.bpm)) && down.every(g => sorted(g, x => x.bpm, -1)) && label === "BPM ↓" &&
    byKey.every(g => sorted(g, wheel)) && JSON.stringify(resorted) === JSON.stringify(recent),
    { up: up[1]?.map(x => x.bpm), down: down[1]?.map(x => x.bpm), key: byKey[1]?.map(x => x.key), label });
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
