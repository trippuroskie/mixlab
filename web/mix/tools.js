// Agent tool registry for Mix mode: every deck and mixer control as a named tool with a JSON
// schema, so the same definitions can be offered over MCP (local server bridge) or WebMCP.
//
// Timing rule: models are far slower than a beat, so tools never rely on when they are called.
// Any action can take `at` ("now", "next_beat", "next_bar", "next_phrase", {bar}, {in_beats})
// and fires on the beat grid of the deck that is playing. Ramps (`beats`) run here, frame by
// frame, so a single call makes a smooth fade. Everything goes through the same controls a
// person uses, so the UI always shows what the agent did, and touching a control by hand
// cancels any ramp the agent has running on it.
import { FX_TYPES, FX_BEATS } from "./engine.js";
import { HOT_CUES, LOOP_SIZES } from "./deck.js";
import { timeAt, beatPos } from "./grid.js";
import { suggest, scorePair, orderSet, camelot } from "./suggest.js";
import { UpNextCard } from "./up-next.js";

const DECKS = ["A", "B"];
const STEM_NAMES = ["vocals", "melody", "bass", "drums"];
const PHRASE_BEATS = 32; // 8 bars
const FIRE_EARLY_MS = 8; // half a 60 Hz frame, so quantised actions land on the beat on average

const deckProp = { type: "string", enum: DECKS, description: "Deck A or B" };
const atProp = {
  description:
    'When to act, on the beat grid of the playing deck: "now" (default), "next_beat", "next_bar", ' +
    '"next_phrase" (next 8-bar boundary), {"bar": N} (bar number as shown on the waveform), or {"in_beats": N}.',
  oneOf: [
    { type: "string", enum: ["now", "next_beat", "next_bar", "next_phrase"] },
    { type: "object", properties: { bar: { type: "integer", minimum: 1 } }, required: ["bar"] },
    { type: "object", properties: { in_beats: { type: "number", minimum: 0 } }, required: ["in_beats"] },
  ],
};
const clockProp = { type: "string", enum: DECKS, description: "Which deck's beat grid times `at` (default: this deck if playing, else the playing deck). Must be playing." };
const STYLES = ["auto", "blend", "fade", "rise", "melt", "slam"];
const STYLE_HELP =
  'Transition style: "blend" = stem swap (drums in, then bass swap at half way, then melody, then vocals as the old vocals echo out); ' +
  '"fade" = volume crossfade; "rise" = high-pass build on the old track, the new one drops in at the end; ' +
  '"melt" = low-pass the old track while the new one fades up; "slam" = hard cut on the beat with an echo tail; ' +
  '"auto" = pick from key and tempo fit.';
const rampProp = { type: "number", minimum: 0, maximum: 256, description: "Fade to the new value over this many beats (0 = instant)" };
const knobProp = (what) => ({ type: "number", minimum: -1, maximum: 1, description: `${what}: -1 = full cut, 0 = flat, 1 = full boost` });

// ---- tiny JSON-schema check (the subset used here) ----
function check(schema, value, path = "args") {
  if (schema.oneOf) {
    const errs = schema.oneOf.map(s => check(s, value, path));
    if (errs.some(e => !e)) return null;
    return `${path} does not match any allowed form`;
  }
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return `${path} must be an object`;
    for (const key of schema.required || []) if (value[key] === undefined) return `${path}.${key} is required`;
    for (const [key, v] of Object.entries(value)) {
      if (!schema.properties) continue; // free-form object
      const sub = schema.properties[key];
      if (!sub) return `${path}.${key} is not a known parameter`;
      const err = check(sub, v, `${path}.${key}`);
      if (err) return err;
    }
    return null;
  }
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number`;
    if (schema.type === "integer" && !Number.isInteger(value)) return `${path} must be a whole number`;
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be ≥ ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be ≤ ${schema.maximum}`;
    return null;
  }
  if (schema.type === "string") {
    if (typeof value !== "string") return `${path} must be a string`;
    if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(", ")}`;
    return null;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `${path} must be a list`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} has more than ${schema.maxItems} items`;
    for (let k = 0; k < value.length; k++) { const err = check(schema.items || {}, value[k], `${path}[${k}]`); if (err) return err; }
    return null;
  }
  if (schema.type === "boolean") return typeof value === "boolean" ? null : `${path} must be true or false`;
  return null;
}

const obj = (properties, required = []) => ({ type: "object", properties, required });
const ECHO_SEL = { vocals: [1, 0, 0, 0], instrumental: [0, 1, 1, 1], all: [1, 1, 1, 1] };
const ECHO_NAMES = Object.fromEntries(Object.entries(ECHO_SEL).map(([k, v]) => [v.join(""), k]));
// Tools that cannot be steps of run_plan (they wait, load, or plan themselves).
const NOT_IN_PLAN = new Set(["run_plan", "blend", "edit_transition", "wait_until", "load_track", "list_tracks", "suggest_next", "plan_set", "show_up_next", "list_tools", "get_state", "auto_dj", "queue", "save_transition", "list_transitions", "delete_transition"]);

export class MixTools extends EventTarget {
  constructor(view) {
    super();
    this.view = view;
    this.pending = [];   // scheduled actions
    this.ramps = [];     // running fades
    this.log = [];       // recent agent actions, newest last
    this.plans = [];     // multi-step transitions (blend, run_plan)
    this.played = new Set(); // project ids played this session (not suggested again)
    this.upNext = null;  // the "Up next" card's suggestion
    this.autoSuggest = true; // show a local suggestion near the end of a track
    this.autoDj = false;     // keep mixing into the next song by itself
    this.djStyle = { style: "auto", bars: 16 };
    this.queue = [];         // project ids Auto DJ plays next, in order
    this.lastBlend = null;   // the last finished blend, for save_transition
    this._saved = null;      // saved transitions, keyed "from>to"
    this._dismissed = new Set();
    this._nextId = 1;
    this._library = null;
    this._acting = 0;           // > 0 while an agent action runs: what changes then glows
    this._glow = new WeakMap(); // element → timer that ends its glow
    this.tools = this._define();
    // Every timed tool can say whose beat grid to follow.
    for (const t of Object.values(this.tools)) if (t.input.properties?.at) t.input.properties.clock = clockProp;
    // (No card when the registry is built outside a page, e.g. to export schemas.)
    this.card = typeof view.append !== "function" ? null : new UpNextCard(view, {
      mix: () => this._upNextAction("mix"),
      load: () => this._upNextAction("load"),
      dismiss: () => this._upNextAction("dismiss"),
    });
    this.card?.setActive(!!view.active);
    // A person touching a control takes it back from the agent.
    view.addEventListener("input", e => {
      if (!e.isTrusted && !e.detail?.user) return;
      const before = this.ramps.length;
      this.ramps = this.ramps.filter(r => r.el !== e.target);
      if (this.ramps.length !== before) this._note(`Agent fade on ${e.target.getAttribute("aria-label") || "a control"} stopped: you took over`);
    }, true);
  }

  // ---- public API ----
  list() {
    return Object.entries(this.tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.input }));
  }

  async call(name, args = {}) {
    const tool = this.tools[name];
    if (!tool) return { ok: false, error: `Unknown tool "${name}". Call list_tools to see what is available.` };
    const err = check(tool.input, args ?? {});
    if (err) return { ok: false, error: err };
    try {
      // Scheduling and sync run on Mix mode's frame loop, so bring Mix mode up first.
      if (tool.needsEngine && !this.view.active) this.view.dispatchEvent(new CustomEvent("requestview", { bubbles: true, detail: "mix" }));
      if (tool.needsEngine) await this.view.start();
      this._watchDecks();
      // While a tool runs, deck changes count as the agent's (except while it only waits).
      const acts = name !== "wait_until";
      if (acts) this._acting++;
      try {
        const result = await tool.run(args ?? {});
        return { ok: true, ...result };
      } finally { if (acts) this._acting--; }
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // Called every animation frame by the view.
  frame() {
    const now = performance.now();
    this._watchDecks();
    this._upNextFrame(now);
    if (!this.pending.length && !this.ramps.length) return;
    const due = this.pending.filter(p => this._isDue(p, now));
    if (due.length) {
      this.pending = this.pending.filter(p => !due.includes(p));
      for (const p of due) {
        const fail = e => this._note(`${p.label} failed: ${e.message}`);
        try {
          this._acting++;
          let r;
          try { r = p.fn(this._audioTimeOf(p)); } finally { this._acting--; }
          if (r?.catch) r.catch(fail);
          this._note(p.when ? `${p.label} (${p.when})` : p.label);
        } catch (e) { fail(e); }
      }
      for (const plan of this.plans) {
        if (plan.status === "scheduled" && !this.pending.some(p => p.plan === plan.id)) {
          plan.status = "done";
          plan.finished = now;
          if (plan.record) { this.lastBlend = { ...plan.record, saved: !!plan.record.saved }; this._buttons(); }
          this._note(`${plan.label}: done`);
        }
      }
      this.plans = this.plans.filter(p => p.status !== "done" || now - p.finished < 60000);
    }
    if (this.ramps.length) {
      for (const r of this.ramps) {
        const k = Math.min(1, (now - r.t0) / r.ms);
        r.set(r.from + (r.to - r.from) * k);
        r.done = k >= 1;
      }
      this.ramps = this.ramps.filter(r => !r.done);
    }
  }

  // ---- timing ----
  get decks() { return this.view.decks; }

  _deck(letter) {
    const deck = this.decks[DECKS.indexOf(letter)];
    if (!deck) throw new Error("Mix mode has not started yet");
    return deck;
  }

  // The deck whose beat grid times an action: the deck itself if it is playing, otherwise
  // the other deck if that one is playing; none if both are stopped (then the action is immediate).
  _clock(deck) {
    if (deck?.playing && deck.grid) return deck;
    const other = deck ? deck.other : this.decks.find(d => d.playing && d.grid);
    return other?.playing && other.grid ? other : null;
  }

  // Resolve `at` to a target on a clock deck's beat count (beats from bar 1), or null for now.
  _resolveAt(at, deck, clockLetter) {
    if (at === undefined || at === "now") return null;
    let clock = this._clock(deck);
    if (clockLetter) {
      clock = this._deck(clockLetter);
      if (!clock.playing || !clock.grid) throw new Error(`clock deck ${clockLetter} is not playing a song with a beat grid`);
    }
    if (!clock) return null;
    const b = clock.barBeat;
    let target;
    if (at === "next_beat") target = Math.floor(b + 1e-3) + 1;
    else if (at === "next_bar") target = (Math.floor(b / 4 + 1e-3) + 1) * 4;
    else if (at === "next_phrase") target = (Math.floor(b / PHRASE_BEATS + 1e-3) + 1) * PHRASE_BEATS;
    else if (at.bar !== undefined) {
      target = (at.bar - 1) * 4;
      if (target < b - 0.05) throw new Error(`Bar ${at.bar} on deck ${DECKS[clock.i]} has already passed (now at bar ${Math.floor(b / 4) + 1})`);
    } else target = b + at.in_beats;
    return this._timingAt(clock, target);
  }

  // A target on the clock deck's beat count, with a wall-clock backstop so a loop that keeps
  // jumping the clock deck back can't stall it.
  _timingAt(clock, target) {
    const ms = ((target - clock.barBeat) * clock.beatSec / Math.max(0.05, clock.rate)) * 1000;
    return { clock, target, deadline: performance.now() + ms + 40, bar: Math.floor(target / 4) + 1, beatInBar: +((((target % 4) + 4) % 4) + 1).toFixed(2) };
  }

  // Audio-clock time at which a scheduled step's beat arrives (now if it has passed or is untimed).
  _audioTimeOf(p) {
    const ctx = this.view.engine?.ctx;
    if (!ctx) return 0;
    const t = p.timing;
    if (!t || !t.clock.playing) return ctx.currentTime;
    return ctx.currentTime + Math.max(0, t.target - t.clock.barBeat) * t.clock.beatSec / Math.max(0.05, t.clock.rate);
  }

  _whenText(timing) { return `deck ${DECKS[timing.clock.i]} bar ${timing.bar} beat ${timing.beatInBar}`; }

  _isDue(p, now) {
    if (!p.timing) return true;
    const { clock, target, deadline } = p.timing;
    if (!clock.playing) return now >= deadline;
    const early = (FIRE_EARLY_MS / 1000 + (p.lead || 0)) * clock.rate / clock.beatSec;
    return clock.barBeat >= target - early || now >= deadline;
  }

  // Run fn now or at the resolved time; returns what to tell the caller.
  _when(args, deck, label, fn) {
    const timing = this._resolveAt(args.at, deck, args.clock);
    if (!timing) {
      fn();
      this._note(label);
      return { done: true };
    }
    const id = this._nextId++;
    const when = this._whenText(timing);
    this.pending.push({ id, label, fn, timing, when });
    return { scheduled: { id, fires_at: when, clock: DECKS[timing.clock.i], in_seconds: +((timing.deadline - 40 - performance.now()) / 1000).toFixed(2) } };
  }

  // Set an on-screen control the way a person would, so the existing handlers and UI update.
  _setControl(el, v) {
    this._flash(el);
    el.value = String(v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // Move a range control to `to`, instantly or over `beats` beats (timed with the clock deck).
  _move(el, to, beats, deck) {
    this.ramps = this.ramps.filter(r => r.el !== el);
    if (!beats) { this._setControl(el, to); return; }
    const clock = this._clock(deck);
    const beatMs = clock ? (clock.beatSec / Math.max(0.05, clock.rate)) * 1000 : 500;
    const ramp = { el, from: Number(el.value), to, t0: performance.now(), ms: beats * beatMs, set: v => this._setControl(el, v) };
    this.ramps.push(ramp);
  }

  _note(text) {
    this.log.push({ t: Date.now(), text });
    if (this.log.length > 50) this.log.shift();
    this.view._status(`Agent: ${text}`);
    this.dispatchEvent(new CustomEvent("action", { detail: text }));
  }

  _q(sel) {
    const el = this.view.querySelector(sel);
    if (!el) throw new Error(`Control ${sel} not found`);
    return el;
  }

  _stemIndex(name) { return STEM_NAMES.indexOf(name); }


  // ---- show what the agent changes: the control glows (and stays lit while a fade runs) ----
  _flash(...els) {
    for (const el of els) {
      if (!el?.classList) continue;
      el.classList.add("agent-touch");
      clearTimeout(this._glow.get(el));
      this._glow.set(el, setTimeout(() => el.classList.remove("agent-touch"), 1400));
    }
  }

  // Deck state changes (play, stems, sync, loops, cues) light their buttons when an agent made them.
  _watchDecks() {
    if (this._watching || !this.decks?.length) return;
    this._watching = true;
    const snap = d => ({ mute: [...d.stemMute], solo: [...d.stemSolo], echo: d.echo, sync: d.sync, keylock: d.keylock });
    for (const d of this.decks) {
      let before = snap(d);
      d.addEventListener("change", ({ detail }) => {
        const now = snap(d);
        const was = before;
        before = now;
        if (!this._acting) return;
        const root = this.view._deckRoot(d.i);
        const lanes = this.view.querySelector(`.mx-lane-group[data-deck="${d.i}"]`);
        const q = sel => [...root.querySelectorAll(sel)];
        if (detail === "transport") this._flash(...q(".mx-play"));
        else if (detail === "stems") {
          now.mute.forEach((m, k) => { if (m !== was.mute[k]) this._flash(...q(`.mx-stem-btn[data-stem="${k}"]`), lanes?.querySelector(`[data-lmute="${k}"]`)); });
          now.solo.forEach((m, k) => { if (m !== was.solo[k]) this._flash(...q(`.mx-stem-btn[data-stem="${k}"]`), lanes?.querySelector(`[data-lsolo="${k}"]`)); });
          if (now.echo !== was.echo) this._flash(...q(`[data-echo="${now.echo === -1 ? was.echo : now.echo}"]`));
        } else if (detail === "tempo") {
          this._flash(...q(".mx-tempo-range"));
          if (now.sync !== was.sync) this._flash(...q(".mx-sync"), ...this.view._deckRoot(1 - d.i).querySelectorAll(".mx-sync"));
        } else if (detail === "loop") this._flash(...q(".mx-loops button"));
        else if (detail === "cues") this._flash(...q(".mx-cues button"));
        else if (detail === "load") this._flash(...q(".mx-title"));
      });
    }
  }

  // ---- state ----
  _deckState(deck) {
    const t = deck.track;
    if (!t) return { deck: DECKS[deck.i], loaded: false };
    const b = deck.barBeat;
    const sections = (t.sections || []).filter(s => s.start >= 0 && s.start < t.duration && s.label !== "end").sort((x, y) => x.start - y.start);
    // Sections start on bar lines, but the analysis puts them a few ms either side. Count a section
    // as started from a quarter beat before its start, and number it by the nearest bar line.
    const early = t.grid ? deck.beatSec * 0.25 : 0.05;
    const cur = [...sections].reverse().find(s => s.start - early <= deck.pos);
    const next = sections.find(s => s.start - early > deck.pos);
    const beatOf = sec => (t.grid ? (beatPos(t.grid, sec) - t.grid.bar0) : null);
    const barOf = sec => { const x = beatOf(sec); return x == null ? null : Math.floor(x / 4) + 1; };
    const sectionBar = sec => { const x = beatOf(sec); return x == null ? null : Math.round(x / 4) + 1; };
    return {
      deck: DECKS[deck.i],
      loaded: true,
      project_id: t.id,
      title: t.title,
      key: t.key || null,
      camelot: camelot(t.key)?.code ?? null,
      playing: deck.playing,
      position_sec: +deck.pos.toFixed(2),
      remaining_sec: +(t.duration - deck.pos).toFixed(2),
      bar: t.grid ? Math.floor(b / 4) + 1 : null,
      beat_in_bar: t.grid ? Math.floor(((b % 4) + 4) % 4) + 1 : null,
      bpm: t.grid ? +deck.bpm.toFixed(2) : null,
      original_bpm: t.grid ? +deck.localBpm.toFixed(2) : null,
      tempo_percent: deck.tempoPct,
      sync: deck.sync,
      sync_error_ms: deck.sync && deck.playing && deck.other.playing ? Math.round(deck.phaseError(deck.other) * deck.beatSec * 1000) : null,
      key_lock: deck.keylock,
      echo_out: ECHO_NAMES[deck.echo] ?? null,
      loop: deck.loop.active ? { beats: deck.loop.beats, start_bar: barOf(deck.loop.start) } : null,
      hot_cues: deck.hot.map(h => (h == null ? null : { bar: barOf(h), sec: +h.toFixed(2) })),
      section: cur ? { label: cur.label, bar: sectionBar(cur.start) } : null,
      next_section: next ? { label: next.label, bar: sectionBar(next.start), in_beats: t.grid ? +(beatOf(next.start) - b).toFixed(1) : null } : null,
      sections: sections.map(s => ({ label: s.label, bar: sectionBar(s.start) })),
      stems: t.stems
        ? Object.fromEntries(STEM_NAMES.map((n, k) => [n, { audible: deck.stemAudible(k), muted: deck.stemMute[k], solo: deck.stemSolo[k], level: deck.stemLevel[k] }]))
        : null,
    };
  }

  _mixerState() {
    const v = sel => Number(this._q(sel).value);
    const knobs = ch => ({
      high: v(`.mx-knob[data-band="hi"][data-ch="${ch}"]`),
      mid: v(`.mx-knob[data-band="mid"][data-ch="${ch}"]`),
      low: v(`.mx-knob[data-band="lo"][data-ch="${ch}"]`),
      filter: v(`.mx-knob[data-band="filter"][data-ch="${ch}"]`),
      gain: v(`.mx-knob[data-band="trim"][data-ch="${ch}"]`),
      volume: v(`[data-fader="${ch}"]`),
    });
    return { A: knobs(0), B: knobs(1), crossfader: v(".mx-cross"), master: v(".mx-master-range") };
  }

  get audio() { return this.view.engine?.ctx.state ?? "not started"; }

  // After starting playback: if the browser is still blocking sound, say so (to agent and user).
  _checkAudio(result) {
    if (this.audio === "running") return result;
    this.view._status("Click anywhere on this page to enable audio: an agent is mixing.");
    return { ...result, warning: "The browser is blocking audio until the user clicks or presses a key on the page. Ask them to click anywhere in the MixLab tab; the decks start sounding as soon as they do." };
  }

  state() {
    return {
      audio: this.audio,
      decks: this.decks.length ? this.decks.map(d => this._deckState(d)) : DECKS.map(d => ({ deck: d, loaded: false })),
      mixer: this.decks.length ? this._mixerState() : null,
      scheduled: this.pending.map(p => ({ id: p.id, action: p.label, fires_at: p.when || "next frame", ...(p.plan ? { plan: p.plan } : {}) })),
      fading: this.ramps.map(r => ({ control: r.el.getAttribute("aria-label"), to: r.to })),
      plans: this.plans.map(p => this._planState(p)),
      up_next: this.upNext ? this._upNextState() : null,
      auto_dj: { on: this.autoDj, ...this.djStyle, queue: this.queue.slice() },
      last_blend: this.lastBlend,
    };
  }


  // ---- direct controls (used by plans; synchronous so they can fire on a frame) ----
  _knobEl(d, band) { return this._q(`.mx-knob[data-band="${band}"][data-ch="${d.i}"]`); }
  _stems(d, mute) {
    for (const [name, on] of Object.entries(mute)) d.stemMute[this._stemIndex(name)] = on;
    d._applyStemGains();
    d.changed("stems");
  }
  _fader(d, v, beats = 0) { this._move(this._q(`[data-fader="${d.i}"]`), v, beats, d); }
  _knob(d, band, v, beats = 0) { this._move(this._knobEl(d, band), v, beats, d); }
  _echo(d, which, on) {
    const sel = ECHO_SEL[which], key = sel.join("");
    if (on && d.echo !== key) d.stemEcho(sel);
    if (!on && d.echo === key) d.stemEcho(sel);
  }
  _deckControls(d) {
    return [
      ...this.view.querySelectorAll(`.mx-knob[data-ch="${d.i}"], [data-fader="${d.i}"], .mx-lane-group[data-deck="${d.i}"] [data-llevel]`),
      ...this.view._deckRoot(d.i).querySelectorAll(".mx-stem-level"),
    ];
  }
  // Everything back to neutral: stems on at full level, EQ/filter/gain flat, fader up, no echo,
  // no effect, no loop. Fades running on the deck's controls stop.
  _resetDeck(d) {
    const els = new Set(this._deckControls(d));
    this.ramps = this.ramps.filter(r => !els.has(r.el));
    d.stemMute = [false, false, false, false];
    d.stemSolo = [false, false, false, false];
    d._applyStemGains();
    d.changed("stems");
    for (const el of this.view.querySelectorAll(`.mx-lane-group[data-deck="${d.i}"] [data-llevel]`)) this._setControl(el, 1);
    for (const band of ["hi", "mid", "lo", "filter", "trim"]) this._setControl(this._knobEl(d, band), 0);
    this._setControl(this._q(`[data-fader="${d.i}"]`), 1);
    if (d.echo !== -1) d.stemEcho(d.echo.split("").map(Number));
    const fxOn = this.view._deckRoot(d.i).querySelector(".mx-fx-on");
    if (fxOn.getAttribute("aria-pressed") === "true") {
      fxOn.setAttribute("aria-pressed", "false");
      fxOn.classList.remove("selected");
      this.view._pushFx(d.i);
    }
    if (d.loop.active) d.setLoop(d.loop.start, d.loop.end, false);
  }

  async _libraryTracks(fresh = false) {
    if (!this._library || fresh || Date.now() - this._library.t > 30000) {
      const data = await (await fetch("/api/projects")).json();
      this._library = { t: Date.now(), tracks: data.projects };
    }
    return this._library.tracks;
  }

  // The meta scorePair needs, for a loaded deck (tempo as it plays now).
  _meta(d) { return { id: d.track.id, key: d.track.key, bpm: d.track.grid ? d.bpm : null, kind: d.track.kind }; }

  _endBeat(d) { return beatPos(d.track.grid, d.track.duration) - d.track.grid.bar0; }

  // ---- plans: a whole transition scheduled at once on one clock, cancellable as a unit ----
  _planState(p) {
    const left = this.pending.filter(x => x.plan === p.id);
    return {
      id: p.id, label: p.label, status: p.status, style: p.style, from: p.from, to: p.to,
      start_bar: p.start_bar, end_bar: p.end_bar,
      steps_left: left.length,
      next_step: left[0] ? { action: left[0].label, fires_at: left[0].when || "next frame" } : null,
    };
  }

  // steps: [{beat (offset from startBeat on clock; null = now), label, fn}]
  _schedulePlan({ label, style, from, to, clock, startBeat, endBeat, steps, inc = null, inBeat = 0, curves = null }) {
    const plan = { id: this._nextId++, label, style: style ?? null, from: from ?? null, to: to ?? null, status: "scheduled",
      start_bar: clock ? Math.floor(startBeat / 4) + 1 : null, end_bar: clock && endBeat != null ? Math.floor(endBeat / 4) + 1 : null, startBeat, endBeat, clock, inc, inBeat,
      marks: steps.filter(st => st.beat != null && !st.quiet).map(st => ({ beat: startBeat + st.beat, short: st.short || st.label })), curves };
    for (const st of steps) {
      const timing = st.beat == null || !clock ? null : this._timingAt(clock, startBeat + st.beat);
      this.pending.push({ id: this._nextId++, plan: plan.id, label: st.label, fn: st.fn, lead: st.lead ?? 0, timing, when: timing ? this._whenText(timing) : null });
    }
    this.plans.push(plan);
    this._note(`${label}: scheduled${plan.start_bar ? ` from bar ${plan.start_bar}` : ""}`);
    return plan;
  }

  _cancelPlan(id) {
    const plan = this.plans.find(p => p.id === id);
    if (!plan) return 0;
    const n = this.pending.filter(p => p.plan === id).length;
    this.pending = this.pending.filter(p => p.plan !== id);
    plan.status = "cancelled";
    plan.finished = performance.now();
    if (this.upNext?.plan === id) this.upNext.plan = null;
    this._note(`${plan.label}: cancelled`);
    return n;
  }

  // Steps for each transition style. L = length in beats. Offsets are beats from the start.
  _styleSteps(style, out, inc, L) {
    const O = DECKS[out.i], I = DECKS[inc.i];
    const finish = at => ({ beat: at, short: `${O} stops`, label: `Stop deck ${O} and reset it`, fn: () => { out.pause(); this._resetDeck(out); } });
    // Starting the incoming deck fires a little early with the exact audio time of the beat.
    const play = at => ({ beat: at, short: `${I} in`, label: `Play deck ${I}`, lead: 0.2, fn: T => inc.playAt(T) });
    switch (style) {
      case "fade": return {
        prep: () => this._fader(inc, 0), tail: 0,
        steps: [
          { ...play(0), short: `${I} fades in` },
          { beat: 0, quiet: true, label: `Fade deck ${I} in`, fn: () => this._fader(inc, 1, L / 2) },
          { beat: L / 2, short: `${O} fades out`, label: `Fade deck ${O} out`, fn: () => this._fader(out, 0, L / 2) },
          finish(L),
        ] };
      case "rise": return {
        prep: () => {}, tail: 0,
        steps: [
          { beat: 0, short: "Build", label: `High-pass build on deck ${O}`, fn: () => this._knob(out, "filter", 0.6, L) },
          ...(L >= 8 ? [{ beat: L - 4, short: "Vocal echo", label: `Echo out deck ${O} vocals`, fn: () => this._echo(out, "vocals", true) }] : []),
          { ...play(L), short: `Drop ${I}`, label: `Drop deck ${I}` },
          { beat: L, quiet: true, label: `Stop deck ${O} and reset it`, fn: () => { out.pause(); this._resetDeck(out); } },
        ] };
      case "melt": return {
        prep: () => { this._stems(inc, { vocals: true, bass: true }); this._fader(inc, 0); }, tail: 4,
        steps: [
          { ...play(0), short: `${I} in · melt` },
          { beat: 0, quiet: true, label: `Fade deck ${I} in, melt deck ${O}`, fn: () => { this._fader(inc, 1, L / 2); this._knob(out, "filter", -0.6, L); } },
          { beat: L / 2, short: "Bass swap", label: `Bass swap to deck ${I}`, fn: () => { this._stems(out, { bass: true }); this._stems(inc, { bass: false }); } },
          { beat: L, short: "Vocals swap", label: `Deck ${I} vocals in, deck ${O} out`, fn: () => { this._stems(inc, { vocals: false }); this._fader(out, 0, 4); } },
          finish(L + 4),
        ] };
      case "slam": return {
        prep: () => {}, tail: 1,
        steps: [
          { ...play(0), short: "Slam", label: `Slam into deck ${I}` },
          { beat: 0, quiet: true, label: `Echo out deck ${O}`, fn: () => this._echo(out, "all", true) },
          finish(1),
        ] };
      default: return { // blend: stem swap
        prep: () => this._stems(inc, { vocals: true, melody: true, bass: true, drums: false }), tail: 8,
        steps: [
          { ...play(0), short: "Drums in", label: `Deck ${I} drums in` },
          { beat: L / 2, short: "Bass swap", label: `Bass swap to deck ${I}`, fn: () => { this._stems(out, { bass: true }); this._stems(inc, { bass: false }); } },
          { beat: (3 * L) / 4, short: "Melody swap", label: `Melody swap to deck ${I}`, fn: () => { this._stems(out, { melody: true }); this._stems(inc, { melody: false }); } },
          { beat: L, short: "Vocals swap", label: `Vocals to deck ${I}, deck ${O} echoes out`, fn: () => { this._echo(out, "vocals", true); this._stems(inc, { vocals: false }); this._fader(out, 0, 8); } },
          finish(L + 8),
        ] };
    }
  }

  // First 8-bar phrase (bar 1, 9, 17, ...) whose first bar has the drums playing; 1 if none in 64 bars.
  _firstDrumPhrase(d) {
    const t = d.track, env = t.env?.[3], ref = t.stemRefs?.[3];
    if (!env || !ref || !t.grid) return 1;
    const perSec = env.length / t.duration;
    const loud = bar => {
      const a = timeAt(t.grid, t.grid.bar0 + (bar - 1) * 4), b = timeAt(t.grid, t.grid.bar0 + bar * 4);
      let sum = 0, n = 0;
      for (let k = Math.floor(a * perSec); k < Math.min(env.length, Math.floor(b * perSec)); k++) { sum += env[k]; n++; }
      return n && sum / n > 0.15 * ref;
    };
    for (let bar = 1; bar <= 57; bar += 8) if (loud(bar)) return bar;
    return 1;
  }

  // Build and schedule a transition from the playing deck to the other one.
  async _blend(args) {
    const playing = this.decks.filter(d => d.playing && d.track?.grid);
    const out = args.from ? this._deck(args.from) : playing.length === 1 ? playing[0] : null;
    if (!out) throw new Error(playing.length ? "Both decks are playing; say which deck to mix out of with `from`" : "No deck is playing a song with a beat grid");
    if (!out.playing || !out.track?.grid) throw new Error(`Deck ${DECKS[out.i]} is not playing a song with a beat grid`);
    const inc = out.other;
    if (args.project_id && inc.track?.id !== args.project_id) {
      if (inc.playing) throw new Error(`Deck ${DECKS[inc.i]} is playing; it must be free to load the next song`);
      await this.view.loadToDeck(args.project_id, inc.i);
      if (inc.track?.id !== args.project_id) throw new Error(`Could not load ${args.project_id}`);
    }
    if (!inc.track) throw new Error(`Deck ${DECKS[inc.i]} is empty: pass project_id`);
    if (inc.playing) throw new Error(`Deck ${DECKS[inc.i]} is already playing`);
    if (!inc.track.grid) throw new Error(`Deck ${DECKS[inc.i]} has no beat grid`);

    const fit = scorePair(this._meta(out), { ...this._meta(inc), bpm: inc.localBpm });
    // A transition saved for this pair replays as saved, unless the caller chose a style.
    const saved = args.use_saved === false || (args.style && args.style !== "auto") ? null : (await this._savedTransitions())[`${out.track.id}>${inc.track.id}`];
    if (saved) {
      args = { ...args, style: saved.style, bars: args.bars ?? saved.bars, mix_in_bar: args.mix_in_bar ?? saved.mix_in_bar };
      const sb = saved.start_bar && (saved.start_bar - 1) * 4;
      if (sb && (args.start === undefined || args.start === "mix_out") && sb > out.barBeat + 1) args.start = { bar: saved.start_bar };
    }
    let style = args.style && args.style !== "auto" ? args.style : fit.style;
    if (!inc.track.stems && (style === "blend" || style === "melt")) style = "fade";
    const L = style === "slam" ? 0 : (args.bars ?? 16) * 4;
    const plan = this._styleSteps(style, out, inc, L);

    // Where to start: a bar, the next bar/phrase, or "mix_out" = the last phrase that still fits.
    const b = out.barBeat, end = this._endBeat(out);
    const room = L + plan.tail + 2;
    let S;
    const start = args.start ?? "next_phrase";
    if (start === "mix_out") {
      S = Math.floor((end - room) / PHRASE_BEATS) * PHRASE_BEATS;
      if (S < b + 1) S = Math.floor(b / 4 + 1e-3) * 4 + 4;
    } else if (start === "next_bar") S = Math.floor(b / 4 + 1e-3) * 4 + 4;
    else if (start === "next_phrase") S = Math.floor(b / PHRASE_BEATS + 1e-3) * PHRASE_BEATS + PHRASE_BEATS;
    else {
      S = (start.bar - 1) * 4;
      if (S < b - 0.05) throw new Error(`Bar ${start.bar} on deck ${DECKS[out.i]} has already passed (now at bar ${Math.floor(b / 4) + 1})`);
    }
    if (S + room > end) {
      const lastBar = Math.floor((end - room) / 4) + 1;
      throw new Error(`Not enough of deck ${DECKS[out.i]}'s song left for a ${args.bars ?? 16}-bar ${style} from bar ${Math.floor(S / 4) + 1}` +
        (lastBar > Math.floor(b / 4) + 1 ? ` (start by bar ${lastBar}, or use fewer bars)` : " (use fewer bars or style \"slam\")"));
    }

    // Prep the incoming deck now: neutral, at its mix-in point, synced, then the style's setup.
    this._resetDeck(inc);
    let inBar = args.mix_in_bar ?? 1;
    let inReason = args.mix_in_bar ? "as asked" : "bar 1";
    // Drums-first styles need drums: start at the first 8-bar phrase where the drums are playing.
    if (!args.mix_in_bar && !args.mix_in_section && (style === "blend" || style === "melt") && inc.track.stems) {
      const bar = this._firstDrumPhrase(inc);
      if (bar > 1) { inBar = bar; inReason = `bar ${bar}: first phrase with drums (the intro has none)`; }
    }
    if (args.mix_in_section) {
      const s = this._deckState(inc).sections.find(x => x.label.toLowerCase().includes(args.mix_in_section.toLowerCase()));
      if (!s) throw new Error(`No section like "${args.mix_in_section}" on deck ${DECKS[inc.i]}`);
      inBar = s.bar;
    }
    inc.seek(Math.max(0, timeAt(inc.track.grid, inc.track.grid.bar0 + (inBar - 1) * 4) + 0.002));
    const bigJump = fit.tempo_change_pct !== null && Math.abs(fit.tempo_change_pct) > 8;
    if (!(style === "slam" && bigJump) && !inc.sync) inc.toggleSync();
    if (style === "slam" && bigJump && inc.sync) inc.toggleSync();
    plan.prep();
    const xf = this._q(".mx-cross");
    const favoursOut = out.i === 0 ? Number(xf.value) < 0.5 : Number(xf.value) > 0.5;
    if (favoursOut) this._move(xf, 0.5, 0, null);

    const p = this._schedulePlan({
      label: `${style[0].toUpperCase() + style.slice(1)} ${DECKS[out.i]}→${DECKS[inc.i]}: ${inc.track.title}`,
      style, from: DECKS[out.i], to: DECKS[inc.i], clock: out, startBeat: S, endBeat: S + L + plan.tail, steps: plan.steps, inc, inBeat: (inBar - 1) * 4,
      curves: styleCurves(style, L),
    });
    p.record = { from_project: out.track.id, to_project: inc.track.id, from_title: out.track.title, to_title: inc.track.title, style, bars: style === "slam" ? null : args.bars ?? 16, start_bar: Math.floor(S / 4) + 1, mix_in_bar: inBar, saved: !!saved };
    return { plan: this._planState(p), fit: { ...fit, style }, used_saved: !!saved, mix_in_bar: inBar, mix_in_reason: inReason, starts_in_seconds: +(((S - b) * out.beatSec / out.rate)).toFixed(1) };
  }

  async _editPlan(id, changes) {
    const p = this.plans.find(x => x.id === id && x.status === "scheduled");
    if (!p?.record) throw new Error(`No scheduled blend ${id}`);
    if (p.clock.barBeat >= p.startBeat - 0.05) throw new Error("This transition has already started");
    const r = p.record;
    const base = { from: p.from, style: r.style, bars: r.bars ?? 16, start: { bar: r.start_bar }, mix_in_bar: r.mix_in_bar, use_saved: false };
    const next = {
      ...base,
      ...(changes.style ? { style: changes.style } : {}),
      ...(changes.bars ? { bars: changes.bars } : {}),
      ...(changes.start_bar ? { start: { bar: changes.start_bar } } : {}),
      ...(changes.mix_in_bar ? { mix_in_bar: changes.mix_in_bar } : {}),
    };
    const wasUpNext = this.upNext?.plan === id;
    this._cancelPlan(id);
    let res;
    try { res = await this._blend(next); }
    catch (e) { await this._blend(base).then(b => { if (wasUpNext && this.upNext) this.upNext.plan = b.plan.id; }); throw e; }
    if (wasUpNext && this.upNext) { this.upNext.plan = res.plan.id; this.upNext.total = undefined; }
    return res;
  }

  // ---- "Up next" card ----
  _upNextState() {
    const u = this.upNext;
    return { project_id: u.track.id, title: u.track.title, reason: u.reason, style: u.style, plan: u.plan, auto_mix: u.auto_mix, from: u.from, response: u.response ?? null };
  }

  async _showUpNext({ project_id, reason, style, bars, auto_mix, from }) {
    const tracks = await this._libraryTracks();
    const track = tracks.find(t => t.id === project_id);
    if (!track) throw new Error(`No song ${project_id} in the library`);
    const playing = this.decks.filter(d => d.playing && d.track);
    const out = from ? this._deck(from) : playing[0] ?? null;
    if (this.upNext?.plan) this._cancelPlan(this.upNext.plan);
    const fit = out?.track ? scorePair(this._meta(out), track) : null;
    this.upNext = { track, reason: reason || fit?.reason || "", style: style || "auto", bars, auto_mix: !!auto_mix, from: out ? DECKS[out.i] : null, plan: null, shownAt: performance.now(), response: null };
    let result = { up_next: this._upNextState() };
    if (auto_mix) {
      if (!out) throw new Error("auto_mix needs a playing deck to mix out of");
      const r = await this._blend({ from: DECKS[out.i], project_id, style: this.upNext.style, bars, start: "mix_out" })
        .catch(() => this._blend({ from: DECKS[out.i], project_id, style: "slam", start: "next_bar" }));
      this.upNext.plan = r.plan.id;
      result = { up_next: this._upNextState(), ...r };
    }
    const more = this.autoDj && this.queue.length ? `${this.queue.length} more queued` : "";
    this.card?.show({ title: track.title, camelot: camelot(track.key)?.code, bpm: track.bpm, reason: this.upNext.reason, auto: !!auto_mix, label: this.autoDj ? "Auto DJ · up next" : "Up next", queue: more });
    this._note(`Up next: ${track.title}`);
    return result;
  }

  _hideUpNext(response) {
    if (!this.upNext) return;
    this.upNext.response = response;
    this._lastResponse = { ...this._upNextState(), response };
    this.card?.hide();
    if (response === "dismiss") {
      if (this.upNext.plan) this._cancelPlan(this.upNext.plan);
      const out = this.upNext.from && this._deck(this.upNext.from);
      if (out?.track && !this.autoDj) this._dismissed.add(out.track.id);
      if (this.autoDj) this._skipped = this.upNext.track.id;
    }
    this.upNext = null;
  }

  async _upNextAction(action) {
    const u = this.upNext;
    if (!u) return;
    try {
      if (action === "dismiss") return this._hideUpNext("dismiss");
      const out = u.from ? this._deck(u.from) : null;
      if (action === "load") {
        const index = out ? out.other.i : null;
        this._hideUpNext("load");
        await this.view.loadToDeck(u.track.id, index);
        return;
      }
      // Mix in: start the blend at the next phrase (replacing any later one).
      if (u.plan) this._cancelPlan(u.plan);
      this._hideUpNext("mix");
      await this.view.start();
      const r = await this._blend({ from: u.from ?? undefined, project_id: u.track.id, style: u.style, bars: u.bars, start: "next_phrase" })
        .catch(() => this._blend({ from: u.from ?? undefined, project_id: u.track.id, style: "slam", start: "next_bar" }));
      this._note(`Mixing in ${u.track.title} (${r.plan.style}) from bar ${r.plan.start_bar}`);
    } catch (e) {
      this.view._status(`Could not ${action}: ${e.message}`);
    }
  }

  // Each frame: remember what's been played, keep the card's countdown moving, and offer a local
  // suggestion when a lone playing track is nearly over.
  _upNextFrame(now) {
    for (const d of this.decks) if (d.playing && d.track) this.played.add(d.track.id);
    const u = this.upNext;
    if (u) {
      const plan = u.plan && this.plans.find(p => p.id === u.plan);
      const out = u.from ? this.decks[DECKS.indexOf(u.from)] : null;
      if (plan && (plan.status === "done" || plan.clock.barBeat >= plan.startBeat + 4)) { this._hideUpNext("mixed"); return; }
      if (u.plan && (!plan || plan.status === "cancelled")) { u.plan = null; u.total = undefined; return; }
      if (plan && plan.clock.barBeat >= plan.startBeat) {
        this.card?.progress(1, "Mixing in now");
      } else if (plan) {
        const left = (plan.startBeat - plan.clock.barBeat) * plan.clock.beatSec / Math.max(0.05, plan.clock.rate);
        u.total ??= Math.max(left, 1);
        this.card?.progress(1 - left / u.total, `Mixing in ${fmt(left)}`);
      } else if (out?.track) {
        const left = (out.track.duration - out.pos) / Math.max(0.05, out.rate);
        u.total ??= Math.max(left, 1);
        this.card?.progress(1 - left / u.total, out.playing ? `Track ends in ${fmt(left)}` : "Ready when you are");
      } else this.card?.progress(0, "");
      return;
    }
    if ((!this.autoSuggest && !this.autoDj) || now - (this._lastSuggest ?? 0) < 1000) return;
    this._lastSuggest = now;
    const playing = this.decks.filter(d => d.playing && d.track);
    if (this.autoDj) return this._autoDjStep(playing);
    if (playing.length !== 1) return;
    const out = playing[0];
    const left = (out.track.duration - out.pos) / Math.max(0.05, out.rate);
    if (left > 90 || left < 20 || out.other.playing || this._dismissed.has(out.track.id) || this._suggesting) return;
    this._suggesting = true;
    this._libraryTracks().then(tracks => {
      const exclude = [...this.played, ...this.decks.map(d => d.track?.id).filter(Boolean)];
      const pick = suggest(this._meta(out), tracks.filter(t => t.kind !== "mashup"), { exclude, limit: 1 })[0];
      if (pick && !this.upNext && out.playing) return this._showUpNext({ project_id: pick.track.id, reason: pick.reason, style: pick.style, from: DECKS[out.i] });
    }).catch(() => {}).finally(() => { this._suggesting = false; });
  }


  // ---- saved transitions ----
  async _savedTransitions(fresh = false) {
    if (!this._saved || fresh) {
      const data = await (await fetch("/api/transitions")).json();
      this._saved = Object.fromEntries((data.transitions || []).map(t => [`${t.from}>${t.to}`, t]));
    }
    return this._saved;
  }

  _buttons() {
    const save = this.view.control?.(".mx-savemix");
    if (save) save.hidden = !this.lastBlend || this.lastBlend.saved;
    const dj = this.view.control?.(".mx-autodj");
    if (dj) { dj.setAttribute("aria-pressed", String(this.autoDj)); dj.classList.toggle("selected", this.autoDj); }
  }

  // ---- Auto DJ: once a second while on ----
  _autoDjStep(playing) {
    if (this._djBusy || playing.length !== 1) return;
    const out = playing[0];
    if (out.other.playing || this.plans.some(p => p.status === "scheduled") || this.upNext) return;
    const left = (out.track.duration - out.pos) / Math.max(0.05, out.rate);
    if (left > 100) return;
    this._djBusy = true;
    this._nextForDj(out).then(next => {
      if (!next || !this.autoDj || this.upNext) return;
      return this._showUpNext({ project_id: next.id, reason: next.reason, style: this.djStyle.style, bars: this.djStyle.bars, auto_mix: true, from: DECKS[out.i] });
    }).catch(e => this._note(`Auto DJ: ${e.message}`)).finally(() => { this._djBusy = false; });
  }

  // Next song: the queue first, then the best suggestion not played yet.
  async _nextForDj(out) {
    const tracks = await this._libraryTracks();
    const skip = this._skipped;
    this._skipped = null;
    while (this.queue.length) {
      const id = this.queue.shift();
      const t = tracks.find(x => x.id === id);
      if (t && id !== out.track.id && id !== skip) return { id, reason: `From your queue · ${scorePair(this._meta(out), t).reason}` };
    }
    const exclude = [...this.played, ...this.decks.map(d => d.track?.id).filter(Boolean), skip].filter(Boolean);
    const pick = suggest(this._meta(out), tracks.filter(t => t.kind !== "mashup"), { exclude, limit: 1 })[0];
    return pick ? { id: pick.track.id, reason: pick.reason } : null;
  }

  // ---- tool definitions ----
  _define() {
    const T = {};
    const knobEl = (letter, band) => this._q(`.mx-knob[data-band="${band}"][data-ch="${DECKS.indexOf(letter)}"]`);

    T.get_state = {
      description: "Read both decks and the mixer: what is loaded, playing position (bar and beat), BPM, key, sync, loops, " +
        "stems, the current and next song section, mixer knob positions, and any scheduled actions or fades. Call this before deciding.",
      input: obj({}),
      run: async () => this.state(),
    };

    T.list_tracks = {
      description: "List the songs in the library that can be loaded onto a deck, with BPM and key.",
      input: obj({}),
      run: async () => {
        const data = await (await fetch("/api/projects")).json();
        return {
          tracks: data.projects.map(p => ({ project_id: p.id, title: p.title, kind: p.kind, bpm: p.bpm ?? null, key: p.key ?? null })),
        };
      },
    };

    T.load_track = {
      description: "Load a song onto a deck (the deck must be stopped). Waits until the stems are loaded.",
      input: obj({ deck: deckProp, project_id: { type: "string", description: "project_id from list_tracks" } }, ["deck", "project_id"]),
      needsEngine: true,
      run: async ({ deck, project_id }) => {
        const d = this._deck(deck);
        if (d.playing) throw new Error(`Deck ${deck} is playing; pause it first`);
        await this.view.loadToDeck(project_id, DECKS.indexOf(deck));
        if (d.track?.id !== project_id) throw new Error(`Could not load ${project_id}`);
        this._note(`Loaded ${d.track.title} on deck ${deck}`);
        return { deck: this._deckState(d) };
      },
    };

    T.play = {
      description: "Start a deck. With sync on it lands in phase with the other deck. Use at:\"next_bar\" or \"next_phrase\" to start on the beat.",
      input: obj({ deck: deckProp, at: atProp }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        if (!d.track) throw new Error(`Deck ${args.deck} is empty`);
        const result = this._when(args, d, `Play deck ${args.deck}`, () => d.play());
        await new Promise(r => setTimeout(r, 60));
        return this._checkAudio(result);
      },
    };

    T.pause = {
      description: "Stop a deck, now or on a beat.",
      input: obj({ deck: deckProp, at: atProp }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        return this._when(args, d, `Pause deck ${args.deck}`, () => d.pause());
      },
    };

    T.seek = {
      description: "Move a deck's playhead to a bar number, a named section (e.g. \"chorus\", first match at or after `from_bar`), or seconds.",
      input: obj({
        deck: deckProp,
        bar: { type: "integer", minimum: 1 },
        section: { type: "string" },
        from_bar: { type: "integer", minimum: 1 },
        seconds: { type: "number", minimum: 0 },
        at: atProp,
      }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        const t = d.track;
        if (!t) throw new Error(`Deck ${args.deck} is empty`);
        let sec;
        if (args.bar !== undefined) {
          if (!t.grid) throw new Error("This song has no beat grid");
          sec = timeAt(t.grid, t.grid.bar0 + (args.bar - 1) * 4);
        } else if (args.section !== undefined) {
          const want = args.section.toLowerCase();
          const minBar = args.from_bar ?? 1;
          const s = this._deckState(d).sections.find(x => x.label.toLowerCase().includes(want) && (x.bar ?? 1) >= minBar);
          if (!s) throw new Error(`No section like "${args.section}" on deck ${args.deck}`);
          sec = timeAt(t.grid, t.grid.bar0 + (s.bar - 1) * 4);
        } else if (args.seconds !== undefined) sec = args.seconds;
        else throw new Error("Give bar, section or seconds");
        return this._when(args, d, `Seek deck ${args.deck} to ${sec.toFixed(1)} s`, () => d.seek(Math.max(0, sec)));
      },
    };

    T.sync = {
      description: "Turn sync on or off for a deck. On: the deck follows the other deck's tempo and bar phase (if this deck is playing and the other is stopped, the other deck follows instead).",
      input: obj({ deck: deckProp, on: { type: "boolean" } }, ["deck", "on"]),
      needsEngine: true,
      run: async ({ deck, on }) => {
        const d = this._deck(deck);
        if (!d.track || !d.other.track) throw new Error("Sync needs songs on both decks");
        if (on !== d.sync) {
          if (on) {
            if (!d.toggleSync()) throw new Error("Sync needs a song with a BPM on both decks");
          } else d.toggleSync();
        }
        this._note(`Sync ${on ? "on" : "off"} (deck ${deck})`);
        return { A_sync: this.decks[0].sync, B_sync: this.decks[1].sync };
      },
    };

    T.set_tempo = {
      description: "Set a deck's tempo by target BPM or by percent change (turns its sync off).",
      input: obj({ deck: deckProp, bpm: { type: "number", minimum: 40, maximum: 250 }, percent: { type: "number", minimum: -50, maximum: 50 } }, ["deck"]),
      needsEngine: true,
      run: async ({ deck, bpm, percent }) => {
        const d = this._deck(deck);
        if (!d.track?.grid) throw new Error(`Deck ${deck} has no song with a BPM`);
        const pct = bpm !== undefined ? (bpm / d.localBpm - 1) * 100 : percent;
        if (pct === undefined) throw new Error("Give bpm or percent");
        while (Math.abs(pct) > [8, 16, 50][d.rangeIdx] && d.rangeIdx < 2) d.rangeIdx++;
        d.setTempo(pct, true);
        this._note(`Deck ${deck} tempo ${d.tempoPct >= 0 ? "+" : ""}${d.tempoPct}%`);
        return { bpm: +d.bpm.toFixed(2), tempo_percent: d.tempoPct };
      },
    };

    T.set_loop = {
      description: `Loop the current beats on a deck (beats: ${LOOP_SIZES.join(", ")} or 0.25/0.5/32), or beats 0 to release the loop.`,
      input: obj({ deck: deckProp, beats: { type: "number", minimum: 0, maximum: 32 }, at: atProp }, ["deck", "beats"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        if (!d.track?.grid) throw new Error(`Deck ${args.deck} has no song with a beat grid`);
        const { beats } = args;
        const label = beats ? `Loop ${beats} beats on deck ${args.deck}` : `Release loop on deck ${args.deck}`;
        return this._when(args, d, label, () => {
          if (!beats) { if (d.loop.active) d.setLoop(d.loop.start, d.loop.end, false); return; }
          if (d.loop.active) d.setLoop(d.loop.start, d.loop.end, false);
          d.toggleLoop(beats);
        });
      },
    };

    T.hot_cue = {
      description: `Hot cues 1-${HOT_CUES}: "set" marks the current beat, "jump" plays from it, "clear" removes it.`,
      input: obj({ deck: deckProp, cue: { type: "integer", minimum: 1, maximum: HOT_CUES }, action: { type: "string", enum: ["set", "jump", "clear"] }, at: atProp }, ["deck", "cue", "action"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        if (!d.track) throw new Error(`Deck ${args.deck} is empty`);
        const n = args.cue - 1;
        return this._when(args, d, `Hot cue ${args.cue} ${args.action} on deck ${args.deck}`, () => {
          if (args.action === "clear") d.hotCue(n, true);
          else if (args.action === "set") { d.hot[n] = null; d.hotCue(n); }
          else {
            if (d.hot[n] == null) throw new Error(`Hot cue ${args.cue} is not set`);
            d.hotCue(n);
          }
        });
      },
    };

    const stemsProp = { type: "object", properties: Object.fromEntries(STEM_NAMES.map(n => [n, { type: "boolean" }])), description: "Per stem: vocals, melody, bass, drums" };
    const levelsProp = { type: "object", properties: Object.fromEntries(STEM_NAMES.map(n => [n, { type: "number", minimum: 0, maximum: 1 }])), description: "Per stem level 0-1" };
    T.set_stems = {
      description: "Control a deck's stems (vocals, melody, bass, drums): mute (true = silent), solo, and level (0-1, can fade over `beats`). " +
        "Example: bring in only drums: {mute:{vocals:true,melody:true,bass:true,drums:false}}.",
      input: obj({ deck: deckProp, mute: stemsProp, solo: stemsProp, level: levelsProp, beats: rampProp, at: atProp }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        if (!d.track?.stems) throw new Error(`Deck ${args.deck} has no stems loaded`);
        const parts = [];
        if (args.mute) parts.push(`mute ${Object.entries(args.mute).map(([k, v]) => `${k}:${v ? "off" : "on"}`).join(" ")}`);
        if (args.solo) parts.push(`solo ${Object.entries(args.solo).filter(([, v]) => v).map(([k]) => k).join("+") || "none"}`);
        if (args.level) parts.push(`levels ${Object.entries(args.level).map(([k, v]) => `${k} ${v}`).join(", ")}`);
        return this._when(args, d, `Deck ${args.deck} stems: ${parts.join("; ")}`, () => {
          if (args.mute || args.solo) {
            for (const [name, on] of Object.entries(args.mute || {})) d.stemMute[this._stemIndex(name)] = on;
            for (const [name, on] of Object.entries(args.solo || {})) d.stemSolo[this._stemIndex(name)] = on;
            d._applyStemGains();
            d.changed("stems");
          }
          for (const [name, v] of Object.entries(args.level || {})) {
            const k = this._stemIndex(name);
            this._move(this._q(`.mx-lane-group[data-deck="${d.i}"] [data-llevel="${k}"]`), v, args.beats, d);
          }
        });
      },
    };

    T.set_eq = {
      description: "Set a deck's EQ (high, mid, low) and/or gain, optionally fading over `beats`. A classic blend swaps lows: cut low on the incoming deck, then swap at a phrase.",
      input: obj({ deck: deckProp, high: knobProp("High"), mid: knobProp("Mid"), low: knobProp("Low"), gain: knobProp("Gain (±12 dB)"), beats: rampProp, at: atProp }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        const map = { high: "hi", mid: "mid", low: "lo", gain: "trim" };
        const set = Object.keys(map).filter(k => args[k] !== undefined);
        if (!set.length) throw new Error("Give at least one of high, mid, low, gain");
        return this._when(args, d, `Deck ${args.deck} EQ ${set.map(k => `${k} ${args[k]}`).join(", ")}${args.beats ? ` over ${args.beats} beats` : ""}`, () => {
          for (const k of set) this._move(knobEl(args.deck, map[k]), args[k], args.beats, d);
        });
      },
    };

    T.set_filter = {
      description: "Sweep a deck's filter: below 0 is low-pass (muffled), above 0 is high-pass (thin), 0 is off. Optionally fade over `beats`.",
      input: obj({ deck: deckProp, value: knobProp("Filter"), beats: rampProp, at: atProp }, ["deck", "value"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        return this._when(args, d, `Deck ${args.deck} filter ${args.value}${args.beats ? ` over ${args.beats} beats` : ""}`,
          () => this._move(knobEl(args.deck, "filter"), args.value, args.beats, d));
      },
    };

    T.set_volume = {
      description: "Set a deck's channel fader (0-1), optionally fading over `beats`.",
      input: obj({ deck: deckProp, value: { type: "number", minimum: 0, maximum: 1 }, beats: rampProp, at: atProp }, ["deck", "value"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        return this._when(args, d, `Deck ${args.deck} volume ${args.value}${args.beats ? ` over ${args.beats} beats` : ""}`,
          () => this._move(this._q(`[data-fader="${d.i}"]`), args.value, args.beats, d));
      },
    };

    T.set_crossfader = {
      description: "Move the crossfader: 0 = only deck A, 0.5 = both, 1 = only deck B. Optionally fade over `beats`.",
      input: obj({ value: { type: "number", minimum: 0, maximum: 1 }, beats: rampProp, at: atProp }, ["value"]),
      needsEngine: true,
      run: async args => {
        return this._when(args, null, `Crossfader ${args.value}${args.beats ? ` over ${args.beats} beats` : ""}`,
          () => this._move(this._q(".mx-cross"), args.value, args.beats, null));
      },
    };

    T.set_fx = {
      description: `Set a deck's beat-synced effect: type (${FX_TYPES.join(", ")}), length in beats (${FX_BEATS.join(", ")}), depth 0-1, on/off.`,
      input: obj({
        deck: deckProp,
        type: { type: "string", enum: FX_TYPES },
        beats: { type: "number", enum: FX_BEATS, description: `One of ${FX_BEATS.join(", ")}` },
        depth: { type: "number", minimum: 0, maximum: 1 },
        on: { type: "boolean" },
        at: atProp,
      }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        if (args.beats !== undefined && !FX_BEATS.includes(args.beats)) throw new Error(`beats must be one of ${FX_BEATS.join(", ")}`);
        const root = this.view._deckRoot(d.i);
        return this._when(args, d, `Deck ${args.deck} FX ${[args.type, args.beats && `${args.beats} beats`, args.depth !== undefined && `depth ${args.depth}`, args.on !== undefined && (args.on ? "on" : "off")].filter(Boolean).join(", ")}`, () => {
          if (args.type) { const s = root.querySelector(".mx-fx-type"); s.value = args.type; }
          if (args.beats !== undefined) { const s = root.querySelector(".mx-fx-beats"); s.value = String(FX_BEATS.indexOf(args.beats)); }
          if (args.depth !== undefined) root.querySelector(".mx-fx-depth").value = String(args.depth);
          if (args.on !== undefined) {
            const b = root.querySelector(".mx-fx-on");
            b.setAttribute("aria-pressed", String(args.on));
            b.classList.toggle("selected", args.on);
          }
          this.view._pushFx(d.i);
          this._flash(...root.querySelectorAll(".mx-fx select, .mx-fx input, .mx-fx-on"));
        });
      },
    };

    T.echo_out = {
      description: "Echo out a group of a deck's stems (vocals, instrumental or all): on = they leave the mix and ring out in time " +
        "(e.g. echo out vocals before a drop); on:false brings them back. get_state shows each deck's echo_out.",
      input: obj({ deck: deckProp, stems: { type: "string", enum: Object.keys(ECHO_SEL) }, on: { type: "boolean", description: "Default true" }, at: atProp }, ["deck", "stems"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        if (!d.track?.stems) throw new Error(`Deck ${args.deck} has no stems loaded`);
        const on = args.on ?? true;
        return this._when(args, d, `Echo ${on ? "out" : "back in"} ${args.stems} on deck ${args.deck}`, () => this._echo(d, args.stems, on));
      },
    };

    T.reset_deck = {
      description: "Put a deck's sound back to neutral: all stems on at full level, EQ/filter/gain flat, fader up, echo and effect off, loop released. Stops fades on its controls.",
      input: obj({ deck: deckProp, at: atProp }, ["deck"]),
      needsEngine: true,
      run: async args => {
        const d = this._deck(args.deck);
        return this._when(args, d, `Reset deck ${args.deck}`, () => this._resetDeck(d));
      },
    };

    T.blend = {
      description: "Mix from the playing deck into the other deck in one call: loads project_id onto the free deck if given, preps it " +
        "(reset, seek to mix_in_bar/section, sync on) and schedules the whole transition on the outgoing deck's beat grid as one plan. " +
        STYLE_HELP + ' start: "next_phrase" (default), "next_bar", "mix_out" (the last 8-bar phrase that still fits before the song ends) or {"bar": N}. ' +
        "Returns the plan (id, start and end bars); cancel_scheduled {plan} stops it. Fails up front if the song is too short for it.",
      input: obj({
        from: deckProp,
        project_id: { type: "string", description: "Song to load onto the free deck first (optional if it is already loaded)" },
        style: { type: "string", enum: STYLES },
        bars: { type: "integer", minimum: 1, maximum: 64, description: "Transition length in bars (default 16; ignored by slam)" },
        start: {
          oneOf: [
            { type: "string", enum: ["next_bar", "next_phrase", "mix_out"] },
            { type: "object", properties: { bar: { type: "integer", minimum: 1 } }, required: ["bar"] },
          ],
        },
        mix_in_bar: { type: "integer", minimum: 1, description: "Bar of the incoming song to start from (default 1)" },
        mix_in_section: { type: "string", description: "Or start the incoming song at the first section with this name" },
        use_saved: { type: "boolean", description: "Use the saved transition for this pair if there is one (default true; a given style overrides it)" },
      }),
      needsEngine: true,
      run: async args => this._blend(args),
    };

    T.run_plan = {
      description: "Schedule several tool calls as one plan, all timed now against the same beat grid: " +
        '[{"tool": "set_stems", "args": {"deck": "B", "mute": {"bass": false}, "at": {"bar": 65}}}, ...]. Every step is checked before ' +
        "anything is scheduled; steps without `at` run straight away, in order. cancel_scheduled {plan} cancels the rest. Use blend for standard transitions.",
      input: obj({
        label: { type: "string" },
        steps: { type: "array", maxItems: 64, items: obj({ tool: { type: "string" }, args: { type: "object" } }, ["tool"]) },
      }, ["steps"]),
      needsEngine: true,
      run: async ({ label, steps }) => {
        if (!steps.length) throw new Error("steps is empty");
        const prepared = steps.map((st, k) => {
          const tool = this.tools[st.tool];
          if (!tool) throw new Error(`steps[${k}]: unknown tool "${st.tool}"`);
          if (NOT_IN_PLAN.has(st.tool)) throw new Error(`steps[${k}]: ${st.tool} cannot be part of a plan`);
          const args = st.args ?? {};
          const err = check(tool.input, args, `steps[${k}].args`);
          if (err) throw new Error(err);
          const deck = args.deck ? this._deck(args.deck) : null;
          const timing = this._resolveAt(args.at, deck, args.clock);
          const { at, clock, ...now } = args;
          return { tool, name: st.tool, args: now, timing };
        });
        const plan = { id: this._nextId++, label: label || `Plan of ${steps.length} steps`, status: "scheduled", style: null, from: null, to: null };
        const timed = prepared.filter(p => p.timing).map(p => p.timing);
        const first = timed.sort((a, b) => a.deadline - b.deadline)[0], last = timed[timed.length - 1];
        plan.start_bar = first?.bar ?? null;
        plan.end_bar = last?.bar ?? null;
        for (const st of prepared) {
          this.pending.push({
            id: this._nextId++, plan: plan.id, timing: st.timing, when: st.timing ? this._whenText(st.timing) : null,
            label: `${st.name} ${JSON.stringify(st.args)}`,
            fn: () => st.tool.run(st.args).then(r => { if (r?.scheduled) throw new Error("step scheduled again"); }),
          });
        }
        this.plans.push(plan);
        this._note(`${plan.label}: scheduled`);
        return { plan: this._planState(plan) };
      },
    };

    T.wait_until = {
      description: "Wait (up to timeout_sec, max 120) until something happens, then return a short state: a deck reaches a bar, a section " +
        "starts, a deck has bars_left bars to go, a plan finishes, the user answers the Up next card, or seconds pass. Use instead of polling get_state.",
      input: obj({
        deck: deckProp,
        bar: { type: "integer", minimum: 1 },
        section: { type: "string" },
        bars_left: { type: "integer", minimum: 0 },
        plan: { type: "integer", minimum: 1 },
        up_next_response: { type: "boolean" },
        seconds: { type: "number", minimum: 0, maximum: 120 },
        timeout_sec: { type: "number", minimum: 1, maximum: 120 },
      }),
      needsEngine: true,
      run: async args => {
        const d = args.deck ? this._deck(args.deck) : null;
        if ((args.bar || args.section || args.bars_left !== undefined) && !d?.track?.grid) throw new Error("bar, section and bars_left need a deck with a song");
        const t0 = performance.now();
        const sectionNow = () => this._deckState(d).section?.label?.toLowerCase() ?? "";
        const startSection = args.section ? sectionNow() : null;
        const responded = this._lastResponse;
        const met = () => {
          if (args.seconds !== undefined && performance.now() - t0 >= args.seconds * 1000) return "time passed";
          if (args.bar && d.barBeat >= (args.bar - 1) * 4 - 0.05) return `deck ${args.deck} reached bar ${args.bar}`;
          if (args.section && sectionNow().includes(args.section.toLowerCase()) && !startSection.includes(args.section.toLowerCase())) return `${args.section} started on deck ${args.deck}`;
          if (args.bars_left !== undefined && (this._endBeat(d) - d.barBeat) / 4 <= args.bars_left) return `deck ${args.deck} has ${args.bars_left} bars left`;
          if (args.plan) { const p = this.plans.find(x => x.id === args.plan); if (!p || p.status !== "scheduled") return `plan ${args.plan} ${p?.status ?? "finished"}`; }
          if (args.up_next_response && this._lastResponse !== responded) return `user chose ${this._lastResponse.response}`;
          return null;
        };
        const limit = (args.timeout_sec ?? 60) * 1000;
        let why;
        while (!(why = met()) && performance.now() - t0 < limit) await new Promise(r => setTimeout(r, 50));
        const brief = this.decks.map(x => {
          const s = this._deckState(x);
          return s.loaded ? { deck: s.deck, title: s.title, playing: s.playing, bar: s.bar, beat_in_bar: s.beat_in_bar, remaining_sec: s.remaining_sec, section: s.section?.label ?? null } : { deck: s.deck, loaded: false };
        });
        return { reached: !!why, why: why ?? "timed out", waited_sec: +((performance.now() - t0) / 1000).toFixed(1), decks: brief,
          ...(args.up_next_response && this._lastResponse !== responded ? { up_next: this._lastResponse } : {}) };
      },
    };

    T.suggest_next = {
      description: "Rank songs from the library to play after a deck's song (default: the playing deck), by key (Camelot wheel) and tempo " +
        "(half/double time allowed), skipping songs already loaded or played this session. Each result has a score, reason, recommended " +
        "transition style and data-quality flags.",
      input: obj({ deck: deckProp, limit: { type: "integer", minimum: 1, maximum: 20 }, include_played: { type: "boolean" }, include_mashups: { type: "boolean" }, exclude: { type: "array", items: { type: "string" } } }),
      run: async args => {
        const d = args.deck ? this._deck(args.deck) : (this.decks.find(x => x.playing && x.track) ?? this.decks.find(x => x.track));
        if (!d?.track) throw new Error("No song is loaded to suggest from");
        const tracks = await this._libraryTracks();
        const exclude = [...(args.exclude ?? []), ...this.decks.map(x => x.track?.id).filter(Boolean), ...(args.include_played ? [] : this.played)];
        const cur = this._meta(d);
        const pool = args.include_mashups ? tracks : tracks.filter(t => t.kind !== "mashup");
        const list = suggest(cur, pool, { exclude, limit: args.limit ?? 5 });
        return {
          from: { deck: DECKS[d.i], title: d.track.title, camelot: camelot(d.track.key)?.code ?? null, bpm: cur.bpm && +cur.bpm.toFixed(1) },
          suggestions: list.map(x => ({ project_id: x.track.id, title: x.track.title, camelot: x.camelot, bpm: x.track.bpm ?? null, score: x.score, style: x.style, reason: x.reason, flags: x.flags })),
        };
      },
    };

    T.plan_set = {
      description: "Order songs into a set so each transition fits by key and tempo (like a smart reorder). Default: every single (non-mashup) song in the library.",
      input: obj({ project_ids: { type: "array", items: { type: "string" }, maxItems: 60 }, first: { type: "string", description: "project_id to start with" } }),
      run: async ({ project_ids, first }) => {
        const tracks = await this._libraryTracks();
        const pool = project_ids ? project_ids.map(id => tracks.find(t => t.id === id) ?? (() => { throw new Error(`No song ${id}`); })()) : tracks.filter(t => t.kind !== "mashup");
        const { order, total } = orderSet(pool, { first });
        return {
          total_score: total,
          order: order.map((t, k) => ({
            project_id: t.id, title: t.title, camelot: camelot(t.key)?.code ?? null, bpm: t.bpm ?? null,
            ...(k ? { from_previous: (({ score, style, reason }) => ({ score, style, reason }))(scorePair(order[k - 1], t)) } : {}),
          })),
        };
      },
    };

    T.show_up_next = {
      description: "Show the Up next card (bottom right of the Mix page) with a song, why it fits, and a countdown bar. The user can press Mix in, " +
        "Load or dismiss; read their choice with wait_until {up_next_response: true} or get_state.up_next. auto_mix: true also loads it and " +
        "schedules a blend at the outgoing song's mix-out point (the card counts down to it; dismissing cancels it).",
      input: obj({
        project_id: { type: "string" },
        reason: { type: "string", description: "One short line the user sees, e.g. \"Same key, +2% tempo, keeps the energy up\"" },
        style: { type: "string", enum: STYLES },
        bars: { type: "integer", minimum: 1, maximum: 64 },
        auto_mix: { type: "boolean" },
        from: deckProp,
      }, ["project_id"]),
      needsEngine: true,
      run: async args => this._showUpNext(args),
    };

    T.hide_up_next = {
      description: "Take the Up next card down (cancels its scheduled blend, if any).",
      input: obj({}),
      run: async () => {
        if (this.upNext?.plan) this._cancelPlan(this.upNext.plan);
        this._hideUpNext("hidden by agent");
        return { up_next: null };
      },
    };

    T.auto_suggest = {
      description: "Turn the automatic Up next suggestion on or off (when one song is playing with under 90 s left, the page suggests the best next song itself).",
      input: obj({ on: { type: "boolean" } }, ["on"]),
      run: async ({ on }) => { this.autoSuggest = on; return { auto_suggest: on }; },
    };


    T.edit_transition = {
      description: "Change a scheduled blend before it starts: style, length in bars, start bar on the outgoing song, or the incoming " +
        "song's start bar. Replaces the plan (new id returned). The transition editor on the Mix page uses this too.",
      input: obj({
        plan: { type: "integer", minimum: 1 },
        style: { type: "string", enum: STYLES },
        bars: { type: "integer", minimum: 1, maximum: 64 },
        start_bar: { type: "integer", minimum: 1 },
        mix_in_bar: { type: "integer", minimum: 1 },
      }, ["plan"]),
      needsEngine: true,
      run: async args => this._editPlan(args.plan, args),
    };

    T.save_transition = {
      description: "Save a transition for a pair of songs so blend replays it the same way (style, length, start bar, incoming start bar). " +
        "With no arguments it saves the last finished blend. blend uses a saved transition automatically unless given a style.",
      input: obj({
        from_project: { type: "string" }, to_project: { type: "string" },
        style: { type: "string", enum: STYLES.filter(s => s !== "auto") },
        bars: { type: "integer", minimum: 1, maximum: 64 },
        start_bar: { type: "integer", minimum: 1, description: "Bar of the outgoing song where the transition starts" },
        mix_in_bar: { type: "integer", minimum: 1 },
        note: { type: "string" },
      }),
      run: async args => {
        const last = this.lastBlend;
        const body = args.from_project || args.to_project
          ? { from: args.from_project, to: args.to_project, style: args.style, bars: args.bars, start_bar: args.start_bar, mix_in_bar: args.mix_in_bar, note: args.note }
          : last ? { from: last.from_project, to: last.to_project, style: args.style ?? last.style, bars: args.bars ?? last.bars ?? undefined, start_bar: args.start_bar ?? last.start_bar, mix_in_bar: args.mix_in_bar ?? last.mix_in_bar, note: args.note }
          : null;
        if (!body) throw new Error("No blend has finished yet: give from_project, to_project and style");
        const res = await fetch("/api/transitions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not save");
        await this._savedTransitions(true);
        if (last && last.from_project === body.from && last.to_project === body.to) last.saved = true;
        this._buttons();
        this._note(`Saved transition ${body.from} → ${body.to}`);
        return { transition: data.transition };
      },
    };

    T.list_transitions = {
      description: "List saved transitions (newest first).",
      input: obj({}),
      run: async () => ({ transitions: Object.values(await this._savedTransitions(true)) }),
    };

    T.delete_transition = {
      description: "Forget the saved transition for a pair of songs.",
      input: obj({ from_project: { type: "string" }, to_project: { type: "string" } }, ["from_project", "to_project"]),
      run: async ({ from_project, to_project }) => {
        const res = await fetch("/api/transitions/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: from_project, to: to_project }) });
        await this._savedTransitions(true);
        if (!res.ok) throw new Error("No saved transition for that pair");
        return { deleted: true };
      },
    };

    T.queue = {
      description: "Read or change the Auto DJ queue (songs it plays next, in order). set replaces it, add appends; order \"smart\" " +
        "reorders by key and tempo from the playing song, \"shuffle\" randomises. When the queue is empty Auto DJ picks the best suggestion.",
      input: obj({
        set: { type: "array", items: { type: "string" }, maxItems: 100 },
        add: { type: "array", items: { type: "string" }, maxItems: 100 },
        remove: { type: "array", items: { type: "string" }, maxItems: 100 },
        clear: { type: "boolean" },
        order: { type: "string", enum: ["as_given", "smart", "shuffle"] },
      }),
      run: async args => {
        const tracks = await this._libraryTracks();
        const known = id => { if (!tracks.some(t => t.id === id)) throw new Error(`No song ${id}`); return id; };
        if (args.clear) this.queue = [];
        if (args.set) this.queue = args.set.map(known);
        if (args.add) this.queue.push(...args.add.map(known).filter(id => !this.queue.includes(id)));
        if (args.remove) this.queue = this.queue.filter(id => !args.remove.includes(id));
        if (args.order === "shuffle") for (let k = this.queue.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [this.queue[k], this.queue[j]] = [this.queue[j], this.queue[k]]; }
        if (args.order === "smart" && this.queue.length > 1) {
          const cur = this.decks.find(d => d.playing && d.track) ?? this.decks.find(d => d.track);
          const pool = this.queue.map(id => tracks.find(t => t.id === id));
          const start = cur?.track ? { id: cur.track.id, key: cur.track.key, bpm: cur.track.grid ? cur.bpm : null } : null;
          this.queue = orderSet(start ? [start, ...pool] : pool, { first: start?.id }).order.map(t => t.id).filter(id => id !== start?.id);
        }
        this.dispatchEvent(new Event("queuechange"));
        return { queue: this.queue.map(id => { const t = tracks.find(x => x.id === id); return { project_id: id, title: t.title, camelot: camelot(t.key)?.code ?? null, bpm: t.bpm ?? null }; }) };
      },
    };

    T.auto_dj = {
      description: "Turn Auto DJ on or off. On: about 100 s before the playing song ends it takes the next song from the queue (or the best " +
        "suggestion), shows it on the Up next card and blends into it at the mix-out point, using a saved transition for the pair if there is one. " +
        "The user can dismiss the card to skip that song. If nothing is playing, it starts the first queued (or loaded) song on deck A.",
      input: obj({ on: { type: "boolean" }, style: { type: "string", enum: STYLES }, bars: { type: "integer", minimum: 1, maximum: 64 } }, ["on"]),
      needsEngine: true,
      run: async ({ on, style, bars }) => {
        this.autoDj = on;
        if (style) this.djStyle.style = style;
        if (bars) this.djStyle.bars = bars;
        this._buttons();
        let started = null;
        if (on && !this.decks.some(d => d.playing)) {
          const a = this.decks[0];
          const id = this.queue.shift() ?? a.track?.id ?? this.decks[1].track?.id ?? (await this._libraryTracks()).find(t => t.kind !== "mashup")?.id;
          if (!id) throw new Error("Nothing to play: queue a song first");
          const d = this.decks.find(x => x.track?.id === id) ?? a;
          if (d.track?.id !== id) await this.view.loadToDeck(id, d.i);
          this._resetDeck(d);
          d.play();
          started = { deck: DECKS[d.i], title: d.track?.title };
        }
        if (!on && this.upNext?.auto_mix) { if (this.upNext.plan) this._cancelPlan(this.upNext.plan); this._hideUpNext("auto dj off"); }
        this._note(`Auto DJ ${on ? "on" : "off"}`);
        return this._checkAudio({ auto_dj: { on, ...this.djStyle, queue: this.queue.slice() }, ...(started ? { started } : {}) });
      },
    };

    T.cancel_scheduled = {
      description: "Cancel scheduled actions: one action by id, a whole plan by plan id, or (with neither) everything including running fades and plans.",
      input: obj({ id: { type: "integer", minimum: 1 }, plan: { type: "integer", minimum: 1 } }),
      run: async ({ id, plan }) => {
        if (plan) {
          if (!this.plans.some(p => p.id === plan && p.status === "scheduled")) throw new Error(`No scheduled plan ${plan}`);
          return { cancelled: this._cancelPlan(plan) };
        }
        if (!id) for (const p of this.plans) if (p.status === "scheduled") this._cancelPlan(p.id);
        const before = this.pending.length;
        this.pending = id ? this.pending.filter(p => p.id !== id) : [];
        if (!id) this.ramps = [];
        const n = before - this.pending.length;
        this._note(id ? `Cancelled action ${id}` : "Cancelled all scheduled actions and fades");
        return { cancelled: n };
      },
    };

    T.list_tools = {
      description: "List these tools with their input schemas.",
      input: obj({}),
      run: async () => ({ tools: this.list() }),
    };

    return T;
  }
}

// The automation a transition style draws, per deck: points [beat from start, level 0-1]
// (filter -1..1). Two points on the same beat make a step. Drawn over the two-song view.
export function styleCurves(style, L) {
  const step = (at, a, b) => [[at, a], [at, b]];
  switch (style) {
    case "fade": return {
      inc: { volume: [[0, 0], [L / 2, 1]] },
      out: { volume: [[L / 2, 1], [L, 0]] },
    };
    case "rise": return {
      inc: { volume: step(L, 0, 1) },
      out: { filter: [[0, 0], [L, 0.6]], ...(L >= 8 ? { vocals: step(L - 4, 1, 0) } : {}), volume: step(L, 1, 0) },
    };
    case "melt": return {
      inc: { volume: [[0, 0], [L / 2, 1]], bass: step(L / 2, 0, 1), vocals: step(L, 0, 1) },
      out: { filter: [[0, 0], [L, -0.6]], bass: step(L / 2, 1, 0), volume: [[L, 1], [L + 4, 0]] },
    };
    case "slam": return {
      inc: { volume: step(0, 0, 1) },
      out: { volume: [[0, 1], [1, 0]] },
    };
    default: return {
      inc: { drums: step(0, 0, 1), bass: step(L / 2, 0, 1), melody: step((3 * L) / 4, 0, 1), vocals: step(L, 0, 1) },
      out: { bass: step(L / 2, 1, 0), melody: step((3 * L) / 4, 1, 0), vocals: step(L, 1, 0), volume: [[L, 1], [L + 8, 0]] },
    };
  }
}

function fmt(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export { DECKS, STEM_NAMES };
