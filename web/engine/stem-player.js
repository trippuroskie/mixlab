/**
 * A synchronized player for one project. Pass a shared AudioContext and destination
 * to route multiple independent players through an external mix.
 */
export class StemPlayer extends EventTarget {
  constructor({ context = null, destination = null } = {}) {
    super();
    this._context = context;
    this._destination = destination;
    this._tracks = new Map();
    this._buffers = new Map();
    this._nodes = new Map();
    this._duration = 0;
    this._offset = 0;
    this._startAt = 0;
    this._rate = 1;
    this._playing = false;
    this._mode = "stems";
    this._referenceKey = null;
    this._scratch = new Float32Array(256);
  }

  load(project) {
    this.pause();
    this._buffers.clear();
    this._tracks.clear();
    this._duration = Math.max(0, Number(project?.duration_sec) || 0);
    this._offset = 0;
    this._mode = "stems";
    this._referenceKey = project?.original?.key ?? null;
    const stems = project?.stems ?? [];
    const vocal = stems.find(({ key }) => key === "a_vocals_dry" || key === "a_vocals");
    const loudestBed = stems.reduce((peak, track) =>
      track.key.startsWith("b_") && !track.muted && Number.isFinite(track.rms_db)
        ? Math.max(peak, track.rms_db) : peak, -60);
    const difference = loudestBed - vocal?.rms_db;
    const boost = project?.kind === "mashup" && Number.isFinite(vocal?.rms_db) && difference > 6;
    const tracks = project?.original ? [project.original, ...stems] : stems;
    for (const track of tracks) {
      const reference = track.key === this._referenceKey;
      const isVocal = /^(a_vocals(?:_dry)?|b_vocals_dry)$/.test(track.key);
      const volume = boost && !reference
        ? (isVocal ? Number(Math.min(2.3, 10 ** (Math.min(8, difference * 0.45) / 20)).toFixed(2)) : 0.78)
        : 1;
      this._tracks.set(track.key, {
        url: track.url,
        reference,
        volume,
        initialVolume: volume,
        muted: Boolean(track.muted),
        solo: false,
      });
    }
    this._updateMix();
  }

  get playing() { return this._playing; }
  get loading() { return Boolean(this._pending); }
  get duration() { return this._duration; }
  get mode() { return this._mode; }

  get currentTime() {
    if (!this._playing) return this._offset;
    return Math.min(this._duration, this._offset + Math.max(0, this._context.currentTime - this._startAt) * this._rate);
  }

  get playbackRate() { return this._rate; }

  set playbackRate(rate) {
    if (!Number.isFinite(rate) || rate <= 0) throw new RangeError("Playback rate must be positive");
    const offset = this.currentTime;
    this._rate = rate;
    this.seek(offset);
  }

  async play() {
    if (this._playing || this._pending || !this._tracks.size || !this._duration) return;
    const pending = new AbortController();
    this._pending = pending;
    try {
      this._context ??= new AudioContext();
      await this._context.resume();
      if (pending.signal.aborted) return;
      const missing = [...this._tracks].filter(([key]) => !this._buffers.has(key));
      if (missing.length) {
        let decoded = 0;
        const report = () => this.dispatchEvent(new CustomEvent("buffering", {
          detail: { decoded, total: missing.length },
        }));
        report();
        await Promise.all(missing.map(async ([key, track]) => {
          const response = await fetch(track.url, { signal: pending.signal });
          if (!response.ok) throw new Error(`Audio request failed (${response.status})`);
          const buffer = await this._context.decodeAudioData(await response.arrayBuffer());
          if (pending.signal.aborted) return;
          this._buffers.set(key, buffer);
          decoded += 1;
          report();
        }));
      }
      if (pending.signal.aborted) return;
      if (this._offset >= this._duration) this._offset = 0;
      this._start();
    } catch (error) {
      if (!pending.signal.aborted) {
        pending.abort();
        this._stopNodes();
        throw error;
      }
    } finally {
      if (this._pending === pending) this._pending = null;
      this.dispatchEvent(new Event("transportchange"));
    }
  }

  pause() {
    this._pending?.abort();
    this._pending = null;
    this._offset = this.currentTime;
    this._stopNodes();
    this.dispatchEvent(new Event("transportchange"));
  }

  seek(seconds) {
    const playing = this._playing;
    this._stopNodes();
    this._offset = Math.max(0, Math.min(this._duration, Number(seconds) || 0));
    if (playing && this._offset < this._duration) this._start();
    this.dispatchEvent(new Event("transportchange"));
  }

  setMode(mode) {
    if (mode !== "stems" && (mode !== "original" || this._referenceKey === null)) return;
    this._mode = mode;
    this._updateMix();
  }

  getStemState(key) {
    const state = this._tracks.get(key);
    return state && { ...state, effectiveMuted: this._isMuted(state) };
  }

  setStemGain(key, volume) { this.setMix([[key, { volume }]]); }
  setStemSolo(key, solo) { this.setMix([[key, { solo }]]); }
  setStemMute(key, muted) { this.setMix([[key, { muted }]]); }

  setMix(changes) {
    for (const [key, change] of changes) {
      const track = this._tracks.get(key);
      if (!track) continue;
      if (Number.isFinite(change.volume)) track.volume = Math.max(0, change.volume);
      if (typeof change.solo === "boolean") track.solo = change.solo;
      if (typeof change.muted === "boolean") track.muted = change.muted;
    }
    this._updateMix();
  }

  meterLevel(key) {
    const analyser = this._nodes.get(key)?.analyser;
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(this._scratch);
    const meanSquare = this._scratch.reduce((sum, value) => sum + value * value, 0) / this._scratch.length;
    return Math.min(1, Math.sqrt(meanSquare) * 2.8);
  }

  _start() {
    const context = this._context;
    const destination = this._destination ?? context.destination;
    this._startAt = context.currentTime + 0.04;
    for (const [key, buffer] of this._buffers) {
      if (this._offset >= buffer.duration) continue;
      const source = context.createBufferSource();
      const gain = context.createGain();
      const analyser = context.createAnalyser();
      const track = this._tracks.get(key);
      source.buffer = buffer;
      source.playbackRate.value = this._rate;
      gain.gain.value = this._isMuted(track) ? 0 : track.volume;
      analyser.fftSize = this._scratch.length;
      source.connect(gain).connect(analyser).connect(destination);
      this._nodes.set(key, { source, gain, analyser });
      source.start(this._startAt, this._offset);
      source.stop(this._startAt + (this._duration - this._offset) / this._rate);
    }
    this._playing = true;
    const finishAt = this._startAt + (this._duration - this._offset) / this._rate;
    // Use the audio clock for the end of the transport, even with short/broken stems.
    this._endTimer = setInterval(() => {
      if (context.currentTime < finishAt) return;
      this._stopNodes();
      this.seek(0);
    }, 100);
  }

  _stopNodes() {
    clearInterval(this._endTimer);
    for (const { source, gain, analyser } of this._nodes.values()) {
      source.stop();
      source.disconnect();
      gain.disconnect();
      analyser.disconnect();
    }
    this._nodes.clear();
    this._playing = false;
  }

  _isMuted(track) {
    if (this._mode === "original") return !track.reference || track.muted;
    if (track.reference) return true;
    return this._stemSolo ? !track.solo : track.muted;
  }

  _updateMix() {
    this._stemSolo = [...this._tracks.values()].some(track => !track.reference && track.solo);
    for (const [key, { gain }] of this._nodes) {
      const track = this._tracks.get(key);
      gain.gain.setTargetAtTime(this._isMuted(track) ? 0 : track.volume, this._context.currentTime, 0.012);
    }
    this.dispatchEvent(new Event("mixchange"));
  }
}
