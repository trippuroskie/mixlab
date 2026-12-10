// Ported from the Stem Decks prototype (serato-dj-lite/app/js/audio/player-worklet.js).
// Deck playback engine running on the audio thread.
// Plays the full track or its four stems at any speed, with loops, scratching,
// key lock (pitch kept while tempo changes) and a "wet path" that sends chosen stems
// to the stem effects (echo / braker) while the rest stay on the dry path.

const STEM_COUNT = 4;

class PitchShifter {
  // Two-tap delay-line pitch shifter, crossfaded with a sine window.
  constructor(size) {
    this.size = size;
    this.bufL = new Float32Array(size * 2);
    this.bufR = new Float32Array(size * 2);
    this.w = 0;
    this.phase = 0;
    this.win = size; // window length in samples
  }
  process(l, r, ratio) {
    const S = this.bufL.length;
    this.bufL[this.w] = l; this.bufR[this.w] = r;
    // Always advance (no snap at ratio 1: jumping the phase there clicked while sync eased the
    // tempo across 1). The two taps' sin² gains always sum to 1, so this is click-free.
    this.phase += (1 - ratio) / this.win;
    if (this.phase >= 1) this.phase -= 1; else if (this.phase < 0) this.phase += 1;
    let outL = 0, outR = 0;
    for (let tap = 0; tap < 2; tap++) {
      let ph = this.phase + tap * 0.5;
      if (ph >= 1) ph -= 1;
      const delay = ph * this.win + 2;
      let rp = this.w - delay;
      while (rp < 0) rp += S;
      const i = rp | 0, fr = rp - i, j = (i + 1) % S;
      const g = Math.sin(Math.PI * ph);
      const gg = g * g;
      outL += (this.bufL[i] * (1 - fr) + this.bufL[j] * fr) * gg;
      outR += (this.bufR[i] * (1 - fr) + this.bufR[j] * fr) * gg;
    }
    this.w = (this.w + 1) % S;
    return [outL, outR];
  }
}

class DeckPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.main = null;          // [Float32Array L, R]
    this.stems = null;         // [[Int16 L, R] x4]
    this.length = 0;
    this.pos = 0;              // in samples
    this.playing = false;
    this.tempo = 1;            // tempo slider ratio
    this.bend = 1;             // nudge / pitch-bend
    this.scratch = false;
    this.scratchRate = 0;
    this.curScratch = 0;
    this.keylock = false;
    this.loop = { active: false, start: 0, end: 0 };
    this.gain = new Float32Array([1, 1, 1, 1]);
    this.gainTarget = new Float32Array([1, 1, 1, 1]);
    this.wetSel = [false, false, false, false];
    this.wetGain = new Float32Array(4);
    this.wetPos = 0;
    this.wetRate = 1;
    this.braking = false;
    this.brakeStep = 0;
    this.shifter = new PitchShifter(2048);
    this.counter = 0;
    this.port.onmessage = (e) => this.onMsg(e.data);
  }
  onMsg(m) {
    switch (m.type) {
      case 'load':
        this.main = m.main; this.stems = null; this.length = m.length; this.pos = m.pos || 0;
        this.loop.active = false; this.playing = false;
        break;
      case 'stems': this.stems = m.stems; break;
      case 'clearStems': this.stems = null; break;
      case 'unload': this.main = null; this.stems = null; this.length = 0; this.pos = 0; this.playing = false; break;
      // `at` (audio-clock seconds) starts playback on that exact block instead of right away.
      case 'play': if (m.at > currentTime) this.startAt = m.at; else { this.playing = true; this.startAt = 0; } break;
      case 'pause': this.playing = false; this.startAt = 0; break;
      case 'seek': this.pos = Math.max(0, Math.min(this.length - 1, m.pos)); this.wetPos = this.pos; break;
      case 'tempo': this.tempo = m.rate; break;
      case 'bend': this.bend = m.value; break;
      case 'scratch': this.scratch = m.active; this.scratchRate = m.rate || 0; if (!m.active) this.curScratch = 0; break;
      case 'keylock': this.keylock = m.on; break;
      case 'loop': this.loop = { active: m.active, start: m.start, end: m.end }; break;
      case 'stemGain': for (let i = 0; i < STEM_COUNT; i++) this.gainTarget[i] = m.gains[i]; break;
      case 'wet':
        this.wetSel = m.sel.slice();
        if (m.brake && !this.braking) { this.braking = true; this.wetPos = this.pos; this.wetRate = 1; this.brakeStep = 1 / (m.brakeTime * sampleRate); }
        if (!m.brake) this.braking = false;
        break;
    }
  }
  readMain(p, outLR) {
    const i = p | 0, fr = p - i;
    if (i < 0 || i + 1 >= this.length) { outLR[0] = 0; outLR[1] = 0; return; }
    const L = this.main[0], R = this.main[1];
    outLR[0] = L[i] + (L[i + 1] - L[i]) * fr;
    outLR[1] = R[i] + (R[i + 1] - R[i]) * fr;
  }
  readStem(s, p, outLR) {
    const i = p | 0, fr = p - i;
    if (i < 0 || i + 1 >= this.length) { outLR[0] = 0; outLR[1] = 0; return; }
    const L = this.stems[s][0], R = this.stems[s][1];
    outLR[0] = (L[i] + (L[i + 1] - L[i]) * fr) / 32768;
    outLR[1] = (R[i] + (R[i + 1] - R[i]) * fr) / 32768;
  }
  process(inputs, outputs) {
    const dry = outputs[0], wet = outputs[1];
    const dL = dry[0], dR = dry[1] || dry[0];
    const wL = wet[0], wR = wet[1] || wet[0];
    const n = dL.length;
    const tmp = [0, 0];
    // a scheduled start begins on its exact sample inside this block
    let startK = -1;
    if (this.startAt) {
      const k0 = Math.round((this.startAt - currentTime) * sampleRate);
      if (k0 < n) startK = Math.max(0, k0);
    }
    if (!this.main && !this.stems) {
      dL.fill(0); if (dR !== dL) dR.fill(0); wL.fill(0); if (wR !== wL) wR.fill(0);
      return true;
    }
    for (let k = 0; k < n; k++) {
      if (k === startK) { this.playing = true; this.startAt = 0; }
      let rate;
      if (this.scratch) {
        this.curScratch += (this.scratchRate - this.curScratch) * 0.02;
        rate = this.curScratch;
      } else {
        rate = this.playing ? this.tempo * this.bend : 0;
      }
      let l = 0, r = 0, wl = 0, wr = 0;
      if (rate !== 0 || this.braking) {
        if (this.stems) {
          for (let s = 0; s < STEM_COUNT; s++) {
            this.gain[s] += (this.gainTarget[s] - this.gain[s]) * 0.003;
            this.wetGain[s] += ((this.wetSel[s] ? 1 : 0) - this.wetGain[s]) * 0.003;
            const g = this.gain[s];
            const wg = this.wetGain[s];
            if (g * (1 - wg) > 1e-4) {
              this.readStem(s, this.pos, tmp);
              l += tmp[0] * g * (1 - wg); r += tmp[1] * g * (1 - wg);
            }
            if (wg > 1e-4) {
              this.readStem(s, this.braking ? this.wetPos : this.pos, tmp);
              wl += tmp[0] * g * wg; wr += tmp[1] * g * wg;
            }
          }
        } else if (this.main) {
          this.readMain(this.pos, tmp);
          l = tmp[0]; r = tmp[1];
        }
      }
      // key lock: restore the original pitch when only the tempo slider changed speed
      if (this.keylock && !this.scratch && this.playing && rate > 0.05) {
        const o = this.shifter.process(l, r, 1 / rate);
        l = o[0]; r = o[1];
      }
      dL[k] = l; dR[k] = r; wL[k] = wl; wR[k] = wr;
      this.pos += rate;
      if (this.braking) {
        this.wetPos += this.wetRate;
        this.wetRate = Math.max(0, this.wetRate - this.brakeStep);
      } else {
        this.wetPos = this.pos;
      }
      if (this.loop.active && rate > 0 && this.pos >= this.loop.end) this.pos -= this.loop.end - this.loop.start;
      if (this.pos >= this.length - 1) { this.pos = this.length - 1; this.playing = false; }
      if (this.pos < 0) this.pos = 0;
    }
    if (++this.counter >= 4) {
      this.counter = 0;
      // pos is where the deck is after this block, so stamp it with the block's end time
      this.port.postMessage({ type: 'pos', pos: this.pos, playing: this.playing, t: currentTime + n / sampleRate });
    }
    return true;
  }
}

registerProcessor('deck-player', DeckPlayer);
