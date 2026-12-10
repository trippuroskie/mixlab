// Loads a MixLab project onto a deck: downloads its stems, sums them into the deck's four
// slots (Vocal, Melody, Bass, Drums), builds waveform envelopes and a precise beat grid.

import { makeGrid, constantBeats } from "./grid.js";

export const ENV_BLOCK = 256; // samples per waveform envelope block

// Which deck slot a MixLab stem key goes to: 0 Vocal, 1 Melody, 2 Bass, 3 Drums, -1 = full mix.
export function stemRole(key) {
  const k = key.replace(/^[ab]_/, "");
  if (k === "reference_mix" || k === "mashup_preview") return -1;
  if (k.includes("vocal")) return 0;
  if (k.includes("drum")) return 3;
  if (k.includes("bass")) return 2;
  return 1;
}

// Beat grid from the analyser's own beat list. Projects without one (mashups) get a constant
// grid from the BPM, with beat 1 taken from the bar phase most section starts agree on.
export function buildGrid(project, duration) {
  const bpm = Number(project.bpm) || 0;
  let beats = (project.beats || []).filter(Number.isFinite).sort((a, b) => a - b);
  let downbeat = Number.isFinite(project.downbeat) ? project.downbeat : null;
  if (beats.length < 16) {
    if (!bpm) return null;
    downbeat ??= sectionPhase(project.segments || [], 240 / bpm);
    beats = constantBeats(bpm, downbeat, duration);
  }
  return makeGrid(beats, downbeat ?? beats[0]);
}

// No beat list (mashups): take the bar phase most section starts agree on.
function sectionPhase(segments, bar) {
  const starts = segments.map(s => s.start).filter(t => Number.isFinite(t) && t > 0.05);
  let best = 0, votes = 0;
  for (const s of starts) {
    const phase = s % bar;
    const agree = starts.filter(t => {
      const d = Math.abs((t % bar) - phase);
      return Math.min(d, bar - d) < 0.06;
    }).length;
    if (agree > votes) { votes = agree; best = phase; }
  }
  return votes >= 3 && votes >= starts.length * 0.6 ? best : 0;
}

function toI16(x, n) {
  const out = new Int16Array(n);
  if (!x) return out;
  for (let k = 0; k < n; k++) {
    const v = x[k] * 32767;
    out[k] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return out;
}

function envelope(L, R, n) {
  const blocks = Math.ceil(n / ENV_BLOCK);
  const env = new Float32Array(blocks);
  if (!L) return env;
  for (let b = 0; b < blocks; b++) {
    let peak = 0;
    const end = Math.min(n, (b + 1) * ENV_BLOCK);
    for (let k = b * ENV_BLOCK; k < end; k++) {
      const v = Math.max(Math.abs(L[k]), Math.abs(R[k]));
      if (v > peak) peak = v;
    }
    env[b] = peak;
  }
  return env;
}

async function download(url, size, onBytes, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok || !res.body) throw new Error(`Could not fetch ${url.split("/").pop()} (${res.status})`);
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onBytes(value.length);
  }
  if (!size) onBytes(0);
  const buf = new Uint8Array(got);
  let o = 0;
  for (const c of parts) { buf.set(c, o); o += c.length; }
  return buf.buffer;
}

export async function loadProject(id, ctx, onProgress = () => {}, signal) {
  const res = await fetch(`/api/projects/${encodeURIComponent(id)}`, { signal });
  const project = await res.json();
  if (!res.ok) throw new Error(project.error || `Could not load project (${res.status})`);

  // Play what the Studio mixer plays by default (it mutes silent and duplicate vocal layers).
  let stems = (project.stems || []).filter(s => !s.muted && stemRole(s.key) >= 0);
  if (!stems.length) stems = (project.stems || []).filter(s => stemRole(s.key) >= 0);
  const files = stems.map(s => ({ url: s.url, role: stemRole(s.key) }));
  if (!files.length && project.original) files.push({ url: project.original.url, role: -1 });
  if (!files.length) throw new Error("This project has no audio files");

  const sizes = await Promise.all(files.map(async f => {
    try { return Number((await fetch(f.url, { method: "HEAD", signal })).headers.get("content-length")) || 0; } catch { return 0; }
  }));
  const total = sizes.reduce((a, b) => a + b, 0) || files.length;
  let loaded = 0;
  const bytes = n => { loaded += n || 0; onProgress(Math.min(0.95, loaded / total * 0.95)); };

  let n = 0;
  let main = null;
  const sums = [null, null, null, null];
  for (let role = -1; role < 4; role++) {
    for (let i = 0; i < files.length; i++) {
      if (files[i].role !== role) continue;
      const buffer = await ctx.decodeAudioData(await download(files[i].url, sizes[i], bytes, signal));
      if (!n) n = buffer.length;
      const l = buffer.getChannelData(0), r = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : l;
      if (role < 0) { main = [new Float32Array(l.subarray(0, n)), new Float32Array(r.subarray(0, n))]; continue; }
      sums[role] ??= [new Float32Array(n), new Float32Array(n)];
      const [accL, accR] = sums[role];
      const m = Math.min(n, buffer.length);
      for (let k = 0; k < m; k++) { accL[k] += l[k]; accR[k] += r[k]; }
    }
  }
  const hasStems = sums.some(Boolean);
  const env = hasStems ? sums.map(s => envelope(s?.[0], s?.[1], n)) : [envelope(main[0], main[1], n)];
  const data = hasStems ? sums.map(s => [toI16(s?.[0], n), toI16(s?.[1], n)]) : null;
  onProgress(1);

  const grid = buildGrid(project, n / ctx.sampleRate);
  return {
    id: project.id,
    project,
    kind: project.kind,
    title: project.title,
    names: null,
    key: project.key || "",
    grid,
    bpm: grid ? 60 / grid.period : 0,
    downbeat: grid ? grid.beats[grid.bar0] : 0,
    sections: (project.segments || []).filter(s => s.label && s.label !== "start"),
    mode: project.separation_mode || "",
    sampleRate: ctx.sampleRate,
    length: n,
    duration: n / ctx.sampleRate,
    main,
    stems: data,
    env,
    roles: sums.map(Boolean),
  };
}
