// Sync accuracy, measured from the audio thread: both decks' sample positions are paired at the same
// render block, converted to beats on each song's grid, and compared in milliseconds of audio.
// Every scenario drives the real Sync / Play / Key buttons. Run: deno run -A tests/sync_test.js
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8794, DBG = 9343;
const VERBOSE = Deno.args.includes("-v");

const server = new Deno.Command("uv", { args: ["run", "mixlab", "ui", "--port", String(PORT), "--no-open"], stdout: "null", stderr: "null" }).spawn();
const profile = await Deno.makeTempDir();
const chrome = new Deno.Command(CHROME, {
  args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--window-size=1440,1100", "about:blank"],
  stdout: "null", stderr: "null",
}).spawn();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, info) => results.push(`${ok ? "PASS" : "FAIL"} ${name}${info != null ? " — " + JSON.stringify(info) : ""}`);

// Probe installed in the page: records the paired true positions every render block.
const PROBE = `
const v = document.querySelector("stem-mix-view");
window.__probe = { last: [null, null], samples: [] };
v.decks.forEach((d, i) => {
  const port = d.ch.node.port, orig = port.onmessage;
  port.onmessage = ev => {
    orig(ev);
    const m = ev.data;
    if (m.type !== "pos") return;
    const p = window.__probe;
    p.last[i] = m;
    const o = p.last[1 - i];
    if (!o || !window.__rec || m.t - o.t > 0.05) return;
    // the other deck's last report, carried forward to this report's instant at its playing rate
    const od = v.decks[1 - i];
    const oPos = o.pos / d.engine.sr + (o.playing ? (m.t - o.t) * od.rate : 0);
    const [pa, pb] = i === 0 ? [m.pos / d.engine.sr, oPos] : [oPos, m.pos / d.engine.sr];
    const B = v.decks[1];
    p.samples.push({ t: m.t, a: pa, b: pb, pa: (i === 0 ? m : o).playing, pb: (i === 1 ? m : o).playing,
      believed: B.sync ? B.phaseError(v.decks[0]) * B.beatSec / B.rate * 1000 : null, bend: B.syncBend });
  };
});
return 1`;

// Error of B against A in ms of audio, from a sample (what you hear: key lock delays a deck).
const MEASURE = `
const v = document.querySelector("stem-mix-view");
const [A, B] = v.decks;
const { beatPos } = await import("/mix/grid.js");
const SHIFT = 1026 / A.engine.sr; // key-lock shifter delay, seconds of output
const f = B.tempoFactor(A), unit = B.syncUnit(A);
const rows = window.__probe.samples.filter(s => s.pa && s.pb).map(s => {
  // heard position: what is leaving the speaker now (key lock plays its input SHIFT seconds late)
  const ha = s.a - (A.keylock ? SHIFT * A.rate : 0), hb = s.b - (B.keylock ? SHIFT * B.rate : 0);
  const ba = beatPos(A.track.grid, ha) - A.track.grid.bar0, bb = beatPos(B.track.grid, hb) - B.track.grid.bar0;
  let d = (ba * f - bb) / unit; d -= Math.round(d);
  return { t: s.t, ms: d * unit * B.beatSec / B.rate * 1000, believed: s.believed, bend: s.bend };
});
const t0 = rows[0]?.t ?? 0;
const tail = rows.filter(r => r.t - t0 > SETTLE);
const abs = tail.map(r => Math.abs(r.ms)).sort((x, y) => x - y);
const q = p => abs.length ? +abs[Math.min(abs.length - 1, Math.floor(p * abs.length))].toFixed(1) : null;
const first = rows.slice(0, 3).map(r => +r.ms.toFixed(1));
return { n: rows.length, first, median: q(0.5), p95: q(0.95), max: q(1),
  aBpm: +(A.bpm * f).toFixed(2), bBpm: +B.bpm.toFixed(2), factor: f, jumps: B.syncJumps, bTempo: B.tempoPct,
  series: VERBOSE ? rows.filter((_, k) => k % 80 === 0).map(r => [+(r.t - t0).toFixed(1), +r.ms.toFixed(1), r.believed == null ? null : +r.believed.toFixed(1), +r.bend.toFixed(4)]) : undefined };`;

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
  };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expr => {
    const r = await send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
    return r.result.result.value;
  };
  const waitFor = async (expr, ms = 120000) => { for (let t = 0; t < ms; t += 250) { if (await evaluate(expr)) return true; await sleep(250); } return false; };
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#mix` });
  await waitFor(`return !!document.querySelector("stem-mix-view")?.tools && document.querySelectorAll(".library-row").length > 1`);

  const btn = (deck, cls) => evaluate(`document.querySelector('.mx-deck[data-deck="${deck}"] ${cls}').click(); return 1`);
  const call = (name, args) => evaluate(`return await document.querySelector("stem-mix-view").tools.call(${JSON.stringify(name)}, ${JSON.stringify(args)})`);
  const record = async (ms, settle = 3) => {
    await evaluate(`window.__probe.samples = []; window.__rec = true; return 1`);
    await sleep(ms);
    await evaluate(`window.__rec = false; return 1`);
    return evaluate(`const SETTLE = ${settle}, VERBOSE = ${VERBOSE}; ${MEASURE}`);
  };
  let probed = false;
  // Fresh decks: A playing from barA, B cued at barB, both unsynced, key lock off.
  const setup = async (a, b, barA = 17, barB = 1) => {
    await call("pause", { deck: "A" }); await call("pause", { deck: "B" });
    await call("load_track", { deck: "A", project_id: a });
    await call("load_track", { deck: "B", project_id: b });
    if (!probed) { await evaluate(PROBE); probed = true; }
    await evaluate(`const v = document.querySelector("stem-mix-view"); v.decks.forEach(d => { d.sync = false; d.keylock = false; d.post({ type: "keylock", on: false }); d.setTempo(0); d.syncJumps = 0; }); return 1`);
    await call("seek", { deck: "A", bar: barA });
    await call("seek", { deck: "B", bar: barB });
    await call("play", { deck: "A" });
    await sleep(600);
  };
  const ok = r => r.median != null && r.median < 3 && r.p95 < 5 && Math.abs(r.aBpm - r.bBpm) < 0.05;

  const P = {
    boreal: "massane_boreal_125bpm", rez: "arutani_we_don_t_know_rezident_remix_125bpm", antidote: "murmur_tooth_lars_moston_antidote_chris_luno_remix_125bpm",
    soma: "soma_122bpm", far: "far_from_home_130bpm", thinking: "thinking_about_you_133bpm", infinity: "alott_infinity_136bpm",
    zeds: "zeds_dead_jem_cooke_out_of_time_140bpm", shortline: "shortline_thomas_jack_remix_120bpm", trippin: "bunt_mapei_trippin_88bpm",
    nlf: "bunt_r_am_nothing_lasts_forever_128bpm",
  };

  // 1. The usual move: song playing on A, next song cued on B; press B's Sync, then B's Play.
  for (const [a, b] of [["boreal", "rez"], ["antidote", "soma"], ["boreal", "far"], ["far", "thinking"], ["shortline", "infinity"], ["nlf", "boreal"]]) {
    await setup(P[a], P[b]);
    await btn(1, ".mx-sync"); await btn(1, ".mx-play");
    const r = await record(12000);
    check(`cued B (${b}) → Sync, Play locks to playing A (${a})`, ok(r), r);
  }

  // 2. Both already playing, out of phase and at their own tempo: press B's Sync.
  for (const [a, b] of [["boreal", "soma"], ["thinking", "far"]]) {
    await setup(P[a], P[b], 17, 9);
    await call("play", { deck: "B" });
    await evaluate(`document.querySelector("stem-mix-view").decks[1].seek(document.querySelector("stem-mix-view").decks[1].pos + 0.17); return 1`);
    await sleep(800);
    await btn(1, ".mx-sync");
    const r = await record(12000);
    check(`both playing, B (${b}) off by a fraction of a beat → Sync pulls it in (${a})`, ok(r), r);
  }

  // 3. Sync pressed on the playing deck while B waits: B follows A, A's tempo stays put.
  await setup(P.boreal, P.soma);
  await btn(0, ".mx-sync");
  const after = await evaluate(`const [A, B] = document.querySelector("stem-mix-view").decks; return { aSync: A.sync, bSync: B.sync, aTempo: A.tempoPct, bTempo: B.tempoPct }`);
  await btn(1, ".mx-play");
  const r3 = await record(10000);
  check("Sync on the playing deck makes the waiting deck follow; A keeps its tempo", !after.aSync && after.bSync && after.aTempo === 0 && ok(r3), { after, ...r3 });

  // 4. Key lock on one deck only: what you hear must still line up.
  await setup(P.boreal, P.soma);
  await btn(1, ".mx-keylock"); await btn(1, ".mx-sync"); await btn(1, ".mx-play");
  const r4 = await record(12000);
  check("key lock on B only: heard beats still line up", ok(r4), r4);
  await setup(P.boreal, P.soma);
  await btn(0, ".mx-keylock"); await btn(1, ".mx-sync"); await btn(1, ".mx-play");
  const r4b = await record(12000);
  check("key lock on A only: heard beats still line up", ok(r4b), r4b);

  // 5. Half / double time: 88 BPM against a 128 BPM? out of range; use 140 against 69-ish (Barren Gates) style via factor.
  await setup(P.trippin, P.zeds);
  await btn(1, ".mx-sync"); await btn(1, ".mx-play");
  const r5 = await record(12000);
  check("big tempo gap (88 → 136): Sync widens the range and locks", ok(r5), r5);

  // 6. A's tempo moves while B is synced: B follows.
  await setup(P.boreal, P.rez);
  await btn(1, ".mx-sync"); await btn(1, ".mx-play");
  await sleep(1500);
  await call("set_tempo", { deck: "A", percent: 3 });
  const r6 = await record(12000, 4);
  check("A's tempo changes by 3% while B is synced: B follows and stays in phase", ok(r6), r6);

  // 7. Long hold: 40 s on a pair with slight tempo drift in the analysis.
  await setup(P.thinking, P.far);
  await btn(1, ".mx-sync"); await btn(1, ".mx-play");
  const r7 = await record(40000);
  check("40 s hold stays locked with no hard jumps", ok(r7) && r7.jumps === 0, r7);

  check("no page errors", errors.length === 0, errors.slice(0, 5));
  ws.close();
} finally {
  chrome.kill();
  server.kill();
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
console.log(results.join("\n"));
if (results.some(r => r.startsWith("FAIL"))) Deno.exit(1);
