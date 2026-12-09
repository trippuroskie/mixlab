import { StemPlayer } from "../engine/stem-player.js";

const paths = {
  chevron: '<path d="m6 9 6 6 6-6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  arrow: '<path d="M7 17 17 7M7 7h10v10"/>',
  link: '<path d="M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2m2 5a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>',
  pause: '<path d="M9 6v12m6-12v12" stroke-width="2.5"/>',
  play: '<path fill="currentColor" stroke="none" d="M8 5.5v13l11-6.5z"/>',
  restart: '<path d="M6 5v14"/><path fill="currentColor" stroke="none" d="m18 5.5-10 6.5 10 6.5z"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  lock: '<rect x="6" y="10" width="12" height="10" rx="2"/><path d="M9 10V7a3 3 0 0 1 6 0v3m-3 4v2"/>',
  headphones: '<path d="M4 14v-2a8 8 0 0 1 16 0v2M4 14h4v6H6a2 2 0 0 1-2-2Zm16 0h-4v6h2a2 2 0 0 0 2-2Z"/>',
  terminal: '<path d="m5 7 5 5-5 5m8 0h6"/>',
  waveform: '<path d="M3 12h2m3-4v8m4-12v16m4-13v10m3-5h2"/>',
  time: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}

const JOB_KEY = "stem-remix-extraction";
const RECENT_JOB_MS = 5 * 60 * 1000;
const stageLabels = ["Download", "MLX Stems", "Beat & Key", "48kHz Export"];
const stageIds = ["download", "separate", "analyze", "export"];

function time(seconds, tenths = false) {
  const units = Math.max(0, tenths ? Math.round(seconds * 10) : Math.floor(seconds * 10));
  const minutes = String(Math.floor(units / 600)).padStart(2, "0");
  const remainder = String(Math.floor(units / 10) % 60).padStart(2, "0");
  return tenths ? `${minutes}:${remainder}.${units % 10}` : `${minutes}:${remainder}`;
}

function splitTitle(source) {
  const parts = source.split(/\s+[-–—]\s+/);
  return parts.length > 1 ? [parts.shift(), parts.join(" – ")] : ["", source];
}

function sessionNames(project) {
  const source = project.source ?? {};
  if (project.kind === "mashup") {
    const fallback = project.title.split(/\s+[x×]\s+/i);
    const [artistA, titleA] = splitTitle(source.vocal_source || fallback[0]);
    const [artistB, titleB] = splitTitle(source.inst_source || fallback[1] || "");
    const titles = [titleA, titleB].filter(Boolean).map(title => title.replace(/\s*\([^)]*\b(?:remix|edit|mix)\)\s*$/i, ""));
    return [titles.join(" × "), [artistA, artistB].filter(Boolean).join(" × ")];
  }
  const [artist, title] = splitTitle(project.title);
  return [title, source.artist || artist || source.uploader || ""];
}

function selectButton(button, selected) {
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", String(selected));
}

function number(value, fallback = "—") {
  return Number.isFinite(value) ? String(value) : fallback;
}

function musicalKey(value) {
  return value ? value.replace(/^([A-G])b/, "$1♭").replace(/^([A-G])#/, "$1♯") : "—";
}

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

class StemMixerApp extends HTMLElement {
  constructor() {
    super();
    this.player = new StemPlayer();
    this._rows = new Map();
    this._projects = [];
  }

  connectedCallback() {
    this.className = "c";
    this.innerHTML = `
      <header class="header">
        <div class="brand"><span class="mark">${icon("waveform")}</span><span>Stem Remix <strong>Studio</strong></span></div>
        <button type="button" class="project-picker">${icon("folder")} Projects ${icon("chevron")}</button>
        <button type="button" class="handoff" disabled><span>Open in SoundCraft</span> ${icon("arrow")}</button>
      </header>
      <div class="workspace">
        <aside>
          <section class="extraction" aria-labelledby="extraction-title">
            <h2 class="extract-name" id="extraction-title">${icon("layers")} New extraction</h2>
            <form class="extract-inner">
              <label class="source"><span class="field-label">Source</span><span class="input">${icon("link")}<input id="source" placeholder="YouTube URL or Artist – Song" autocomplete="off" required></span></label>
              <div class="quality">
                <span class="field-label" id="quality-label">Quality</span>
                <div class="segments" role="group" aria-labelledby="quality-label">
                  <button type="button" class="selected" data-mode="studio" aria-pressed="true" title="Dual-architecture ensemble">Studio</button>
                  <button type="button" data-mode="pro" aria-pressed="false" title="Bleedless Mel-Band">Pro</button>
                  <button type="button" data-mode="fast" aria-pressed="false" title="One-pass 6-stem separation">Fast</button>
                </div>
              </div>
              <div class="options">
                <span class="field-label" id="processing-label">Vocal processing</span>
                <div role="group" aria-labelledby="processing-label">
                  <button type="button" class="toggle" id="dereverb" aria-pressed="true"><i></i> Dereverb</button>
                  <button type="button" class="toggle" id="karaoke" aria-pressed="false"><i></i> Lead/Back</button>
                </div>
              </div>
              <button type="submit" class="extract-btn">${icon("layers")} <span>Extract Stems</span></button>
            </form>
          </section>
          <section class="job" aria-label="Background extraction job" hidden>
            <div class="job-status">
              <div class="job-label"><span id="job-icon"></span><strong id="job-title" role="status"></strong></div>
              <span class="job-target" id="job-target"></span>
            </div>
            <div class="job-progress">
              <div class="stages"></div>
              <div class="progress" role="progressbar" aria-label="Extraction progress" aria-valuenow="0"><i></i></div>
              <div class="job-detail"><span id="job-message"></span><span id="job-percent"></span></div>
            </div>
            <div class="logs"><div class="logs-title">${icon("terminal")} Job log</div><div id="job-log"></div></div>
          </section>
          <section class="library" aria-labelledby="library-title">
            <div class="card-label">${icon("folder")}<h2 id="library-title" tabindex="-1">Projects</h2></div>
            <div id="library-items"></div>
          </section>
        </aside>
        <article>
          <section class="session">
            <div class="session-title"><span class="field-label" id="project-kind"></span><h1>Stem Remix Studio</h1><p class="remix"></p></div>
            <div class="metadata"></div>
          </section>
          <section class="alignment" aria-label="Mashup alignment" hidden></section>
          <section class="listening">
            <div><h2 id="mixer-title">Stem mixer</h2><span class="sync">${icon("lock")} <span id="stems-summary"></span></span></div>
            <div class="transport">
              <button class="restart" type="button" aria-label="Jump to start" title="Jump to start (0)" disabled>${icon("restart")}</button>
              <button class="play" type="button" disabled>${icon("play")} <span>Play</span></button>
              <div class="timecode"><b>00:00.0</b><span>/ 00:00.0</span></div>
              <div class="compare"><span class="field-label" id="compare-label">A/B</span><div class="segments" role="group" aria-labelledby="compare-label">
                <button type="button" data-listen="original" aria-pressed="false" disabled>A <span>Original</span></button>
                <button type="button" data-listen="stems" class="selected" aria-pressed="true" disabled>B <span>Stems</span></button>
              </div></div>
            </div>
          </section>
          <section class="mixer" aria-labelledby="mixer-title">
            <div class="channel-header"><span id="channel-label">Track</span><span class="sm">S / M</span><span class="gain-label">Gain (dB)</span><span class="timeline-label">Sections</span><span class="rms">RMS</span></div>
            <div class="lane-stack">
              <div class="timing"><div class="timing-waves"><div class="ruler"></div><div class="markers"></div></div></div>
              <div id="tracks"></div>
              <div class="playhead-wrap"><div class="playhead"></div></div>
            </div>
          </section>
          <footer class="shortcuts">
            <span><kbd>Space</kbd> Play / pause</span><span><kbd>A</kbd> A/B compare</span><span><kbd>0</kbd> Jump to start</span>
            <span><kbd>S</kbd> / <kbd>M</kbd> On focused track</span><span class="scrub">Click a waveform to scrub all tracks in sync</span>
          </footer>
          <p id="status" role="status"></p>
        </article>
      </div>`;
    this._lifecycle = new AbortController();
    const { signal } = this._lifecycle;
    this.querySelector(".project-picker").addEventListener("click", () => {
      const project = this.querySelector(".library-item.selected") || this.querySelector("#library-title");
      project.focus();
    });
    this.querySelector(".handoff").addEventListener("click", () => this._openInSoundCraft());
    this.querySelector(".extract-inner").addEventListener("submit", event => {
      event.preventDefault();
      this._submitExtraction();
    });
    this.querySelectorAll("[data-mode]").forEach(button => button.addEventListener("click", () => {
      this.querySelectorAll("[data-mode]").forEach(option => selectButton(option, option === button));
    }));
    this.querySelectorAll(".toggle").forEach(button => button.addEventListener("click", () => {
      button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    }));
    this.querySelector(".play").addEventListener("click", () => this._togglePlay());
    this.querySelector(".restart").addEventListener("click", () => this.player.seek(0));
    this.querySelectorAll("[data-listen]").forEach(button => button.addEventListener("click", () => this.player.setMode(button.dataset.listen)));
    this.addEventListener("seek", event => this.player.seek(event.detail.time), { signal });
    this.addEventListener("track-change", event => this._changeTrack(event.detail), { signal });
    this.player.addEventListener("transportchange", () => this._updateTransport(), { signal });
    this.player.addEventListener("mixchange", () => this._updateMix(), { signal });
    this.player.addEventListener("buffering", ({ detail }) => {
      this.querySelector(".play").disabled = true;
      this.querySelector("#status").textContent = `Decoding audio buffers (${detail.decoded}/${detail.total})…`;
    }, { signal });
    this.addEventListener("keydown", event => this._onKey(event), { signal });
    window.addEventListener("keydown", event => {
      if (!event.composedPath().includes(this)) this._onKey(event);
    }, { signal });

    this._refreshProjects().catch(error => this._status(error.message)).finally(() => this._resumeJobs());
  }

  disconnectedCallback() {
    this._lifecycle.abort();
    this._projectRequest?.abort();
    this.player.load(null);
    this._rows.clear();
    this._project = null;
    cancelAnimationFrame(this._frame);
    clearTimeout(this._jobPoll);
    clearTimeout(this._jobExpiry);
  }

  _onKey(event) {
    const target = event.composedPath()[0];
    if (event.altKey || event.ctrlKey || event.metaKey || target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    const key = event.key.toLowerCase();
    const track = event.composedPath().find(node => node.localName === "stem-track-row");
    if (event.code === "Space" && target.tagName !== "BUTTON") {
      event.preventDefault();
      if (!event.repeat) this._togglePlay();
    } else if (key === "a") {
      event.preventDefault();
      if (!event.repeat) this.player.setMode(this.player.mode === "stems" ? "original" : "stems");
    } else if (key === "0") {
      event.preventDefault();
      this.player.seek(0);
    } else if (track && (key === "s" || key === "m")) {
      event.preventDefault();
      if (!event.repeat) track.toggleSwitch(key);
    }
  }

  async _refreshProjects(projectId) {
    const { projects } = await request("/api/projects");
    if (!this.isConnected) return;
    this._projects = projects;
    this._renderLibrary();
    const target = projects.find(project => project.id === projectId) ??
      this._project ?? projects[0];
    if (projectId || !this._project) {
      if (target) await this.loadProject(target.id);
      else this._status("Enter a source to extract your first track.");
    }
  }

  _renderLibrary() {
    const list = this.querySelector("#library-items");
    list.replaceChildren();
    for (const [kind, heading] of [["mashup", "Mashups"], ["single", "Single tracks"]]) {
      const projects = this._projects.filter(project => (project.kind === "mashup") === (kind === "mashup"));
      if (!projects.length) continue;
      const label = document.createElement("h3");
      label.className = "library-group";
      label.textContent = heading;
      list.append(label);
      for (const project of projects) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "library-item";
        button.dataset.project = project.id;
        button.title = project.title;
        button.innerHTML = `${icon(kind === "mashup" ? "layers" : "waveform")}<span><strong></strong><small></small></span>${icon("chevron")}`;
        const [title, artist] = sessionNames(project);
        button.querySelector("strong").textContent = title;
        const bpm = Number.isFinite(project.bpm) ? `${project.bpm} BPM` : "";
        button.querySelector("small").textContent = (kind === "mashup"
          ? [bpm, project.key && musicalKey(project.key)] : [artist, bpm]).filter(Boolean).join(" · ");
        button.addEventListener("click", () => this.loadProject(project.id));
        list.append(button);
      }
    }
    this._selectProject();
  }

  _selectProject() {
    this.querySelectorAll("[data-project]").forEach(button => {
      const active = button.dataset.project === this._project?.id;
      button.classList.toggle("selected", active);
      if (active) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    });
  }

  async loadProject(id) {
    this._projectRequest?.abort();
    const loading = new AbortController();
    this._projectRequest = loading;
    this.player.pause();
    this._updateTransport();
    this._status("Loading project metadata and waveforms…");
    try {
      const project = await request(`/api/projects/${encodeURIComponent(id)}`, { signal: loading.signal });
      if (loading.signal.aborted) return;
      this._project = project;
      this._selectProject();
      this._rows.clear();
      this.player.load(project);
      this._renderSession(project);
      this._renderTracks(project);
      this._updateMix();
      this._status("");
    } catch (error) {
      if (!loading.signal.aborted) this._status(error.message);
    } finally {
      if (this._projectRequest === loading) {
        this._projectRequest = null;
        this._updateTransport();
      }
    }
  }

  _renderSession(project) {
    const mashup = project.kind === "mashup";
    const [title, artist] = sessionNames(project);
    this.querySelector("#project-kind").textContent = mashup ? "Mashup session" : "Single track";
    this.querySelector("h1").textContent = title;
    this.querySelector(".remix").textContent = artist;
    this.querySelector("#mixer-title").textContent = mashup ? "Mashup mixer" : "Stem mixer";
    this.querySelector("#channel-label").textContent = mashup ? "Mashup channels" : "Track";

    const metadata = this.querySelector(".metadata");
    metadata.replaceChildren();
    const rate = Number.isFinite(project.sample_rate) ? `${project.sample_rate / 1000} kHz` : "—";
    for (const [value, label] of [[number(project.bpm), "BPM"], [musicalKey(project.key), "Key"], [rate, "Sample rate"]]) {
      const readout = document.createElement("div");
      readout.innerHTML = "<b></b><span></span>";
      readout.firstElementChild.textContent = value;
      readout.lastElementChild.textContent = label;
      metadata.append(readout);
    }
    this._renderAlignment(mashup ? project.mashup : null);
    this._renderRuler(project.segments ?? []);
  }

  _renderAlignment(alignment) {
    const strip = this.querySelector(".alignment");
    strip.replaceChildren();
    strip.hidden = this._project.kind !== "mashup";
    if (strip.hidden) return;
    if (alignment) {
      const { key_explanation, vocal_bpm_orig, inst_bpm_orig, target_bpm, chorus_lock_sec } = alignment;
      const tempoShifts = [["A", vocal_bpm_orig], ["B", inst_bpm_orig]]
        .filter(([, bpm]) => Number.isFinite(bpm));
      const tempos = Number.isFinite(target_bpm) && tempoShifts.length
        ? (tempoShifts.length === 2 && vocal_bpm_orig === inst_bpm_orig
          ? `A & B ${vocal_bpm_orig} → ${target_bpm} BPM`
          : tempoShifts.map(([side, bpm]) => `${side} ${bpm} → ${target_bpm} BPM`).join(" / "))
        : "";
      const row = document.createElement("div");
      row.innerHTML = "<strong>Mashup alignment</strong>";
      for (const text of [key_explanation, tempos].filter(Boolean)) {
        const detail = document.createElement("span");
        detail.textContent = text.replace(/\b([A-G])b\b/g, "$1♭").replace(/\s*->\s*/g, " → ");
        row.append(detail);
      }
      if (Number.isFinite(chorus_lock_sec)) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "chorus-jump";
        button.innerHTML = `${icon("lock")} Chorus lock · ${time(chorus_lock_sec, true)}`;
        button.addEventListener("click", () => this.player.seek(chorus_lock_sec));
        row.append(button);
      }
      if (row.children.length > 1) strip.append(row);
    }
    const stems = this._project.stems ?? [];
    const pick = side => {
      const vocal = ["vocals_dry", "vocals", "vocals_lead"].map(key => `${side}_${key}`)
        .find(key => stems.some(stem => stem.key === key));
      const bed = stems.filter(({ key, badge }) =>
        key.startsWith(`${side}_`) && !/(vocals|reference_mix)/.test(key) && badge !== "Silent").map(({ key }) => key);
      return { vocal, bed };
    };
    const a = pick("a");
    const b = pick("b");
    const presets = [
      ["A Vox + B Inst", a.vocal && b.bed.length ? [a.vocal, ...b.bed] : []],
      ["B Vox + A Inst", b.vocal && a.bed.length ? [b.vocal, ...a.bed] : []],
      ["Song A Stems", [a.vocal, ...a.bed].filter(Boolean)],
      ["Song B Stems", [b.vocal, ...b.bed].filter(Boolean)],
    ];
    const row = document.createElement("div");
    row.className = "preset-row";
    row.innerHTML = "<span>Mix presets</span>";
    for (const [label, keys] of presets) {
      if (!keys.length) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      const isPreset = () => stems.every(({ key }) => {
        const state = this.player.getStemState(key);
        return state && !state.solo && state.muted === !keys.includes(key) && state.volume === state.initialVolume;
      });
      selectButton(button, isPreset());
      button.matchesMix = isPreset;
      button.addEventListener("click", () => {
        this.player.setMix(stems.map(({ key }) => [key, {
          solo: false,
          muted: !keys.includes(key),
          volume: this.player.getStemState(key).initialVolume,
        }]));
        this.player.setMode("stems");
      });
      row.append(button);
    }
    if (row.children.length > 1) strip.append(row);
    strip.hidden = !strip.children.length;
  }

  _renderRuler(segments) {
    const ruler = this.querySelector(".ruler");
    const markers = this.querySelector(".markers");
    ruler.replaceChildren();
    markers.replaceChildren();
    const duration = this.player.duration;
    if (!duration) return;
    const step = [5, 10, 15, 30, 60, 120, 300].find(value => duration / value <= 9) ?? 600;
    for (let value = 0; value < duration - step / 4; value += step) {
      const tick = document.createElement("span");
      tick.style.setProperty("--where", `${value / duration * 100}%`);
      tick.textContent = time(value);
      ruler.append(tick);
    }
    const sections = segments.filter(section => section.label && section.label !== "start" &&
      Number.isFinite(section.start) && section.start >= 0 && section.start <= duration &&
      (section.label !== "intro" || section.end - section.start > 0.1))
      .sort((a, b) => a.start - b.start);
    sections.forEach((section, index) => {
      const button = document.createElement("button");
      button.type = "button";
      if (["chorus", "outro", "end"].includes(section.label)) button.className = section.label;
      button.style.setProperty("--where", `${section.start / duration * 100}%`);
      if (section.label !== "end") {
        const next = sections[index + 1]?.start ?? duration;
        button.style.maxWidth = `max(8px, ${(next - section.start) / duration * 100}%)`;
      }
      button.textContent = section.label;
      button.title = `Jump to ${section.label} at ${time(section.start, true)}`;
      button.addEventListener("click", () => this.player.seek(section.start));
      markers.append(button);
    });
  }

  _renderTracks(project) {
    const list = this.querySelector("#tracks");
    list.replaceChildren();
    const tracks = project.original ? [project.original, ...project.stems] : project.stems;
    for (const track of tracks) {
      const row = document.createElement("stem-track-row");
      row.configure(track, this.player.duration);
      this._rows.set(track.key, row);
      list.append(row);
    }
  }

  _changeTrack({ key, control, muted, solo, volume }) {
    const state = this.player.getStemState(key);
    if (!state) return;
    if (control === "gain") {
      this.player.setStemGain(key, volume);
    } else {
      this.player.setMix([[key, { muted, solo }]]);
      if ((control === "solo" && solo) || (control === "mute" && !muted)) {
        this.player.setMode(state.reference ? "original" : "stems");
      }
    }
  }

  _updateMix() {
    this.querySelectorAll("[data-listen]").forEach(button => selectButton(button, button.dataset.listen === this.player.mode));
    let active = 0;
    for (const [key, row] of this._rows) {
      const state = this.player.getStemState(key);
      if (!state) continue;
      row.syncVisualState(state);
      if (!state.reference && !state.effectiveMuted && state.volume > 0) active += 1;
    }
    const total = this._project?.stems.length ?? 0;
    this.querySelector("#stems-summary").textContent = total ? `Phase-locked · ${active} audible / ${total} stems` : "";
    this.querySelectorAll(".preset-row button").forEach(button => selectButton(button, button.matchesMix() && this.player.mode === "stems"));
  }

  async _togglePlay() {
    if (!this._project || this._projectRequest || this.player.loading) return;
    if (this.player.playing) {
      this.player.pause();
    } else {
      try {
        await this.player.play();
      } catch (error) {
        this._status(`Playback failed: ${error.message}`);
      }
    }
  }

  _updateTransport() {
    const play = this.querySelector(".play");
    const playing = this.player.playing;
    const ready = this._project && !this._projectRequest;
    play.disabled = !ready || !this._rows.size || this.player.loading;
    this.querySelector(".restart").disabled = !ready;
    this.querySelector('[data-listen="original"]').disabled = !ready || !this._project.original;
    this.querySelector('[data-listen="stems"]').disabled = !ready || !this._project.stems.length;
    this.querySelector(".handoff").disabled = !ready || this._openingSoundCraft;
    play.innerHTML = playing ? `${icon("pause")} <span>Pause</span>` : `${icon("play")} <span>Play</span>`;
    if (playing) this._status("");
    cancelAnimationFrame(this._frame);
    this._paintTransport();
  }

  _paintTransport() {
    const seconds = this.player.currentTime;
    const duration = this.player.duration;
    const progress = duration ? seconds / duration : 0;
    this.querySelector(".timecode b").textContent = time(seconds, true);
    this.querySelector(".timecode > span").textContent = `/ ${time(duration, true)}`;
    this.querySelector(".lane-stack").style.setProperty("--playhead", `${progress * 100}%`);
    for (const [key, row] of this._rows) {
      row.setProgress(progress);
      row.setMeterLevel(this.player.meterLevel(key));
    }
    if (this.player.playing) this._frame = requestAnimationFrame(() => this._paintTransport());
  }

  _status(message) {
    this.querySelector("#status").textContent = message;
  }

  async _openInSoundCraft() {
    if (!this._project || this._openingSoundCraft) return;
    const button = this.querySelector(".handoff");
    const label = button.querySelector("span");
    this._openingSoundCraft = true;
    button.disabled = true;
    label.textContent = "Opening…";
    try {
      await request(`/api/projects/${encodeURIComponent(this._project.id)}/open-soundcraft`, { method: "POST" });
      this._status("Opened project in SoundCraft.app");
    } catch (error) {
      this._status(error.message);
    } finally {
      this._openingSoundCraft = false;
      button.disabled = !this._project || Boolean(this._projectRequest);
      label.textContent = "Open in SoundCraft";
    }
  }

  async _submitExtraction() {
    const source = this.querySelector("#source");
    if (!source.value.trim() || this.querySelector(".extract-btn").disabled) return;
    this._setExtractState(true, "Starting…");
    try {
      const { job } = await request("/api/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: source.value.trim(),
          mode: this.querySelector("[data-mode].selected").dataset.mode,
          dereverb: this.querySelector("#dereverb").getAttribute("aria-pressed") === "true",
          karaoke: this.querySelector("#karaoke").getAttribute("aria-pressed") === "true",
        }),
      });
      source.value = "";
      this._followJob(job);
    } catch (error) {
      this._renderJob({ status: "failed", message: error.message });
    }
  }

  async _resumeJobs() {
    try {
      const { jobs } = await request("/api/jobs");
      if (!this.isConnected || this._jobId) return;
      const tracked = jobs.find(job => job.id === sessionStorage.getItem(JOB_KEY));
      const active = jobs.find(job => this._jobRunning(job));
      const recent = jobs.find(job => Date.now() - job.finished_at * 1000 < RECENT_JOB_MS);
      const job = tracked || active || recent;
      if (job) this._followJob(job, Boolean(tracked));
      else sessionStorage.removeItem(JOB_KEY);
    } catch (error) {
      this._status(`Could not restore extraction progress: ${error.message}`);
    }
  }

  _jobRunning(job) {
    return job.status === "running" || job.status === "queued";
  }

  _followJob(job, wasTracked = false) {
    if (!this.isConnected) return;
    this._renderJob(job);
    if (!this._jobRunning(job)) {
      this._jobId = null;
      sessionStorage.removeItem(JOB_KEY);
      if (wasTracked && job.status === "completed" && job.project_id) {
        this._refreshProjects(job.project_id).catch(error => this._status(error.message));
      }
      return;
    }
    this._jobId = job.id;
    sessionStorage.setItem(JOB_KEY, job.id);
    this._jobPoll = setTimeout(async () => {
      try {
        const { job: latest } = await request(`/api/jobs/${encodeURIComponent(job.id)}`);
        this._followJob(latest, true);
      } catch (error) {
        const missing = error.status === 404;
        this._followJob(missing ? { ...job, status: "failed", message: error.message } : job, true);
      }
    }, 1200);
  }

  _setExtractState(disabled, label) {
    const button = this.querySelector(".extract-btn");
    button.disabled = disabled;
    button.querySelector("span").textContent = label;
  }

  _renderJob(job) {
    const card = this.querySelector(".job");
    card.hidden = false;
    const running = this._jobRunning(job);
    const failed = job.status === "failed";
    const complete = job.status === "completed";
    const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
    this._setExtractState(running, running ? `Extracting (${progress}%)` : "Extract Stems");
    this.querySelector("#job-icon").innerHTML = icon(complete ? "check" : "time");
    const title = failed ? "Extraction failed" : complete ? "Extraction complete"
      : job.status === "queued" ? "Extraction queued" : "Extraction in progress";
    const heading = this.querySelector("#job-title");
    if (heading.textContent !== title) heading.textContent = title;
    this.querySelector("#job-target").textContent = [job.title || job.source, job.mode && job.mode[0].toUpperCase() + job.mode.slice(1)].filter(Boolean).join(" · ");
    const stage = stageIds.indexOf(job.stage);
    this.querySelector(".stages").innerHTML = stageLabels.map((label, index) => {
      const done = complete || index < stage;
      return `<span class="stage ${done ? "done" : index === stage ? "active" : ""}"><i>${index + 1}.</i> ${label}${done ? icon("check") : ""}</span>`;
    }).join("");
    this.querySelector(".progress").setAttribute("aria-valuenow", progress);
    this.querySelector(".progress i").style.width = `${progress}%`;
    this.querySelector("#job-message").textContent = job.message || "";
    this.querySelector("#job-percent").textContent = `${progress}%${job.elapsed_sec ? ` · ${time(job.elapsed_sec)}` : ""}`;
    const log = this.querySelector("#job-log");
    log.replaceChildren();
    for (const line of (job.logs || []).slice(-12)) {
      const row = document.createElement("div");
      row.className = "log-line";
      const match = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
      if (match) {
        const timestamp = document.createElement("time");
        timestamp.textContent = match[1];
        row.append(timestamp);
      }
      const message = document.createElement("span");
      message.textContent = match ? match[2] : line;
      row.append(message);
      log.append(row);
    }
    log.scrollTop = log.scrollHeight;
    clearTimeout(this._jobExpiry);
    if (!running) {
      const elapsed = job.finished_at ? Date.now() - job.finished_at * 1000 : 0;
      this._jobExpiry = setTimeout(() => { card.hidden = true; }, Math.max(0, RECENT_JOB_MS - elapsed));
    }
  }
}

customElements.define("stem-mixer-app", StemMixerApp);
