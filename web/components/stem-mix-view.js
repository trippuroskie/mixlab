import { MixEngine, STEMS, FX_TYPES, FX_BEATS } from "../mix/engine.js";
import { Deck, TEMPO_RANGES, LOOP_SIZES, HOT_CUES } from "../mix/deck.js";
import { loadProject, ENV_BLOCK } from "../mix/loader.js";
import { beatPos, timeAt } from "../mix/grid.js";
import { MixTools } from "../mix/tools.js";

// Deck slot colours follow the Studio track palette: Vocal = lead, Melody = other, Bass, Drums.
const ROLE_COLORS = ["#d99599", "#82b8ac", "#a5a1d5", "#80aacb"];
const MIX_COLOR = "#afb5b8";
// Stem lanes use the Studio track colours (vocal, melody, bass, drums) so both views read the same.
const LANE_COLORS = ["#ec6a68", "#3cb9a4", "#9b63db", "#3f8fe3"];
const LANE_LEDS = 7;
const gainDb = v => (v <= 0.001 ? "−∞" : (20 * Math.log10(v)).toFixed(1).replace("-", "−"));
const DECK_COLORS = ["#bdb8f2", "#e8b77f"];
const CUE_COLORS = ["#d99599", "#e8b77f", "#a6c28a", "#80aacb"];
const ZOOMS = [4, 6, 8, 12, 16, 24];
const METER_DB = [0, -1, -2, -3, -4, -6, -8, -10, -12, -15, -18, -21, -24, -30, -36]; // LED meter steps, top first
const BEATVIEW_HEIGHT = 196, MIN_BEATVIEW = 110, MIN_DECK_SCALE = 0.6, FIT_MARGIN = 12;
const JOG_DEG_PER_SEC = 200; // platter turns at 33⅓ rpm at normal speed

function fmt(sec) {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

function shortKey(key) {
  if (!key) return "—";
  const [note, mode] = key.split(" ");
  const pretty = note.replace(/^([A-G])b/, "$1♭").replace(/^([A-G])#/, "$1♯");
  return mode === "minor" ? `${pretty}m` : pretty;
}

function splitTitle(title) {
  const parts = (title || "").split(/\s+[-–—|]\s+/);
  return parts.length > 1 ? [parts[1], parts[0]] : [title || "", ""];
}

function trackNames(track) {
  const p = track.project;
  if (p.kind === "mashup") return [p.title, "Mashup"];
  const [title, artist] = splitTitle(p.title);
  return [title, p.source?.artist || artist || p.source?.uploader || ""];
}

function setupCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w, h };
}

// Reference level so quiet and loud songs fill the lanes alike.
function envReference(track) {
  const env = track.env;
  const n = env[0].length;
  const totals = [];
  for (let b = 0; b < n; b += 7) totals.push(env.reduce((sum, e) => sum + (e[b] || 0), 0));
  totals.sort((a, b) => a - b);
  return Math.max(0.05, totals[Math.floor(totals.length * 0.98)] || 1);
}

// Stacked, mirrored stem waveform for one column: drums at the centre, vocals outermost.
function drawColumn(g, track, gains, b0, b1, x, w, mid, half, alpha) {
  const env = track.env;
  const order = env.length === 4 ? [3, 2, 1, 0] : [0];
  let y = 0;
  for (const s of order) {
    const e = env[s];
    let peak = 0;
    for (let b = b0; b <= b1; b++) if (e[b] > peak) peak = e[b];
    // Muted stems still show (faintly, below), so you can see what is waiting to come in.
    const amp = peak * (gains && gains[s] > 0 ? gains[s] : 1) / track.envRef * half;
    if (amp < 0.3) continue;
    g.globalAlpha = alpha * (gains && gains[s] === 0 ? 0.25 : 1);
    g.fillStyle = env.length === 4 ? ROLE_COLORS[s] : MIX_COLOR;
    const top = Math.min(half, y + amp);
    g.fillRect(x, mid - top, w, top - y);
    g.fillRect(x, mid + y, w, top - y);
    y = top;
  }
  g.globalAlpha = 1;
}

function icon(path) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
const ICONS = {
  caret: '<path fill="currentColor" stroke="none" d="M7 9h10l-5 6z"/>',
  play: '<path fill="currentColor" stroke="none" d="M8 5.5v13l11-6.5z"/>',
  pause: '<path d="M9 6v12m6-12v12" stroke-width="2.5"/>',
  sync: '<path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3"/><path d="M18 3v4h-4M6 21v-4h4"/>',
  lock: '<rect x="6" y="10" width="12" height="10" rx="2"/><path d="M9 10V7a3 3 0 0 1 6 0v3"/>',
  minus: '<path d="M6 12h12"/>',
  plus: '<path d="M12 6v12M6 12h12"/>',
  loop: '<path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/>',
  mix: '<path d="M4 7h10M4 17h6m4 0h6M18 7h2"/><circle cx="16" cy="7" r="2"/><circle cx="12" cy="17" r="2"/>',
  playpause: '<path fill="currentColor" stroke="none" d="M3 6v12l8.5-6z"/><path d="M15.5 6.5v11M20 6.5v11" stroke-width="2.4"/>',
  prev: '<path d="M6 6v12" stroke-width="2"/><path fill="currentColor" stroke="none" d="M13 12l6-5v10zM7 12l6-5v10z"/>',
  next: '<path d="M18 6v12" stroke-width="2"/><path fill="currentColor" stroke="none" d="M11 12l-6-5v10zM17 12l-6-5v10z"/>',
  rew: '<path fill="currentColor" stroke="none" d="M11 12l8-6v12zM3 12l8-6v12z"/>',
  ff: '<path fill="currentColor" stroke="none" d="M13 12l-8-6v12zM21 12l-8-6v12z"/>',
};

class StemMixView extends HTMLElement {
  constructor() {
    super();
    this.engine = null;
    this.decks = [];
    this.cache = new Map();
    this.zoomIdx = 2;
    this._loads = [null, null];
  }

  connectedCallback() {
    if (this._built) return;
    this._built = true;
    this.className = "mix";
    this.innerHTML = `
      <div class="mix-master" role="toolbar" aria-label="Mix controls">
        <button type="button" class="mx-savemix" hidden title="Save mix: keep the last transition so it replays the same way next time" aria-label="Save mix">${icon(ICONS.plus)}<span class="lbl">Save mix</span></button>
        <button type="button" class="mx-autodj" aria-pressed="false" title="Auto DJ: keep mixing into the next song from the queue or the best suggestion" aria-label="Auto DJ">${icon(ICONS.mix)}<span class="lbl">Auto DJ</span></button>
        <button type="button" class="mx-autosync" title="Auto sync: sync the waiting deck to the playing deck (S)" aria-label="Auto sync">${icon(ICONS.sync)}<span class="lbl">Auto sync</span></button>
        <div class="mx-zoom segments" role="group" aria-label="Waveform zoom">
          <button type="button" data-zoom="-1" aria-label="Zoom in" title="Zoom the waveforms in">${icon(ICONS.plus)}</button>
          <button type="button" data-zoom="1" aria-label="Zoom out" title="Zoom the waveforms out">${icon(ICONS.minus)}</button>
        </div>
      </div>
      <section class="mx-beatview" aria-label="Beat-aligned waveforms"><canvas></canvas>
        <div class="mx-xedit" hidden aria-label="Edit transition">
          <span class="mx-xedit-title">Transition</span>
          <select class="mx-xedit-style" aria-label="Transition style">${["blend", "fade", "rise", "melt", "slam"].map(s => `<option value="${s}">${s[0].toUpperCase() + s.slice(1)}</option>`).join("")}</select>
          <select class="mx-xedit-bars" aria-label="Transition length">${[4, 8, 16, 32].map(b => `<option value="${b}">${b} bars</option>`).join("")}</select>
          <span class="mx-xedit-move"><button type="button" data-move="-4" title="Start 4 bars earlier">${icon(ICONS.minus)}</button><span class="mx-xedit-at"></span><button type="button" data-move="4" title="Start 4 bars later">${icon(ICONS.plus)}</button></span>
          <button type="button" class="mx-xedit-cancel" title="Cancel this transition">Cancel</button>
        </div>
      </section>
      <div class="mx-grid">
        ${[0, 1].map(i => this._deckMarkup(i)).join("")}
        ${this._mixerMarkup()}
      </div>
      ${this._lanesMarkup()}
      <footer class="shortcuts">
        <span><kbd>Q</kbd> / <kbd>P</kbd> Play A / B</span><span><kbd>S</kbd> Auto sync</span>
        <span><kbd>←</kbd> <kbd>→</kbd> Crossfader</span><span class="scrub">Click an overview to jump · Shift-click a hot cue to clear it</span>
      </footer>
      <p class="mx-status" role="status"></p>`;
    this.controls = this.querySelector(".mix-master");
    this._bind();
    this.tools = new MixTools(this);
  }

  _deckMarkup(i) {
    const letter = "AB"[i];
    const pair = (cls, label, a, b) => `<div class="mx-cluster"><span class="mx-cap">${label}</span><div class="mx-pair">${a}${b}</div></div>`;
    return `
      <section class="mx-deck" data-deck="${i}" style="--deck:${DECK_COLORS[i]}">
        <div class="mx-screen">
          <div class="mx-deck-head">
            <span class="mx-letter">${letter}</span>
            <div class="mx-title"><strong>Empty deck</strong><small>Use the ${letter} button on a project</small></div>
            <div class="mx-readout"><b class="mx-bpm">—</b><span><span class="mx-key">—</span> • <span class="mx-pct">+0.00%</span></span></div>
          </div>
          <div class="mx-overview">
            <canvas></canvas>
            <div class="mx-sections"></div>
            <i class="mx-played"></i><i class="mx-head"></i>
            <div class="mx-loading" hidden><span></span><div class="progress"><i></i></div></div>
          </div>
          <div class="mx-times"><b class="mx-elapsed">00:00.0</b><span class="mx-remain">-00:00.0</span><span class="mx-engine"></span></div>
        </div>
        <div class="mx-body">
          <div class="mx-left">
            <div class="mx-cluster">
              <div class="mx-caprow"><span class="mx-cap">Beat loop</span><button type="button" class="mx-round mx-reloop" title="Loop on / off (re-loop the last length)" aria-label="Deck ${letter} loop on or off"></button></div>
              <div class="mx-loops" role="group" aria-label="Loop length in beats">
                ${[1, 2, 4, 8].map(b => `<button type="button" class="mx-pad-round" data-loop="${b}" title="${b}-beat loop">${b}</button>`).join("")}
                <button type="button" class="mx-pad-round" data-resize="0.5" title="Halve the loop">½×</button>
                <button type="button" class="mx-pad-round" data-resize="2" title="Double the loop">2×</button>
              </div>
            </div>
            ${pair("", "Beat jump",
              `<button type="button" class="mx-round" data-jump="-4" title="Jump back one bar" aria-label="Deck ${letter} jump back one bar">${icon(ICONS.prev)}</button>`,
              `<button type="button" class="mx-round" data-jump="4" title="Jump forward one bar" aria-label="Deck ${letter} jump forward one bar">${icon(ICONS.next)}</button>`)}
            ${pair("", "Nudge",
              `<button type="button" class="mx-round" data-nudge="-1" title="Nudge slower (hold)" aria-label="Deck ${letter} nudge slower">${icon(ICONS.rew)}</button>`,
              `<button type="button" class="mx-round" data-nudge="1" title="Nudge faster (hold)" aria-label="Deck ${letter} nudge faster">${icon(ICONS.ff)}</button>`)}
            <button type="button" class="mx-cue mx-big" title="Cue: set while stopped, return while playing">Cue</button>
            <div class="mx-cluster mx-playwrap"><span class="mx-cap">Play/Pause</span>
              <button type="button" class="play mx-play mx-big" aria-label="Deck ${letter} play or pause">${icon(ICONS.playpause)}</button>
            </div>
          </div>
          <div class="mx-center">
            <div class="mx-jog" title="Top: hold and move to scratch · outer ring: turn to bend the speed">
              ${jogRim(i)}
              <div class="mx-jog-platter"><div class="mx-jog-spin"></div></div>
              <div class="mx-jog-display">${jogScreen(i)}
                <div class="mx-jd-text"><b class="mx-jd-bpm">—</b><span class="mx-jd-unit">BPM</span><span class="mx-jd-pct">+0.00%</span></div>
              </div>
            </div>
            <div class="mx-pads">
              <div class="mx-padrule"><span>Stems</span></div>
              <div class="mx-stems">
                ${STEMS.map((name, k) => `
                  <div class="mx-stem" style="--track-color:${ROLE_COLORS[k]}">
                    <button type="button" class="mx-stem-btn" data-stem="${k}" aria-pressed="true">${name}</button>
                    <input class="mx-range mx-stem-level" type="range" min="0" max="1" step="0.01" value="1" data-level="${k}" aria-label="Deck ${letter} ${name} level">
                  </div>`).join("")}
              </div>
              <div class="mx-cues">${Array.from({ length: HOT_CUES }, (_, n) => `<button type="button" data-hot="${n}" style="--cue:${CUE_COLORS[n]}" title="Hot cue ${n + 1}: set, then jump (Shift-click clears)">${n + 1}</button>`).join("")}</div>
              <div class="mx-padrule"><span>Hot cue</span></div>
            </div>
          </div>
          <div class="mx-right">
            <div class="mx-hwpair mx-presets" role="group" aria-label="Stem presets">
              <button type="button" class="mx-hw" data-preset="acapella">Acapella</button>
              <button type="button" class="mx-hw" data-preset="instrumental">Instrumental</button>
            </div>
            <div class="mx-hwpair mx-echoes" role="group" aria-label="Echo out">
              <button type="button" class="mx-hw" data-echo="1000" title="Echo out the vocal">Vox echo</button>
              <button type="button" class="mx-hw" data-echo="0111" title="Echo out everything but the vocal">Inst echo</button>
            </div>
            <div class="mx-hwpair">
              <button type="button" class="mx-hw mx-sync" title="Match tempo and beat 1 to the other deck">Sync</button>
              <button type="button" class="mx-hw mx-keylock" title="Key lock: keep the pitch when the tempo changes">Key lock</button>
            </div>
            <div class="mx-tempohead"><span class="mx-cap">Tempo</span><button type="button" class="mx-led mx-tempo-reset" title="Tempo reset: back to the song's own speed" aria-label="Deck ${letter} tempo reset"></button></div>
            <div class="mx-tempo">
              <div class="mx-tempo-side">
                <button type="button" class="mx-range-btn" title="Tempo range">±8%</button>
                <i class="mx-zero-led" title="Lit at the song's own tempo"></i>
              </div>
              <div class="mx-tempo-slot">
                <span class="mx-tempo-sign">−</span>
                <div class="mx-tempo-track"><div class="mx-tempo-ticks" aria-hidden="true">${"<i></i>".repeat(17)}</div>
                  <input class="mx-range mx-tempo-range mx-vertical" type="range" min="-1" max="1" step="0.0025" value="0" aria-label="Deck ${letter} tempo">
                </div>
                <span class="mx-tempo-sign">+</span>
                <span class="mx-cap">Tempo</span>
              </div>
            </div>
          </div>
        </div>
        <div class="mx-fxbar mx-fx">
          <span class="mx-cap">FX</span>
          <select class="mx-fx-type" aria-label="Deck ${letter} effect">${FX_TYPES.map(t => `<option>${t}</option>`).join("")}</select>
          <select class="mx-fx-beats" aria-label="Deck ${letter} effect beats">${FX_BEATS.map((b, k) => `<option value="${k}" ${b === 1 ? "selected" : ""}>${b < 1 ? `1/${1 / b}` : b} beat${b > 1 ? "s" : ""}</option>`).join("")}</select>
          <span class="mx-cap">Depth</span>
          <input class="mx-range mx-fx-depth" type="range" min="0" max="1" step="0.01" value="0.5" aria-label="Deck ${letter} effect depth">
          <button type="button" class="mx-hw mx-fx-on" aria-pressed="false">On</button>
        </div>
      </section>`;
  }

  _lanesMarkup() {
    const leds = Array.from({ length: LANE_LEDS * 2 }, (_, k) => `<b data-row="${LANE_LEDS - 1 - Math.floor(k / 2)}"></b>`).join("");
    return `
      <section class="mx-tracks" aria-labelledby="mx-tracks-title">
        <div class="mx-tracks-head">
          <div><h2 id="mx-tracks-title">Stem tracks</h2><span class="sync">Each deck's stems on their own lane · centre line is the playhead · click a lane to jump</span></div>
          <button type="button" class="mx-tracks-toggle" aria-expanded="true" aria-controls="mx-tracks-body" title="Show or hide the stem lanes">${icon(ICONS.caret)}<span>Hide</span></button>
        </div>
        <div class="mx-tracks-body" id="mx-tracks-body">
          <div class="mx-lane-header"><span>Track</span><span class="sm">S / M</span><span>Gain (dB)</span><span>Beat-aligned waveform</span><span class="lvl">Level</span></div>
          ${[0, 1].map(i => `
            <div class="mx-lane-group empty" data-deck="${i}" style="--deck:${DECK_COLORS[i]}">
              <div class="mx-lane-title"><span class="mx-letter">${"AB"[i]}</span><strong>Empty deck</strong><small></small></div>
              ${STEMS.map((name, k) => `
                <div class="mx-lane" data-stem="${k}" style="--track-color:${LANE_COLORS[k]}; --gain:100%">
                  <div class="channel-label"><span class="swatch"></span><div><strong>${name}</strong></div></div>
                  <div class="switches"><button type="button" class="solo" data-lsolo="${k}" aria-label="Solo deck ${"AB"[i]} ${name}" title="Solo">S</button><button type="button" class="mute" data-lmute="${k}" aria-label="Mute deck ${"AB"[i]} ${name}" title="Mute">M</button></div>
                  <div class="fader"><label class="fader-rail"><span class="fader-ticks" aria-hidden="true"></span><i></i><input class="mx-range" type="range" min="0" max="1" step="0.01" value="1" data-llevel="${k}" aria-label="Deck ${"AB"[i]} ${name} level"></label><span class="db">0.0</span></div>
                  <canvas class="mx-lane-wave"></canvas>
                  <div class="rms"><div class="leds" aria-hidden="true">${leds}</div><span>–</span></div>
                </div>`).join("")}
            </div>`).join("")}
        </div>
      </section>`;
  }

  _mixerMarkup() {
    const eq = ch => [["hi", "High"], ["mid", "Mid"], ["lo", "Low"]].map(([band, label]) =>
      `<div class="mx-knobcell"><span class="mx-cap">${label}</span>${dial(band, ch, `${"AB"[ch]} ${label}`)}<span class="mx-minmax"><i>−26</i><i>+6</i></span></div>`).join("");
    // LED meter: 15 segments, top = 0 dBFS. Real dB steps, so the scale beside them is honest.
    const segs = METER_DB.map(db => `<i class="${db >= -3 ? "red" : db >= -6 ? "orange" : db >= -12 ? "yellow" : ""}"></i>`).join("");
    return `
      <section class="mx-mixer" aria-label="Mixer">
        <div class="mx-mixer-head">${icon(ICONS.mix)}<h2>Mixer</h2><i class="mx-screw"></i></div>
        <div class="mx-toprow">
          <div class="mx-knobcell"><span class="mx-cap">Trim</span>${dial("trim", 0, "A Gain")}<span class="mx-minmax"><i>−12</i><i>+12</i></span></div>
          <div class="mx-knobcell"><span class="mx-cap">Master</span>${dial("master", -1, "Master volume")}<span class="mx-minmax"><i>−∞</i><i>0</i></span></div>
          <div class="mx-knobcell"><span class="mx-cap">Trim</span>${dial("trim", 1, "B Gain")}<span class="mx-minmax"><i>−12</i><i>+12</i></span></div>
        </div>
        <div class="mx-eqrow">
          <div class="mx-eqcol" style="--deck:${DECK_COLORS[0]}"><b class="mx-chletter">A</b>${eq(0)}</div>
          <div class="mx-meterbox"><span class="mx-cap">Level</span>
            <div class="mx-meters">
              <div class="mx-meter" data-ch="0" aria-hidden="true">${segs}</div>
              <div class="mx-dbscale" aria-hidden="true">${METER_DB.map(db => `<span>${db}</span>`).join("")}</div>
              <div class="mx-meter" data-ch="1" aria-hidden="true">${segs}</div>
            </div>
          </div>
          <div class="mx-eqcol right" style="--deck:${DECK_COLORS[1]}">${eq(1)}<b class="mx-chletter">B</b></div>
        </div>
        <div class="mx-filterrow">
          ${[0, 1].map(ch => `<div class="mx-filterbox"><span class="mx-cap">Filter</span>${dial("filter", ch, `${"AB"[ch]} Filter`)}<span class="mx-minmax"><i>Low</i><i>Hi</i></span></div>`).join("")}
        </div>
        <div class="mx-faders">
          ${[0, 1].map(i => `
            <div class="mx-fader${i ? " right" : ""}" style="--deck:${DECK_COLORS[i]}">
              <div class="mx-scale" aria-hidden="true">${["10", "9", "8", "7", "6", "5", "4", "3", "2", "1", "0"].map(t => `<span>${t}</span>`).join("")}</div>
              <input class="mx-range mx-vertical" type="range" min="0" max="1" step="0.01" value="1" data-fader="${i}" aria-label="Deck ${"AB"[i]} volume">
            </div>`).join("")}
        </div>
        <div class="mx-xfader">
          <div class="mx-xlabel" aria-hidden="true"><span>A — Crossfader — B</span></div>
          <div class="mx-xrow">
            <b class="mx-chletter">A</b>
            <div class="mx-xslot">
              <div class="mx-xticks" aria-hidden="true">${"<i></i>".repeat(11)}</div>
              <input class="mx-range mx-cross" type="range" min="0" max="1" step="0.005" value="0.5" aria-label="Crossfader">
            </div>
            <b class="mx-chletter">B</b>
          </div>
        </div>
      </section>`;
  }

  // ---------- setup ----------
  async start() {
    if (this.engine) return this.engine.ready;
    this.engine = new MixEngine();
    this.decks = [0, 1].map(i => new Deck(this, i));
    await this.engine.ready;
    this.engine.setMaster(0.9);
    for (const deck of this.decks) {
      deck.attach();
      deck.addEventListener("change", ({ detail }) => {
        this._render(deck, detail);
        if (detail === "transport") this.dispatchEvent(new Event("deckschange"));
      });
      this._render(deck, "load");
    }
    this._pushFx(0);
    this._pushFx(1);
    // Browsers keep audio off until the person interacts with the page. When an agent starts the
    // mix, the first click or key press anywhere turns the sound on.
    const unlock = () => {
      if (this.engine.ctx.state === "running") return;
      this.engine.resume();
      if (this.querySelector(".mx-status").textContent.includes("enable audio")) this._status("");
    };
    for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, unlock, { capture: true });
    return this.engine.ready;
  }

  // The Mix controls live in the app header once it adopts them, so look them up there.
  control(sel) { return this.controls?.querySelector(sel) ?? null; }

  // Fit the waveforms, decks and mixer into the window: the waveform strip gives up height first
  // (down to MIN_BEATVIEW), then the deck block scales down evenly (not below MIN_DECK_SCALE).
  _fit() {
    if (!this.active || this.hidden) return;
    const grid = this.querySelector(".mx-grid"), beat = this.querySelector(".mx-beatview");
    const room = innerHeight - (beat.getBoundingClientRect().top + scrollY) - FIT_MARGIN;
    const gap = parseFloat(getComputedStyle(this).rowGap) || 0;
    let scale = 1, beatH = BEATVIEW_HEIGHT;
    for (let pass = 0; pass < 3; pass++) {
      const natural = grid.getBoundingClientRect().height / (Number(grid.style.zoom) || 1);
      const over = beatH + gap + natural * scale - room;
      if (Math.abs(over) < 1 && pass) break;
      const spareBeat = BEATVIEW_HEIGHT - MIN_BEATVIEW;
      beatH = BEATVIEW_HEIGHT - Math.max(0, Math.min(spareBeat, beatH + gap + natural - room));
      scale = Math.max(MIN_DECK_SCALE, Math.min(1, (room - beatH - gap) / natural));
      beat.style.height = `${beatH}px`;
      grid.style.zoom = scale === 1 ? "" : scale.toFixed(4);
    }
  }

  setActive(active) {
    this.active = active;
    this.tools?.card?.setActive(active);
    cancelAnimationFrame(this._frame);
    if (active) {
      requestAnimationFrame(() => this._fit());
      this.start().then(() => { this._startBackgroundClock(); this._tick(); });
    } else {
      for (const deck of this.decks) if (deck.playing) deck.pause();
    }
  }

  deckOf(projectId) {
    return this.decks.map((d, i) => (d.track?.id === projectId || this._loads[i]?.id === projectId ? i : -1)).filter(i => i >= 0);
  }

  // Load onto the requested deck, or onto whichever deck is not playing.
  async loadToDeck(projectId, index = null) {
    await this.start();
    if (index == null) {
      const [a, b] = this.decks;
      index = !a.track ? 0 : !b.track ? 1 : a.playing && !b.playing ? 1 : b.playing && !a.playing ? 0 : 1;
    }
    const deck = this.decks[index];
    if (deck.playing) {
      this._status(`Deck ${"AB"[index]} is playing. Stop it before loading another song.`);
      return;
    }
    this._loads[index]?.controller.abort();
    const controller = new AbortController();
    const load = { id: projectId, controller };
    this._loads[index] = load;
    this.dispatchEvent(new Event("deckschange"));
    const root = this._deckRoot(index);
    const box = root.querySelector(".mx-loading");
    box.hidden = false;
    box.querySelector("span").textContent = "Loading stems…";
    box.querySelector(".progress i").style.width = "0%";
    try {
      let track = this.cache.get(projectId);
      if (!track) {
        track = await loadProject(projectId, this.engine.ctx, p => {
          box.querySelector(".progress i").style.width = `${Math.round(p * 100)}%`;
        }, controller.signal);
        track.envRef = envReference(track);
        track.stemRefs = track.env.map(e => {
          const sorted = Array.from(e.filter((_, b) => b % 5 === 0)).sort((a, b) => a - b);
          return Math.max(0.01, sorted[Math.floor(sorted.length * 0.98)] || 1);
        });
        this.cache.set(projectId, track);
        this._trimCache();
      }
      if (this._loads[index] !== load) return;
      deck.load(track);
      this._applyFader(index);
      this._status("");
    } catch (error) {
      if (!controller.signal.aborted) this._status(`Could not load onto deck ${"AB"[index]}: ${error.message}`);
    } finally {
      if (this._loads[index] === load) {
        this._loads[index] = null;
        box.hidden = true;
      }
      this.dispatchEvent(new Event("deckschange"));
    }
  }

  _trimCache() {
    const keep = new Set(this.decks.map(d => d.track?.id).filter(Boolean));
    for (const id of this.cache.keys()) {
      if (this.cache.size <= 3) break;
      if (!keep.has(id)) this.cache.delete(id);
    }
  }

  _deckRoot(i) { return this.querySelector(`.mx-deck[data-deck="${i}"]`); }
  _status(msg) { this.querySelector(".mx-status").textContent = msg; }

  _bind() {
    for (const i of [0, 1]) {
      const root = this._deckRoot(i);
      const deck = () => this.decks[i];
      const ready = () => this.engine && deck()?.track;
      root.querySelector(".mx-play").addEventListener("click", () => ready() && deck().togglePlay());
      root.querySelector(".mx-cue").addEventListener("click", () => ready() && deck().cuePress());
      root.querySelector(".mx-sync").addEventListener("click", () => {
        if (ready() && !deck().toggleSync()) this._status("Sync needs a song with a BPM on both decks.");
      });
      root.querySelector(".mx-keylock").addEventListener("click", () => this.engine && deck().toggleKeylock());
      root.querySelectorAll("[data-nudge]").forEach(button => {
        const dir = Number(button.dataset.nudge);
        button.addEventListener("pointerdown", () => ready() && deck().nudge(true, dir));
        for (const ev of ["pointerup", "pointerleave", "pointercancel"]) button.addEventListener(ev, () => this.engine && deck().nudge(false));
      });
      const tempo = root.querySelector(".mx-tempo-range");
      tempo.addEventListener("input", () => this.engine && deck().setTempo(Number(tempo.value) * TEMPO_RANGES[deck().rangeIdx], true));
      tempo.addEventListener("dblclick", () => this.engine && deck().setTempo(0, true));
      root.querySelector(".mx-range-btn").addEventListener("click", () => this.engine && deck().cycleRange());
      root.querySelector(".mx-tempo-reset").addEventListener("click", () => this.engine && deck().setTempo(0, true));
      root.querySelector(".mx-reloop").addEventListener("click", () => ready() && deck().toggleLoop(deck().loop.beats));
      root.querySelectorAll("[data-jump]").forEach(b => b.addEventListener("click", () => ready() && deck().beatJump(Number(b.dataset.jump))));
      bindJog(root.querySelector(".mx-jog"), () => (ready() ? deck() : null));
      root.querySelectorAll("[data-stem]").forEach(b => b.addEventListener("click", () => ready() && deck().toggleStem(Number(b.dataset.stem))));
      root.querySelectorAll("[data-level]").forEach(r => {
        r.addEventListener("input", () => this.engine && deck().setStemLevel(Number(r.dataset.level), Number(r.value)));
        r.addEventListener("dblclick", () => { r.value = 1; this.engine && deck().setStemLevel(Number(r.dataset.level), 1); });
      });
      root.querySelectorAll("[data-preset]").forEach(b => b.addEventListener("click", () => {
        if (!ready()) return;
        deck().setStemMutes(b.dataset.preset === "acapella" ? [false, true, true, true] : [true, false, false, false]);
      }));
      root.querySelectorAll("[data-echo]").forEach(b => b.addEventListener("click", () => {
        if (ready()) deck().stemEcho([...b.dataset.echo].map(Number));
      }));
      root.querySelectorAll("[data-loop]").forEach(b => b.addEventListener("click", () => ready() && deck().toggleLoop(Number(b.dataset.loop))));
      root.querySelectorAll("[data-resize]").forEach(b => b.addEventListener("click", () => ready() && deck().resizeLoop(Number(b.dataset.resize))));
      root.querySelectorAll("[data-hot]").forEach(b => b.addEventListener("click", e => ready() && deck().hotCue(Number(b.dataset.hot), e.shiftKey)));
      const overview = root.querySelector(".mx-overview");
      overview.addEventListener("pointerdown", e => {
        if (!ready() || e.target.closest("button")) return;
        const rect = overview.getBoundingClientRect();
        deck().seek((e.clientX - rect.left) / rect.width * deck().track.duration);
      });
      for (const sel of [".mx-fx-type", ".mx-fx-beats", ".mx-fx-depth"]) root.querySelector(sel).addEventListener("input", () => this._pushFx(i));
      const fxOn = root.querySelector(".mx-fx-on");
      fxOn.addEventListener("click", () => {
        fxOn.setAttribute("aria-pressed", String(fxOn.getAttribute("aria-pressed") !== "true"));
        fxOn.classList.toggle("selected", fxOn.getAttribute("aria-pressed") === "true");
        this._pushFx(i);
      });
    }
    const lanesToggle = this.querySelector(".mx-tracks-toggle");
    const showLanes = open => {
      lanesToggle.setAttribute("aria-expanded", String(open));
      lanesToggle.querySelector("span").textContent = open ? "Hide" : "Show";
      this.querySelector(".mx-tracks").classList.toggle("collapsed", !open);
      this.querySelector(".mx-tracks-body").hidden = !open;
    };
    try { showLanes(localStorage.getItem("stem-remix.mix-lanes") !== "hidden"); } catch { showLanes(true); }
    lanesToggle.addEventListener("click", () => {
      const open = lanesToggle.getAttribute("aria-expanded") !== "true";
      showLanes(open);
      try { localStorage.setItem("stem-remix.mix-lanes", open ? "shown" : "hidden"); } catch {}
    });
    this.querySelectorAll(".mx-lane-group").forEach(group => {
      const deck = () => this.decks[Number(group.dataset.deck)];
      const ready = () => this.engine && deck()?.track?.stems;
      group.querySelectorAll("[data-lsolo]").forEach(b => b.addEventListener("click", () => ready() && deck().toggleSolo(Number(b.dataset.lsolo))));
      group.querySelectorAll("[data-lmute]").forEach(b => b.addEventListener("click", () => ready() && deck().toggleStem(Number(b.dataset.lmute))));
      group.querySelectorAll("[data-llevel]").forEach(r => {
        r.addEventListener("input", () => this.engine && deck() && deck().setStemLevel(Number(r.dataset.llevel), Number(r.value)));
        r.addEventListener("dblclick", () => { r.value = 1; this.engine && deck() && deck().setStemLevel(Number(r.dataset.llevel), 1); });
      });
      group.querySelectorAll(".mx-lane-wave").forEach(canvas => canvas.addEventListener("pointerdown", e => {
        const d = this.engine && deck();
        if (!d?.track) return;
        const rect = canvas.getBoundingClientRect();
        const span = ZOOMS[this.zoomIdx] * d.rate;
        d.seek(d.pos + ((e.clientX - rect.left) / rect.width - 0.5) * span);
      }));
    });
    this.querySelectorAll(".mx-knob").forEach(knob => {
      const dialEl = knob.closest(".mx-dial");
      const apply = () => {
        drawDial(dialEl, Number(knob.value));
        if (!this.engine) return;
        const ch = Number(knob.dataset.ch), v = Number(knob.value), band = knob.dataset.band;
        if (band === "filter") this.engine.setFilter(ch, v);
        else if (band === "trim") this.engine.setTrim(ch, v * 12);
        else this.engine.setEq(ch, band, v);
        knob.classList.toggle("off-centre", Math.abs(v) > 0.02);
      };
      knob.addEventListener("input", apply);
      bindDial(dialEl, knob);
      drawDial(dialEl, 0);
    });
    this.querySelectorAll("[data-fader]").forEach(f => f.addEventListener("input", () => this._applyFader(Number(f.dataset.fader))));
    const cross = this.querySelector(".mx-cross");
    cross.addEventListener("input", () => this.engine?.setCrossfader(Number(cross.value)));
    cross.addEventListener("dblclick", () => { cross.value = 0.5; this.engine?.setCrossfader(0.5); });
    const master = this.querySelector(".mx-master-range");
    const masterDial = master.closest(".mx-dial");
    master.addEventListener("input", () => { drawDial(masterDial, Number(master.value)); this.engine?.setMaster(Number(master.value)); });
    bindDial(masterDial, master);
    drawDial(masterDial, Number(master.value));
    this.control(".mx-autosync").addEventListener("click", () => this.autoSync());
    // Transition editor: change the pending blend's style, length or start, or cancel it.
    const xedit = this.querySelector(".mx-xedit");
    const editPlan = async changes => {
      const id = Number(xedit.dataset.plan);
      if (!id) return;
      xedit.classList.add("busy");
      const r = await this.tools.call("edit_transition", { plan: id, ...changes });
      xedit.classList.remove("busy");
      xedit.dataset.plan = "";
      if (!r.ok) this._status(r.error);
    };
    xedit.querySelector(".mx-xedit-style").addEventListener("change", e => editPlan({ style: e.target.value }));
    xedit.querySelector(".mx-xedit-bars").addEventListener("change", e => editPlan({ bars: Number(e.target.value) }));
    xedit.querySelectorAll("[data-move]").forEach(b => b.addEventListener("click", () => {
      const p = this.tools.plans.find(x => x.id === Number(xedit.dataset.plan));
      if (p?.record) editPlan({ start_bar: Math.max(1, p.record.start_bar + Number(b.dataset.move)) });
    }));
    xedit.querySelector(".mx-xedit-cancel").addEventListener("click", () => {
      const id = Number(xedit.dataset.plan);
      if (id) this.tools.call("cancel_scheduled", { plan: id });
    });
    this.control(".mx-autodj").addEventListener("click", async () => {
      const r = await this.tools.call("auto_dj", { on: !this.tools.autoDj });
      if (!r.ok) this._status(r.error);
    });
    this.control(".mx-savemix").addEventListener("click", async () => {
      const r = await this.tools.call("save_transition", {});
      this._status(r.ok ? `Saved: ${r.transition.style}, ${r.transition.bars ?? "–"} bars from bar ${r.transition.start_bar}` : r.error);
    });
    this.controls.querySelectorAll("[data-zoom]").forEach(b => b.addEventListener("click", () => {
      this.zoomIdx = Math.max(0, Math.min(ZOOMS.length - 1, this.zoomIdx + Number(b.dataset.zoom)));
    }));
    // Refit when the window or the available width changes (side panel, window resize).
    let fitKey = "";
    const refit = () => {
      const key = `${innerWidth}x${innerHeight}:${this.clientWidth}`;
      if (key !== fitKey) { fitKey = key; requestAnimationFrame(() => this._fit()); }
    };
    addEventListener("resize", refit);
    new ResizeObserver(refit).observe(this);
  }

  _applyFader(i) {
    if (this.engine) this.engine.setFader(i, Number(this.querySelector(`[data-fader="${i}"]`).value));
  }

  _pushFx(i) {
    if (!this.engine?.channels.length) return;
    const root = this._deckRoot(i);
    const deck = this.decks[i];
    const beats = FX_BEATS[Number(root.querySelector(".mx-fx-beats").value)];
    const bpm = deck.bpm || 120;
    this.engine.setFx(i, {
      type: root.querySelector(".mx-fx-type").value,
      on: root.querySelector(".mx-fx-on").getAttribute("aria-pressed") === "true",
      depth: Number(root.querySelector(".mx-fx-depth").value),
      beatSec: beats * 60 / bpm,
    });
  }

  // The deck that has been playing longest leads; the other follows its tempo and beat 1.
  autoSync() {
    if (!this.engine) return;
    const [a, b] = this.decks;
    const lead = a.playing && b.playing ? (a.startedAt <= b.startedAt ? a : b) : a.playing ? a : b.playing ? b : a;
    const follower = lead.other;
    if (!follower.syncTo(lead)) this._status("Sync needs a song with a BPM on both decks.");
  }

  handleKey(event) {
    const key = event.key.toLowerCase();
    if (key === "q" || key === "p") { this.decks[key === "q" ? 0 : 1]?.track && this.decks[key === "q" ? 0 : 1].togglePlay(); return true; }
    if (key === "s") { this.autoSync(); return true; }
    if (key === "arrowleft" || key === "arrowright") {
      const cross = this.querySelector(".mx-cross");
      cross.value = Math.max(0, Math.min(1, Number(cross.value) + (key === "arrowleft" ? -0.05 : 0.05)));
      this.engine?.setCrossfader(Number(cross.value));
      return true;
    }
    return false;
  }

  // ---------- rendering ----------
  _render(deck, what) {
    const root = this._deckRoot(deck.i);
    const t = deck.track;
    if (what === "load") {
      const [title, artist] = t ? trackNames(t) : ["Empty deck", `Use the ${"AB"[deck.i]} button on a project`];
      root.querySelector(".mx-title strong").textContent = title;
      root.querySelector(".mx-title strong").title = t?.title || "";
      root.querySelector(".mx-title small").textContent = artist;
      root.querySelector(".mx-key").textContent = t ? shortKey(t.key) : "—";
      root.querySelector(".mx-engine").textContent = t ? (t.stems ? `${t.roles.filter(Boolean).length} stem groups${t.mode ? ` · ${t.mode}` : ""}` : "Full mix only") : "";
      root.querySelectorAll("[data-level]").forEach(r => { r.value = 1; });
      root.classList.toggle("empty", !t);
      root.classList.toggle("no-stems", Boolean(t && !t.stems));
      this._renderSections(deck);
      this._overviewDirty = true;
    }
    const play = root.querySelector(".mx-play");
    play.setAttribute("aria-pressed", String(deck.playing));
    play.title = deck.playing ? "Pause" : "Play";
    root.classList.toggle("playing", deck.playing);
    root.querySelector(".mx-reloop").classList.toggle("selected", deck.loop.active);
    root.querySelector(".mx-zero-led").classList.toggle("on", Math.abs(deck.tempoPct) < 0.005);
    root.querySelector(".mx-sync").classList.toggle("selected", deck.sync);
    root.querySelector(".mx-keylock").classList.toggle("selected", deck.keylock);
    root.querySelector(".mx-range-btn").textContent = `±${TEMPO_RANGES[deck.rangeIdx]}%`;
    const tempo = root.querySelector(".mx-tempo-range");
    if (document.activeElement !== tempo) tempo.value = deck.tempoPct / TEMPO_RANGES[deck.rangeIdx];
    root.querySelector(".mx-pct").textContent = `${deck.tempoPct >= 0 ? "+" : ""}${deck.tempoPct.toFixed(2)}%`;
    root.querySelectorAll("[data-stem]").forEach(b => {
      const on = deck.stemAudible(Number(b.dataset.stem));
      b.setAttribute("aria-pressed", String(on));
      b.classList.toggle("on", on);
    });
    const mutes = deck.stemMute.join();
    root.querySelector('[data-preset="acapella"]').classList.toggle("selected", mutes === "false,true,true,true");
    root.querySelector('[data-preset="instrumental"]').classList.toggle("selected", mutes === "true,false,false,false");
    root.querySelectorAll("[data-echo]").forEach(b => b.classList.toggle("selected", deck.echo === b.dataset.echo));
    this._renderLanes(deck, what);
    root.querySelectorAll("[data-loop]").forEach(b => b.classList.toggle("selected", deck.loop.active && Number(b.dataset.loop) === deck.loop.beats));
    root.querySelectorAll("[data-hot]").forEach(b => b.classList.toggle("set", deck.hot[Number(b.dataset.hot)] != null));
    if (what === "stems" || what === "stemlevel" || what === "load") this._overviewDirty = true;
    if (what === "tempo" || what === "load") this._pushFx(deck.i);
  }

  _renderLanes(deck, what) {
    const group = this.querySelector(`.mx-lane-group[data-deck="${deck.i}"]`);
    const t = deck.track;
    if (what === "load") {
      const [title, artist] = t ? trackNames(t) : ["Empty deck", ""];
      group.querySelector(".mx-lane-title strong").textContent = title;
      group.querySelector(".mx-lane-title small").textContent = t && !t.stems ? "Full mix only, no stems" : artist;
      group.classList.toggle("empty", !t || !t.stems);
    }
    group.querySelectorAll(".mx-lane").forEach(lane => {
      const k = Number(lane.dataset.stem);
      lane.querySelector(".solo").classList.toggle("engaged", deck.stemSolo[k]);
      lane.querySelector(".mute").classList.toggle("engaged", deck.stemMute[k]);
      lane.classList.toggle("muted", !deck.stemAudible(k));
      const level = lane.querySelector("[data-llevel]");
      if (document.activeElement !== level) level.value = deck.stemLevel[k];
      lane.style.setProperty("--gain", `${deck.stemLevel[k] * 100}%`);
      lane.querySelector(".db").textContent = gainDb(deck.stemLevel[k]);
    });
    const deckRoot = this._deckRoot(deck.i);
    deckRoot.querySelectorAll("[data-level]").forEach(r => {
      if (document.activeElement !== r) r.value = deck.stemLevel[Number(r.dataset.level)];
    });
  }

  _renderSections(deck) {
    const box = this._deckRoot(deck.i).querySelector(".mx-sections");
    box.replaceChildren();
    const t = deck.track;
    if (!t) return;
    const sections = t.sections.filter(s => s.start >= 0 && s.start < t.duration && s.label !== "end").sort((a, b) => a.start - b.start);
    sections.forEach((s, k) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = s.label;
      if (s.label === "chorus") b.className = "chorus";
      b.style.left = `${s.start / t.duration * 100}%`;
      const next = sections[k + 1]?.start ?? t.duration;
      b.style.maxWidth = `max(6px, ${(next - s.start) / t.duration * 100}%)`;
      b.title = `Jump to ${s.label} at ${fmt(s.start)}`;
      b.addEventListener("click", () => deck.seek(s.start));
      box.append(b);
    });
  }

  // Timing work that must keep running when the tab is hidden: deck positions, sync, and the
  // agent's scheduled actions and fades.
  _step() {
    this._lastStep = performance.now();
    for (const deck of this.decks) deck.frame();
    this.tools.frame();
  }

  // Animation frames stop in background tabs; a worker timer (not throttled like page timers)
  // takes over the timing work whenever frames have stalled.
  _startBackgroundClock() {
    if (this._clock) return;
    try {
      const src = "setInterval(() => postMessage(0), 20)";
      this._clock = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      this._clock.onmessage = () => {
        if (this.active && performance.now() - (this._lastStep || 0) > 60) this._step();
      };
    } catch { /* no workers: foreground timing only */ }
  }

  _tick() {
    if (!this.active) return;
    this._step();
    const now = performance.now();
    for (const deck of this.decks) deck.viewPos = deck.smoothPos(now);
    for (const deck of this.decks) this._paintDeck(deck);
    this._paintBeatView();
    this._paintStemLanes();
    this._paintMeters();
    this._frame = requestAnimationFrame(() => this._tick());
  }

  _paintDeck(deck) {
    const root = this._deckRoot(deck.i);
    const t = deck.track;
    root.querySelector(".mx-bpm").textContent = t?.bpm ? deck.bpm.toFixed(1) : "—";
    root.querySelector(".mx-elapsed").textContent = fmt(t ? deck.pos : 0);
    root.querySelector(".mx-remain").textContent = `-${fmt(t ? t.duration - deck.pos : 0)}`;
    const p = t ? deck.pos / t.duration * 100 : 0;
    root.querySelector(".mx-played").style.width = `${p}%`;
    root.querySelector(".mx-head").style.left = `${p}%`;
    this._paintJog(deck, root);
    const cue = root.querySelector(".mx-cue");
    cue.classList.toggle("selected", Boolean(t && !deck.playing && Math.abs(deck.pos - deck.cue) < 0.02));
    const canvas = root.querySelector(".mx-overview canvas");
    if (this._overviewDirty || canvas.width !== Math.round(canvas.clientWidth * (window.devicePixelRatio || 1))) this._paintOverview(deck, canvas);
    if (deck.i === 1) this._overviewDirty = false;
  }

  // Platter turns with the music (33⅓ rpm at normal speed, backwards when scratched back); the
  // centre screen shows tempo, key, the beat in the bar and how far through the song we are.
  _paintJog(deck, root) {
    const t = deck.track, pos = deck.viewPos ?? deck.pos;
    const q = sel => root.querySelector(sel);
    const jog = (root._jog ??= {
      spin: q(".mx-jog-spin"), tick: q(".mx-jd-tick"), prog: q(".mx-jd-progress"), art: q(".mx-jd-art"),
      down: q(".mx-jd-down"), pulse: q(".mx-jd-pulse"), bar: q(".mx-jd-bar"), vox: q(".mx-jd-vox"), inst: q(".mx-jd-inst"),
      bpm: q(".mx-jd-bpm"), pct: q(".mx-jd-pct"), key: q(".mx-jd-key"), screen: q(".mx-jog-display"),
    });
    const deg = t ? (pos * JOG_DEG_PER_SEC) % 360 : 0;
    jog.spin.style.transform = `rotate(${deg.toFixed(2)}deg)`;
    jog.tick.setAttribute("transform", `rotate(${deg.toFixed(2)} 100 100)`);
    const frac = t ? Math.min(0.9999, pos / t.duration) : 0;
    const progKey = Math.round(frac * 720);
    if (jog.progKey !== progKey) { jog.progKey = progKey; jog.prog.setAttribute("d", frac > 0.001 ? ringArc(0, frac * 360, 62, 100) : ""); }
    const artKey = t?.id ?? "";
    if (jog.artKey !== artKey) {
      jog.artKey = artKey;
      if (artKey) jog.art.setAttribute("href", `/api/projects/${encodeURIComponent(artKey)}/cover/0`); else jog.art.removeAttribute("href");
      jog.screen.classList.toggle("loaded", Boolean(t));
    }
    // Beat lamps: red on the downbeat, blue on every beat, each lit for the first half of the beat.
    const bb = t?.grid ? (((deck.barBeat % 4) + 4) % 4) : -1;
    const lit = bb >= 0 && deck.playing && bb % 1 < 0.5;
    jog.down.classList.toggle("on", lit && bb < 1);
    jog.pulse.classList.toggle("on", lit);
    const bar = t?.grid ? `BAR ${Math.max(1, Math.floor(deck.barBeat / 4) + 1)}` : "";
    if (jog.bar.textContent !== bar) jog.bar.textContent = bar;
    jog.vox.classList.toggle("on", Boolean(t) && deck.stemAudible(0));
    jog.inst.classList.toggle("on", Boolean(t) && [1, 2, 3].some(k => deck.stemAudible(k)));
    const bpm = t?.bpm ? deck.bpm.toFixed(1) : "—";
    if (jog.bpmText !== bpm) {
      jog.bpmText = bpm;
      const dot = bpm.indexOf(".");
      jog.bpm.innerHTML = dot < 0 ? bpm : `${bpm.slice(0, dot)}<small>${bpm.slice(dot)}</small>`;
    }
    const pct = `${deck.tempoPct >= 0 ? "+" : ""}${deck.tempoPct.toFixed(2)}%`;
    if (jog.pct.textContent !== pct) { jog.pct.textContent = pct; jog.pct.classList.toggle("down", deck.tempoPct < 0); }
    const key = t ? shortKey(t.key) : "";
    if (jog.key.textContent !== key) jog.key.textContent = key;
    root.classList.toggle("scratching", Boolean(deck.scratching));
  }

  _paintOverview(deck, canvas) {
    const { g, w, h } = setupCanvas(canvas);
    g.clearRect(0, 0, w, h);
    const t = deck.track;
    g.strokeStyle = "#ffffff14";
    g.beginPath(); g.moveTo(0, h / 2 + 0.5); g.lineTo(w, h / 2 + 0.5); g.stroke();
    if (!t) return;
    const blocks = t.env[0].length;
    const gains = t.stems ? deck.stemGains() : null;
    for (let x = 0; x < w; x += 2) {
      const b0 = Math.floor(x / w * blocks), b1 = Math.min(blocks - 1, Math.floor((x + 2) / w * blocks));
      drawColumn(g, t, gains, b0, b1, x, 1.4, h / 2, h / 2 - 2, 0.85);
    }
    for (let n = 0; n < HOT_CUES; n++) {
      if (deck.hot[n] == null) continue;
      const x = deck.hot[n] / t.duration * w;
      g.fillStyle = CUE_COLORS[n];
      g.fillRect(x, 0, 1.5, h);
    }
  }

  _paintBeatView() {
    const canvas = this.querySelector(".mx-beatview canvas");
    const { g, w, h } = setupCanvas(canvas);
    g.clearRect(0, 0, w, h);
    const laneH = (h - 1) / 2;
    const zoom = ZOOMS[this.zoomIdx];
    const plan = this.tools?.plans.find(p => p.status === "scheduled" && p.clock?.track?.grid && p.inc?.track?.grid);
    const views = this.decks.map((deck, i) => {
      // While a blend waits, show the incoming song where it will play: beat-aligned with the
      // outgoing deck from the start bar on (a preview, drawn fainter).
      let ghost = null;
      if (plan && deck === plan.inc && !deck.playing && plan.clock.playing) {
        const out = plan.clock, grid = deck.track.grid;
        const inBeat = grid.bar0 + plan.inBeat;
        const beatsToStart = plan.startBeat - beatPos(out.track.grid, out.viewPos ?? out.pos) + out.track.grid.bar0;
        ghost = { pos: timeAt(grid, inBeat - beatsToStart), from: timeAt(grid, inBeat) };
      }
      return this._paintLane(g, deck, 0, i * (laneH + 1), w, laneH, zoom, ghost);
    });
    if (plan) this._paintPlan(g, plan, views, laneH, w, h);
    this._syncEditor(plan);
    g.fillStyle = "#ffffff10";
    g.fillRect(0, laneH, w, 1);
    // shared playhead
    g.fillStyle = "#f0eff5";
    g.fillRect(Math.round(w / 2), 0, 1.5, h);
  }

  _paintLane(g, deck, x0, y0, w, h, zoom, ghost = null) {
    const t = deck.track;
    const mid = y0 + h / 2;
    g.fillStyle = "#15171f";
    g.fillRect(x0, y0, w, h);
    g.fillStyle = DECK_COLORS[deck.i];
    g.fillRect(x0, y0, 3, h);
    if (!t) {
      g.fillStyle = "#9398ad";
      g.font = "11px 'Helvetica Neue', Arial, sans-serif";
      g.fillText(`Deck ${"AB"[deck.i]} is empty`, x0 + 14, mid + 4);
      return;
    }
    // A window of `zoom` real seconds, so synced decks show beats at the same spacing. The tempo
    // fader sets the scale; sync's small speed corrections don't, so the waveform doesn't breathe.
    const span = zoom * deck.tempoRate;
    const secPerPx = span / w;
    const pos = ghost ? ghost.pos : deck.viewPos ?? deck.pos;
    const t0 = pos - span / 2;
    if (deck.loop.active) {
      const a = (deck.loop.start - t0) / secPerPx, b = (deck.loop.end - t0) / secPerPx;
      g.fillStyle = "rgba(166, 194, 138, 0.16)";
      g.fillRect(Math.max(x0, a), y0, Math.min(w, b) - Math.max(x0, a), h);
    }
    this._beatLines(g, deck, t0, secPerPx, x0, y0, w, h, true, "#ffffff38", "#ffffff12");
    const blocksPerSec = t.sampleRate / ENV_BLOCK;
    const blocks = t.env[0].length;
    const gains = t.stems ? deck.stemGains() : null;
    // Columns sit on a fixed grid in song time, so they scroll smoothly instead of shimmering.
    const step = 2 * secPerPx;
    for (let k = Math.ceil(t0 / step); k * step < t0 + w * secPerPx; k++) {
      const ta = k * step;
      if (ta < 0 || ta > t.duration || (ghost && ta < ghost.from)) continue;
      const b0 = Math.max(0, Math.floor(ta * blocksPerSec));
      const b1 = Math.min(blocks - 1, Math.floor((ta + step) * blocksPerSec));
      const x = (ta - t0) / secPerPx;
      drawColumn(g, t, gains, b0, b1, x0 + x, 1.5, mid, h / 2 - 4, ghost ? 0.5 : ta < pos ? 0.55 : 0.95);
    }
    if (ghost) {
      g.fillStyle = "#c9d1e6";
      g.font = "9px 'SF Mono', Menlo, monospace";
      const sx = (ghost.from - t0) / secPerPx;
      g.fillText("PREVIEW", Math.max(x0 + 8, Math.min(w - 54, sx + 5)), y0 + h - 5);
    }
    for (let n = 0; n < HOT_CUES; n++) {
      if (deck.hot[n] == null) continue;
      const x = (deck.hot[n] - t0) / secPerPx;
      if (x < 0 || x > w) continue;
      g.fillStyle = CUE_COLORS[n];
      g.fillRect(x0 + x, y0, 2, h);
      g.font = "9px 'SF Mono', Menlo, monospace";
      g.fillText(String(n + 1), x0 + x + 4, y0 + h - 4);
    }    return { deck, t0, secPerPx, y0, h };
  }

  // Show the editor for a blend that hasn't started; refresh its fields only when the plan changes.
  _syncEditor(plan) {
    const el = this.querySelector(".mx-xedit");
    const editable = plan?.record && plan.clock.barBeat < plan.startBeat - 0.05;
    if (!editable) { if (!el.hidden && !el.classList.contains("busy")) el.hidden = true; return; }
    const key = `${plan.id}`;
    if (el.dataset.plan !== key) {
      el.dataset.plan = key;
      el.querySelector(".mx-xedit-style").value = plan.record.style;
      const bars = el.querySelector(".mx-xedit-bars");
      bars.value = String(plan.record.bars ?? 16);
      bars.disabled = plan.record.style === "slam";
      el.querySelector(".mx-xedit-at").textContent = `bar ${plan.record.start_bar}`;
      el.querySelector(".mx-xedit-title").textContent = `${plan.from} → ${plan.to}`;
    }
    el.hidden = false;
  }

  // The scheduled transition on the two-song view: a band over the overlap and a marker for each
  // step (drums in, bass swap, ...), on both lanes at the same moment.
  _paintPlan(g, plan, views, laneH, w, h) {
    const out = plan.clock, inc = plan.inc;
    const xOn = (v, deck, beat) => {
      if (!v?.t0 && v?.t0 !== 0) return null;
      const grid = deck.track.grid;
      const b = deck === out ? grid.bar0 + beat : grid.bar0 + plan.inBeat + (beat - plan.startBeat);
      return (timeAt(grid, b) - v.t0) / v.secPerPx;
    };
    const vOut = views[out.i], vIn = views[inc.i];
    const nowBeat = out.barBeat;
    const agent = "79, 214, 236";
    // Overlap band.
    for (const [v, deck] of [[vOut, out], [vIn, inc]]) {
      if (!v) continue;
      const a = xOn(v, deck, plan.startBeat), b = xOn(v, deck, plan.endBeat ?? plan.startBeat);
      if (a == null || b == null || b < 0 || a > w) continue;
      const grad = g.createLinearGradient(a, 0, Math.max(a + 1, b), 0);
      const outLane = deck === out;
      grad.addColorStop(0, `rgba(${agent}, ${outLane ? 0.16 : 0.04})`);
      grad.addColorStop(1, `rgba(${agent}, ${outLane ? 0.04 : 0.16})`);
      g.fillStyle = grad;
      g.fillRect(Math.max(0, a), v.y0, Math.min(w, Math.max(b, a + 2)) - Math.max(0, a), v.h);
      g.fillStyle = `rgba(${agent}, 0.55)`;
      g.fillRect(Math.max(0, a), outLane ? v.y0 : v.y0 + v.h - 2, Math.min(w, Math.max(b, a + 2)) - Math.max(0, a), 2);
    }
    // Automation curves: how each stem, the fader and the filter move through the transition.
    const CURVE = { vocals: ROLE_COLORS[0], melody: ROLE_COLORS[1], bass: ROLE_COLORS[2], drums: ROLE_COLORS[3], volume: "#f0eff5", filter: `rgb(${agent})` };
    const ORDER = ["volume", "filter", "vocals", "melody", "bass", "drums"];
    for (const [v, deck, curves] of [[vOut, out, plan.curves?.out], [vIn, inc, plan.curves?.inc]]) {
      if (!v || !curves) continue;
      const keys = ORDER.filter(k => curves[k]);
      const top = v.y0 + 22, bottom = v.y0 + v.h - 16;
      keys.forEach((k, idx) => {
        const pts = curves[k];
        const yOf = val => {
          const level = k === "filter" ? 1 - Math.abs(val) : val; // filter: drawn as how much gets through
          return bottom - level * (bottom - top) + idx * 2.2;
        };
        const first = pts[0], last = pts[pts.length - 1];
        const path = [[first[0] - 16, first[1]], ...pts, [last[0] + 16, last[1]]];
        g.save();
        g.strokeStyle = CURVE[k];
        g.lineWidth = k === "volume" ? 2.6 : 2.1;
        g.globalAlpha = 0.95;
        if (k === "filter") g.setLineDash([5, 3]);
        g.shadowColor = "rgba(0,0,0,0.7)";
        g.shadowBlur = 3;
        g.beginPath();
        path.forEach(([b, val], n) => {
          const x = xOn(v, deck, plan.startBeat + b);
          if (n) g.lineTo(x, yOf(val)); else g.moveTo(x, yOf(val));
        });
        g.stroke();
        g.restore();
      });
      // Legend, top right of the lane.
      g.font = "9px 'SF Mono', Menlo, monospace";
      let lx = w - 8;
      for (const k of [...keys].reverse()) {
        const label = k === "volume" ? "vol" : k === "melody" ? "mel" : k === "vocals" ? "vox" : k;
        const tw = g.measureText(label).width;
        lx -= tw;
        g.fillStyle = CURVE[k];
        g.fillText(label, lx, v.y0 + v.h - 5);
        g.fillRect(lx - 11, v.y0 + v.h - 8, 8, 2);
        lx -= 18;
      }
    }

    // Step markers, labelled on the outgoing lane.
    g.font = "600 9px 'Helvetica Neue', Arial, sans-serif";
    let lastRight = -Infinity;
    for (const m of plan.marks || []) {
      const done = nowBeat >= m.beat - 0.02;
      for (const [v, deck] of [[vOut, out], [vIn, inc]]) {
        const x = v && xOn(v, deck, m.beat);
        if (x == null || x < -2 || x > w + 2) continue;
        g.fillStyle = `rgba(${agent}, ${done ? 0.35 : 0.9})`;
        for (let y = v.y0; y < v.y0 + v.h; y += 6) g.fillRect(x, y, 1.2, 3);
      }
      const x = xOn(vOut, out, m.beat);
      if (x == null || x < -60 || x > w) continue;
      const text = (done ? "✓ " : "") + m.short;
      const tw = g.measureText(text).width + 10;
      const lx = Math.max(x + 3, lastRight + 4);
      if (lx > w - 4) continue;
      const ly = vOut.y0 + 14;
      g.fillStyle = done ? "rgba(21, 23, 31, 0.75)" : `rgba(${agent}, 0.92)`;
      g.beginPath();
      g.roundRect(lx, ly, tw, 15, 4);
      g.fill();
      g.fillStyle = done ? `rgba(${agent}, 0.8)` : "#0c1416";
      g.fillText(text, lx + 5, ly + 10.5);
      lastRight = lx + tw;
    }
    // Countdown to the start, at the start line.
    const sx = xOn(vOut, out, plan.startBeat);
    if (nowBeat < plan.startBeat && sx != null && sx > 0 && sx < w) {
      const beats = plan.startBeat - nowBeat;
      const n = beats > 8 ? Math.ceil(beats / 4) : Math.ceil(beats);
      const label = `in ${n} ${beats > 8 ? "bar" : "beat"}${n === 1 ? "" : "s"}`;
      g.fillStyle = `rgba(${agent}, 0.9)`;
      g.font = "9px 'SF Mono', Menlo, monospace";
      g.fillText(`${plan.style ?? "plan"} ${label}`, Math.min(w - 110, sx + 5), vOut.y0 + vOut.h - 6);
    }
  }

  _paintStemLanes() {
    if (this.querySelector(".mx-tracks-body")?.hidden) return;
    const zoom = ZOOMS[this.zoomIdx];
    this.querySelectorAll(".mx-lane-group").forEach(group => {
      const deck = this.decks[Number(group.dataset.deck)];
      group.querySelectorAll(".mx-lane").forEach(lane => {
        const canvas = lane.querySelector("canvas");
        if (!canvas.clientWidth) return;
        const { g, w, h } = setupCanvas(canvas);
        g.clearRect(0, 0, w, h);
        const t = deck.track;
        const k = Number(lane.dataset.stem);
        if (!t?.stems) { this._laneMeter(lane, -1); return; }
        const span = zoom * deck.tempoRate;
        const secPerPx = span / w;
        const pos = deck.viewPos ?? deck.pos;
        const t0 = pos - span / 2;
        this._paintGrid(g, deck, t0, secPerPx, w, h, false);
        const env = t.env[k];
        const ref = t.stemRefs[k];
        const perSec = t.sampleRate / ENV_BLOCK;
        const audible = deck.stemAudible(k);
        const color = LANE_COLORS[k];
        // Thin centre line in the track colour, then 1px bars every 1.25px (the Studio look).
        g.fillStyle = color;
        g.globalAlpha = audible ? 0.45 : 0.22;
        g.fillRect(0, Math.round(h / 2), w, 1);
        const step = 1.25 * secPerPx;
        for (let n = Math.ceil(t0 / step); n * step < t0 + w * secPerPx; n++) {
          const ta = n * step;
          if (ta < 0 || ta > t.duration) continue;
          const x = (ta - t0) / secPerPx;
          const b0 = Math.floor(ta * perSec), b1 = Math.min(env.length - 1, Math.floor((ta + step) * perSec));
          let peak = 0;
          for (let b = b0; b <= b1; b++) if (env[b] > peak) peak = env[b];
          const amp = Math.min(h / 2 - 2, (peak / ref) ** 0.8 * (h / 2 - 4));
          if (amp < 0.4) continue;
          g.globalAlpha = !audible ? 0.3 : ta < pos ? 0.6 : 0.95;
          g.fillRect(x, h / 2 - amp, 1, amp * 2);
        }
        g.globalAlpha = 1;
        g.fillStyle = "#e9e7ff";
        g.fillRect(Math.round(w / 2), 0, 1.5, h);
        // Level: the stem's peak over the last ~60 ms, after its gain, while the deck plays.
        let lvl = -1;
        if (deck.playing) {
          const b1 = Math.min(env.length - 1, Math.floor(deck.pos * perSec)), b0 = Math.max(0, b1 - Math.ceil(0.06 * perSec));
          let peak = 0;
          for (let b = b0; b <= b1; b++) if (env[b] > peak) peak = env[b];
          lvl = audible ? peak * deck.stemLevel[k] : 0;
        }
        this._laneMeter(lane, lvl);
      });
    });
  }

  // LED ladder + dBFS readout for one lane. level < 0 means "not playing" (dashes, LEDs off).
  _laneMeter(lane, level) {
    const lit = level > 1e-5 ? Math.min(LANE_LEDS, Math.ceil(Math.sqrt(Math.min(1, level)) * LANE_LEDS)) : 0;
    const text = level < 0 ? "–" : level > 1e-5 ? (20 * Math.log10(level)).toFixed(1).replace("-", "−") : "−∞";
    const key = `${lit}|${text}`;
    if (lane._meterKey === key) return;
    lane._meterKey = key;
    lane.querySelectorAll(".leds b").forEach(led => led.classList.toggle("on", Number(led.dataset.row) < lit));
    lane.querySelector(".rms span").textContent = text;
  }

  // Loop region and beat/bar lines for a lane window starting at t0.
  _paintGrid(g, deck, t0, secPerPx, w, h, numbers) {
    const t = deck.track;
    if (deck.loop.active) {
      const a = (deck.loop.start - t0) / secPerPx, b = (deck.loop.end - t0) / secPerPx;
      g.fillStyle = "rgba(166, 194, 138, 0.16)";
      g.fillRect(Math.max(0, a), 0, Math.min(w, b) - Math.max(0, a), h);
    }
    this._beatLines(g, deck, t0, secPerPx, 0, 0, w, h, numbers, "#ffffff30", "#ffffff0e");
  }

  // Beat and bar lines from the analysed beat list, so they sit on the real beats even when
  // the song's tempo drifts. Bar numbers count from the first downbeat.
  _beatLines(g, deck, t0, secPerPx, x0, y0, w, h, numbers, barColor, beatColor) {
    const grid = deck.track?.grid;
    if (!grid) return;
    const t1 = t0 + w * secPerPx;
    for (let k = Math.ceil(beatPos(grid, t0)); ; k++) {
      const ts = timeAt(grid, k);
      if (ts > t1) break;
      const x = (ts - t0) / secPerPx;
      const n = k - grid.bar0;
      const bar = ((n % 4) + 4) % 4 === 0;
      g.fillStyle = bar ? barColor : beatColor;
      g.fillRect(x0 + x, y0, bar ? 1.2 : 1, h);
      if (numbers && bar && ts >= 0) {
        g.fillStyle = "#9398ad";
        g.font = "9px 'SF Mono', Menlo, monospace";
        g.fillText(String(Math.floor(n / 4) + 1), x0 + x + 3, y0 + 10);
      }
    }
  }

  // LED meters in dBFS (post-fader peak), with a one-second peak hold.
  _paintMeters() {
    const now = performance.now();
    this._peaks ??= [{ db: -99, t: 0 }, { db: -99, t: 0 }];
    this.engine?.channels.forEach((ch, i) => {
      const peak = MixEngine.level(ch.meter);
      const db = peak > 1e-5 ? 20 * Math.log10(peak) : -99;
      const hold = this._peaks[i];
      if (db >= hold.db || now - hold.t > 1000) { hold.db = db; hold.t = now; }
      const segs = this.querySelectorAll(`.mx-meter[data-ch="${i}"] i`);
      const holdAt = METER_DB.findIndex(step => hold.db >= step); // highest segment the recent peak reached
      const key = METER_DB.map((step, k) => (db >= step ? 1 : k === holdAt ? 2 : 0)).join("");
      if (this._meterKey?.[i] === key) return;
      (this._meterKey ??= [])[i] = key;
      segs.forEach((seg, k) => { seg.classList.toggle("on", key[k] === "1"); seg.classList.toggle("hold", key[k] === "2"); });
    });
  }
}

// ---- rotary knobs: a real range input (keyboard, screen readers, agent tools) under a drawn dial ----
const DIAL_SWEEP = 135; // degrees either side of 12 o'clock
const polar = (deg, r) => { const a = (deg - 90) * Math.PI / 180; return [24 + r * Math.cos(a), 24 + r * Math.sin(a)]; };
const arc = (from, to, r) => {
  const [x0, y0] = polar(from, r), [x1, y1] = polar(to, r);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${Math.abs(to - from) > 180 ? 1 : 0} ${to > from ? 1 : 0} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};
const TICKS = Array.from({ length: 11 }, (_, k) => {
  const deg = -DIAL_SWEEP + k * (DIAL_SWEEP * 2 / 10);
  const [x0, y0] = polar(deg, 21), [x1, y1] = polar(deg, k === 5 ? 24 : 23);
  return `<line x1="${x0.toFixed(2)}" y1="${y0.toFixed(2)}" x2="${x1.toFixed(2)}" y2="${y1.toFixed(2)}"/>`;
}).join("");

// Outer part of the jog wheel (400×400 viewBox, static): chrome bezel, the dimpled touch ring with
// dot clusters between the dimples, the inner chrome lip, the blue light ring and the bend arrows.
const JOG_DIMPLES = 22;
function jogRim(i) {
  const id = n => `jog${i}-${n}`;
  const at = (deg, r) => { const a = (deg - 90) * Math.PI / 180; return [200 + r * Math.cos(a), 200 + r * Math.sin(a)]; };
  let dimples = "", dots = "";
  for (let k = 0; k < JOG_DIMPLES; k++) {
    const deg = k * 360 / JOG_DIMPLES, [x, y] = at(deg, 175);
    dimples += `<g transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${deg.toFixed(2)})"><rect x="-15.5" y="-12.5" width="31" height="25" rx="11.5"/><path d="M-11 -10.5Q0 -14.5 11 -10.5"/></g>`;
    const mid = deg + 180 / JOG_DIMPLES;
    for (const r of [164, 175, 186]) for (const off of [-2.1, 2.1]) {
      const [dx, dy] = at(mid + off * (175 / r), r);
      dots += `<circle cx="${dx.toFixed(2)}" cy="${dy.toFixed(2)}" r="2.1"/>`;
    }
  }
  const arrow = (from, to, head, sign, label, sx, lx) =>
    `<path class="mx-jr-arrow" d="${ringArc(from, to, 207, 200)}" ${head}="url(#${id("ah")})"/>` +
    `<text class="mx-jr-sign" x="${sx}" y="372">${sign}</text><text class="mx-jr-label" x="${lx}" y="397">${label}</text>`;
  return `<svg class="mx-jog-rim" viewBox="0 0 400 400" aria-hidden="true">
    <defs>
      <linearGradient id="${id("bz")}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#eef1f3"/><stop offset=".28" stop-color="#8b9097"/><stop offset=".5" stop-color="#4a4e54"/><stop offset=".72" stop-color="#9aa0a6"/><stop offset="1" stop-color="#f2f4f6"/></linearGradient>
      <linearGradient id="${id("lip")}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#c9ced3"/><stop offset=".5" stop-color="#3a3e43"/><stop offset="1" stop-color="#b5bbc1"/></linearGradient>
      <linearGradient id="${id("lt")}" x1="0" y1="0" x2="1" y2="1"><stop offset=".15" stop-color="#cfe9ff"/><stop offset=".27" stop-color="#5aaeff"/><stop offset=".38" stop-color="#1b4a7a"/><stop offset=".5" stop-color="#10263d"/><stop offset=".62" stop-color="#1b4a7a"/><stop offset=".73" stop-color="#6ab8ff"/><stop offset=".85" stop-color="#f2f9ff"/></linearGradient>
      <radialGradient id="${id("band")}"><stop offset=".76" stop-color="#0c0d0f"/><stop offset=".8" stop-color="#1c1e22"/><stop offset=".9" stop-color="#26292d"/><stop offset=".97" stop-color="#1d1f23"/><stop offset="1" stop-color="#0c0d0f"/></radialGradient>
      <linearGradient id="${id("dp")}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0b0c0e"/><stop offset=".55" stop-color="#1b1d21"/><stop offset="1" stop-color="#3e4248"/></linearGradient>
      <marker id="${id("ah")}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#9aa0a6"/></marker>
      <radialGradient id="${id("dot")}" cx=".4" cy=".35"><stop offset="0" stop-color="#5d6269"/><stop offset="1" stop-color="#1b1d21"/></radialGradient>
    </defs>
    <circle cx="200" cy="200" r="196" fill="url(#${id("band")})"/>
    <circle cx="200" cy="200" r="196" fill="none" stroke="url(#${id("bz")})" stroke-width="6.5"/>
    <circle cx="200" cy="200" r="193" fill="none" stroke="#000" stroke-opacity=".7" stroke-width="1.5"/>
    <g class="mx-jr-dimples" fill="url(#${id("dp")})">${dimples}</g>
    <g fill="url(#${id("dot")})">${dots}</g>
    <circle cx="200" cy="200" r="157.5" fill="none" stroke="url(#${id("lip")})" stroke-opacity=".45" stroke-width="2"/>
    <circle cx="200" cy="200" r="154" fill="none" stroke="#050607" stroke-width="4"/>
    <circle class="mx-jr-glow" cx="200" cy="200" r="150.5" fill="none" stroke="url(#${id("lt")})" stroke-width="9"/>
    <circle class="mx-jr-light" cx="200" cy="200" r="150.5" fill="none" stroke="url(#${id("lt")})" stroke-width="2.6"/>
    ${arrow(204, 232, "marker-start", "−", "SLOW", 30, 40)}${arrow(128, 156, "marker-end", "+", "FAST", 370, 360)}
  </svg>`;
}

// Centre screen of the jog (200×200 viewBox): cover art behind the tempo, the white position ring
// with its red tick, blue side bars, beat lamps, bar number, VOX/INST stem lamps and the key.
function jogScreen(i) {
  const id = n => `jogs${i}-${n}`;
  const textArc = (from, to, r) => ringArc(from, to, r, 100);
  return `<svg viewBox="0 0 200 200" aria-hidden="true">
    <defs>
      <radialGradient id="${id("bg")}" cx=".5" cy=".42"><stop offset="0" stop-color="#4a2348"/><stop offset=".6" stop-color="#2a1430"/><stop offset="1" stop-color="#140a18"/></radialGradient>
      <clipPath id="${id("clip")}"><circle cx="100" cy="100" r="57"/></clipPath>
      <path id="${id("vox")}" d="${ringArc(250, 205, 81, 100).replace(/A81 81 0 0 1/, "A81 81 0 0 0")}"/>
      <path id="${id("inst")}" d="${ringArc(155, 110, 81, 100).replace(/A81 81 0 0 1/, "A81 81 0 0 0")}"/>
    </defs>
    <circle cx="100" cy="100" r="98" fill="#050607" stroke="#3b3f44" stroke-width="2"/>
    <path class="mx-jd-side" d="${textArc(236, 304, 75)}"/>
    <path class="mx-jd-side" d="${textArc(56, 124, 75)}"/>
    <circle cx="100" cy="100" r="57" fill="url(#${id("bg")})"/>
    <image class="mx-jd-art" x="43" y="43" width="114" height="114" preserveAspectRatio="xMidYMid slice" clip-path="url(#${id("clip")})"/>
    <circle cx="100" cy="100" r="57" fill="#000" fill-opacity=".5"/>
    <circle class="mx-jd-ring" cx="100" cy="100" r="62"/>
    <path class="mx-jd-progress" d=""/>
    <g class="mx-jd-tick"><rect x="97" y="31" width="6" height="14" rx="1"/></g>
    <rect class="mx-jd-down" x="-7" y="-4" width="14" height="8" rx="1.5" transform="translate(${(100 - 81 * Math.sin(Math.PI / 5)).toFixed(2)} ${(100 - 81 * Math.cos(Math.PI / 5)).toFixed(2)}) rotate(-36)"/>
    <rect class="mx-jd-pulse" x="-7" y="-4" width="14" height="8" rx="1.5" transform="translate(${(100 + 81 * Math.sin(Math.PI / 5)).toFixed(2)} ${(100 - 81 * Math.cos(Math.PI / 5)).toFixed(2)}) rotate(36)"/>
    <text class="mx-jd-bar" x="100" y="25"></text>
    <text class="mx-jd-stem mx-jd-vox"><textPath href="#${id("vox")}" startOffset="50%">VOX</textPath></text>
    <text class="mx-jd-stem mx-jd-inst"><textPath href="#${id("inst")}" startOffset="50%">INST</textPath></text>
    <text class="mx-jd-key" x="100" y="190"></text>
  </svg>`;
}

// A jog-display arc in its 100×100 viewBox (degrees clockwise from 12 o'clock).
function ringArc(from, to, r, c = 50) {
  const pt = deg => { const a = (deg - 90) * Math.PI / 180; return [c + r * Math.cos(a), c + r * Math.sin(a)]; };
  const [x0, y0] = pt(from), [x1, y1] = pt(to);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

function dial(band, ch, label) {
  if (band === "master") {
    // 0…1 knob (value arc from the left stop), not a centred one
    return `<div class="mx-dial master" style="--deck:#e8e4dd">
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <g class="mx-dial-ticks">${TICKS}</g>
      <path class="mx-dial-track" d="${arc(-DIAL_SWEEP, DIAL_SWEEP, 17.5)}"/>
      <path class="mx-dial-value" d=""/>
      <line class="mx-dial-pointer" x1="24" y1="13.5" x2="24" y2="19"/>
    </svg>
    <input class="mx-master-range" type="range" min="0" max="1" step="0.01" value="0.9" data-reset="0.9" aria-label="${label}">
  </div>`;
  }
  return `<div class="mx-dial" style="--deck:${DECK_COLORS[ch]}">
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <g class="mx-dial-ticks">${TICKS}</g>
      <path class="mx-dial-track" d="${arc(-DIAL_SWEEP, DIAL_SWEEP, 17.5)}"/>
      <path class="mx-dial-value" d=""/>
      <line class="mx-dial-pointer" x1="24" y1="13.5" x2="24" y2="19"/>
    </svg>
    <input class="mx-knob" type="range" min="-1" max="1" step="0.01" value="0" data-band="${band}" data-ch="${ch}" aria-label="${label}">
  </div>`;
}

function drawDial(el, v) {
  const unipolar = el.classList.contains("master");
  const deg = unipolar ? -DIAL_SWEEP + v * 2 * DIAL_SWEEP : v * DIAL_SWEEP;
  const from = unipolar ? -DIAL_SWEEP : Math.min(0, deg), to = unipolar ? deg : Math.max(0, deg);
  el.querySelector(".mx-dial-value").setAttribute("d", to - from < 0.7 ? "" : arc(from, to, 17.5));
  el.querySelector(".mx-dial-pointer").setAttribute("transform", `rotate(${deg.toFixed(1)} 24 24)`);
}

// Drag up/down (or scroll) to turn; double-click to centre. Changes are sent as the user's input,
// so they take a knob back from an agent fade just like touching the slider did.
function bindDial(el, input) {
  const lo = Number(input.min), hi = Number(input.max), reset = Number(input.dataset.reset ?? 0), span = (hi - lo) / 2;
  const set = v => {
    const next = Math.max(lo, Math.min(hi, Math.round(v * 100) / 100));
    if (next === Number(input.value)) return;
    input.value = String(next);
    input.dispatchEvent(new CustomEvent("input", { bubbles: true, detail: { user: true } }));
  };
  let start = null;
  el.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    e.preventDefault();
    input.focus({ preventScroll: true });
    el.setPointerCapture(e.pointerId);
    start = { y: e.clientY, v: Number(input.value) };
    el.classList.add("turning");
  });
  el.addEventListener("pointermove", e => {
    if (!start) return;
    set(start.v + span * (start.y - e.clientY) / (e.shiftKey ? 600 : 140));
  });
  const end = () => { start = null; el.classList.remove("turning"); };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  el.addEventListener("dblclick", () => set(reset));
  el.addEventListener("wheel", e => { e.preventDefault(); set(Number(input.value) - Math.sign(e.deltaY) * 0.05 * span); }, { passive: false });
}

// Jog wheel: hold the top and move to scratch (the record follows your hand, also when stopped);
// turn the outer ring to bend the speed while it plays. Angular speed is measured per pointer move.
function bindJog(el, getDeck) {
  let grab = null, idle = 0;
  const angle = e => {
    const r = el.getBoundingClientRect();
    return { deg: Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180 / Math.PI, dist: Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2)) / (r.width / 2) };
  };
  const stopMoving = () => { if (!grab) return; grab.ring ? grab.deck.jogBend(0) : grab.deck.jogScratch(0); };
  el.addEventListener("pointerdown", e => {
    const deck = getDeck();
    if (!deck || e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const a = angle(e);
    grab = { deck, ring: a.dist > 0.76, deg: a.deg, t: performance.now() };
    el.classList.add(grab.ring ? "bending" : "grabbed");
    if (!grab.ring) deck.jogTouch(true);
  });
  el.addEventListener("pointermove", e => {
    if (!grab) return;
    const a = angle(e), now = performance.now();
    let d = a.deg - grab.deg;
    if (d > 180) d -= 360; else if (d < -180) d += 360;
    const dt = Math.max(1, now - grab.t) / 1000;
    const speed = d / dt / JOG_DEG_PER_SEC; // 1 = normal playing speed
    grab.deg = a.deg; grab.t = now;
    if (grab.ring) grab.deck.jogBend(speed * 0.08);
    else grab.deck.jogScratch(speed);
    clearTimeout(idle);
    idle = setTimeout(stopMoving, 60);
  });
  const end = () => {
    if (!grab) return;
    clearTimeout(idle);
    if (grab.ring) grab.deck.jogBend(0); else grab.deck.jogTouch(false);
    el.classList.remove("grabbed", "bending");
    grab = null;
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
}

customElements.define("stem-mix-view", StemMixView);
