// Two-deck audio graph for Mix mode, adapted from the Stem Decks prototype.
// deck worklet -> trim -> 3-band EQ -> filter -> FX slot -> channel fader -> crossfader -> master -> limiter
import { FxSlot } from "./fx.js";

export const STEMS = ["Vocal", "Melody", "Bass", "Drums"];
export const FX_TYPES = ["Echo", "Reverb", "Flanger", "Phaser", "HPF", "LPF"];
export const FX_BEATS = [1 / 4, 1 / 2, 1, 2, 4];

const dbToGain = db => 10 ** (db / 20);

export class MixEngine {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    this.sr = this.ctx.sampleRate;
    const ctx = this.ctx;
    this.master = ctx.createGain();
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.12;
    this.master.connect(this.limiter).connect(ctx.destination);
    this.masterMeter = ctx.createAnalyser();
    this.masterMeter.fftSize = 512;
    this.limiter.connect(this.masterMeter);
    this.xfader = 0.5;
    this.channels = [];
    this.ready = ctx.audioWorklet.addModule(new URL("./player-worklet.js", import.meta.url)).then(() => {
      for (let i = 0; i < 2; i++) this.channels.push(this._makeChannel());
      this.setCrossfader(this.xfader);
    });
  }

  _makeChannel() {
    const ctx = this.ctx;
    const node = new AudioWorkletNode(ctx, "deck-player", { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [2, 2] });
    const sum = ctx.createGain();
    node.connect(sum, 0);
    // Output 1 is the worklet's "wet" path, used by the stem echo.
    const echoSend = ctx.createGain(); echoSend.gain.value = 0;
    const echo = ctx.createDelay(4), echoFb = ctx.createGain(), echoOut = ctx.createGain();
    echoFb.gain.value = 0.62; echoOut.gain.value = 0.9;
    node.connect(echoSend, 1);
    echoSend.connect(echo); echo.connect(echoFb).connect(echo); echo.connect(echoOut).connect(sum);
    const trim = ctx.createGain();
    const lo = ctx.createBiquadFilter(); lo.type = "lowshelf"; lo.frequency.value = 250;
    const mid = ctx.createBiquadFilter(); mid.type = "peaking"; mid.frequency.value = 1100; mid.Q.value = 0.7;
    const hi = ctx.createBiquadFilter(); hi.type = "highshelf"; hi.frequency.value = 3200;
    const flp = ctx.createBiquadFilter(); flp.type = "lowpass"; flp.frequency.value = 22000; flp.Q.value = 1.2;
    const fhp = ctx.createBiquadFilter(); fhp.type = "highpass"; fhp.frequency.value = 10; fhp.Q.value = 1.2;
    const fx = new FxSlot(ctx, FX_TYPES[0]);
    const fader = ctx.createGain();
    const xf = ctx.createGain();
    const meter = ctx.createAnalyser(); meter.fftSize = 512;
    sum.connect(trim).connect(lo).connect(mid).connect(hi).connect(flp).connect(fhp).connect(fx.input);
    fx.output.connect(fader);
    fader.connect(meter);
    fader.connect(xf).connect(this.master);
    return { node, trim, lo, mid, hi, flp, fhp, fx, fader, xf, meter, echo, echoSend };
  }

  resume() { return this.ctx.state === "running" ? Promise.resolve() : this.ctx.resume(); }

  setTrim(i, db) { this.channels[i].trim.gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.02); }

  // EQ value -1..1 -> kill .. +6 dB, centre = 0 dB
  setEq(i, band, v) {
    const db = v >= 0 ? v * 6 : (v <= -0.98 ? -60 : v * 26);
    this.channels[i][band].gain.setTargetAtTime(db, this.ctx.currentTime, 0.02);
  }

  // filter -1..1: left = low-pass, right = high-pass, centre = off
  setFilter(i, v) {
    const c = this.channels[i], t = this.ctx.currentTime, dz = 0.04;
    const lp = v < -dz ? 20000 * (150 / 20000) ** ((-v - dz) / (1 - dz)) : 22000;
    const hp = v > dz ? 20 * (6000 / 20) ** ((v - dz) / (1 - dz)) : 10;
    c.flp.frequency.setTargetAtTime(lp, t, 0.02);
    c.fhp.frequency.setTargetAtTime(hp, t, 0.02);
  }

  setFader(i, v) { this.channels[i].fader.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.01); }

  setCrossfader(x) {
    this.xfader = x;
    const a = Math.min(1, Math.cos(x * Math.PI / 2) * Math.SQRT2);
    const b = Math.min(1, Math.sin(x * Math.PI / 2) * Math.SQRT2);
    this.channels[0]?.xf.gain.setTargetAtTime(a, this.ctx.currentTime, 0.01);
    this.channels[1]?.xf.gain.setTargetAtTime(b, this.ctx.currentTime, 0.01);
  }

  setMaster(v) { this.master.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.02); }

  setFx(i, { type, on, depth, beatSec }) {
    const slot = this.channels[i].fx;
    if (slot.type !== type) slot.setType(type);
    slot.set(on, depth, beatSec);
  }

  // Send the chosen stems into an echo that rings out after one beat.
  stemEcho(i, sel, beatSec) {
    const c = this.channels[i], t = this.ctx.currentTime;
    const active = sel.some(Boolean);
    c.echo.delayTime.setValueAtTime(Math.min(3.9, beatSec * 0.75), t);
    c.echoSend.gain.cancelScheduledValues(t);
    c.echoSend.gain.setValueAtTime(active ? 1 : 0, t);
    if (active) {
      c.echoSend.gain.setValueAtTime(1, t + beatSec);
      c.echoSend.gain.linearRampToValueAtTime(0, t + beatSec + 0.05);
    }
    c.node.port.postMessage({ type: "wet", sel, brake: false });
  }

  static level(analyser) {
    const buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v));
    return peak;
  }
}
