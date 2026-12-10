// One deck's state and transport: play/cue, tempo, beat-1 sync, key lock, loops, hot cues, stems.
// Sync and loop logic ported from the Stem Decks prototype (serato-dj-lite/app/js/deck.js), reworked
// to follow the analyser's real beat list and to hold sync by easing the tempo instead of jumping.
import { beatPos, timeAt, localPeriod } from "./grid.js";

const SYNC_MAX_BEND = 0.02;   // at most 2% speed change while pulling back into phase
const SYNC_DEADBAND = 0.002;  // errors under 2 ms are left alone (corrections there are under 0.4% speed)
const SYNC_JUMP = 0.33;       // more than a third of a beat off: jump instead of easing...
const SYNC_JUMP_AFTER_MS = 1200; // ...once it has stayed that far off this long
const SYNC_START_LEAD = 0.03; // a synced Play starts this far ahead, on an exact audio sample

// Key lock's pitch shifter plays its input this many output samples late (measured: 1026 at any ratio).
export const KEYLOCK_DELAY = 1026;

export const TEMPO_RANGES = [8, 16, 50];
export const LOOP_SIZES = [1, 2, 4, 8, 16];
export const HOT_CUES = 4;

export class Deck extends EventTarget {
  constructor(mix, index) {
    super();
    this.mix = mix;
    this.i = index;
    this.track = null;
    this.pos = 0;
    this.playing = false;
    this.cue = 0;
    this.tempoPct = 0;
    this.rangeIdx = 0;
    this.bend = 1;       // nudge buttons
    this.syncBend = 1;   // sync's own tiny speed correction
    this.syncJumps = 0;  // hard re-alignments while locked (should stay rare)
    this.sync = false;
    this.keylock = false;
    this.loop = { active: false, start: 0, end: 0, beats: 4 };
    this.hot = new Array(HOT_CUES).fill(null);
    this.stemMute = [false, false, false, false];
    this.stemSolo = [false, false, false, false];
    this.stemLevel = [1, 1, 1, 1];
    this.echo = -1;
    this.report = { pos: 0, t: 0, playing: false };
    this.lastAlign = 0;
  }

  get engine() { return this.mix.engine; }
  get ch() { return this.engine.channels[this.i]; }
  get other() { return this.mix.decks[1 - this.i]; }
  get grid() { return this.track?.grid ?? null; }
  get tempoRate() { return 1 + this.tempoPct / 100; }
  get rate() { return this.tempoRate * this.bend * this.syncBend; }
  // beat length in track seconds at the current position (follows tempo drift in the song)
  // While looping, the loop itself sets the tempo: one detected beat can be a few percent off
  // the song's average, more than sync's gentle correction could follow.
  get beatSec() {
    if (!this.grid) return 0.5;
    const l = this.loop;
    if (l.active && l.end > l.start && this.pos >= l.start - 0.05 && this.pos <= l.end + 0.05) return (l.end - l.start) / l.beats;
    return localPeriod(this.grid, this.pos);
  }
  get localBpm() { return this.grid ? 60 / this.beatSec : 0; }
  get bpm() { return this.localBpm * this.tempoRate; }
  get beat() { return this.grid ? beatPos(this.grid, this.pos) : 0; }
  // beats counted from beat 1 of the first bar
  get barBeat() { return this.grid ? this.beat - this.grid.bar0 : 0; }
  // Where the speaker is (not the read head): key lock delays the sound, so sync lines up what you hear.
  get heardBarBeat() {
    if (!this.grid) return 0;
    const lag = this.keylock ? (KEYLOCK_DELAY / this.engine.sr) * this.rate : 0;
    return beatPos(this.grid, this.pos - lag) - this.grid.bar0;
  }

  post(msg) { this.ch?.node.port.postMessage(msg); }
  changed(what = "state") { this.dispatchEvent(new CustomEvent("change", { detail: what })); }

  attach() {
    this.ch.node.port.onmessage = ({ data }) => {
      if (data.type !== "pos") return;
      this.report = { pos: data.pos / this.engine.sr, t: data.t, playing: data.playing };
      if (this.playing && !data.playing && this.track && this.report.pos >= this.track.duration - 0.05) {
        this.playing = false;
        this.changed("transport");
      }
    };
    this.post({ type: "tempo", rate: 1 + this.tempoPct / 100 });
    this.post({ type: "keylock", on: this.keylock });
  }

  load(track) {
    this.track = track;
    this.pos = 0; this.cue = 0; this.playing = false; this.sync = false;
    this.loop = { ...this.loop, active: false, start: 0, end: 0 };
    this.hot = new Array(HOT_CUES).fill(null);
    this.stemMute = [false, false, false, false];
    this.stemSolo = [false, false, false, false];
    this.stemLevel = [1, 1, 1, 1];
    this.echo = -1;
    this.report = { pos: 0, t: this.engine.ctx.currentTime, playing: false };
    this.post({ type: "load", main: track.main, length: track.length, pos: 0 });
    if (track.stems) this.post({ type: "stems", stems: track.stems });
    this.post({ type: "loop", active: false, start: 0, end: 0 });
    this.post({ type: "wet", sel: [false, false, false, false], brake: false });
    this._applyStemGains();
    this.changed("load");
  }

  // ---- transport ----
  seek(sec) {
    if (!this.track) return;
    this.pos = Math.max(0, Math.min(this.track.duration - 0.01, sec));
    this.report = { pos: this.pos, t: this.engine.ctx.currentTime, playing: this.playing };
    this.post({ type: "seek", pos: this.pos * this.engine.sr });
  }

  play() {
    if (!this.track) return;
    this.engine.resume();
    const o = this.other;
    // A synced start goes through the audio clock: the play message takes a few audio blocks to
    // arrive, and the other deck keeps moving meanwhile, so starting "now" landed 5-10 ms late.
    if (this.sync && !this.playing && o.playing && !o.waitingToStart && o.grid && this.grid) {
      const when = this.engine.ctx.currentTime + SYNC_START_LEAD;
      this.matchTempo();
      this.alignAt(o, when);
      return this.playAt(when);
    }
    if (this.sync && o.playing && o.grid && this.grid) { this.matchTempo(); this.alignTo(o); }
    if (!this.playing) this.startedAt = performance.now();
    this.playing = true;
    this.report = { pos: this.pos, t: this.engine.ctx.currentTime, playing: true };
    this.post({ type: "play" });
    this.changed("transport");
  }

  // Start at an exact audio-clock time (seconds), so a scheduled start doesn't depend on when the
  // next screen frame runs. The deck must already sit where it should be at that moment.
  playAt(when) {
    if (!this.track) return;
    const ctx = this.engine.ctx;
    if (!(when > ctx.currentTime + 0.004)) return this.play();
    this.engine.resume();
    if (this.sync && this.other.playing && this.grid && this.other.grid) this.matchTempo();
    this.startedAt = performance.now() + (when - ctx.currentTime) * 1000;
    this.playing = true;
    this.pendingStart = when;
    this.report = { pos: this.pos, t: when, playing: true };
    this.post({ type: "play", at: when });
    this.changed("transport");
  }

  get waitingToStart() { return this.pendingStart != null && this.engine.ctx.currentTime < this.pendingStart; }

  pause() {
    this.pendingStart = null;
    this.playing = false;
    this.post({ type: "pause" });
    this.report = { pos: this.pos, t: this.engine.ctx.currentTime, playing: false };
    this.changed("transport");
  }

  togglePlay() { this.playing ? this.pause() : this.play(); }

  // CUE: while playing, jump back to the cue point and stop; while stopped, set the cue here.
  cuePress() {
    if (!this.track) return;
    if (this.playing) { this.pause(); this.seek(this.cue); }
    else { this.cue = this.snapToBeat(this.pos, 0.08); this.seek(this.cue); }
    this.changed("transport");
  }

  snapToBeat(sec, tol) {
    if (!this.grid) return sec;
    const s2 = timeAt(this.grid, Math.round(beatPos(this.grid, sec)));
    return Math.abs(s2 - sec) < tol ? Math.max(0, s2) : sec;
  }

  nudge(on, dir) {
    this.bend = on ? (dir > 0 ? 1.04 : 0.96) : 1;
    this._postBend();
  }

  // Jump whole beats (4 = one bar). Whole bars keep a synced deck in phase.
  beatJump(beats) {
    if (!this.grid) return;
    this.seek(Math.max(0, timeAt(this.grid, this.beat + beats)));
    if (this.loop.active) this.setLoop(this.loop.start, this.loop.end, false);
  }

  // ---- jog wheel ----
  // Top of the platter: hold to grab the record; moving it plays at the hand's speed (scratch).
  jogTouch(on) {
    if (!this.track) return;
    this.scratching = on;
    this.post({ type: "scratch", active: on, rate: 0 });
    if (!on) this.report = { ...this.report, t: this.engine.ctx.currentTime };
  }
  jogScratch(rate) {
    if (this.scratching) this.post({ type: "scratch", active: true, rate: Math.max(-8, Math.min(8, rate)) });
  }
  // Outer ring: bend the speed while turning, like pushing a record's edge.
  jogBend(amount) {
    this.bend = 1 + Math.max(-0.12, Math.min(0.12, amount));
    this._postBend();
  }

  _postBend() { this.post({ type: "bend", value: this.bend * this.syncBend }); }

  // ---- tempo / sync ----
  setTempo(pct, manual = false) {
    const range = TEMPO_RANGES[this.rangeIdx];
    this.tempoPct = Math.round(Math.max(-range, Math.min(range, pct)) * 100) / 100;
    if (manual) this.sync = false;
    this.post({ type: "tempo", rate: 1 + this.tempoPct / 100 });
    this.report = { pos: this.pos, t: this.engine.ctx.currentTime, playing: this.report.playing };
    this.changed("tempo");
  }

  cycleRange() {
    this.rangeIdx = (this.rangeIdx + 1) % TEMPO_RANGES.length;
    this.setTempo(this.tempoPct);
  }

  toggleKeylock() {
    this.keylock = !this.keylock;
    this.post({ type: "keylock", on: this.keylock });
    this.changed("tempo");
  }

  // Sync follows the deck that is playing: pressing it on the playing deck while the other one
  // waits makes the waiting deck follow, rather than changing the tempo of what is on air.
  toggleSync() {
    if (this.sync) { this.sync = false; this._setSyncBend(1); this.changed("tempo"); return true; }
    const o = this.other;
    if (this.playing && !o.playing && o.track) return o.syncTo(this);
    return this.syncTo(o);
  }

  syncTo(o) {
    if (!this.grid || !o.grid) return false;
    o.sync = false; o._setSyncBend(1); o.changed("tempo");
    this.sync = true;
    this.matchTempo();
    if (this.playing && o.playing) this.alignTo(o);
    this.changed("tempo");
    return true;
  }

  // 1 = same tempo, 0.5 / 2 = half or double time
  tempoFactor(o) {
    let best = 1, err = Infinity;
    for (const f of [0.5, 1, 2]) {
      const e = Math.abs(Math.log((o.bpm * f) / this.localBpm));
      if (e < err - 1e-9) { err = e; best = f; }
    }
    return best;
  }

  // Beats per alignment unit: whole bars normally; single beats in half/double time or while
  // either deck loops less than a bar (a short loop keeps jumping the bar position back).
  syncUnit(o) {
    if (this.tempoFactor(o) !== 1) return 1;
    const shortLoop = d => d.loop.active && d.loop.beats % 4 !== 0;
    return shortLoop(this) || shortLoop(o) ? 1 : 4;
  }

  // How far this deck is behind the other in beats of its own (+ = behind), within ±unit/2.
  phaseError(o, unit = this.syncUnit(o)) {
    const scale = this.tempoFactor(o);
    let d = (o.heardBarBeat * scale - this.heardBarBeat) / unit;
    d -= Math.round(d);
    return d * unit;
  }

  // Where the read head will be at audio time t (seconds), from the latest report.
  posAt(t) {
    const r = this.report;
    return r.playing ? r.pos + (t - r.t) * this.rate : this.pos;
  }

  // Seek a stopped deck so that, started at audio time `when`, what it plays is in phase with o.
  alignAt(o, when) {
    const lagOf = d => (d.keylock ? (KEYLOCK_DELAY / d.engine.sr) * d.rate : 0);
    const oBeat = beatPos(o.grid, o.posAt(when) - lagOf(o)) - o.grid.bar0;
    const unit = this.syncUnit(o);
    let d = (oBeat * this.tempoFactor(o) - this.heardBarBeat) / unit;
    d -= Math.round(d);
    this.seek(Math.max(0, timeAt(this.grid, this.beat + d * unit)));
    this.lastAlign = performance.now();
  }

  // Jump to the matching place in the bar (used when starting a synced deck, or when far off).
  alignTo(o) {
    const err = this.phaseError(o);
    this.seek(Math.max(0, timeAt(this.grid, this.beat + err)));
    this.lastAlign = performance.now();
  }

  // Hold sync by easing the speed a little; jump only when clearly off (a loop, a seek, a cue).
  keepLocked() {
    const o = this.other;
    if (!this.playing || !o.playing || this.bend !== 1 || o.bend !== 1) { this._setSyncBend(1); return; }
    if (o.loop.active && o.loop.beats < 1) { this._setSyncBend(1); return; }
    const errBeats = this.phaseError(o);
    const errSec = errBeats * this.beatSec;
    // Far off: jump back into phase, but only once it has stayed far off for a moment. One odd
    // beat in the analysis (a fill, a break) must not knock a locked deck around.
    const now = performance.now();
    if (Math.abs(errBeats) > SYNC_JUMP) {
      this.farSince ??= now;
      const settled = now - this.farSince > SYNC_JUMP_AFTER_MS || now - this.lastAlign < 0;
      if (settled && now - this.lastAlign > 500) { this._setSyncBend(1); this.alignTo(o); this.syncJumps++; this.farSince = null; }
      else this._setSyncBend(1 + Math.sign(errBeats) * SYNC_MAX_BEND);
      return;
    }
    this.farSince = null;
    const bend = Math.abs(errSec) < SYNC_DEADBAND ? 1 : 1 + Math.max(-SYNC_MAX_BEND, Math.min(SYNC_MAX_BEND, errSec * 2));
    this._setSyncBend(bend);
  }

  _setSyncBend(v) {
    if (Math.abs(v - this.syncBend) < 1e-4) return;
    this.syncBend = v;
    this._postBend();
  }

  // Match the other deck's current tempo, measured where each deck is in its own song.
  matchTempo() {
    const o = this.other;
    if (!o.grid || !this.grid) return;
    const pct = ((o.bpm * this.tempoFactor(o)) / this.localBpm - 1) * 100;
    while (Math.abs(pct) > TEMPO_RANGES[this.rangeIdx] && this.rangeIdx < TEMPO_RANGES.length - 1) this.rangeIdx++;
    if (Math.abs(pct - this.tempoPct) > 0.02) this.setTempo(pct);
  }

  // ---- loops (on real beats, so a loop never knocks the deck out of phase) ----
  setLoop(start, end, active = true) {
    this.loop = { ...this.loop, active, start, end };
    const sr = this.engine.sr;
    this.post({ type: "loop", active, start: start * sr, end: end * sr });
    if (active && this.pos > end) this.seek(start);
    this.changed("loop");
  }

  toggleLoop(beats = this.loop.beats) {
    if (!this.grid) return;
    if (this.loop.active && this.loop.beats === beats) {
      this.setLoop(this.loop.start, this.loop.end, false);
      return;
    }
    const step = Math.min(1, beats);
    // A press (or a scheduled action) just before a beat means that beat, not the one before it.
    const b0 = Math.floor((this.beat + 0.05) / step) * step;
    this.loop.beats = beats;
    this.setLoop(Math.max(0, timeAt(this.grid, b0)), timeAt(this.grid, b0 + beats), true);
  }

  resizeLoop(factor) {
    const beats = Math.max(1 / 4, Math.min(32, this.loop.beats * factor));
    this.loop.beats = beats;
    if (this.loop.active && this.grid) {
      const b0 = beatPos(this.grid, this.loop.start);
      this.setLoop(this.loop.start, timeAt(this.grid, b0 + beats), true);
    } else this.changed("loop");
  }

  // ---- hot cues ----
  hotCue(n, clear = false) {
    if (!this.track) return;
    if (clear) this.hot[n] = null;
    else if (this.hot[n] == null) this.hot[n] = this.snapToBeat(this.pos, 0.05);
    else { this.seek(this.hot[n]); if (!this.playing) this.play(); }
    this.changed("cues");
  }

  // ---- stems ----
  // A stem is heard when it is soloed, or when nothing is soloed and it is not muted.
  stemAudible(k) { return this.stemSolo.some(Boolean) ? this.stemSolo[k] : !this.stemMute[k]; }

  _applyStemGains() { this.post({ type: "stemGain", gains: this.stemGains() }); }

  toggleStem(k) { this.stemMute[k] = !this.stemMute[k]; this._applyStemGains(); this.changed("stems"); }
  toggleSolo(k) { this.stemSolo[k] = !this.stemSolo[k]; this._applyStemGains(); this.changed("stems"); }
  setStemLevel(k, v) { this.stemLevel[k] = v; this._applyStemGains(); this.changed("stemlevel"); }

  setStemMutes(mutes) {
    const same = this.stemMute.every((m, k) => m === mutes[k]);
    this.stemMute = same ? [false, false, false, false] : mutes.slice();
    this.stemSolo = [false, false, false, false];
    this._applyStemGains();
    this.changed("stems");
  }

  // Echo out a group of stems: the chosen stems leave the dry path and ring out for one beat.
  stemEcho(sel) {
    const key = sel.join("");
    const on = this.echo !== key;
    this.echo = on ? key : -1;
    this.engine.stemEcho(this.i, sel.map(x => on && Boolean(x)), this.beatSec / (1 + this.tempoPct / 100));
    this.changed("stems");
  }

  stemGains() { return this.stemLevel.map((v, k) => (this.stemAudible(k) ? v : 0)); }

  // Position for drawing: advances smoothly at the playing rate and eases toward the reported
  // position, so the waveform glides instead of stepping as reports and sync corrections arrive.
  smoothPos(now) {
    const dt = this._vpT == null ? 0 : Math.min(0.1, (now - this._vpT) / 1000);
    this._vpT = now;
    if (!this.playing || this._vp == null || this.waitingToStart) return (this._vp = this.pos);
    const predicted = this._vp + dt * this.rate;
    const err = this.pos - predicted;
    this._vp = Math.abs(err) > 0.06 ? this.pos : predicted + err * 0.18;
    return this._vp;
  }

  // ---- per frame ----
  frame() {
    if (!this.track) return;
    const ctx = this.engine.ctx;
    if (this.scratching) { this.pos = this.report.pos; this._setSyncBend(1); return; }
    if (this.report.playing && ctx.state === "running") {
      const ext = Math.min(0.12, Math.max(0, ctx.currentTime - this.report.t));
      this.pos = Math.min(this.track.duration, this.report.pos + ext * this.rate);
    } else if (ctx.state === "running") {
      this.pos = this.report.pos;
    }
    if (this.pendingStart != null && !this.waitingToStart) this.pendingStart = null;
    if (this.waitingToStart) { this.pos = this.report.pos; if (this.sync) this.matchTempo(); return; }
    if (this.sync) { this.matchTempo(); this.keepLocked(); }
    else this._setSyncBend(1);
  }
}
