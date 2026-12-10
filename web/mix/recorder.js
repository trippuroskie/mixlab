// Benchmark recorder: captures one mix as audio (the master output after the limiter, the same
// signal you hear) plus a timeline of everything that happened, then uploads both to the server.
// Started and stopped by the benchmark runner through the agent bridge (_bench_start / _bench_stop);
// agents are never offered these commands.
import { MixEngine } from "./engine.js";

const STATE_EVERY_MS = 1000; // full get_state snapshot
const LEVEL_EVERY_MS = 100;  // master peak, for clipping and silence

export class MixRecorder {
  constructor(view) {
    this.view = view;
    this.active = false;
  }

  async start({ label = "" } = {}) {
    if (this.active) return { ok: false, error: "Already recording" };
    await this.view.start();
    const engine = this.view.engine;
    const tools = this.view.tools;
    this.t0 = performance.now();
    this.audio0 = engine.ctx.currentTime;
    this.events = [];
    this.states = [];
    this.levels = [];
    this.chunks = [];
    this.label = label;
    this.active = true;

    // Audio: tap the limiter output into a MediaRecorder (Opus in WebM, 192 kbps).
    this.dest = engine.ctx.createMediaStreamDestination();
    engine.limiter.connect(this.dest);
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
    this.media = new MediaRecorder(this.dest.stream, { mimeType: mime, audioBitsPerSecond: 192000 });
    this.media.ondataavailable = e => { if (e.data.size) this.chunks.push(e.data); };
    this.media.start(5000);

    // What fired: every scheduled action, plan step and "you took over" note.
    this._onAction = e => this._event("action", { text: e.detail });
    tools.addEventListener("action", this._onAction);

    this._stateTimer = setInterval(async () => {
      try { this.states.push({ t: this._t(), ...(await tools.state()) }); } catch { /* a load in progress */ }
    }, STATE_EVERY_MS);
    this._levelTimer = setInterval(() => {
      const peak = MixEngine.level(engine.masterMeter);
      this.levels.push(Math.round((peak > 1e-5 ? 20 * Math.log10(peak) : -100) * 10) / 10);
    }, LEVEL_EVERY_MS);
    this._event("start", { label, sample_rate: engine.sr });
    return { ok: true, started: new Date().toISOString() };
  }

  // Called by the bridge for every agent tool call, before and after it runs.
  call(name, args, result, ms) {
    if (!this.active || name.startsWith("_bench_")) return;
    this._event("call", { name, args, ok: result?.ok !== false, error: result?.ok === false ? result.error : undefined, ms: Math.round(ms) });
  }

  async stop() {
    if (!this.active) return { ok: false, error: "Not recording" };
    this.active = false;
    clearInterval(this._stateTimer);
    clearInterval(this._levelTimer);
    this.view.tools.removeEventListener("action", this._onAction);
    this._event("stop", {});
    const done = new Promise(resolve => { this.media.onstop = resolve; });
    this.media.stop();
    await done;
    try { this.view.engine.limiter.disconnect(this.dest); } catch { /* already gone */ }
    const audio = new Blob(this.chunks, { type: this.media.mimeType });
    const timeline = {
      label: this.label,
      duration_s: this._t(),
      level_every_ms: LEVEL_EVERY_MS,
      master_peak_db: this.levels,
      events: this.events,
      states: this.states,
    };
    const up = (file, body) => fetch(`/api/bench/upload?file=${file}`, { method: "POST", body }).then(r => r.json());
    const [a, t] = await Promise.all([up("mix.webm", audio), up("timeline.json", JSON.stringify(timeline))]);
    return { ok: !!(a.ok && t.ok), audio_bytes: a.bytes, timeline_bytes: t.bytes, duration_s: timeline.duration_s, events: this.events.length };
  }

  _t() { return Math.round(performance.now() - this.t0) / 1000; }
  _event(type, data) { this.events.push({ t: this._t(), type, ...data }); }
}
