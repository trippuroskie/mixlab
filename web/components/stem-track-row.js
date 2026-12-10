const trackColors = {
  vocals_lead: "lead",
  vocals_dry: "lead",
  vocals_backing: "back",
  vocals: "back",
  vocals_reverb: "reverb",
  reference_mix: "reference",
  drums: "drums",
  bass: "bass",
  other: "other",
  guitar: "guitar",
  piano: "piano",
};

const LED_ROWS = 7;

const trackLabels = {
  vocals_lead: "Lead vocals",
  vocals_backing: "Backing vocals",
  vocals_dry: "Vocals · Dry",
  vocals_reverb: "Vocals · Reverb",
  reference_mix: "Reference mix",
  vocals: "Vocals",
  other: "Other / Synths",
};

class StemTrackRow extends HTMLElement {
  connectedCallback() {
    if (this._wave) return;
    const track = this._track;
    const prefix = /^([ab])_/.exec(track.key);
    const key = prefix ? track.key.slice(2) : track.key;
    const color = track.is_original ? "reference" : trackColors[key];
    this.className = `channel${color ? ` color-${color}` : ""}${track.is_original ? " reference" : ""}`;
    if (!color && track.color) this.style.setProperty("--track-color", `rgb(${track.color.join(",")})`);
    this.tabIndex = 0;
    this.innerHTML = `
      <div class="channel-label"><span class="swatch"></span><div><strong></strong></div></div>
      <div class="switches"><button type="button" class="solo">S</button><button type="button" class="mute">M</button></div>
      <div class="fader">
        <label class="fader-rail"><span class="fader-ticks" aria-hidden="true"></span><i></i><input class="vol" type="range" min="0" max="1000" step="1"></label>
        <span class="db"></span>
      </div>
      <waveform-canvas class="wave"></waveform-canvas>
      <div class="rms"><div class="leds" aria-hidden="true">${Array.from({ length: LED_ROWS * 2 }, (_, k) => `<b data-row="${LED_ROWS - 1 - Math.floor(k / 2)}"></b>`).join("")}</div><span></span></div>`;
    let label = trackLabels[key] || track.name.replace(/^(?:\[[AB]\]|[AB]\s*[·:])\s*/, "");
    if (key === "vocals" && (prefix || track.badge === "Raw Vocal")) label = "Vocals · Original";
    if (track.is_original) label = track.key === "mashup_preview" ? "Rendered mix" : "Original mix";
    if (prefix) label = `${prefix[1].toUpperCase()} ${label}`;
    this.setAttribute("aria-label", label);
    const title = this.querySelector(".channel-label strong");
    title.textContent = label;
    title.title = track.name;
    this._solo = this.querySelector(".solo");
    this._mute = this.querySelector(".mute");
    this._gain = this.querySelector(".vol");
    this._db = this.querySelector(".db");
    this._leds = [...this.querySelectorAll(".leds b")];
    this._lit = -1;
    this._wave = this.querySelector("waveform-canvas");
    for (const [button, name, key] of [[this._solo, "Solo", "s"], [this._mute, "Mute", "m"]]) {
      button.setAttribute("aria-label", `${name} ${label}`);
      button.title = `${name} (${key.toUpperCase()})`;
      button.addEventListener("click", () => this.toggleSwitch(key));
    }
    this._gain.setAttribute("aria-label", `Gain for ${label}`);
    this._gain.addEventListener("input", () => this._emit("gain", { volume: 2.5 * (this._gain.valueAsNumber / 1000) ** 2 }));
    this.querySelector(".rms span").textContent = Number.isFinite(track.rms_db) ? track.rms_db.toFixed(1).replace("-", "−") : "—";
    this._wave.setAttribute("aria-label", `${label} waveform`);
    this._wave.duration = this._duration;
    this._wave.peaks = track.peaks || [];
  }

  configure(track, duration) {
    this._track = track;
    this._duration = duration;
  }

  syncVisualState({ muted, solo, effectiveMuted, volume }) {
    this._muted = muted;
    this._soloed = solo;
    this._mute.setAttribute("aria-pressed", String(muted));
    this._solo.setAttribute("aria-pressed", String(solo));
    this._mute.classList.toggle("engaged", muted);
    this._solo.classList.toggle("engaged", solo);
    // Keep the A/B reference waveform readable as a visual comparison.
    const dimmed = effectiveMuted && (!this._track.is_original || muted);
    this.classList.toggle("muted", dimmed);
    this._wave.muted = dimmed;
    const position = Math.round(Math.sqrt(volume / 2.5) * 1000);
    this._gain.value = position;
    this.style.setProperty("--gain", `${position / 10}%`);
    const db = volume > 0 ? 20 * Math.log10(volume) : -Infinity;
    const display = volume === 0 ? "−∞" : `${db >= 0.05 ? "+" : ""}${db.toFixed(1).replace("-", "−")}`;
    this._db.textContent = display;
    this._gain.setAttribute("aria-valuetext", `${display} dB`);
  }

  toggleSwitch(key) {
    if (key === "s") this._emit("solo", { solo: !this._soloed });
    if (key === "m") this._emit("mute", { muted: !this._muted });
  }

  setProgress(frac) {
    this._wave.progress = frac;
  }

  // LED ladder, two columns: the bottom rows light first, the top two are the hot zone.
  setMeterLevel(level) {
    const lit = level > 0.004 ? Math.min(LED_ROWS, Math.ceil(Math.sqrt(level) * LED_ROWS)) : 0;
    if (lit === this._lit) return;
    this._lit = lit;
    for (const led of this._leds) led.classList.toggle("on", Number(led.dataset.row) < lit);
  }

  _emit(control, change) {
    this.dispatchEvent(new CustomEvent("track-change", {
      detail: { key: this._track.key, control, muted: this._muted, solo: this._soloed, ...change },
      bubbles: true,
      composed: true,
    }));
  }
}

customElements.define("stem-track-row", StemTrackRow);
