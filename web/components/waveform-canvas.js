class WaveformCanvas extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" }).innerHTML = `
      <style>
        :host { cursor: crosshair; user-select: none; touch-action: pan-y; }
        canvas { position: absolute; inset: 0; display: block; width: 100%; height: 100%; }
      </style><canvas></canvas>`;
    this._canvas = this.shadowRoot.querySelector("canvas");
    this._context = this._canvas.getContext("2d");
    this._peaks = [];
    this._progress = 0;
    this._observer = new ResizeObserver(() => this._draw());
    this._canvas.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      this.closest("stem-track-row")?.focus({ preventScroll: true });
      this._canvas.setPointerCapture(event.pointerId);
      this._seek(event);
    });
    this._canvas.addEventListener("pointermove", event => {
      if (this._canvas.hasPointerCapture(event.pointerId)) this._seek(event);
    });
  }

  connectedCallback() { this._observer.observe(this); }
  disconnectedCallback() { this._observer.disconnect(); }

  set peaks(value) {
    const sorted = [...value].sort((a, b) => a - b);
    const reference = sorted[Math.floor((sorted.length - 1) * 0.98)];
    // Normalize each lane for legibility. The gain and RMS readouts keep their actual levels.
    this._peaks = reference >= 0.0006 ? value.map(peak => Math.min(1.22, peak / reference)) : [];
    this._draw();
  }

  set muted(value) {
    if (this._muted === value) return;
    this._muted = value;
    this._draw();
  }

  set progress(value) {
    if (Math.floor(this._canvas.clientWidth * this._progress) === Math.floor(this._canvas.clientWidth * value)) return;
    this._progress = value;
    this._draw();
  }

  _seek(event) {
    const rect = this.getBoundingClientRect();
    const position = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    this.dispatchEvent(new CustomEvent("seek", {
      detail: { time: position * this.duration },
      bubbles: true,
      composed: true,
    }));
  }

  _draw() {
    const { clientWidth: width, clientHeight: height } = this._canvas;
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    const canvas = this._canvas;
    const context = this._context;
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.strokeStyle = "#ffffff10";
    context.beginPath();
    context.moveTo(0, height / 2 + 0.5);
    context.lineTo(width, height / 2 + 0.5);
    context.stroke();
    const peaks = this._peaks;
    if (!peaks.length) return;
    const color = getComputedStyle(this).getPropertyValue("--track-color").trim();
    context.fillStyle = color;
    // Quiet stretches keep a thin line in the track colour, like the reference.
    context.globalAlpha = this._muted ? 0.22 : 0.45;
    context.fillRect(0, height / 2 - 0.5, width, 1);
    const played = width * this._progress;
    for (let x = 0; x < width; x += 1.25) {
      const index = Math.floor(x / width * peaks.length);
      const magnitude = Math.max(peaks[index] || 0, peaks[index + 1] || 0);
      if (magnitude < 0.014) continue;
      const amplitude = Math.min(height - 4, Math.pow(magnitude, 0.8) * (height - 10));
      context.globalAlpha = this._muted ? 0.4 : x < played ? 1 : 0.88;
      context.fillRect(x, (height - amplitude) / 2, 1, Math.max(1, amplitude));
    }
    context.globalAlpha = 1;
  }
}

customElements.define("waveform-canvas", WaveformCanvas);
