// Ported from the Stem Decks prototype (serato-dj-lite/app/js/audio/fx.js).
// Beat-synced effects. Each effect slot is a small Web Audio graph with
// input/output nodes and set(on, depth, beatSeconds).

export const FX_LIST = ['HPF', 'LPF', 'Flanger', 'Echo', 'Reverb', 'Phaser'];
export const BEAT_STEPS = [1 / 8, 1 / 4, 1 / 2, 1, 2, 4, 8];

let impulseCache = null;
function impulse(ctx) {
  if (impulseCache && impulseCache.sampleRate === ctx.sampleRate) return impulseCache;
  const len = Math.floor(ctx.sampleRate * 3.2);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2);
  }
  impulseCache = buf;
  return buf;
}

function ramp(param, v, ctx, t = 0.03) {
  param.cancelScheduledValues(ctx.currentTime);
  param.setTargetAtTime(v, ctx.currentTime, t);
}

export class FxSlot {
  constructor(ctx, type) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.input.connect(this.dry).connect(this.output);
    this.wet.connect(this.output);
    this.wet.gain.value = 0;
    this.nodes = [];
    this.on = false; this.depth = 0.5; this.beatSec = 0.5;
    this.setType(type);
  }
  setType(type) {
    for (const n of this.nodes) { try { n.disconnect(); } catch {} try { n.stop && n.stop(); } catch {} }
    this.nodes = [];
    try { this.input.disconnect(); } catch {}
    this.input.connect(this.dry);
    this.type = type;
    const ctx = this.ctx;
    const keep = (...n) => { this.nodes.push(...n); return n[0]; };
    if (type === 'HPF' || type === 'LPF') {
      this.filter = keep(ctx.createBiquadFilter());
      this.filter.type = type === 'HPF' ? 'highpass' : 'lowpass';
      this.filter.Q.value = 2.2;
      this.input.connect(this.filter).connect(this.wet);
    } else if (type === 'Echo') {
      const d = keep(ctx.createDelay(8)), fb = keep(ctx.createGain()), tone = keep(ctx.createBiquadFilter());
      tone.type = 'highpass'; tone.frequency.value = 180;
      this.send = keep(ctx.createGain());
      this.input.connect(this.send).connect(d);
      d.connect(tone).connect(fb).connect(d);
      d.connect(this.wet);
      this.delay = d; this.fb = fb;
    } else if (type === 'Reverb') {
      const conv = keep(ctx.createConvolver());
      conv.buffer = impulse(ctx);
      this.send = keep(ctx.createGain());
      this.input.connect(this.send).connect(conv).connect(this.wet);
    } else if (type === 'Flanger') {
      const d = keep(ctx.createDelay(0.05)), fb = keep(ctx.createGain()), lfo = keep(ctx.createOscillator()), amt = keep(ctx.createGain());
      d.delayTime.value = 0.004; fb.gain.value = 0.6;
      lfo.frequency.value = 0.25; amt.gain.value = 0.003;
      lfo.connect(amt).connect(d.delayTime); lfo.start();
      this.input.connect(d); d.connect(fb).connect(d); d.connect(this.wet);
      this.lfo = lfo; this.fb = fb;
    } else if (type === 'Phaser') {
      const lfo = keep(ctx.createOscillator()), amt = keep(ctx.createGain());
      lfo.frequency.value = 0.25; amt.gain.value = 700; lfo.start();
      let prev = this.input;
      for (let i = 0; i < 4; i++) {
        const ap = keep(ctx.createBiquadFilter());
        ap.type = 'allpass'; ap.frequency.value = 900 + i * 250; ap.Q.value = 0.6;
        amt.connect(ap.frequency);
        prev.connect(ap); prev = ap;
      }
      lfo.connect(amt);
      prev.connect(this.wet);
      this.lfo = lfo;
    }
    this.apply();
  }
  set(on, depth, beatSec) {
    this.on = on; this.depth = depth; this.beatSec = beatSec;
    this.apply();
  }
  apply() {
    const { ctx, on, depth, beatSec } = this;
    const t = this.type;
    if (t === 'HPF' || t === 'LPF') {
      // insert filter: when on the signal goes through the filter only
      ramp(this.dry.gain, on ? 0 : 1, ctx, 0.01);
      ramp(this.wet.gain, on ? 1 : 0, ctx, 0.01);
      const f = t === 'HPF' ? 20 * Math.pow(400, depth) : 20000 * Math.pow(1 / 200, depth);
      ramp(this.filter.frequency, f, ctx);
    } else if (t === 'Echo') {
      ramp(this.dry.gain, 1, ctx);
      ramp(this.send.gain, on ? 1 : 0, ctx, 0.01);
      ramp(this.wet.gain, depth * 0.9, ctx);
      ramp(this.delay.delayTime, Math.min(7.9, beatSec), ctx, 0.05);
      ramp(this.fb.gain, 0.3 + depth * 0.45, ctx);
    } else if (t === 'Reverb') {
      ramp(this.dry.gain, 1, ctx);
      ramp(this.send.gain, on ? 1 : 0, ctx, 0.02);
      ramp(this.wet.gain, depth * 1.1, ctx);
    } else if (t === 'Flanger' || t === 'Phaser') {
      ramp(this.dry.gain, on ? 1 - depth * 0.4 : 1, ctx);
      ramp(this.wet.gain, on ? depth * 0.8 : 0, ctx);
      // one LFO sweep lasts 4 x the beat setting
      this.lfo.frequency.setTargetAtTime(1 / Math.max(0.05, beatSec * 4), ctx.currentTime, 0.05);
      if (this.fb) ramp(this.fb.gain, 0.4 + depth * 0.4, ctx);
    }
  }
}

// One FX unit instance on one deck: three slots in series.
export class FxChain {
  constructor(ctx, types) {
    this.input = ctx.createGain();
    this.slots = types.map((t) => new FxSlot(ctx, t));
    let prev = this.input;
    for (const s of this.slots) { prev.connect(s.input); prev = s.output; }
    this.output = prev;
  }
}
