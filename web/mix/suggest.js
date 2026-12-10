// Song suggestions for Mix mode: how well one track follows another, by key (Camelot wheel)
// and tempo (including half and double time), plus an order for a whole set ("smart reorder").
// Pure functions over the /api/projects items, so agents, the up-next card and the library
// badges all score the same way.

const PITCH = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
// Camelot number for each pitch class, major (B) and minor (A).
const MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

// "F# minor" / "Db major" / "Am" → { n: 11, l: "A", code: "11A" } or null.
export function camelot(key) {
  if (!key) return null;
  const m = /^\s*([A-G])([#b♯♭]?)\s*(major|minor|maj|min|m)?\s*$/i.exec(String(key));
  if (!m) return null;
  const name = m[1].toUpperCase() + m[2].replace("♯", "#").replace("♭", "b");
  const pc = PITCH[name];
  if (pc === undefined) return null;
  const minor = /^m(in(or)?)?$/i.test(m[3] || "") && !/^maj/i.test(m[3] || "");
  const n = (minor ? MINOR : MAJOR)[pc];
  const l = minor ? "A" : "B";
  return { n, l, code: `${n}${l}` };
}

// 1 = same key, 0.9 relative major/minor, 0.85 one step round the wheel, 0.6 diagonal,
// 0.45 two steps (energy boost), 0.15 clash. Unknown keys score a neutral 0.5.
export function keyScore(a, b) {
  const x = camelot(a), y = camelot(b);
  if (!x || !y) return { score: 0.5, relation: "unknown key" };
  const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  const same = x.l === y.l;
  if (d === 0) return same ? { score: 1, relation: "same key" } : { score: 0.9, relation: "relative major/minor" };
  if (d === 1) return same ? { score: 0.85, relation: "next to it on the key wheel" } : { score: 0.6, relation: "diagonal on the key wheel" };
  if (d === 2 && same) return { score: 0.45, relation: "two steps on the key wheel (energy lift)" };
  return { score: 0.15, relation: "keys clash" };
}

// How far the next track's tempo must move to meet the current one, allowing half/double time.
export function tempoMatch(fromBpm, toBpm) {
  if (!(fromBpm > 0) || !(toBpm > 0)) return { score: 0.5, factor: 1, change_pct: null };
  let best = null;
  for (const factor of [0.5, 1, 2]) {
    const pct = (fromBpm / (toBpm * factor) - 1) * 100;
    if (!best || Math.abs(pct) < Math.abs(best.change_pct)) best = { factor, change_pct: pct };
  }
  const score = Math.max(0, 1 - Math.abs(best.change_pct) / 8);
  return { score, factor: best.factor, change_pct: +best.change_pct.toFixed(1) };
}

// Data-quality notes an agent should weigh (and say out loud if it picks the track anyway).
export function flags(track) {
  const out = [];
  if (!(track.bpm > 0)) out.push("no BPM");
  if (!camelot(track.key)) out.push("no key");
  if (track.bpm > 0 && track.bpm < 90) out.push("slow tempo: probably half-time, mixes at double");
  if (track.duration_sec && track.duration_sec < 120) out.push("short track");
  if (track.kind === "mashup") out.push("mashup");
  return out;
}

// Which transition style suits a pair, from its key and tempo fit.
export function styleFor(keyFit, tempoFit) {
  if (tempoFit.change_pct !== null && Math.abs(tempoFit.change_pct) > 8) return "slam";
  if (keyFit.score < 0.5) return "rise";
  if (keyFit.score < 0.8) return "melt";
  return "blend";
}

export function scorePair(from, to) {
  const k = keyScore(from.key, to.key);
  const t = tempoMatch(from.bpm, to.bpm);
  const f = flags(to);
  const score = 0.55 * k.score + 0.45 * t.score - (f.includes("no BPM") ? 0.2 : 0);
  const cam = camelot(to.key);
  const tempoText = t.change_pct === null ? "tempo unknown"
    : `${t.change_pct >= 0 ? "+" : ""}${t.change_pct}% tempo${t.factor !== 1 ? ` at ${t.factor === 2 ? "double" : "half"} time` : ""}`;
  return {
    score: +score.toFixed(3),
    key_score: k.score,
    tempo_score: +t.score.toFixed(2),
    camelot: cam?.code ?? null,
    key_relation: k.relation,
    tempo_change_pct: t.change_pct,
    tempo_factor: t.factor,
    style: styleFor(k, t),
    reason: `${cam?.code ?? "?"} · ${k.relation} · ${tempoText}`,
    flags: f,
  };
}

// Rank the library as next tracks after `current`, best first.
export function suggest(current, tracks, { exclude = [], limit = 5 } = {}) {
  const skip = new Set([current?.id, ...exclude]);
  return tracks
    .filter(t => !skip.has(t.id))
    .map(t => ({ track: t, ...scorePair(current, t) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// Order a set so each transition scores well ("smart reorder"): greedy nearest neighbour from
// the first track, then 2-opt swaps while they improve the total.
export function orderSet(tracks, { first } = {}) {
  if (tracks.length < 3) return { order: tracks.slice(), total: 0 };
  const n = tracks.length;
  const s = tracks.map(a => tracks.map(b => (a === b ? 0 : scorePair(a, b).score)));
  const start = Math.max(0, tracks.findIndex(t => t.id === first));
  const used = new Set([start]);
  const path = [start];
  while (path.length < n) {
    const last = path[path.length - 1];
    let best = -1;
    for (let j = 0; j < n; j++) if (!used.has(j) && (best < 0 || s[last][j] > s[last][best])) best = j;
    path.push(best); used.add(best);
  }
  const total = p => p.slice(1).reduce((sum, j, k) => sum + s[p[k]][j], 0);
  let improved = true, guard = 0;
  while (improved && guard++ < 50) {
    improved = false;
    for (let i = 1; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const p = [...path.slice(0, i), ...path.slice(i, j + 1).reverse(), ...path.slice(j + 1)];
      if (total(p) > total(path) + 1e-9) { path.splice(0, n, ...p); improved = true; }
    }
  }
  return { order: path.map(k => tracks[k]), total: +total(path).toFixed(3) };
}
