const direction = new URLSearchParams(location.search).get("direction") || "a";
document.body.className = direction;
const mashup = direction === "c";
const project = PEAK_DATA[mashup ? "mashup" : "single"];
const currentTime = mashup ? 30.98 : 76.89;
const playhead = currentTime / project.duration * 100;
const trackTitle = "We Don’t Know";
const fullTitle = "Arutani – We Don’t Know (Rezident Remix)";
const mashupTitle = "We Don’t Know × Antidote";
const artist = "Arutani";
const sessionKey = mashup ? "D♭ major" : project.key;
const singleTracks = [
  ["reference_mix", "Original mix", "Stereo reference", "reference"],
  ["vocals_lead", "Lead vocals", "Vocal split", "lead"],
  ["vocals_backing", "Backing vocals", "Vocal split", "back"],
  ["vocals_dry", "Vocals · Dry", "Dereverb", "lead", true],
  ["vocals", "Vocals · Original", "Raw vocal", "back", true],
  ["vocals_reverb", "Vocals · Reverb", "Reverb tail", "reverb", true],
  ["drums", "Drums", "Percussion", "drums"],
  ["bass", "Bass", "Low end", "bass"],
  ["other", "Other / Synths", "Instrumental", "other"],
  ["guitar", "Guitar", "Silent stem", "guitar", true],
  ["piano", "Piano", "Silent stem", "piano", true],
];
const mashupTracks = [
  ["mashup_preview", "Rendered mix", "Stereo reference", "reference"],
  ["a_vocals_dry", "A  Vocals · Dry", "", "lead"],
  ["b_drums", "B  Drums", "", "drums"],
  ["b_bass", "B  Bass", "", "bass"],
  ["b_guitar", "B  Guitar", "", "guitar"],
  ["b_piano", "B  Piano", "", "piano"],
  ["b_other", "B  Other / Synths", "", "other"],
  ["a_vocals", "A  Vocals · Original", "", "back", true],
  ["a_drums", "A  Drums", "", "drums", true],
  ["a_bass", "A  Bass", "", "bass", true],
  ["a_other", "A  Other / Synths", "", "other", true],
  ["b_vocals_dry", "B  Vocals · Dry", "", "lead", true],
  ["b_reference_mix", "B  Reference mix", "", "reference", true],
  ["a_reference_mix", "A  Reference mix", "", "reference", true],
];
const tracks = mashup ? mashupTracks : singleTracks;
const audibleTracks = tracks.slice(1).filter(track => !track[4]).length;

const paths = {
  chevron: '<path d="m6 9 6 6 6-6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  arrow: '<path d="M7 17 17 7M7 7h10v10"/>',
  link: '<path d="M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2m2 5a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>',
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

function time(seconds, tenths = false) {
  const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
  const remainder = seconds % 60;
  const value = tenths ? remainder.toFixed(1).padStart(4, "0") : String(Math.floor(remainder)).padStart(2, "0");
  return `${minutes}:${value}`;
}

function header() {
  const pickerLabel = mashup ? "Projects" : fullTitle + "  ·  125 BPM";
  return `<header class="header">
    <div class="brand"><span class="mark">${icon("waveform")}</span><span>Stem Remix <strong>Studio</strong></span></div>
    ${direction === "b" ? '<div class="header-divider"></div>' : ""}
    <button type="button" class="project-picker">${icon("folder")}<span>${pickerLabel}</span>${icon("chevron")}</button>
    <button type="button" class="handoff">Open in SoundCraft ${icon("arrow")}</button>
  </header>`;
}

function toggle(label) {
  return `<button type="button" class="toggle" aria-pressed="true"><i></i>${label}</button>`;
}

function extraction() {
  return `<section class="extraction" aria-label="New extraction">
    <div class="extract-name">${icon("layers")}<strong>New extraction</strong></div>
    <div class="extract-inner">
      <label class="source"><span class="field-label">Source</span><span class="input">${icon("link")}<input aria-label="Source" placeholder="YouTube URL or Artist – Song"></span></label>
      <div class="quality"><span class="field-label">Quality</span><div class="segments"><button class="selected">Studio</button><button>Pro</button><button>Fast</button></div></div>
      <div class="options"><span class="field-label">Vocal processing</span><div>${toggle("Dereverb")}${toggle("Lead/Back")}</div></div>
      <button type="button" class="extract-btn" ${mashup ? "disabled" : ""}>${icon("layers")}Extract Stems</button>
    </div>
  </section>`;
}

const stageLabels = ["Download", "MLX Stems", "Beat & Key", "48kHz Export"];

function job() {
  const logs = mashup
    ? [["00:03", "Source resolved via YouTube search"], ["00:09", "Download complete"], ["00:12", "Loaded Studio separation models"], ["00:24", "Vocal separation complete"], ["00:38", "Separating instrumental stems"]]
    : [["00:01", "Source resolved on YouTube"], ["00:41", "MLX stem separation finished"], ["00:47", "Tempo 125 BPM · key D major"], ["00:53", "Wrote 48 kHz / 24-bit stems and .scraft"]];
  return `<section class="job" aria-label="Background extraction job">
    <div class="job-status">
      <div class="job-label">${icon(mashup ? "time" : "check")}<strong>${mashup ? "Extraction in progress" : "Extraction complete"}</strong></div>
      <span class="job-target">${mashup ? "Far From Home · Studio" : "We Don’t Know · Studio"}</span>
    </div>
    <div class="job-progress">
      <div class="stages">${stageLabels.map((label, index) => `<span class="stage ${!mashup || index === 0 ? "done" : index === 1 ? "active" : ""}"><i>${index + 1}.</i>${label}${!mashup || index === 0 ? icon("check") : ""}</span>`).join("")}</div>
      <div class="progress"><i style="width:${mashup ? 62 : 100}%"></i></div>
      <div class="job-detail"><span>${mashup ? "Separating instrumental stems" : "48 kHz export ready"}</span><span>${mashup ? "62% · 00:38" : "100% · 00:53"}</span></div>
    </div>
    <div class="logs"><div class="logs-title">${icon("terminal")}Job log</div>
      ${logs.map(([stamp, message]) => `<div class="log-line"><time>${stamp}</time><span>${message}</span></div>`).join("")}
    </div>
  </section>`;
}

function metadata() {
  return `<div class="metadata">
    <div><b>${Number(project.bpm)}</b><span>BPM</span></div>
    <div><b>${sessionKey}</b><span>Key</span></div>
    <div class="sample"><b>48 kHz</b><span>24-bit</span></div>
    ${!mashup ? `<div class="null"><b>−${project.nullResidual.toFixed(1)} dB</b><span>Null residual</span></div>` : ""}
  </div>`;
}

function transport() {
  return `<div class="transport">
    <button class="restart" type="button" aria-label="Jump to start">${icon("restart")}</button>
    <button class="play" type="button">${icon("play")}<span>Play</span></button>
    <div class="timecode"><b>${time(currentTime, true)}</b><span>/ ${time(project.duration, true)}</span></div>
    <div class="compare"><span class="field-label">A/B</span><div class="segments"><button>A <span>Original</span></button><button class="selected">B <span>Stems</span></button></div></div>
  </div>`;
}

function sectionMarkers() {
  return project.sections.filter(section => section.label !== "start" && !(mashup && section.label === "intro"))
    .map(section => ({...section, fraction: section.start / project.duration}));
}

function channel(track, index) {
  const [key, name, type, color, muted] = track;
  const rms = project.rms[key] ?? ({vocals_lead: -31.6, vocals_backing: -39.7}[key]);
  const gain = mashup && index > 0 ? (key === "a_vocals_dry" || key === "a_vocals" || key === "b_vocals_dry" ? 7.2 : -2.2) : 0;
  const faderPosition = gain > 0 ? 85 : gain < 0 ? 51 : 63;
  const gainLabel = gain > 0 ? "+7.2" : gain < 0 ? "−2.2" : "0.0";
  return `<div class="channel ${muted ? "muted" : ""} ${index === 0 ? "reference" : ""} color-${color}">
    <div class="channel-label">
      <span class="swatch"></span>
      ${direction === "a" ? `<span class="channel-number">${index === 0 ? "REF" : String(index).padStart(2, "0")}</span>` : ""}
      <div><strong>${name}</strong>${type ? `<small>${type}</small>` : ""}</div>
    </div>
    <div class="switches"><button title="Solo">S</button><button title="Mute" class="${muted ? "engaged" : ""}">M</button></div>
    <div class="fader"><span class="fader-rail" style="--gain:${faderPosition}%"><i></i></span><span class="db">${gainLabel}</span></div>
    <div class="wave"><canvas data-track="${key}" aria-label="${name} waveform"></canvas></div>
    <div class="rms">${typeof rms === "number" ? rms.toFixed(1).replace("-", "−") : "—"}</div>
  </div>`;
}

function mixer() {
  const rulerTimes = [];
  for (let value = 0; value < project.duration - 10; value += 30) rulerTimes.push(value);
  const ruler = rulerTimes.map(value => `<span style="--where:${value / project.duration * 100}%">${time(value)}</span>`).join("");
  const markers = sectionMarkers().map(section => `<button title="Jump to ${time(section.start, true)}" class="${section.label}" style="--where:${section.fraction * 100}%">${section.label}</button>`).join("");
  const channelHeader = `<div class="channel-header"><span>${mashup ? "Mashup channels" : "Track"}</span><span class="sm">S / M</span><span class="gain-label">Gain (dB)</span><span class="timeline-label">Sections</span><span class="rms">RMS</span></div>`;
  return `<section class="mixer">
    ${direction === "a" ? `<div class="mixer-title"><h2>Arrangement</h2><span>${icon("lock")} Phase-locked <i></i> ${audibleTracks} audible / ${tracks.length - 1} stems</span></div>` : ""}
    ${channelHeader}
    <div class="lane-stack" style="--playhead:${playhead}%">
      <div class="timing"><div class="timing-waves"><div class="ruler">${ruler}</div><div class="markers">${markers}</div></div></div>
      ${channel(tracks[0], 0)}
      ${tracks.slice(1).map((track, i) => channel(track, i + 1)).join("")}
      <div class="playhead-wrap"><div class="playhead"></div></div>
    </div>
    ${direction === "b" ? `<div class="mixer-foot">${icon("lock")} Phase-locked playback <span>${audibleTracks} audible / ${tracks.length - 1} stems</span></div>` : ""}
  </section>`;
}

function shortcuts() {
  return `<footer class="shortcuts">
    <span><kbd>Space</kbd> Play / pause</span><span><kbd>A</kbd> A/B compare</span><span><kbd>0</kbd> Jump to start</span><span class="scrub">Click a waveform to scrub all tracks in sync</span>
  </footer>`;
}

function alignment() {
  return `<section class="alignment">
    <div><strong>Mashup alignment</strong><span>D major → D♭ major (A −1 semitone)</span><span>A &amp; B 125 → 124 BPM</span><button class="chorus-jump">${icon("lock")}Chorus lock · 00:31.0</button></div>
    <div class="preset-row"><span>Mix presets</span><button class="selected">A Vox + B Inst</button><button>B Vox + A Inst</button><button>Song A Stems</button><button>Song B Stems</button></div>
  </section>`;
}

function library() {
  return `<section class="library">
    <div class="card-label">${icon("folder")}<h2>Projects</h2></div>
    <div class="library-group">Mashups</div>
    <button class="library-item selected">${icon("layers")}<span><strong>We Don’t Know × Antidote</strong><small>124 BPM · D♭ major</small></span>${icon("chevron")}</button>
    <button class="library-item">${icon("layers")}<span><strong>This Is The Thing × One More Night</strong><small>107 BPM · A minor</small></span></button>
    <div class="library-group">Single tracks</div>
    <button class="library-item">${icon("waveform")}<span><strong>We Don’t Know (Rezident Remix)</strong><small>Arutani · 125 BPM</small></span></button>
    <button class="library-item">${icon("waveform")}<span><strong>Antidote (Chris Luno Remix)</strong><small>Murmur Tooth &amp; Lars Moston · 125 BPM</small></span></button>
  </section>`;
}

const views = {
  a: () => `${header()}<div class="workspace">
    ${extraction()}
    <section class="session"><div class="session-title"><span class="field-label">Arutani · Studio</span><h1>${trackTitle} (Rezident Remix)</h1></div>${transport()}${metadata()}</section>
    ${mixer()}
    ${job()}
    ${shortcuts()}
  </div>`,
  b: () => `${header()}<div class="workspace">
    <section class="session"><div class="session-title"><span class="field-label">${artist} &nbsp;/&nbsp; Studio extraction</span><h1>${trackTitle}</h1><span class="remix">Rezident Remix</span></div>${metadata()}</section>
    ${extraction()}
    <section class="listening"><h2>Stem mixer</h2>${transport()}</section>
    ${mixer()}
    ${job()}
    ${shortcuts()}
  </div>`,
  c: () => `${header()}<div class="workspace">
    <aside>${extraction()}${job()}${library()}</aside>
    <article>
      <section class="session"><div class="session-title"><span class="field-label">Mashup session</span><h1>${mashupTitle}</h1><span class="remix">Arutani × Murmur Tooth &amp; Lars Moston</span></div>${metadata()}</section>
      ${alignment()}
      <section class="listening"><div><h2>Mashup mixer</h2><span class="sync">${icon("lock")} Phase-locked · ${audibleTracks} audible / ${tracks.length - 1} stems</span></div>${transport()}</section>
      ${mixer()}${shortcuts()}
    </article>
  </div>`,
};
document.querySelector("#app").innerHTML = views[direction]();

function drawWaveforms() {
  document.querySelectorAll("canvas").forEach(canvas => {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const pixelRatio = window.devicePixelRatio;
    canvas.width = width * pixelRatio;
    canvas.height = height * pixelRatio;
    const context = canvas.getContext("2d");
    context.scale(pixelRatio, pixelRatio);
    const track = canvas.closest(".channel");
    const color = getComputedStyle(track).getPropertyValue("--track-color").trim();
    const peaks = project.waveforms[canvas.dataset.track];
    const isMuted = track.classList.contains("muted");
    context.strokeStyle = "#ffffff14";
    context.beginPath();
    context.moveTo(0, height / 2 + 0.5);
    context.lineTo(width, height / 2 + 0.5);
    context.stroke();
    if (!peaks) return;

    if (direction === "b") {
      drawEnvelope(context, peaks, width, height, color, isMuted);
      return;
    }

    const step = direction === "a" ? 1.65 : 1.55;
    const barWidth = direction === "a" ? 1.04 : 1.06;
    context.fillStyle = color;
    for (let x = 0; x < width; x += step) {
      const index = Math.floor(x / width * peaks.length);
      const magnitude = Math.max(peaks[index], peaks[index + 1] || 0);
      if (magnitude < 0.014) continue;
      const amplitude = Math.min(height - 3, Math.pow(magnitude, 0.84) * (height - 8));
      const beforePlayhead = x < width * playhead / 100;
      context.globalAlpha = isMuted ? 0.36 : beforePlayhead ? 0.96 : 0.73;
      context.fillRect(x, (height - amplitude) / 2, barWidth, Math.max(0.75, amplitude));
    }
  });
}

function drawEnvelope(context, peaks, width, height, color, isMuted) {
  const center = height / 2;
  const sample = x => Math.min(height - 4, Math.pow(peaks[Math.floor(x / width * peaks.length)] || 0, 0.88) * (height - 8)) / 2;
  context.beginPath();
  for (let x = 0; x < width; x += 1) context.lineTo(x, center - sample(x));
  for (let x = width - 1; x >= 0; x -= 1) context.lineTo(x, center + sample(x));
  context.closePath();
  const tint = context.createLinearGradient(0, 0, width, 0);
  const split = playhead / 100;
  const played = color + (isMuted ? "54" : "da");
  const remaining = color + (isMuted ? "40" : "ad");
  tint.addColorStop(0, played);
  tint.addColorStop(split, played);
  tint.addColorStop(split, remaining);
  tint.addColorStop(1, remaining);
  context.fillStyle = tint;
  context.fill();
}

window.addEventListener("resize", drawWaveforms);
drawWaveforms();
